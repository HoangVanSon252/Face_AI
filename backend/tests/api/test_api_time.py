"""One time rule across the API: UTC in, UTC out, always marked with "Z".

A timestamp sent without an offset is read by browsers as local time, which
showed it 7 hours early in Vietnam. These tests walk real responses of every
kind of resource and fail on any ISO date-time that lacks the "Z"."""
import csv
import io
import re
from datetime import datetime, timedelta

from conftest import face_image

from app.core.config import settings
from app.models.attendance import AttendanceRecord, AttendanceStatusEnum, SessionStatusEnum
from app.models.notification import Notification
from app.models.user import RoleEnum
from app.schemas.common import utc_iso

ISO_DATETIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}")


def _timestamps(value, path="$"):
    if isinstance(value, dict):
        for key, item in value.items():
            yield from _timestamps(item, f"{path}.{key}")
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from _timestamps(item, f"{path}[{index}]")
    elif isinstance(value, str) and ISO_DATETIME.match(value):
        yield path, value


def _assert_all_utc(response):
    assert response.status_code < 400, response.text
    found = list(_timestamps(response.json()))
    naive = [(path, value) for path, value in found if not value.endswith("Z")]
    assert not naive, f"timestamps without Z: {naive}"
    return found


def test_every_timestamp_in_api_responses_is_marked_utc(world):
    client = world.client
    admin, lecturer, student = world.auth(world.admin), world.auth(world.lecturer), world.auth(world.student)
    # Data of every kind: a session with a check-in, a review, an appeal, a face profile, a task, a notification.
    client.post(f"/api/v1/students/{world.student.id}/face-profiles", headers=student, json={
        "consent": True, "samples": [{"image_base64": face_image("sv.son")} for _ in range(3)]})
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    record_id = client.post(f"/api/v1/sessions/{session.id}/recognitions", headers=lecturer,
                            json={"image_base64": face_image("sv.son")}).json()["attendance_record_id"]
    client.post(f"/api/v1/sessions/{session.id}/close", headers=lecturer)
    client.post(f"/api/v1/attendance/{record_id}/appeals", headers=student, json={"reason": "Xem lại giúp em"})
    client.post("/api/v1/project-tasks", headers=admin, json={"title": "Kiểm tra giờ", "due_date": "2026-12-31T10:00:00Z"})
    client.post("/api/v1/auth/login", data={"username": "admin", "password": "Eduface@Test2026"})
    owner = world.auth(world.user(RoleEnum.OWNER, "owner"))

    checked = 0
    for headers, url in [
        (lecturer, f"/api/v1/sessions/{session.id}"),
        (lecturer, "/api/v1/sessions"),
        (lecturer, f"/api/v1/sessions/{session.id}/attendance"),
        (lecturer, "/api/v1/attendance"),
        (lecturer, f"/api/v1/sessions/{session.id}/appeals"),
        (lecturer, "/api/v1/teaching/review-queue"),
        (lecturer, f"/api/v1/academic/sections/{world.section_.id}/enrollments"),
        (student, "/api/v1/students/me/attendance"),
        (student, "/api/v1/appeals/me"),
        (student, "/api/v1/students/me/face-profile"),
        (student, "/api/v1/notifications"),
        (admin, "/api/v1/users/"),
        (admin, "/api/v1/audit-logs"),
        (admin, "/api/v1/project-tasks"),
        (owner, "/api/v1/system/admins"),
        (owner, "/api/v1/system/overview"),
        (owner, "/api/v1/system/logs"),
    ]:
        checked += len(_assert_all_utc(client.get(url, headers=headers)))
    assert checked > 30  # the walk really saw timestamps


def test_utc_values_are_not_shifted(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    body = world.client.get(f"/api/v1/sessions/{session.id}", headers=world.auth(world.lecturer)).json()
    assert body["scheduled_start_at"] == utc_iso(session.scheduled_start_at)
    assert datetime.fromisoformat(body["late_after_at"].replace("Z", "+00:00")).replace(tzinfo=None) == session.late_after_at


def test_offset_inputs_are_stored_as_utc(world):
    # 22:30 in Vietnam (+07:00) is 15:30 UTC.
    res = world.client.post(f"/api/v1/sections/{world.section_.id}/sessions", headers=world.auth(world.lecturer), json={
        "scheduled_start_at": "2027-01-05T22:30:00+07:00", "scheduled_end_at": "2027-01-06T00:30:00+07:00",
        "late_after_at": "2027-01-05T22:45:00+07:00"})
    assert res.status_code == 201
    assert res.json()["scheduled_start_at"] == "2027-01-05T15:30:00Z"
    assert res.json()["scheduled_end_at"] == "2027-01-05T17:30:00Z"


def test_utc_iso_handles_naive_and_aware_values():
    from datetime import timezone
    assert utc_iso(None) is None
    assert utc_iso(datetime(2026, 12, 15, 16, 14, 33)) == "2026-12-15T16:14:33Z"
    vietnam = timezone(timedelta(hours=7))
    assert utc_iso(datetime(2026, 12, 15, 23, 14, 33, tzinfo=vietnam)) == "2026-12-15T16:14:33Z"


def test_csv_export_shows_campus_time(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    with world.db_factory() as db:
        db.add(AttendanceRecord(session_id=session.id, student_id=world.student.id, status=AttendanceStatusEnum.LATE,
                                check_in_at=datetime(2026, 12, 15, 16, 14, 33)))
        db.commit()
    res = world.client.get(f"/api/v1/reports/sessions/{session.id}/export", headers=world.auth(world.lecturer))
    rows = list(csv.reader(io.StringIO(res.text)))
    assert rows[0][4] == "check_in_local (UTC+7)"
    assert rows[1][4] == "2026-12-15 23:14:33"


def test_realtime_manual_check_in_event_is_marked_utc(world, monkeypatch):
    from app.api.v1.endpoints import attendance
    events = []

    async def capture(session_id, kind, payload):
        events.append(payload)

    monkeypatch.setattr(attendance.realtime_service, "publish", capture)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    world.client.post(f"/api/v1/sessions/{session.id}/attendance", headers=world.auth(world.lecturer),
                      json={"student_id": world.student.id})
    assert events and events[0]["check_in_at"].endswith("Z")


def test_notification_text_uses_campus_time(world):
    start = datetime(2027, 1, 4, 0, 0)  # 07:00 in Vietnam
    world.client.post(f"/api/v1/sections/{world.section_.id}/sessions", headers=world.auth(world.lecturer), json={
        "scheduled_start_at": start.isoformat() + "Z", "scheduled_end_at": (start + timedelta(hours=3)).isoformat() + "Z",
        "late_after_at": (start + timedelta(minutes=15)).isoformat() + "Z"})
    bodies = [n.body for n in world.query(Notification, user_id=world.student.id)]
    assert any("07:00 04/01/2027" in (body or "") for body in bodies)


def test_database_connections_run_in_utc():
    assert settings.mysql_connect_args["init_command"] == "SET time_zone = '+00:00'"
