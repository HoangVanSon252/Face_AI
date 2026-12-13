import hmac
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware

from app.api.endpoints.face import router as face_router
from app.core.config import settings
from app.core.metrics import MetricsMiddleware, metrics_endpoint
from app.engine.liveness import models_configured

@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Pre-warm InsightFace models so the first API request is served immediately."""
    from app.engine.recognizer import get_face_app
    get_face_app()
    yield


def require_internal_key(x_internal_api_key: str | None = Header(default=None)) -> None:
    """Only the backend (which holds the shared key) may call the inference API."""
    expected = settings.INTERNAL_API_KEY
    if expected and not hmac.compare_digest(x_internal_api_key or "", expected):
        raise HTTPException(status_code=401, detail="Invalid internal API key")


app = FastAPI(
    title=settings.PROJECT_NAME,
    version="1.0.0",
    lifespan=lifespan,
)

# AI service chỉ nhận request nội bộ từ Backend khi deploy production.
# Local cho phép frontend/backend để tiện kiểm tra.
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost", "http://localhost:5173"],
    allow_credentials=False,
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type", "Authorization"],
)

app.include_router(face_router, prefix=settings.API_V1_STR, dependencies=[Depends(require_internal_key)])

# Prometheus metrics at /metrics (inference latency per endpoint); internal only.
app.add_middleware(MetricsMiddleware)
app.add_route("/metrics", metrics_endpoint, include_in_schema=False)


@app.get("/health", tags=["health"])
def health():
    liveness_configured = models_configured()
    body = {
        "status": "ok",
        "service": "ai-service",
        "liveness_configured": liveness_configured,
    }
    # Fail closed: outside local development a missing anti-spoofing model
    # must keep the service unhealthy instead of silently accepting photos.
    if not liveness_configured and not settings.liveness_fallback_allowed:
        body["status"] = "liveness_model_missing"
        return JSONResponse(status_code=503, content=body)
    return body
