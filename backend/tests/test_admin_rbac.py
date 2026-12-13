"""Admin privileges cannot be granted, removed or abused through the web API."""
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException

from app.api.v1.endpoints import users
from app.models.user import RoleEnum, UserStatusEnum
from app.schemas.user import AdminPasswordReset, AdminUserUpdate, UserCreate

ADMIN = SimpleNamespace(id=1, role=RoleEnum.ADMIN, status=UserStatusEnum.ACTIVE)


def _user(uid, role, **extra):
    return SimpleNamespace(id=uid, role=role, status=UserStatusEnum.ACTIVE, email=f"u{uid}@x.vn", full_name="U",
                           student_profile=None, lecturer_profile=None, **extra)


def _call_update(target, data):
    with patch.object(users, "_get_user_or_404", return_value=target), patch.object(users, "write_audit_log"), \
            patch.object(users, "revoke_all_user_tokens"):
        return users.update_user(target.id, data, MagicMock(), MagicMock(), MagicMock(), ADMIN)


@pytest.mark.parametrize("role", [RoleEnum.STUDENT, RoleEnum.LECTURER])
def test_nobody_can_be_promoted_to_admin(role):
    with pytest.raises(HTTPException) as exc:
        _call_update(_user(7, role), AdminUserUpdate(role=RoleEnum.ADMIN))
    assert exc.value.status_code == 403


def test_role_is_fixed_even_between_student_and_lecturer():
    with pytest.raises(HTTPException) as exc:
        _call_update(_user(7, RoleEnum.STUDENT), AdminUserUpdate(role=RoleEnum.LECTURER))
    assert exc.value.status_code == 403


def test_admin_cannot_lock_or_edit_another_admin():
    other = _user(2, RoleEnum.ADMIN)
    for data in (AdminUserUpdate(status=UserStatusEnum.LOCKED), AdminUserUpdate(full_name="X")):
        with pytest.raises(HTTPException) as exc:
            _call_update(other, data)
        assert exc.value.status_code == 403


def test_admin_cannot_reset_password_of_or_delete_another_admin():
    other = _user(2, RoleEnum.ADMIN)
    with patch.object(users, "_get_user_or_404", return_value=other):
        with pytest.raises(HTTPException) as exc:
            users.reset_password(2, AdminPasswordReset(new_password="Another@Admin123"), MagicMock(), MagicMock(), ADMIN)
        assert exc.value.status_code == 403
        with pytest.raises(HTTPException) as exc:
            users.delete_user(2, MagicMock(), MagicMock(), MagicMock(), ADMIN)
        assert exc.value.status_code == 403


def test_admin_accounts_cannot_be_created_from_the_web():
    data = UserCreate(username="evil", email="evil@x.vn", password="Password@12345", full_name="E", role=RoleEnum.ADMIN)
    with pytest.raises(HTTPException) as exc:
        users.create_user(data, MagicMock(), MagicMock(), ADMIN)
    assert exc.value.status_code == 403


def test_admin_can_still_lock_a_student_and_edit_own_name():
    student = _user(9, RoleEnum.STUDENT)
    _call_update(student, AdminUserUpdate(status=UserStatusEnum.LOCKED))
    assert student.status == UserStatusEnum.LOCKED
    me = _user(1, RoleEnum.ADMIN)
    _call_update(me, AdminUserUpdate(full_name="Phòng Đào tạo"))
    assert me.full_name == "Phòng Đào tạo"


def test_admins_cannot_touch_the_system_owner():
    owner = _user(3, RoleEnum.OWNER)
    with pytest.raises(HTTPException) as exc:
        _call_update(owner, AdminUserUpdate(status=UserStatusEnum.LOCKED))
    assert exc.value.status_code == 403
    data = UserCreate(username="o2", email="o2@x.vn", password="Password@12345", full_name="O", role=RoleEnum.OWNER)
    with pytest.raises(HTTPException) as exc:
        users.create_user(data, MagicMock(), MagicMock(), ADMIN)
    assert exc.value.status_code == 403


def test_system_console_rejects_admins_and_accepts_the_owner():
    from app.api.v1.endpoints import system
    check = system.require_owner.dependency
    with pytest.raises(HTTPException) as exc:
        check(current_user=ADMIN)
    assert exc.value.status_code == 403
    owner = _user(3, RoleEnum.OWNER)
    assert check(current_user=owner) is owner


@pytest.mark.parametrize("path,allowed", [
    ("/api/v1/system/admins", True), ("/api/v1/audit-logs", True), ("/api/v1/auth/me", True),
    ("/api/v1/academic/sections", False), ("/api/v1/sessions", False), ("/api/v1/face-profiles/1", False),
])
def test_owner_token_only_reaches_its_own_routes(path, allowed):
    from app.api import dependencies
    owner = _user(3, RoleEnum.OWNER)
    request = SimpleNamespace(url=SimpleNamespace(path=path))
    with patch.object(dependencies.jwt, "decode", return_value={"sub": "3", "type": "access", "jti": "j", "iat": 0}), \
            patch.object(dependencies.token_store, "is_access_token_revoked", return_value=False), \
            patch.object(dependencies.crud_user, "get_user", return_value=owner):
        if allowed:
            assert dependencies.get_current_user(request, MagicMock(), "t") is owner
        else:
            with pytest.raises(HTTPException) as exc:
                dependencies.get_current_user(request, MagicMock(), "t")
            assert exc.value.status_code == 403
