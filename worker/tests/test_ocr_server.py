"""Unit tests for the internal exit-gate OCR HTTP server."""

from __future__ import annotations

import http.client
import json

from ocr.clean import PlateResult
from ocr.processor import OcrResult
from ocr_server import start_ocr_server


def _post_ocr(port: int, body: bytes) -> tuple[int, dict]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request("POST", "/ocr", body=body, headers={"Content-Type": "application/octet-stream"})
        resp = conn.getresponse()
        return resp.status, json.loads(resp.read().decode("utf-8"))
    finally:
        conn.close()


def test_ocr_endpoint_returns_plate_when_recognized() -> None:
    def fake_ocr(_bytes: bytes) -> OcrResult:
        return OcrResult(ok=True, raw_text="BRA2E19", error=None, mercosul=True)

    def fake_norm(raw: str, *, mercosul: bool = False) -> PlateResult:
        assert raw == "BRA2E19"
        assert mercosul is True
        return PlateResult(ok=True, plate="BRA2E19", reason=None)

    server = start_ocr_server(0, host="127.0.0.1", ocr=fake_ocr, normalizer=fake_norm)
    try:
        port = server.server_address[1]
        status, data = _post_ocr(port, b"fake-jpeg-bytes")
        assert status == 200
        assert data == {"plate": "BRA2E19"}
    finally:
        server.shutdown()
        server.server_close()


def test_ocr_endpoint_returns_null_plate_when_unreadable() -> None:
    def fake_ocr(_bytes: bytes) -> OcrResult:
        return OcrResult(ok=True, raw_text="???", error=None, mercosul=False)

    def fake_norm(_raw: str, *, mercosul: bool = False) -> PlateResult:
        return PlateResult(ok=False, plate=None, reason="no valid plate pattern")

    server = start_ocr_server(0, host="127.0.0.1", ocr=fake_ocr, normalizer=fake_norm)
    try:
        port = server.server_address[1]
        status, data = _post_ocr(port, b"blurry-bytes")
        assert status == 200
        assert data["plate"] is None
        assert data["reason"] == "no valid plate pattern"
    finally:
        server.shutdown()
        server.server_close()


def test_ocr_endpoint_rejects_empty_body() -> None:
    server = start_ocr_server(0, host="127.0.0.1")
    try:
        port = server.server_address[1]
        status, data = _post_ocr(port, b"")
        assert status == 400
        assert "error" in data
    finally:
        server.shutdown()
        server.server_close()


def test_health_endpoint_returns_up() -> None:
    server = start_ocr_server(0, host="127.0.0.1")
    try:
        port = server.server_address[1]
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("GET", "/health")
            resp = conn.getresponse()
            assert resp.status == 200
            assert json.loads(resp.read().decode("utf-8")) == {"status": "UP"}
        finally:
            conn.close()
    finally:
        server.shutdown()
        server.server_close()


def test_ocr_endpoint_returns_500_on_unexpected_exception() -> None:
    def boom(_bytes: bytes) -> OcrResult:
        raise RuntimeError("tesseract crashed")

    server = start_ocr_server(0, host="127.0.0.1", ocr=boom)
    try:
        port = server.server_address[1]
        status, data = _post_ocr(port, b"img")
        assert status == 500
        assert data["error"] == "ocr processing failed"
    finally:
        server.shutdown()
        server.server_close()
