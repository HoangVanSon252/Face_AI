"""System owner console: the one account above the admins.

The owner creates, locks, unlocks and resets admin accounts, and reads the audit trail.
It has no access to students, lectures or face data (every other endpoint requires
another role), so separating duties keeps biometric data out of its reach.
The owner account itself exists exactly once (enforced by the database) and is
created or recovered only on the server: `python -m app.cli create-owner`.
"""
import time
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, status
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, ConfigDict, EmailStr, Field
from sqlalchemy import func, or_, text
from sqlalchemy.orm import Session

from app.api.dependencies import get_db, require_role
from app.core.security import get_password_hash
from app.crud.crud_user import revoke_all_user_tokens
from app.models.audit import AuditLog
from app.models.user import RoleEnum, User, UserStatusEnum
from app.schemas.audit import AuditLogResponse
from app.services.audit_service import write_audit_log
from app.services import ai_client, object_storage, system_log, token_store
from app.services.realtime import realtime_service
from app.core.config import settings
from app.schemas.common import UTCDateTime

router = APIRouter()
require_owner = Depends(require_role([RoleEnum.OWNER.value]))

# Audit actions about who may administer the system.
ACCOUNT_ACTIONS = ("SYSTEM_", "CLI_", "ADMIN_USER_", "ADMIN_PASSWORD_")


class AdminAccount(BaseModel):
    id: int
    username: str
    email: EmailStr
    full_name: str
    status: UserStatusEnum
    created_at: UTCDateTime
    last_login_at: UTCDateTime | None = None
    model_config = ConfigDict(from_attributes=True)


class AdminCreate(BaseModel):
    username: str = Field(min_length=3, max_length=50, pattern=r"^[a-zA-Z0-9_.-]+$")
    email: EmailStr
    full_name: str = Field(min_length=1, max_length=150)
    password: str = Field(min_length=12, max_length=128)


class AdminStatusUpdate(BaseModel):
    status: UserStatusEnum


class PasswordReset(BaseModel):
    new_password: str = Field(min_length=12, max_length=128)


def _admin_or_404(db: Session, admin_id: int) -> User:
    user = db.query(User).filter(User.id == admin_id, User.role == RoleEnum.ADMIN).first()
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Không tìm thấy quản trị viên")
    return user


@router.get("/overview")
def overview(db: Session = Depends(get_db), owner: User = require_owner):
    counts = dict(
        db.query(User.role, func.count(User.id)).group_by(User.role).all()
    )
    admin_status = dict(
        db.query(User.status, func.count(User.id)).filter(User.role == RoleEnum.ADMIN).group_by(User.status).all()
    )
    recent = (
        db.query(AuditLog)
        .filter(or_(*[AuditLog.action.like(f"{prefix}%") for prefix in ACCOUNT_ACTIONS]))
        .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
        .limit(12)
        .all()
    )
    return {
        "owner": AdminAccount.model_validate(owner).model_dump(mode="json"),
        "admins": {
            "total": counts.get(RoleEnum.ADMIN, 0),
            "active": admin_status.get(UserStatusEnum.ACTIVE, 0),
            "locked": sum(n for s, n in admin_status.items() if s != UserStatusEnum.ACTIVE),
        },
        "users": {"students": counts.get(RoleEnum.STUDENT, 0), "lecturers": counts.get(RoleEnum.LECTURER, 0)},
        "recent_account_activity": [AuditLogResponse.model_validate(r).model_dump(mode="json") for r in recent],
    }


@router.get("/admins", response_model=list[AdminAccount])
def list_admins(db: Session = Depends(get_db), _: User = require_owner):
    return db.query(User).filter(User.role == RoleEnum.ADMIN).order_by(User.status, User.id).all()


@router.post("/admins", response_model=AdminAccount, status_code=status.HTTP_201_CREATED)
def create_admin(data: AdminCreate, request: Request, db: Session = Depends(get_db), owner: User = require_owner):
    if db.query(User.id).filter(or_(User.username == data.username, User.email == data.email)).first():
        raise HTTPException(status_code=409, detail="Tên đăng nhập hoặc email đã tồn tại")
    admin = User(
        username=data.username, email=data.email, full_name=data.full_name,
        password_hash=get_password_hash(data.password), role=RoleEnum.ADMIN, status=UserStatusEnum.ACTIVE,
    )
    db.add(admin)
    db.flush()
    write_audit_log(db, action="SYSTEM_ADMIN_CREATED", actor_user_id=owner.id, entity_type="USER",
                    entity_id=admin.id, request=request, details={"username": admin.username, "email": admin.email})
    db.commit()
    db.refresh(admin)
    return admin


@router.patch("/admins/{admin_id}/status", response_model=AdminAccount)
def set_admin_status(
    admin_id: int, data: AdminStatusUpdate, request: Request, background_tasks: BackgroundTasks,
    db: Session = Depends(get_db), owner: User = require_owner,
):
    admin = _admin_or_404(db, admin_id)
    if admin.status == data.status:
        return admin
    admin.status = data.status
    locked = data.status != UserStatusEnum.ACTIVE
    if locked:
        revoke_all_user_tokens(db, admin.id, commit=False)
        background_tasks.add_task(realtime_service.kick_user, admin.id, "Quyền quản trị của bạn đã bị Chủ sở hữu hệ thống tạm khóa.")
    write_audit_log(db, action="SYSTEM_ADMIN_LOCKED" if locked else "SYSTEM_ADMIN_UNLOCKED", actor_user_id=owner.id,
                    entity_type="USER", entity_id=admin.id, request=request, details={"username": admin.username})
    db.commit()
    db.refresh(admin)
    return admin


@router.post("/admins/{admin_id}/reset-password", status_code=status.HTTP_204_NO_CONTENT)
def reset_admin_password(
    admin_id: int, data: PasswordReset, request: Request, background_tasks: BackgroundTasks,
    db: Session = Depends(get_db), owner: User = require_owner,
):
    admin = _admin_or_404(db, admin_id)
    admin.password_hash = get_password_hash(data.new_password)
    revoke_all_user_tokens(db, admin.id, commit=False)
    background_tasks.add_task(realtime_service.kick_user, admin.id, "Mật khẩu của bạn vừa được đặt lại. Vui lòng đăng nhập lại.")
    write_audit_log(db, action="SYSTEM_ADMIN_PASSWORD_RESET", actor_user_id=owner.id, entity_type="USER",
                    entity_id=admin.id, request=request, details={"username": admin.username})
    db.commit()


# ── Technical log & health ─────────────────────────────────────────────

@router.get("/logs")
def list_logs(
    outcome: Literal["success", "client_error", "server_error"] | None = None,
    q: str | None = Query(default=None, max_length=100),
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] | None = None,
    errors_only: bool = False,
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=100, ge=1, le=500),
    _: User = require_owner,
):
    """Newest first. ``errors_only`` reads the long-lived list of server errors (with tracebacks)."""
    items, total = system_log.search(outcome=outcome, query=q, method=method, errors_only=errors_only, offset=offset, limit=limit)
    return {"items": items, "total": total, "offset": offset, "limit": limit}


@router.get("/logs/summary")
def logs_summary(hours: int = Query(default=24, ge=1, le=168), _: User = require_owner):
    return system_log.summary(hours)


def _probe(name: str, check) -> dict:
    started = time.perf_counter()
    try:
        detail = check()
        return {"name": name, "ok": True, "ms": round((time.perf_counter() - started) * 1000, 1), "detail": detail or ""}
    except Exception as exc:  # a failing dependency is the information we want
        return {"name": name, "ok": False, "ms": round((time.perf_counter() - started) * 1000, 1), "detail": f"{type(exc).__name__}: {exc}"[:300]}


@router.get("/health")
async def system_health(db: Session = Depends(get_db), _: User = require_owner):
    """Live check of every dependency the attendance flow needs, plus the background jobs' last run."""
    def database():
        db.execute(text("SELECT 1"))
        return "MySQL"

    def redis():
        token_store._client().ping()
        return "Redis"

    def ai():
        response = ai_client.get_client().get("/health", timeout=3)
        response.raise_for_status()
        return "Nhận diện khuôn mặt & chống giả mạo"

    def storage():
        object_storage._client().head_bucket(Bucket=settings.OBJECT_STORAGE_BUCKET)
        return f"Bucket {settings.OBJECT_STORAGE_BUCKET}"

    checks = [("Cơ sở dữ liệu", database), ("Redis (phiên, realtime)", redis), ("Dịch vụ AI", ai), ("Lưu trữ ảnh minh chứng", storage)]
    services = [await run_in_threadpool(_probe, name, check) for name, check in checks]
    jobs = system_log.read_jobs(["auto_close_sessions", "data_retention"])
    return {"checked_at": system_log.now_iso(), "services": services, "jobs": jobs}
