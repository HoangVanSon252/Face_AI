"""Attendance sessions (buổi học): schedule, open, close, cancel, edit, delete."""
from datetime import date, datetime, timedelta

from conftest import iso

from app.models.attendance import AttendanceRecord, AttendanceSession, AttendanceStatusEnum, SessionStatusEnum
from app.models.notification import Notification


def _create(world, user, start_in_min=-5, length_min=120, late_min=15, section=None):
    start = datetime.utcnow() + timedelta(minutes=start_in_min)
    body = {"title": "Buổi phát sinh", "scheduled_start_at": iso(start),
            "scheduled_end_at": iso(start + timedelta(minutes=length_min)),
            "late_after_at": iso(start + timedelta(minutes=late_min))}
    section = section or world.section_
    return world.client.post(f"/api/v1/sections/{section.id}/sessions", json=body, headers=world.auth(user))


def test_lecturer_adds_an_ad_hoc_session_and_students_are_told(world):
    res = _create(world, world.lecturer)
    assert res.status_code == 201
    body = res.json()
    assert body["status"] == "SCHEDULED" and body["session_no"] == 1
    assert body["scheduled_start_at"].endswith("Z")
    kinds = {n.kind for n in world.query(Notification, user_id=world.student.id)}
    assert "SESSION_ADDED" in kinds


def test_admin_schedules_on_behalf_of_the_sections_lecturer(world):
    res = _create(world, world.admin)
    assert res.status_code == 201 and res.json()["created_by"] == world.lecturer.id


def test_a_session_past_midnight_is_accepted(world):
    # 22:30 -> 00:30 local: the end is on the next day, which is valid.
    start = datetime.combine(date.today() + timedelta(days=1), datetime.min.time()) + timedelta(hours=15, minutes=30)
    body = {"scheduled_start_at": iso(start), "scheduled_end_at": iso(start + timedelta(hours=2)),
            "late_after_at": iso(start + timedelta(minutes=15))}
    res = world.client.post(f"/api/v1/sections/{world.section_.id}/sessions", json=body, headers=world.auth(world.lecturer))
    assert res.status_code == 201


def test_end_before_start_is_rejected_in_vietnamese(world):
    res = _create(world, world.lecturer, length_min=-30)
    assert res.status_code == 422
    assert "giờ kết thúc phải sau giờ bắt đầu" in res.json()["message"].lower()


def test_late_mark_must_fall_inside_the_session(world):
    res = _create(world, world.lecturer, length_min=60, late_min=90)
    assert res.status_code == 422 and "mốc tính trễ" in res.json()["message"].lower()


def test_lecturer_cannot_schedule_another_lecturers_section(world):
    assert _create(world, world.other_lecturer).status_code == 403
    assert _create(world, world.student).status_code == 403


def test_open_then_close_marks_everyone_else_absent(world):
    session = world.session(world.section_)
    headers = world.auth(world.lecturer)
    res = world.client.post(f"/api/v1/sessions/{session.id}/open", headers=headers)
    assert res.status_code == 200 and res.json()["status"] == "OPEN" and res.json()["opened_at"]
    assert "SESSION_OPENED" in {n.kind for n in world.query(Notification, user_id=world.student2.id)}

    # One student checks in by hand; the other never shows up.
    world.client.post(f"/api/v1/sessions/{session.id}/attendance", headers=headers, json={"student_id": world.student.id})
    res = world.client.post(f"/api/v1/sessions/{session.id}/close", headers=headers)
    assert res.status_code == 200 and res.json()["status"] == "CLOSED" and res.json()["closed_at"]
    records = {r.student_id: r for r in world.query(AttendanceRecord, session_id=session.id)}
    assert records[world.student.id].status == AttendanceStatusEnum.PRESENT
    assert records[world.student2.id].status == AttendanceStatusEnum.ABSENT
    assert world.outsider.id not in records


def test_only_a_scheduled_session_can_be_opened(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    res = world.client.post(f"/api/v1/sessions/{session.id}/open", headers=world.auth(world.lecturer))
    assert res.status_code == 409 and "chưa diễn ra" in res.json()["message"]


def test_a_section_has_one_open_session_at_a_time(world):
    world.session(world.section_, status=SessionStatusEnum.OPEN)
    second = world.session(world.section_)
    res = world.client.post(f"/api/v1/sessions/{second.id}/open", headers=world.auth(world.lecturer))
    assert res.status_code == 409 and "đang có một phiên điểm danh khác" in res.json()["message"]


def test_a_lecturer_runs_one_open_session_at_a_time(world):
    other_section = world.section(world.course_, world.semester_, world.lecturer, code="INT1448-N3", room="A103")
    world.session(other_section, status=SessionStatusEnum.OPEN)
    session = world.session(world.section_)
    res = world.client.post(f"/api/v1/sessions/{session.id}/open", headers=world.auth(world.lecturer))
    assert res.status_code == 409 and "Hãy đóng phiên đó trước" in res.json()["message"]


def test_admin_cannot_run_a_lecturers_session(world):
    session = world.session(world.section_)
    assert world.client.post(f"/api/v1/sessions/{session.id}/open", headers=world.auth(world.admin)).status_code == 403


def test_closing_a_session_that_is_not_open_is_409(world):
    session = world.session(world.section_)
    res = world.client.post(f"/api/v1/sessions/{session.id}/close", headers=world.auth(world.lecturer))
    assert res.status_code == 409 and res.json()["message"] == "Phiên này không còn mở"


def test_cancel_only_before_it_starts(world):
    headers = world.auth(world.lecturer)
    scheduled = world.session(world.section_, start_offset_min=60 * 24)
    res = world.client.post(f"/api/v1/sessions/{scheduled.id}/cancel", headers=headers)
    assert res.status_code == 200 and res.json()["status"] == "CANCELLED"
    assert "SESSION_CANCELLED" in {n.kind for n in world.query(Notification, user_id=world.student.id)}
    running = world.session(world.section_, status=SessionStatusEnum.OPEN)
    assert world.client.post(f"/api/v1/sessions/{running.id}/cancel", headers=headers).status_code == 409


def test_reschedule_a_session_and_students_are_told(world):
    session = world.session(world.section_, start_offset_min=60 * 24)
    new_start = session.scheduled_start_at + timedelta(days=1)
    res = world.client.patch(f"/api/v1/sessions/{session.id}", headers=world.auth(world.lecturer), json={
        "scheduled_start_at": iso(new_start), "scheduled_end_at": iso(new_start + timedelta(hours=2)),
        "late_after_at": iso(new_start + timedelta(minutes=10))})
    assert res.status_code == 200
    assert world.get(AttendanceSession, session.id).scheduled_start_at == new_start.replace(microsecond=0)
    assert "SESSION_RESCHEDULED" in {n.kind for n in world.query(Notification, user_id=world.student.id)}


def test_an_open_session_cannot_be_edited(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    res = world.client.patch(f"/api/v1/sessions/{session.id}", headers=world.auth(world.lecturer), json={"title": "x"})
    assert res.status_code == 409 and res.json()["message"] == "Chỉ sửa được buổi học chưa diễn ra."


def test_edit_keeps_the_late_mark_inside_the_session(world):
    session = world.session(world.section_, start_offset_min=60 * 24)
    res = world.client.patch(f"/api/v1/sessions/{session.id}", headers=world.auth(world.lecturer),
                             json={"late_after_at": iso(session.scheduled_end_at + timedelta(hours=1))})
    assert res.status_code == 422


def test_delete_rules(world):
    headers = world.auth(world.lecturer)
    future = world.session(world.section_, start_offset_min=60 * 24)
    assert world.client.delete(f"/api/v1/sessions/{future.id}", headers=headers).status_code == 204
    assert world.get(AttendanceSession, future.id) is None
    running = world.session(world.section_, status=SessionStatusEnum.OPEN)
    res = world.client.delete(f"/api/v1/sessions/{running.id}", headers=headers)
    assert res.status_code == 409 and res.json()["message"] == "Chỉ xóa được buổi học chưa diễn ra hoặc đã hủy."
    cancelled = world.session(world.section_, status=SessionStatusEnum.CANCELLED)
    with world.db_factory() as db:
        db.add(AttendanceRecord(session_id=cancelled.id, student_id=world.student.id))
        db.commit()
    res = world.client.delete(f"/api/v1/sessions/{cancelled.id}", headers=headers)
    assert res.status_code == 409 and "đã có dữ liệu điểm danh" in res.json()["message"]


def test_unknown_session_is_404_in_vietnamese(world):
    res = world.client.get("/api/v1/sessions/99999", headers=world.auth(world.lecturer))
    assert res.status_code == 404 and res.json()["message"] == "Không tìm thấy buổi điểm danh."


def test_session_list_is_scoped_to_the_caller(world):
    mine = world.session(world.section_)
    other_section = world.section(world.course_, world.semester_, world.other_lecturer, code="INT1448-N4", room="A104")
    theirs = world.session(other_section)
    ids = lambda user: {s["id"] for s in world.client.get("/api/v1/sessions", headers=world.auth(user)).json()}  # noqa: E731
    assert ids(world.lecturer) == {mine.id}
    assert ids(world.student) == {mine.id}
    assert ids(world.outsider) == set()
    assert ids(world.admin) == {mine.id, theirs.id}


def test_batch_planner_builds_a_weekly_timetable(world):
    today = date.today()
    body = {"days_of_week": [0, 2], "start_time": "07:00", "end_time": "10:00", "late_minutes": 15,
            "start_date": str(today + timedelta(days=1)), "end_date": str(today + timedelta(days=28)), "total_sessions": 4}
    res = world.client.post(f"/api/v1/sections/{world.section_.id}/sessions/batch", json=body, headers=world.auth(world.lecturer))
    assert res.status_code == 201 and len(res.json()) == 4
    assert all(datetime.fromisoformat(s["scheduled_start_at"].rstrip("Z")).weekday() in (0, 2) for s in res.json())


def test_batch_planner_validates_its_input(world):
    url = f"/api/v1/sections/{world.section_.id}/sessions/batch"
    headers = world.auth(world.lecturer)
    base = {"days_of_week": [0], "start_time": "07:00", "end_time": "10:00",
            "start_date": "2027-01-10", "end_date": "2027-01-01"}
    res = world.client.post(url, json=base, headers=headers)
    assert res.status_code == 422 and res.json()["message"] == "Ngày kết thúc phải sau ngày bắt đầu"
    res = world.client.post(url, json={**base, "end_date": "2027-02-01", "end_time": "06:00"}, headers=headers)
    assert res.status_code == 422 and res.json()["message"] == "Giờ kết thúc phải sau giờ bắt đầu"
    res = world.client.post(url, json={**base, "end_date": "2027-02-01", "days_of_week": []}, headers=headers)
    assert res.status_code == 422 and res.json()["message"] == "Chọn ít nhất một thứ trong tuần"
