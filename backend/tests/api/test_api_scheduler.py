"""Timetable sessions open by themselves 15 min before class; LATE after start + 5 min."""
from datetime import date, datetime, timedelta

from conftest import face_image
from test_api_kiosk import KIOSK, _enroll, _paired_device, _scan

from app.models.attendance import AttendanceRecord, AttendanceSession, AttendanceStatusEnum, SessionStatusEnum
from app.models.audit import AuditLog
from app.models.notification import Notification
from app.services import session_scheduler


def _tick(world, now=None):
    with world.db_factory() as db:
        return session_scheduler.tick(db, now or datetime.utcnow())


def test_a_session_opens_by_itself_15_minutes_before_class(world):
    session = world.session(world.section_, start_offset_min=10, late_after_min=5)
    result = _tick(world)
    opened = world.get(AttendanceSession, session.id)
    assert result["opened"] == [session.id]
    assert opened.status == SessionStatusEnum.OPEN and opened.opened_at is not None
    # Students and the lecturer are told; the change is audited with no human actor.
    assert world.query(Notification, user_id=world.student.id, kind="SESSION_OPENED")
    assert world.query(Notification, user_id=world.lecturer.id, kind="SESSION_AUTO_OPENED")
    audit = world.query(AuditLog, action="SESSION_AUTO_OPENED")[0]
    assert audit.actor_user_id is None and audit.entity_id == str(session.id)


def test_a_session_further_away_stays_scheduled(world):
    session = world.session(world.section_, start_offset_min=16)
    assert _tick(world)["opened"] == []
    assert world.get(AttendanceSession, session.id).status == SessionStatusEnum.SCHEDULED
    # ...until the clock reaches start - 15 min.
    assert _tick(world, datetime.utcnow() + timedelta(minutes=2))["opened"] == [session.id]


def test_opening_is_done_once_even_if_two_runners_tick(world):
    session = world.session(world.section_, start_offset_min=5)
    assert _tick(world)["opened"] == [session.id]
    assert _tick(world)["opened"] == []
    assert len(world.query(Notification, user_id=world.student.id, kind="SESSION_OPENED")) == 1


def test_cancelled_ended_and_closed_sessions_are_left_alone(world):
    cancelled = world.session(world.section_, status=SessionStatusEnum.CANCELLED, start_offset_min=5)
    closed = world.session(world.section_, status=SessionStatusEnum.CLOSED, start_offset_min=-30)
    missed = world.session(world.section_, start_offset_min=-180, length_min=120)  # ended an hour ago
    assert _tick(world)["opened"] == []
    assert world.get(AttendanceSession, cancelled.id).status == SessionStatusEnum.CANCELLED
    assert world.get(AttendanceSession, closed.id).status == SessionStatusEnum.CLOSED
    assert world.get(AttendanceSession, missed.id).status == SessionStatusEnum.SCHEDULED


def test_a_finished_session_left_open_is_closed_to_make_room(world):
    # Morning ca ended 5 min ago but nobody closed it; the next ca of the same lecturer is due.
    stale = world.session(world.section_, status=SessionStatusEnum.OPEN, start_offset_min=-125, length_min=120)
    other = world.section(world.course_, world.semester_, world.lecturer, code="INT1448-N2", room="B202")
    nxt = world.session(other, start_offset_min=10)
    result = _tick(world)
    assert result["opened"] == [nxt.id] and stale.id in result["closed"]
    assert world.get(AttendanceSession, stale.id).status == SessionStatusEnum.CLOSED
    # Students who never came were marked absent when it closed.
    absent = world.query(AttendanceRecord, session_id=stale.id)
    assert {r.student_id for r in absent} == {world.student.id, world.student2.id}
    assert all(r.status == AttendanceStatusEnum.ABSENT for r in absent)


def test_a_session_still_running_blocks_the_auto_open(world):
    # An ad-hoc session of the same lecturer is still inside its own hours: let the lecturer decide.
    running = world.session(world.section_, status=SessionStatusEnum.OPEN, start_offset_min=-60, length_min=120)
    other = world.section(world.course_, world.semester_, world.lecturer, code="INT1448-N2", room="B202")
    nxt = world.session(other, start_offset_min=10)
    assert _tick(world)["opened"] == []
    assert world.get(AttendanceSession, running.id).status == SessionStatusEnum.OPEN
    assert world.get(AttendanceSession, nxt.id).status == SessionStatusEnum.SCHEDULED


def test_open_sessions_close_after_the_grace_period(world):
    over = world.session(world.section_, status=SessionStatusEnum.OPEN, start_offset_min=-200, length_min=120)
    result = _tick(world)
    assert result["closed"] == [over.id]
    assert world.get(AttendanceSession, over.id).status == SessionStatusEnum.CLOSED
    assert world.query(AuditLog, action="SESSION_AUTO_CLOSED")


def test_early_and_up_to_5_minutes_late_is_present_after_that_is_late(world):
    _enroll(world, world.student)
    _enroll(world, world.student2)
    _, device = _paired_device(world)
    # Opened by the scheduler 10 minutes before class: an early arrival is on time.
    early = world.session(world.section_, start_offset_min=10, late_after_min=5)
    _tick(world)
    assert _scan(world, device, face_image("sv.son")).json()["result"] == "ok"
    record = world.query(AttendanceRecord, session_id=early.id, student_id=world.student.id)[0]
    assert record.status == AttendanceStatusEnum.PRESENT
    with world.db_factory() as db:
        db.get(AttendanceSession, early.id).status = SessionStatusEnum.CLOSED
        db.commit()

    on_time = world.session(world.section_, status=SessionStatusEnum.OPEN, start_offset_min=-4, late_after_min=5)
    assert _scan(world, device, face_image("sv.son")).json()["result"] == "ok"
    assert world.query(AttendanceRecord, session_id=on_time.id)[0].status == AttendanceStatusEnum.PRESENT
    with world.db_factory() as db:
        db.get(AttendanceSession, on_time.id).status = SessionStatusEnum.CLOSED
        db.commit()

    late = world.session(world.section_, status=SessionStatusEnum.OPEN, start_offset_min=-6, late_after_min=5)
    assert _scan(world, device, face_image("sv.an")).json()["result"] == "ok"
    assert world.query(AttendanceRecord, session_id=late.id)[0].status == AttendanceStatusEnum.LATE


def test_timetable_sessions_count_late_after_5_minutes_by_default(world):
    today = date.today()
    body = {"days_of_week": [0, 2], "start_time": "07:00", "end_time": "10:00",
            "start_date": str(today + timedelta(days=1)), "end_date": str(today + timedelta(days=28)), "total_sessions": 4}
    res = world.client.post(f"/api/v1/sections/{world.section_.id}/sessions/batch", json=body, headers=world.auth(world.lecturer))
    assert res.status_code == 201
    for s in res.json():
        start = datetime.fromisoformat(s["scheduled_start_at"].rstrip("Z"))
        assert datetime.fromisoformat(s["late_after_at"].rstrip("Z")) - start == timedelta(minutes=5)


def test_idle_kiosk_says_when_the_next_session_opens(world):
    _, device = _paired_device(world)
    session = world.session(world.section_, start_offset_min=60)
    upcoming = world.client.get(f"{KIOSK}/state", headers=device).json()["upcoming"]
    start = datetime.fromisoformat(upcoming["start"].rstrip("Z"))
    assert upcoming["id"] == session.id
    assert start - datetime.fromisoformat(upcoming["opens_at"].rstrip("Z")) == timedelta(minutes=15)
