package repository

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"api/internal/config"
)

const (
	ocrRequestTimeout = 15 * time.Second
	maxOCRImageBytes  = 10 << 20 // 10 MiB, matching HTTP upload limit
)

// ErrOCRUnreadable is returned when the OCR service cannot read a valid plate
// from the exit-gate photo (or is unreachable), so the barrier falls back to
// the paper ticket.
var ErrOCRUnreadable = errors.New("could not read license plate from photo")

type HTTPPlateRecognizer struct {
	baseURL string
	client  *http.Client
}

var _ PlateRecognizer = (*HTTPPlateRecognizer)(nil)

func NewHTTPPlateRecognizer(cfg config.Config) *HTTPPlateRecognizer {
	return &HTTPPlateRecognizer{
		baseURL: strings.TrimRight(cfg.OCRServiceURL, "/"),
		client:  &http.Client{Timeout: ocrRequestTimeout},
	}
}

func (r *HTTPPlateRecognizer) RecognizePlate(ctx context.Context, image io.Reader) (string, error) {
	if r.baseURL == "" {
		log.Printf("[WARN] OCR_SERVICE_URL is not configured; falling back to paper ticket")
		return "", ErrOCRUnreadable
	}
	payload, err := io.ReadAll(io.LimitReader(image, maxOCRImageBytes+1))
	if err != nil {
		log.Printf("[WARN] failed reading exit photo for OCR: %v", err)
		return "", ErrOCRUnreadable
	}
	if len(payload) == 0 || len(payload) > maxOCRImageBytes {
		log.Printf("[WARN] invalid exit photo size for OCR: %d bytes", len(payload))
		return "", ErrOCRUnreadable
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.baseURL+"/ocr", bytes.NewReader(payload))
	if err != nil {
		log.Printf("[WARN] failed building OCR request: %v", err)
		return "", ErrOCRUnreadable
	}
	req.Header.Set("Content-Type", "application/octet-stream")

	resp, err := r.client.Do(req)
	if err != nil {
		log.Printf("[WARN] exit-gate OCR service call failed (%s): %v", r.baseURL, err)
		return "", ErrOCRUnreadable
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		log.Printf("[WARN] exit-gate OCR service returned HTTP %d", resp.StatusCode)
		return "", ErrOCRUnreadable
	}

	var result struct {
		Plate *string `json:"plate"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		log.Printf("[WARN] failed decoding exit-gate OCR response: %v", err)
		return "", ErrOCRUnreadable
	}
	if result.Plate == nil || strings.TrimSpace(*result.Plate) == "" {
		return "", ErrOCRUnreadable
	}
	return strings.TrimSpace(*result.Plate), nil
}
