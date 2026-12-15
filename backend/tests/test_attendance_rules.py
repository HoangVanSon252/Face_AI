from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from app.core.config import settings
from app.crud import crud_attendance
from app.models.attendance import AttendanceStatusEnum, ReviewStatusEnum, VerificationMethodEnum

START = datetime(2026, 12, 14, 7, 0)


def _session():
    return SimpleNamespace(
        id=10,
        section_id=3,
        scheduled_start_at=START,
        late_after_at=START + timedelta(minutes=15),
        scheduled_end_at=START + timedelta(minutes=90),
    )


def test_check_in_shortly_before_class_counts_as_present():
    early = START - timedelta(minutes=settings.ATTENDANCE_EARLY_CHECKIN_MINUTES - 1)
    assert crud_attendance.attendance_status_for_check_in(_session(), early) == AttendanceStatusEnum.PRESENT


def test_check_in_too_early_or_after_end_is_rejected():
    too_early = START - timedelta(minutes=settings.ATTENDANCE_EARLY_CHECKIN_MINUTES + 1)
    with pytest.raises(ValueError):
        crud_attendance.attendance_status_for_check_in(_session(), too_early)
    with pytest.raises(ValueError):
        crud_attendance.attendance_status_for_check_in(_session(), START + timedelta(minutes=91))


def test_check_in_after_late_threshold_is_late():
    assert (
        crud_attendance.attendance_status_for_check_in(_session(), START + timedelta(minutes=20))
        == AttendanceStatusEnum.LATE
    )


class _Query:
    def __init__(self, rows):
        self._rows = rows

    def filter(self, *args):
        return self

    def all(self):
        return self._rows


class _Db:
    def __init__(self, missing_ids):
        self._missing = [(sid,) for sid in missing_ids]
        self.added = []

    def query(self, *columns):
        return _Query(self._missing)

    def add(self, obj):
        self.added.append(obj)


def test_closing_marks_students_without_record_as_absent():
    db = _Db([101, 102])

    count = crud_attendance.mark_missing_as_absent(db, _session())

    assert count == 2
    assert [r.student_id for r in db.added] == [101, 102]
    for record in db.added:
        assert record.session_id == 10
        assert record.status == AttendanceStatusEnum.ABSENT
        assert record.verification_method == VerificationMethodEnum.MANUAL
        assert record.review_status == ReviewStatusEnum.AUTO_APPROVED
        assert record.check_in_at is None


def test_maintenance_auto_closes_expired_open_sessions(monkeypatch):
    from app.jobs import maintenance
    from app.models.attendance import SessionStatusEnum

    session = _session()
    session.status = SessionStatusEnum.OPEN

    class _SessionQuery:
        def filter(self, *args):
            return self

        def all(self):
            return [session]

    class _JobDb:
        commits = 0

        def query(self, *args):
            return _SessionQuery()

        def commit(self):
            self.commits += 1

    marked, audits, published = [], [], []
    monkeypatch.setattr(maintenance.crud_attendance, "mark_missing_as_absent", lambda db, s: marked.append(s.id) or 4)
    monkeypatch.setattr(maintenance, "write_audit_log", lambda db, **kw: audits.append(kw))
    monkeypatch.setattr(maintenance, "_publish_session_closed", lambda ids: published.extend(ids))
    db = _JobDb()
    now = START + timedelta(hours=5)

    assert maintenance.auto_close_expired_sessions(db, now) == 1
    assert session.status == SessionStatusEnum.CLOSED
    assert session.closed_at == now
    assert marked == [10] and published == [10] and db.commits == 1
    assert audits[0]["action"] == "SESSION_AUTO_CLOSED"
    assert audits[0]["details"]["absent_marked"] == 4
