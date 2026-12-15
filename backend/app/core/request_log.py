"""Records every API call (success or failure) into the owner's system log.

Pure ASGI middleware: it sees the final status, the duration and, for crashes, the
exception itself. Error messages for 4xx come from the exception handlers, which put
them in ``request.state.log_message`` (backed by ``scope["state"]``).
"""
import time
import uuid

from jose import JWTError, jwt
from starlette.concurrency import run_in_threadpool

from app.core.config import settings
from app.core.metrics import _route_template
from app.services import system_log

# Probes, metrics and the owner console's own polling (GET /system/*) would only add noise;
# the owner's changes (POST/PATCH /system/*) are still logged.
_SKIPPED_PREFIXES = ("/health", "/ready", "/metrics")
_SKIPPED_GET_PREFIX = f"{settings.API_V1_STR}/system/"


def _user_id(scope) -> int | None:
    for name, value in scope.get("headers") or []:
        if name == b"authorization":
            scheme, _, token = value.decode("latin-1").partition(" ")
            if scheme.lower() == "bearer" and token:
                try:
                    sub = jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM]).get("sub")
                    return int(sub) if sub else None
                except (JWTError, ValueError):
                    return None
    return None


def _client_ip(scope) -> str | None:
    for name, value in scope.get("headers") or []:
        if name == b"x-forwarded-for":
            return value.decode("latin-1").split(",")[0].strip()
    client = scope.get("client")
    return client[0] if client else None


class RequestLogMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        method = scope.get("method")
        if (scope["type"] != "http" or method == "OPTIONS" or path.startswith(_SKIPPED_PREFIXES)
                or (method == "GET" and path.startswith(_SKIPPED_GET_PREFIX))):
            await self.app(scope, receive, send)
            return
        status = {"code": 500}

        async def send_wrapper(message):
            if message["type"] == "http.response.start":
                status["code"] = message["status"]
            await send(message)

        started = time.perf_counter()
        crash: BaseException | None = None
        try:
            await self.app(scope, receive, send_wrapper)
        except Exception as exc:  # re-raised: the server error handler still answers
            crash = exc
            status["code"] = 500
            raise
        finally:
            code = status["code"]
            state = scope.get("state") or {}
            entry = {
                "id": uuid.uuid4().hex[:16],  # stable key for the viewer
                "ts": system_log.now_iso(),
                "method": scope.get("method", ""),
                "path": path,
                "route": _route_template(scope),
                "status": code,
                "outcome": system_log.outcome_of(code),
                "ms": round((time.perf_counter() - started) * 1000, 1),
                "user_id": _user_id(scope),
                "ip": _client_ip(scope),
            }
            if crash is not None:
                entry["error_type"] = type(crash).__name__
                entry["message"] = str(crash) or type(crash).__name__
                entry["traceback"] = system_log.format_exception(crash)
            elif code >= 400 or state.get("log_message"):
                # Successful calls may also explain their outcome (e.g. face recognition).
                entry["message"] = state.get("log_message")
            await run_in_threadpool(system_log.record_request, entry)
