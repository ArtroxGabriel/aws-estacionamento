"""Lightweight internal HTTP server for on-demand exit-gate plate OCR.

Runs on a daemon thread alongside the RabbitMQ consumer so the Go API can send
an exit-gate camera photo to ``POST /ocr`` without adding Python/Tesseract
dependencies to the Go image or polluting the entry RabbitMQ queue.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Callable
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from ocr.clean import PlateResult
from ocr.clean import normalize as normalize_plate
from ocr.processor import OcrResult, extract_text

logger = logging.getLogger(__name__)

MAX_IMAGE_BYTES = 10 * 1024 * 1024  # 10 MB, matching API upload cap
MAX_CONCURRENT_OCR = 2  # bounds peak memory inside worker container alongside consumer
OCR_ACQUIRE_TIMEOUT_SECONDS = 5.0
REQUEST_SOCKET_TIMEOUT_SECONDS = 10.0

OcrFn = Callable[[bytes], OcrResult]
NormalizerFn = Callable[..., PlateResult]


def recognize_plate(
    image_bytes: bytes,
    ocr: OcrFn = extract_text,
    normalizer: NormalizerFn = normalize_plate,
) -> tuple[str | None, str | None]:
    """Run the OpenCV + Tesseract pipeline and normalize the plate.

    Returns ``(plate, None)`` on success or ``(None, reason)`` when unreadable.
    """

    ocr_result = ocr(image_bytes)
    if not ocr_result.ok or ocr_result.raw_text is None:
        return None, ocr_result.error or "ocr failed"

    plate_result = normalizer(ocr_result.raw_text, mercosul=ocr_result.mercosul)
    if not plate_result.ok or plate_result.plate is None:
        return None, plate_result.reason or "unreadable plate"

    return plate_result.plate, None


def _build_handler(
    ocr: OcrFn,
    normalizer: NormalizerFn,
    semaphore: threading.BoundedSemaphore,
    acquire_timeout: float,
) -> type[BaseHTTPRequestHandler]:
    class OcrRequestHandler(BaseHTTPRequestHandler):
        timeout = REQUEST_SOCKET_TIMEOUT_SECONDS

        def _send_json(self, status: HTTPStatus, payload: dict[str, Any]) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler convention
            if self.path == "/health":
                self._send_json(HTTPStatus.OK, {"status": "UP"})
                return
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})

        def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler convention
            if self.path != "/ocr":
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "not found"})
                return

            try:
                content_length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "invalid Content-Length"})
                return

            if content_length <= 0:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "image body is required"})
                return
            if content_length > MAX_IMAGE_BYTES:
                self._send_json(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "image too large"})
                return

            image_bytes = self.rfile.read(content_length)
            if len(image_bytes) < content_length:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "truncated image body"})
                return

            if not semaphore.acquire(timeout=acquire_timeout):
                self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "ocr worker busy"})
                return

            try:
                plate, reason = recognize_plate(image_bytes, ocr=ocr, normalizer=normalizer)
            except Exception:  # noqa: BLE001 - never drop HTTP connection on unexpected OCR error
                logger.exception("unexpected error while running exit-gate OCR")
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "ocr processing failed"}
                )
                return
            finally:
                semaphore.release()

            payload: dict[str, Any] = {"plate": plate}
            if reason is not None:
                payload["reason"] = reason
            self._send_json(HTTPStatus.OK, payload)

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            logger.debug("ocr_server: " + format, *args)

    return OcrRequestHandler


def start_ocr_server(
    port: int,
    host: str = "0.0.0.0",
    ocr: OcrFn = extract_text,
    normalizer: NormalizerFn = normalize_plate,
    max_concurrent: int = MAX_CONCURRENT_OCR,
    acquire_timeout: float = OCR_ACQUIRE_TIMEOUT_SECONDS,
) -> ThreadingHTTPServer:
    """Start the internal OCR HTTP server in a daemon thread and return it."""

    semaphore = threading.BoundedSemaphore(max_concurrent)
    handler = _build_handler(ocr, normalizer, semaphore, acquire_timeout)
    server = ThreadingHTTPServer((host, port), handler)
    thread = threading.Thread(target=server.serve_forever, name="ocr-http-server", daemon=True)
    thread.start()
    logger.info("OCR HTTP server listening on %s:%d", host, server.server_address[1])
    return server
