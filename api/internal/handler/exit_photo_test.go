package handler_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"api/internal/config"
	"api/internal/handler"
	"api/internal/model"
	"api/internal/repository"
	"api/internal/service"
)

type fakePlateRecognizer struct {
	plate string
	err   error
}

func (f *fakePlateRecognizer) RecognizePlate(_ context.Context, _ io.Reader) (string, error) {
	return f.plate, f.err
}

func newPhotoExitRequest(t *testing.T, fieldName string, content []byte) *http.Request {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	if fieldName != "" {
		part, err := writer.CreateFormFile(fieldName, "car.jpg")
		if err != nil {
			t.Fatalf("create form file: %v", err)
		}
		if _, err := part.Write(content); err != nil {
			t.Fatalf("write form file: %v", err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatalf("close writer: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/barrier/exit/photo", &buf)
	req.Header.Set("Content-Type", writer.FormDataContentType())
	return req
}

func setupExitPhotoMux(rec repository.PlateRecognizer, sessions ...*model.Session) (*http.ServeMux, *FakeSpotsRepo) {
	sessionRepo := NewFakeSessionRepo()
	for _, s := range sessions {
		sessionRepo.sessions[s.ID] = s
	}
	spotsRepo := &FakeSpotsRepo{spots: 49}
	svc := service.NewParkingService(
		sessionRepo,
		spotsRepo,
		&FakeStorage{},
		&FakePublisher{},
		&FakeAuditLogger{},
		config.Config{TotalParkingSpots: 50, FixedParkingRate: 10},
	)
	if rec != nil {
		svc.SetPlateRecognizer(rec)
	}
	return handler.NewServeMux(handler.NewHandler(svc)), spotsRepo
}

func TestHandleExitByPhoto_OpensBarrierForPaidCar(t *testing.T) {
	plate := "ABC1D23"
	paidAt := time.Now().UTC()
	mux, spots := setupExitPhotoMux(
		&fakePlateRecognizer{plate: "ABC1D23"},
		&model.Session{
			ID:           "s1",
			LicensePlate: &plate,
			Status:       model.StatusPaid,
			PlateStatus:  model.PlateRead,
			PaidAt:       &paidAt,
		},
	)

	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, newPhotoExitRequest(t, "photo", []byte("jpeg-bytes")))

	if rr.Code != http.StatusOK {
		t.Fatalf("got status %d, want 200: %s", rr.Code, rr.Body.String())
	}
	if spots.spots != 50 {
		t.Fatalf("got available spots %d, want 50", spots.spots)
	}
}

func TestHandleExitByPhoto_Returns422WhenUnreadable(t *testing.T) {
	mux, _ := setupExitPhotoMux(&fakePlateRecognizer{err: repository.ErrOCRUnreadable})

	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, newPhotoExitRequest(t, "photo", []byte("blurry")))

	if rr.Code != http.StatusUnprocessableEntity {
		t.Fatalf("got status %d, want 422: %s", rr.Code, rr.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(rr.Body.Bytes(), &body); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if body["code"] != "plate_unreadable" {
		t.Fatalf("got code %q, want plate_unreadable", body["code"])
	}
}

func TestHandleExitByPhoto_Returns409WhenPaymentPending(t *testing.T) {
	plate := "ABC1D23"
	mux, _ := setupExitPhotoMux(
		&fakePlateRecognizer{plate: "ABC1D23"},
		&model.Session{
			ID:           "s2",
			LicensePlate: &plate,
			Status:       model.StatusParked,
			PlateStatus:  model.PlateRead,
		},
	)

	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, newPhotoExitRequest(t, "photo", []byte("jpeg-bytes")))

	if rr.Code != http.StatusConflict {
		t.Fatalf("got status %d, want 409: %s", rr.Code, rr.Body.String())
	}
	var body map[string]string
	_ = json.Unmarshal(rr.Body.Bytes(), &body)
	if body["code"] != "payment_pending" {
		t.Fatalf("got code %q, want payment_pending", body["code"])
	}
}

func TestHandleExitByPhoto_Returns400WhenPhotoMissing(t *testing.T) {
	mux, _ := setupExitPhotoMux(&fakePlateRecognizer{err: errors.New("should not be called")})

	rr := httptest.NewRecorder()
	mux.ServeHTTP(rr, newPhotoExitRequest(t, "", nil))

	if rr.Code != http.StatusBadRequest {
		t.Fatalf("got status %d, want 400: %s", rr.Code, rr.Body.String())
	}
	var body map[string]string
	_ = json.Unmarshal(rr.Body.Bytes(), &body)
	if body["code"] != "photo_required" {
		t.Fatalf("got code %q, want photo_required", body["code"])
	}
}
