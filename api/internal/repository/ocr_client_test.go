package repository

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"api/internal/config"
)

func TestHTTPPlateRecognizer_RecognizesPlate(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/ocr" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"plate":"ABC1D23"}`))
	}))
	defer server.Close()

	rec := NewHTTPPlateRecognizer(config.Config{OCRServiceURL: server.URL})
	plate, err := rec.RecognizePlate(context.Background(), bytes.NewReader([]byte("img")))
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if plate != "ABC1D23" {
		t.Fatalf("got plate %q, want %q", plate, "ABC1D23")
	}
}

func TestHTTPPlateRecognizer_ReturnsUnreadableWhenNull(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"plate":null,"reason":"no plate"}`))
	}))
	defer server.Close()

	rec := NewHTTPPlateRecognizer(config.Config{OCRServiceURL: server.URL})
	_, err := rec.RecognizePlate(context.Background(), bytes.NewReader([]byte("img")))
	if !errors.Is(err, ErrOCRUnreadable) {
		t.Fatalf("got err %v, want ErrOCRUnreadable", err)
	}
}

func TestHTTPPlateRecognizer_ReturnsUnreadableWhenUnconfigured(t *testing.T) {
	rec := NewHTTPPlateRecognizer(config.Config{})
	_, err := rec.RecognizePlate(context.Background(), bytes.NewReader([]byte("img")))
	if !errors.Is(err, ErrOCRUnreadable) {
		t.Fatalf("got err %v, want ErrOCRUnreadable", err)
	}
}
