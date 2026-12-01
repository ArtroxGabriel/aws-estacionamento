package main

import (
	"context"
	"database/sql"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"time"

	"api/internal/config"
	"api/internal/handler"
	"api/internal/repository"
	"api/internal/service"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	_ "github.com/lib/pq"
	"github.com/redis/go-redis/v9"
	"go.uber.org/fx"
)

func main() {
	fx.New(
		fx.Provide(
			// 1. Config
			config.LoadConfig,

			// 2. Database & Cache clients
			NewDatabase,
			NewRedisClient,

			// 3. AWS Infrastructure
			NewAWSConfig,
			NewS3Client,
			NewDynamoDBClient,

			// 4. Repositories & Adapters (defined in internal/repository)
			fx.Annotate(repository.NewPostgresSessionRepo, fx.As(new(repository.SessionRepository))),
			fx.Annotate(repository.NewRedisSpotsRepo, fx.As(new(repository.SpotsRepository))),
			fx.Annotate(repository.NewS3BlobStorage, fx.As(new(repository.BlobStorage))),
			fx.Annotate(repository.NewRabbitMQEventPublisher, fx.As(new(repository.EventPublisher))),
			fx.Annotate(repository.NewDynamoDBAuditLogger, fx.As(new(repository.AuditLogger))),
			fx.Annotate(repository.NewHTTPPlateRecognizer, fx.As(new(repository.PlateRecognizer))),

			// 5. Service (defined in internal/service)
			service.NewParkingService,

			// 6. Transport / HTTP Handler (defined in internal/handler)
			handler.NewHandler,
			handler.NewServeMux,
		),
		fx.Invoke(
			func(svc *service.ParkingService, recognizer repository.PlateRecognizer) {
				svc.SetPlateRecognizer(recognizer)
			},
			RegisterLifecycle,
		),
	).Run()
}

// --- AWS & Client Constructors ---

func NewDatabase(cfg config.Config) (*sql.DB, error) {
	return sql.Open("postgres", cfg.DatabaseURL)
}

func NewRedisClient(cfg config.Config) *redis.Client {
	return redis.NewClient(&redis.Options{
		Addr: cfg.RedisURL,
	})
}

func NewAWSConfig(cfg config.Config) (aws.Config, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	opts := []func(*awsconfig.LoadOptions) error{
		awsconfig.WithRegion(cfg.AWSRegion),
	}

	if cfg.AWSAccessKeyID != "" && cfg.AWSSecretAccessKey != "" {
		opts = append(opts, awsconfig.WithCredentialsProvider(
			credentials.NewStaticCredentialsProvider(cfg.AWSAccessKeyID, cfg.AWSSecretAccessKey, cfg.AWSSessionToken),
		))
	}

	return awsconfig.LoadDefaultConfig(ctx, opts...)
}

func NewS3Client(awsCfg aws.Config, cfg config.Config) *s3.Client {
	return s3.NewFromConfig(awsCfg, func(o *s3.Options) {
		// Path-style only for an S3-compatible storage (RustFS); real S3 uses
		// virtual-hosted style.
		if cfg.S3EndpointURL != "" {
			o.UsePathStyle = true
			o.BaseEndpoint = &cfg.S3EndpointURL
		}
	})
}

func NewDynamoDBClient(awsCfg aws.Config, cfg config.Config) *dynamodb.Client {
	// DynamoDB can live in the real AWS (AWS Academy) while S3 is the local
	// RustFS: each one then needs its own credentials.
	if cfg.DynamoDBAccessKeyID != "" && cfg.DynamoDBSecretAccessKey != "" {
		awsCfg = awsCfg.Copy()
		awsCfg.Credentials = aws.NewCredentialsCache(credentials.NewStaticCredentialsProvider(
			cfg.DynamoDBAccessKeyID, cfg.DynamoDBSecretAccessKey, cfg.DynamoDBSessionToken,
		))
	}
	return dynamodb.NewFromConfig(awsCfg, func(o *dynamodb.Options) {
		if cfg.DynamoDBEndpointURL != "" {
			o.BaseEndpoint = &cfg.DynamoDBEndpointURL
		}
	})
}

// --- Lifecycle Hooks ---

func RegisterLifecycle(
	lc fx.Lifecycle,
	db *sql.DB,
	rdb *redis.Client,
	mux *http.ServeMux,
	storage repository.BlobStorage,
	publisher repository.EventPublisher,
	cfg config.Config,
) {
	server := &http.Server{
		Addr:              fmt.Sprintf(":%s", cfg.Port),
		Handler:           handler.WithCORS(mux),
		ReadHeaderTimeout: 10 * time.Second,
		// Longer than nginx's upstream keepalive_timeout (60 s) so nginx, not
		// the API, closes idle pooled connections (avoids reset races).
		IdleTimeout: 120 * time.Second,
	}

	migrateCtx, stopMigrations := context.WithCancel(context.Background())

	lc.Append(fx.Hook{
		OnStart: func(ctx context.Context) error {
			if err := migrate(ctx, db); err != nil {
				// Postgres may still be booting (e.g. a fresh RDS behind a new
				// ASG instance): keep retrying in the background so the schema
				// is created as soon as the database answers.
				log.Printf("[WARN] Migrations not applied yet, retrying in background: %v", err)
				go retryMigrations(migrateCtx, db)
			}

			ensureBucket(ctx, storage, cfg)
			if cfg.RabbitMQURL == "" {
				log.Println("[WARN] RABBITMQ_URL is not set: photos will not be queued for OCR")
			} else {
				log.Printf("[INFO] OCR tasks go to queue %s at %s", cfg.RabbitMQQueueName, repository.RedactURL(cfg.RabbitMQURL))
			}

			ln, err := net.Listen("tcp", server.Addr)
			if err != nil {
				return err
			}
			log.Printf("[INFO] Server listening on http://0.0.0.0:%s", cfg.Port)

			go func() {
				if err := server.Serve(ln); err != nil && err != http.ErrServerClosed {
					log.Printf("[ERROR] HTTP server error: %v", err)
				}
			}()
			return nil
		},
		OnStop: func(ctx context.Context) error {
			log.Println("[INFO] Shutting down application gracefully...")
			stopMigrations()
			_ = server.Shutdown(ctx)
			if closer, ok := publisher.(io.Closer); ok {
				_ = closer.Close()
			}
			_ = db.Close()
			_ = rdb.Close()
			return nil
		},
	})
}

// ensureBucket creates the photo bucket on an S3-compatible storage (RustFS).
// On real AWS the bucket belongs to the infrastructure code and is not touched.
// A failure is only logged: the compose also creates the bucket, and the
// storage may still be starting.
func ensureBucket(ctx context.Context, storage repository.BlobStorage, cfg config.Config) {
	if cfg.S3EndpointURL == "" {
		return
	}
	ensurer, ok := storage.(interface {
		EnsureBucket(ctx context.Context) error
	})
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := ensurer.EnsureBucket(ctx); err != nil {
		log.Printf("[WARN] Bucket %s not ensured: %v", cfg.S3BucketName, err)
	}
}

// --- Migrations ---

const migrationRetryInterval = 5 * time.Second

func migrate(ctx context.Context, db *sql.DB) error {
	if err := db.PingContext(ctx); err != nil {
		return err
	}
	if err := repository.RunMigrations(db); err != nil {
		return err
	}
	log.Println("[INFO] Database migrations applied successfully")
	return nil
}

func retryMigrations(ctx context.Context, db *sql.DB) {
	ticker := time.NewTicker(migrationRetryInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(ctx, migrationRetryInterval)
			err := migrate(pingCtx, db)
			cancel()
			if err == nil {
				return
			}
			log.Printf("[WARN] Migrations retry failed: %v", err)
		}
	}
}
