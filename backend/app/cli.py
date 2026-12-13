"""Server-side administration of the system owner and admin accounts.

Admins can never grant, take away, lock or reset another admin. Above them sits a single
system owner (Chủ sở hữu hệ thống) who manages admins from its own web console; the owner
account itself is created and recovered only here, by whoever runs the server:

    docker compose exec backend python -m app.cli create-owner --username owner --email owner@school.edu.vn --full-name "Chủ sở hữu hệ thống"
    docker compose exec backend python -m app.cli list-admins
    docker compose exec backend python -m app.cli create-admin --username ops2 --email ops2@school.edu.vn --full-name "Phòng Đào tạo"
    docker compose exec backend python -m app.cli revoke-admin teacher
    docker compose exec backend python -m app.cli reset-password admin

Passwords are read from the ADMIN_PASSWORD environment variable or typed at a hidden
prompt; they never appear in the command line or shell history.
Every change is written to the audit log with the action prefix CLI_.
"""
import argparse
import getpass
import os
import sys

from app.core.security import get_password_hash
from app.crud.crud_user import revoke_all_user_tokens
from app.database import SessionLocal
from app.models.user import RoleEnum, User, UserStatusEnum
from app.services.audit_service import write_audit_log

MIN_PASSWORD_LENGTH = 12


def _read_password() -> str:
    password = os.getenv("ADMIN_PASSWORD")
    if password is None:
        password = getpass.getpass("Mật khẩu mới: ")
        if getpass.getpass("Nhập lại mật khẩu: ") != password:
            sys.exit("Hai lần nhập mật khẩu không khớp.")
    if len(password) < MIN_PASSWORD_LENGTH:
        sys.exit(f"Mật khẩu phải có ít nhất {MIN_PASSWORD_LENGTH} ký tự.")
    return password


def _active_admin_count(db) -> int:
    return db.query(User).filter(User.role == RoleEnum.ADMIN, User.status == UserStatusEnum.ACTIVE).count()


def _find(db, username: str) -> User:
    user = db.query(User).filter(User.username == username).first()
    if user is None:
        sys.exit(f"Không tìm thấy tài khoản '{username}'.")
    return user


def list_admins(db, _args) -> None:
    admins = db.query(User).filter(User.role.in_([RoleEnum.OWNER, RoleEnum.ADMIN])).order_by(User.role.desc(), User.id).all()
    for user in admins:
        print(f"{user.id:>5}  {user.role.value:<6} {user.username:<20} {user.status.value:<8} {user.email}  {user.full_name}")
    print(f"{_active_admin_count(db)} quản trị viên đang hoạt động.")


def create_admin(db, args) -> None:
    if db.query(User.id).filter((User.username == args.username) | (User.email == args.email)).first():
        sys.exit("Tên đăng nhập hoặc email đã tồn tại.")
    # A dedicated account, not a promoted lecturer or student: separate duties, separate audit trail.
    user = User(
        username=args.username, email=args.email, full_name=args.full_name,
        password_hash=get_password_hash(_read_password()),
        role=RoleEnum.ADMIN, status=UserStatusEnum.ACTIVE,
    )
    db.add(user)
    db.flush()
    write_audit_log(db, action="CLI_ADMIN_CREATED", entity_type="USER", entity_id=user.id,
                    details={"username": user.username, "email": user.email})
    db.commit()
    print(f"Đã tạo quản trị viên '{user.username}' (id {user.id}).")


def create_owner(db, args) -> None:
    existing = db.query(User).filter(User.role == RoleEnum.OWNER).first()
    if existing is not None:
        sys.exit(f"Hệ thống đã có Chủ sở hữu ('{existing.username}'). Chỉ được có một; dùng reset-password để khôi phục.")
    if db.query(User.id).filter((User.username == args.username) | (User.email == args.email)).first():
        sys.exit("Tên đăng nhập hoặc email đã tồn tại.")
    owner = User(
        username=args.username, email=args.email, full_name=args.full_name,
        password_hash=get_password_hash(_read_password()),
        role=RoleEnum.OWNER, status=UserStatusEnum.ACTIVE,
    )
    db.add(owner)
    db.flush()
    write_audit_log(db, action="CLI_OWNER_CREATED", entity_type="USER", entity_id=owner.id,
                    details={"username": owner.username, "email": owner.email})
    db.commit()
    print(f"Đã tạo Chủ sở hữu hệ thống '{owner.username}' (id {owner.id}).")


def revoke_admin(db, args) -> None:
    user = _find(db, args.username)
    if user.role != RoleEnum.ADMIN:
        sys.exit(f"'{user.username}' không phải quản trị viên.")
    if user.status == UserStatusEnum.ACTIVE and _active_admin_count(db) <= 1:
        sys.exit("Không thể thu hồi quản trị viên cuối cùng: hãy tạo quản trị viên khác trước.")
    # Give back the role the account's profile was made for; a pure admin account is locked.
    if user.lecturer_profile is not None:
        user.role = RoleEnum.LECTURER
    elif user.student_profile is not None:
        user.role = RoleEnum.STUDENT
    else:
        user.status = UserStatusEnum.LOCKED
    revoke_all_user_tokens(db, user.id, commit=False)
    write_audit_log(db, action="CLI_ADMIN_REVOKED", entity_type="USER", entity_id=user.id,
                    details={"username": user.username, "role": user.role.value, "status": user.status.value})
    db.commit()
    outcome = f"vai trò trở lại {user.role.value}" if user.role != RoleEnum.ADMIN else "tài khoản đã bị khóa"
    print(f"Đã thu hồi quyền quản trị của '{user.username}': {outcome}. Mọi phiên đăng nhập đã bị đăng xuất.")


def reset_password(db, args) -> None:
    user = _find(db, args.username)
    user.password_hash = get_password_hash(_read_password())
    if user.role in (RoleEnum.ADMIN, RoleEnum.OWNER) and args.unlock:
        user.status = UserStatusEnum.ACTIVE
    revoke_all_user_tokens(db, user.id, commit=False)
    write_audit_log(db, action="CLI_PASSWORD_RESET", entity_type="USER", entity_id=user.id,
                    details={"username": user.username, "unlocked": bool(args.unlock)})
    db.commit()
    print(f"Đã đặt lại mật khẩu cho '{user.username}'. Mọi phiên đăng nhập đã bị đăng xuất.")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m app.cli", description="Quản lý tài khoản Quản trị viên trên máy chủ.")
    commands = parser.add_subparsers(dest="command", required=True)
    owner = commands.add_parser("create-owner", help="Tạo Chủ sở hữu hệ thống (chỉ một tài khoản)")
    owner.add_argument("--username", required=True)
    owner.add_argument("--email", required=True)
    owner.add_argument("--full-name", required=True)
    owner.set_defaults(run=create_owner)
    commands.add_parser("list-admins", help="Liệt kê quản trị viên").set_defaults(run=list_admins)
    create = commands.add_parser("create-admin", help="Tạo một tài khoản quản trị viên riêng")
    create.add_argument("--username", required=True)
    create.add_argument("--email", required=True)
    create.add_argument("--full-name", required=True)
    create.set_defaults(run=create_admin)
    revoke = commands.add_parser("revoke-admin", help="Thu hồi quyền quản trị của một tài khoản")
    revoke.add_argument("username")
    revoke.set_defaults(run=revoke_admin)
    reset = commands.add_parser("reset-password", help="Đặt lại mật khẩu (dùng khi quản trị viên quên mật khẩu)")
    reset.add_argument("username")
    reset.add_argument("--unlock", action="store_true", help="Mở khóa luôn tài khoản quản trị viên / chủ sở hữu")
    reset.set_defaults(run=reset_password)
    return parser


def main(argv: list[str] | None = None) -> None:
    args = build_parser().parse_args(argv)
    db = SessionLocal()
    try:
        args.run(db, args)
    finally:
        db.close()


if __name__ == "__main__":
    main()
