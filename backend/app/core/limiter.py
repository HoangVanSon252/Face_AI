from fastapi import Request
from jose import JWTError, jwt
from slowapi import Limiter
from slowapi.util import get_remote_address

from app.core.config import settings


def user_key(request: Request) -> str:
    """Per-user bucket, so users behind one NAT/proxy do not share a limit.

    Keyed by the verified JWT subject: refreshing the access token keeps the same
    bucket. Missing or invalid tokens fall back to the client IP (they are rejected
    by authentication anyway).
    """
    authorization = request.headers.get("authorization", "")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() == "bearer" and token:
        try:
            payload = jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM])
            subject = payload.get("sub")
            if subject:
                return f"user:{subject}"
        except JWTError:
            pass
    return get_remote_address(request)


def session_key(request: Request) -> str:
    """Per attendance session: caps a misbehaving kiosk without affecting other classes."""
    return f"session:{request.path_params.get('session_id')}"


# Redis keeps rate limits consistent across application instances and restarts.
# The client IP comes from uvicorn --proxy-headers (X-Forwarded-For set by Nginx).
limiter = Limiter(
    key_func=get_remote_address,
    storage_uri=settings.REDIS_URL,
)
