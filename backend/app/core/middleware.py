import logging
import time
from uuid import uuid4

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.middleware.trustedhost import TrustedHostMiddleware

from app.core.config import settings

logger = logging.getLogger("face_attendance")


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Permissions-Policy"] = (
            "camera=(self), microphone=(), geolocation=()"
        )
        response.headers["Content-Security-Policy"] = (
            "default-src 'none'; frame-ancestors 'none'"
        )

        if settings.ENVIRONMENT == "production":
            response.headers["Strict-Transport-Security"] = (
                "max-age=31536000; includeSubDomains"
            )

        return response


class RequestSizeLimitMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        content_length = request.headers.get("content-length")

        try:
            is_too_large = (
                content_length is not None
                and int(content_length) > settings.MAX_REQUEST_BODY_SIZE
            )
        except ValueError:
            is_too_large = True

        if is_too_large:
            return JSONResponse(
                status_code=413,
                content={
                    "success": False,
                    "code": "REQUEST_TOO_LARGE",
                    "message": "Dữ liệu gửi lên quá lớn.",
                    "data": None,
                    "error": None,
                },
            )

        return await call_next(request)


class RequestLoggingMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        request_id = request.headers.get("X-Request-ID") or str(uuid4())
        started = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception:
            logger.exception(
                "request_failed",
                extra={
                    "request_id": request_id,
                    "method": request.method,
                    "path": request.url.path,
                    "latency_ms": round((time.perf_counter() - started) * 1000, 2),
                },
            )
            raise
        response.headers["X-Request-ID"] = request_id
        logger.info(
            "request_completed",
            extra={
                "request_id": request_id,
                "method": request.method,
                "path": request.url.path,
                "status_code": response.status_code,
                "latency_ms": round((time.perf_counter() - started) * 1000, 2),
            },
        )
        return response


class UnhandledErrorMiddleware(BaseHTTPMiddleware):
    """Turn a crash into the usual JSON 500 *inside* CORS.

    FastAPI's Exception handler runs in the outermost ServerErrorMiddleware, so its
    500 carries no CORS headers; a cross-site frontend then sees a network error
    ("cannot reach the server") instead of the error.
    """

    async def dispatch(self, request: Request, call_next):
        try:
            return await call_next(request)
        except Exception:  # noqa: BLE001 - logged, answered as a generic 500
            logger.exception("Unhandled error on %s %s", request.method, request.url.path)
            return JSONResponse(
                status_code=500,
                content={"success": False, "code": "INTERNAL_SERVER_ERROR", "message": "Hệ thống đang gặp sự cố. Vui lòng thử lại sau ít phút.", "data": None, "error": None},
            )


def setup_middlewares(app: FastAPI) -> None:
    # Added first = innermost: its 500 still passes through CORS below.
    app.add_middleware(UnhandledErrorMiddleware)
    app.add_middleware(
        TrustedHostMiddleware,
        allowed_hosts=settings.allowed_hosts_list,
    )
    app.add_middleware(RequestSizeLimitMiddleware)
    app.add_middleware(SecurityHeadersMiddleware)
    app.add_middleware(RequestLoggingMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.allowed_origins_list,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=[
            "Content-Type",
            "Authorization",
            "X-CSRF-Token",
            "X-Request-ID",
            "X-Device-Token",  # room scanner (kiosk) on another origin
        ],
        expose_headers=["X-Request-ID", "X-Total-Count"],
    )
