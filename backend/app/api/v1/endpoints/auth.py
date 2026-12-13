"""
Auth Router – Tích hợp đầy đủ:
- HttpOnly Cookie cho Refresh Token
- CSRF Double Submit Cookie
- Rate Limiting trên các endpoint nhạy cảm
- Token Rotation: mỗi lần refresh → refresh token cũ bị thu hồi, cấp mới
"""
from datetime import timedelta, datetime
from typing import Any
import secrets

from fastapi import APIRouter, Cookie, Depends, HTTPException, Request, Response, status
from fastapi.security import OAuth2PasswordRequestForm
from jose import JWTError, jwt
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from app.api import dependencies
from app.core import security
from app.core.config import settings
from app.core.csrf import set_auth_cookies, clear_auth_cookies, verify_csrf_token
from app.core.limiter import limiter, user_key
from app.crud import crud_user
from app.schemas.token import Token
from app.models.user import UserStatusEnum
from app.schemas.user import UserResponse
from app.services import token_store
from app.services.audit_service import write_audit_log
router = APIRouter()


# ─────────────────────────────────────────────
# POST /login/access-token
# Rate limit: RATE_LIMIT_LOGIN/IP + khóa tài khoản sau LOGIN_MAX_FAILURES lần sai
# ─────────────────────────────────────────────
@router.post("/login", response_model=Token)
@limiter.limit(settings.RATE_LIMIT_LOGIN)
def login_access_token(
    request: Request,
    response: Response,
    db: Session = Depends(dependencies.get_db),
    form_data: OAuth2PasswordRequestForm = Depends(),
) -> Any:
    """
    Đăng nhập – trả về Access Token trong body JSON.
    Refresh Token được set vào HttpOnly Cookie.
    CSRF Token được set vào readable Cookie.
    """
    # Username, email or student/lecturer code, any case.
    user = crud_user.get_user_for_login(db, form_data.username)
    # Lockout counts per account, so switching between its username, email and code
    # (or their case) does not reset the failure counter.
    lock_key = user.username.lower() if user else form_data.username.strip().lower()
    # Account locked after repeated failures (checked before the costly bcrypt).
    if token_store.login_locked(lock_key):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Too many failed sign-in attempts. Try again in {settings.LOGIN_LOCKOUT_MINUTES} minutes.",
        )
    password_hash = user.password_hash if user else ""
    # bcrypt takes ~0.3s of CPU: do not hold a pooled DB connection meanwhile.
    db.rollback()
    if not user or not security.verify_password(form_data.password, password_hash):
        token_store.record_login_failure(lock_key)
        write_audit_log(
            db,
            action="Failed_Login_Attempt",
            actor_user_id=user.id if user else None,
            entity_type="User",
            entity_id=user.id if user else None,
            request=request,
            details={
                "endpoint": "/api/v1/auth/login",
                "username": form_data.username,
            },
            commit=True
        )

        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect username or password",
        )
    if user.status != UserStatusEnum.ACTIVE:
        write_audit_log(
            db,
            action="LOGIN_BLOCKED_INACTIVE_USER",
            actor_user_id=user.id,
            entity_type="USER",
            entity_id=user.id,
            request=request,
            details={
                "endpoint": "/api/v1/auth/login",
                "username": user.username,
                "status": user.status.value,
            },
            commit=True,
        )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Inactive user",
        )

    token_store.clear_login_failures(lock_key)
    # Stored in UTC like every other timestamp; committed with the refresh token below.
    user.last_login_at = datetime.utcnow()

    # Tạo Access Token
    access_token_expires = timedelta(
        minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    access_token = security.create_access_token(
        user.id, expires_delta=access_token_expires
    )

    # Tạo Refresh Token và lưu vào DB (hash)
    raw_refresh_token = secrets.token_urlsafe(32)
    crud_user.create_refresh_token_db(
        db,
        user_id=user.id,
        token=raw_refresh_token,
        expires_days=settings.REFRESH_TOKEN_EXPIRE_DAYS,
        commit=False,
    )

    write_audit_log(
        db,
        action="User_Login",
        actor_user_id=user.id,
        entity_type="User",
        entity_id=user.id,
        request=request,
        details={
            "endpoint": "/api/v1/auth/login",
            "username": user.username,
        },
        commit=False
    )
    # Set HttpOnly Cookie cho Refresh Token + CSRF Cookie
    set_auth_cookies(response, raw_refresh_token)

    db.commit()  # Commit transaction để lưu refresh token vào DB
    # Chỉ trả access_token trong body – refresh_token KHÔNG trong body nữa
    return {
        "access_token": access_token,
        "token_type": "bearer",
    }


# ─────────────────────────────────────────────
# POST /register
# Rate limit: 3 lần/phút/IP
# ─────────────────────────────────────────────
@router.post("/refresh", response_model=Token)
@limiter.limit(settings.RATE_LIMIT_REFRESH)
def refresh_access_token(
    request: Request,
    response: Response,
    db: Session = Depends(dependencies.get_db),
    refresh_token: str | None = Cookie(
        default=None),          # Đọc từ HttpOnly Cookie
    _csrf: None = Depends(verify_csrf_token),                   # CSRF check
) -> Any:
    """
    Cấp lại Access Token bằng Refresh Token từ HttpOnly Cookie.
    Áp dụng Token Rotation: thu hồi token cũ → cấp token mới.
    Yêu cầu header: X-CSRF-Token (lấy từ cookie csrf_token).
    """
    if not refresh_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token not found in cookies",
        )

    token_obj = crud_user.get_refresh_token_db(db, refresh_token)
    if not token_obj:
        raise HTTPException(status_code=401, detail="Invalid refresh token")
    if token_obj.revoked_at is not None:
        # Token bị dùng lại sau khi đã thu hồi → có thể bị đánh cắp
        # Thu hồi toàn bộ session của user (giả định bị compromise)
        crud_user.revoke_all_user_tokens(
            db,
            user_id=token_obj.user_id,
            commit=False,
        )
        write_audit_log(
            db,
            action="REFRESH_TOKEN_REUSE_DETECTED",
            actor_user_id=token_obj.user_id,
            entity_type="USER",
            entity_id=token_obj.user_id,
            request=request,
            details={"endpoint": "/api/v1/auth/refresh"},
            commit=False,
        )
        db.commit()
        raise HTTPException(
            status_code=401,
            detail="Refresh token reuse detected. All sessions revoked.",
        )
    if token_obj.expires_at < datetime.utcnow():
        raise HTTPException(status_code=401, detail="Refresh token expired")

    # Token Rotation: Thu hồi token cũ
    crud_user.revoke_refresh_token(db, token_obj=token_obj, commit=False)

    # Cấp Access Token mới
    access_token_expires = timedelta(
        minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    new_access_token = security.create_access_token(
        token_obj.user_id, expires_delta=access_token_expires
    )

    # Cấp Refresh Token mới và set lại cookie
    new_raw_refresh = secrets.token_urlsafe(32)
    crud_user.create_refresh_token_db(
        db,
        user_id=token_obj.user_id,
        token=new_raw_refresh,
        expires_days=settings.REFRESH_TOKEN_EXPIRE_DAYS,
        commit=False,
    )
    set_auth_cookies(response, new_raw_refresh)

    write_audit_log(
        db,
        action="TOKEN_REFRESH",
        actor_user_id=token_obj.user_id,
        entity_type="USER",
        entity_id=token_obj.user_id,
        request=request,
        details={"endpoint": "/api/v1/auth/refresh"},
        commit=False,
    )
    db.commit()

    return {
        "access_token": new_access_token,
        "token_type": "bearer",
    }


# ─────────────────────────────────────────────
# POST /logout
# Thu hồi refresh token, xoá cookie
# ─────────────────────────────────────────────
def _revoke_bearer_token(request: Request) -> None:
    """Blacklist the caller's access token so it stops working before it expires."""
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        return
    try:
        payload = jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM])
    except JWTError:
        return
    if payload.get("type") == "access" and payload.get("jti") and payload.get("exp"):
        token_store.revoke_access_token(payload["jti"], int(payload["exp"]))


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(
    request: Request,
    response: Response,
    db: Session = Depends(dependencies.get_db),
    refresh_token: str | None = Cookie(default=None),
    _csrf: None = Depends(verify_csrf_token),
) -> None:
    """Logout – thu hồi refresh token, đưa access token hiện tại vào blacklist và xoá cookie."""
    _revoke_bearer_token(request)
    if refresh_token:
        token_obj = crud_user.get_refresh_token_db(db, refresh_token)
        if token_obj and token_obj.revoked_at is None:
            crud_user.revoke_refresh_token(db, token_obj=token_obj, commit=False)
            write_audit_log(
                db,
                action="LOGOUT",
                actor_user_id=token_obj.user_id,
                entity_type="USER",
                entity_id=token_obj.user_id,
                request=request,
                details={"endpoint": "/api/v1/auth/logout"},
                commit=False,
            )
            db.commit()
    clear_auth_cookies(response)


class PasswordChange(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=12, max_length=128)


@router.post("/change-password", status_code=status.HTTP_204_NO_CONTENT)
@limiter.limit("5/minute", key_func=user_key)
def change_password(
    request: Request,
    response: Response,
    data: PasswordChange,
    db: Session = Depends(dependencies.get_db),
    current_user=Depends(dependencies.get_current_active_user),
    _csrf: None = Depends(verify_csrf_token),
) -> None:
    """Every role changes its own password. All sessions (this one included) are
    signed out afterwards, so a stolen session cannot outlive the change."""
    if not security.verify_password(data.current_password, current_user.password_hash):
        raise HTTPException(status_code=400, detail="Mật khẩu hiện tại không đúng")
    if data.new_password == data.current_password:
        raise HTTPException(status_code=400, detail="Mật khẩu mới phải khác mật khẩu hiện tại")
    username = (current_user.username or "").lower()
    if len(username) >= 3 and username in data.new_password.lower():
        raise HTTPException(status_code=400, detail="Mật khẩu không được chứa tên đăng nhập")
    current_user.password_hash = security.get_password_hash(data.new_password)
    write_audit_log(
        db, action="PASSWORD_CHANGED", actor_user_id=current_user.id, entity_type="USER",
        entity_id=current_user.id, request=request, commit=False,
    )
    crud_user.revoke_all_user_tokens(db, current_user.id, commit=False)
    db.commit()
    clear_auth_cookies(response)


@router.post("/ws-ticket")
@limiter.limit(settings.RATE_LIMIT_WS_TICKET, key_func=user_key)
def create_ws_ticket(request: Request, current_user=Depends(dependencies.get_current_active_user)) -> dict:
    """Single-use, 30-second ticket for opening a WebSocket without putting the JWT in the URL."""
    return {
        "ticket": token_store.issue_ws_ticket(current_user.id),
        "expires_in_seconds": token_store.WS_TICKET_TTL_SECONDS,
    }


@router.get("/me", response_model=UserResponse)
def get_me(request: Request, db: Session = Depends(dependencies.get_db), current_user=Depends(dependencies.get_current_active_user)) -> UserResponse:
    """Return the authenticated user's profile."""
    write_audit_log(
        db,
        action="View_Current_User_Profile",
        actor_user_id=current_user.id,
        entity_type="User",
        entity_id=current_user.id,
        request=request,
        details={
            "endpoint": "/api/v1/auth/me",
        },
        commit=True
    )
    return current_user
