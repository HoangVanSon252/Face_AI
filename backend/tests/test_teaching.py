"""Lecturer workspace: manual marks, change password, scoping of the new endpoints."""
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api.v1.endpoints import attendance, auth, teaching
from app.core import security
from app.models.attendance import AttendanceStatusEnum, SessionStatusEnum
from app.models.user import RoleEnum
from app.schemas.attendance import ManualCheckInCreate


class _Query:
    def __init__(self):
        self.filters = []

    def filter(self, *conds):
        self.filters.extend(conds)
        return self


class _DB:
    def query(self, *_):
        return _Query()


def test_lecturer_sections_are_scoped_to_the_lecturer_admin_sees_all():
    lecturer = SimpleNamespace(role=RoleEnum.LECTURER, id=7)
    admin = SimpleNamespace(role=RoleEnum.ADMIN, id=1)
    assert len(teaching._my_sections(_DB(), lecturer).filters) == 1
    assert teaching._my_sections(_DB(), admin).filters == []


@pytest.mark.parametrize("status,body,expected", [
    (SessionStatusEnum.SCHEDULED, {}, 409),
    (SessionStatusEnum.CANCELLED, {"status": "ABSENT"}, 409),
    (SessionStatusEnum.CLOSED, {}, 422),  # after the session the status must be explicit
])
def test_manual_check_in_session_rules(monkeypatch, status, body, expected):
    session = SimpleNamespace(status=status, section_id=3)
    monkeypatch.setattr(attendance.dependencies, "require_session_access", lambda db, sid, user: session)
    with pytest.raises(HTTPException) as exc:
        attendance.create_manual_check_in(1, ManualCheckInCreate(student_id=5, **body), SimpleNamespace(add_task=lambda *a, **k: None), db=None, current_user=None)
    assert exc.value.status_code == expected


def test_manual_mark_after_close_has_no_check_in_time(monkeypatch):
    session = SimpleNamespace(status=SessionStatusEnum.CLOSED, section_id=3)
    captured = {}
    monkeypatch.setattr(attendance.dependencies, "require_session_access", lambda db, sid, user: session)
    monkeypatch.setattr(attendance.crud_attendance, "is_enrolled", lambda *a: True)

    def fake_create(db, s, student_id, check_in_at, note, status):
        captured.update(check_in_at=check_in_at, status=status)
        raise RuntimeError("stop")

    monkeypatch.setattr(attendance.crud_attendance, "create_manual_check_in", fake_create)
    with pytest.raises(RuntimeError):
        attendance.create_manual_check_in(
            1, ManualCheckInCreate(student_id=5, status="EXCUSED"), SimpleNamespace(add_task=lambda *a, **k: None),
            db=None, current_user=SimpleNamespace(id=2),
        )
    assert captured == {"check_in_at": None, "status": AttendanceStatusEnum.EXCUSED}


class _AuthDB:
    def __init__(self):
        self.committed = False

    def commit(self):
        self.committed = True


def _user(password="Old-Password-123"):
    return SimpleNamespace(id=9, username="teacher", password_hash=security.get_password_hash(password))


def _change(monkeypatch, user, current, new):
    revoked = []
    monkeypatch.setattr(auth, "write_audit_log", lambda *a, **k: None)
    monkeypatch.setattr(auth.crud_user, "revoke_all_user_tokens", lambda db, uid, commit=True: revoked.append(uid))
    db = _AuthDB()
    request = SimpleNamespace(client=None, headers={}, state=SimpleNamespace())
    auth.change_password.__wrapped__(request, SimpleNamespace(delete_cookie=lambda *a, **k: None), auth.PasswordChange(current_password=current, new_password=new), db, user, None)
    return db, revoked


def test_change_password_requires_the_current_password(monkeypatch):
    with pytest.raises(HTTPException) as exc:
        _change(monkeypatch, _user(), "wrong-password", "Brand-New-Pass-456")
    assert exc.value.status_code == 400


def test_change_password_rejects_username_inside(monkeypatch):
    with pytest.raises(HTTPException):
        _change(monkeypatch, _user(), "Old-Password-123", "my-teacher-pass-1")


def test_change_password_updates_hash_and_signs_out_everywhere(monkeypatch):
    user = _user()
    monkeypatch.setattr(auth, "clear_auth_cookies", lambda response: None)
    db, revoked = _change(monkeypatch, user, "Old-Password-123", "Brand-New-Pass-456")
    assert security.verify_password("Brand-New-Pass-456", user.password_hash)
    assert revoked == [9] and db.committed
