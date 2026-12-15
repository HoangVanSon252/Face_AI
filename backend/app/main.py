import asyncio
from contextlib import asynccontextmanager, suppress

from app.database import Base, engine
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy import text
from slowapi.errors import RateLimitExceeded
from app.core.config import settings
from app.core.metrics import MetricsMiddleware, metrics_endpoint
from app.core.middleware import setup_middlewares
from app.core.limiter import limiter
from app.api.v1.api import api_router
from app.core.exceptions import setup_exception_handler
from app.core.request_log import RequestLogMiddleware
from app.core.logging import setup_logging
from app.services.realtime import realtime_service
from app.services.ai_client import close_client
from app.services.object_storage import ensure_bucket
from app.services import session_scheduler

setup_logging()


@asynccontextmanager
async def lifespan(_: FastAPI):
    # Ensure the private evidence bucket exists before recognition requests arrive.
    ensure_bucket()
    await realtime_service.start()
    # Timetable sessions open 15 min before class and close after their grace period
    # without anyone pressing a button (see services/session_scheduler.py).
    scheduler = (
        asyncio.create_task(session_scheduler.run_forever(settings.SESSION_SCHEDULER_INTERVAL_SECONDS))
        if settings.SESSION_SCHEDULER_ENABLED else None
    )
    try:
        yield
    finally:
        if scheduler is not None:
            scheduler.cancel()
            with suppress(asyncio.CancelledError):
                await scheduler
        await realtime_service.stop()
        close_client()
        engine.dispose()

app = FastAPI(
    title=settings.PROJECT_NAME,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    lifespan=lifespan,
)

# Gắn Rate Limiter vào app
app.state.limiter = limiter
def _rate_limited(request, exc):
    """slowapi's 429 in the app's usual JSON shape, in plain Vietnamese."""
    response = JSONResponse(
        status_code=429,
        content={"success": False, "code": "RATE_LIMITED", "message": "Bạn thao tác quá nhanh. Vui lòng chờ một chút rồi thử lại.", "data": None, "error": None},
    )
    return request.app.state.limiter._inject_headers(response, request.state.view_rate_limit)


app.add_exception_handler(RateLimitExceeded, _rate_limited)

# Kích hoạt toàn bộ middlewares
setup_middlewares(app)

# Kích hoạt Global Exception Handler
setup_exception_handler(app)

# Tích hợp toàn bộ router (gom từ thư mục endpoints)
app.include_router(api_router, prefix=settings.API_V1_STR)

# Prometheus metrics at /metrics (latency histograms per route template).
# Nginx only proxies /api and /health, so this stays internal to the Docker network.
app.add_middleware(MetricsMiddleware)
# Outermost: sees the final status of every request, including crashes.
app.add_middleware(RequestLogMiddleware)
app.add_route("/metrics", metrics_endpoint, include_in_schema=False)

@app.get("/")
def root():
    return {"message": "Welcome to Face Attendance API"}

@app.get("/openapi.json", include_in_schema=False)
def openapi_alias():
    return app.openapi()

@app.get("/health", tags=["health"])
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/ready", tags=["health"])
def ready() -> dict[str, str]:
    try:
        with engine.connect() as connection:
            connection.execute(text("SELECT 1"))
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Database is not ready") from exc
    try:
        from redis import Redis
        Redis.from_url(settings.REDIS_URL, socket_connect_timeout=1, socket_timeout=1).ping()
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Redis is not ready") from exc
    return {"status": "ready"}
