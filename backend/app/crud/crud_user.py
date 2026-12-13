from sqlalchemy.orm import Session
from app.models.user import User, UserStatusEnum
from app.models.token import RefreshToken
from app.schemas.user import UserCreate
from app.core.security import get_password_hash
from datetime import datetime, timedelta
import hashlib
from app.core.exceptions import APIException
from app.services import token_store
from sqlalchemy.exc import IntegrityError

def get_user(db: Session, user_id: int) -> User | None:
    return db.query(User).filter(User.id == user_id).first()

def get_user_by_email(db: Session, email: str) -> User | None:
    return db.query(User).filter(User.email == email).first()

def get_user_by_username(db: Session, username: str) -> User | None:
    return db.query(User).filter(User.username == username).first()


def get_user_for_login(db: Session, login: str) -> User | None:
    """The sign-in box accepts a username, an email or a student/lecturer code, in any case.

    Compared in lower case on purpose: TiDB's default collation is case-sensitive,
    unlike MySQL's, and people type 'SV001' for an account created as 'sv001'.
    Username wins over email, email over codes, so one input never matches two accounts.
    """
    from sqlalchemy import func
    from app.models.user import Lecturer, Student

    key = (login or "").strip().lower()
    if not key:
        return None
    user = db.query(User).filter(func.lower(User.username) == key).first()
    if user is None and "@" in key:
        user = db.query(User).filter(func.lower(User.email) == key).first()
    if user is None:
        user = db.query(User).join(Student, Student.user_id == User.id).filter(func.lower(Student.student_code) == key).first()
    if user is None:
        user = db.query(User).join(Lecturer, Lecturer.user_id == User.id).filter(func.lower(Lecturer.lecturer_code) == key).first()
    return user

def create_user(db: Session, user: UserCreate) -> User:
    hashed_password = get_password_hash(user.password)
    db_user = User(
        username=user.username,
        email=user.email,
        password_hash=hashed_password,
        full_name=user.full_name,
        role=user.role,
        status=UserStatusEnum.ACTIVE
    )
    try:
        db.add(db_user)
        db.commit()
        db.refresh(db_user)
        return db_user
    except IntegrityError as e:
        db.rollback()
        raise APIException(
            status_code=400, 
            code="USER_ALREADY_EXISTS", 
            message="Email hoặc Username đã tồn tại trong hệ thống."
        )
    except Exception as e:
        db.rollback()
        raise APIException(
            status_code=500, 
            code="DATABASE_ERROR", 
            message="Lỗi khi tạo người dùng."
        )

def create_refresh_token_db(
    db: Session,
    user_id: int,
    token: str,
    expires_days: int,
    *,
    commit: bool = True,
) -> RefreshToken:
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    expires_at = datetime.utcnow() + timedelta(days=expires_days)
    db_token = RefreshToken(
        user_id=user_id,
        token_hash=token_hash,
        expires_at=expires_at
    )
    db.add(db_token)
    db.flush()
    if commit:
        db.commit()
        db.refresh(db_token)
    return db_token

def get_refresh_token_db(db: Session, token: str) -> RefreshToken | None:
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    return db.query(RefreshToken).filter(RefreshToken.token_hash == token_hash).first()

def revoke_refresh_token(
    db: Session,
    token_obj: RefreshToken,
    *,
    commit: bool = True,
) -> None:
    """Thu hồi 1 refresh token cụ thể (Token Rotation)."""
    token_obj.revoked_at = datetime.utcnow()
    if commit:
        db.commit()

def revoke_all_user_tokens(
    db: Session,
    user_id: int,
    *,
    commit: bool = True,
) -> None:
    """Thu hồi toàn bộ refresh token và access token đang hiệu lực của user
    (khi phát hiện token reuse / compromise, khóa tài khoản, đặt lại mật khẩu)."""
    token_store.revoke_all_access_tokens(user_id)
    db.query(RefreshToken).filter(
        RefreshToken.user_id == user_id,
        RefreshToken.revoked_at.is_(None),
    ).update({"revoked_at": datetime.utcnow()})
    if commit:
        db.commit()
