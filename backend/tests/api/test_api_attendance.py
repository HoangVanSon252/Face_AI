"""Manual check-in, review queue, appeals and reports through the HTTP API."""
import csv
import io
from datetime import datetime

from conftest import error_code

from app.models.attendance import (
    AttendanceRecord,
    AttendanceStatusEnum,
    ReviewStatusEnum,
    SessionStatusEnum,
    VerificationMethodEnum,
)
from app.models.notification import Notification


def _check_in(world, session, student, user=None, **extra):
    return world.client.post(f"/api/v1/sessions/{session.id}/attendance",
                             json={"student_id": student.id, **extra}, headers=world.auth(user or world.lecturer))


def _record(world, session, student, **fields):
    with world.db_factory() as db:
        record = AttendanceRecord(session_id=session.id, student_id=student.id, **fields)
        db.add(record)
        db.commit()
        return record


# ─── Manual check-in ────────────────────────────────────────────────────────
def test_manual_check_in_uses_the_server_clock(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    res = _check_in(world, session, world.student, check_in_at="2020-01-01T00:00:00Z")
    assert res.status_code == 201
    body = res.json()
    assert body["status"] == "PRESENT" and body["verification_method"] == "MANUAL"
    # The browser cannot backdate: the stored time is now, not 2020.
    assert body["check_in_at"].startswith(str(datetime.utcnow().year))
    assert "ATTENDANCE_RECORDED" in {n.kind for n in world.query(Notification, user_id=world.student.id)}


def test_manual_check_in_after_the_late_mark_is_late(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN, start_offset_min=-30, late_after_min=15)
    assert _check_in(world, session, world.student).json()["status"] == "LATE"


def test_a_student_is_checked_in_once(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    assert _check_in(world, session, world.student).status_code == 201
    res = _check_in(world, session, world.student)
    assert res.status_code == 409 and error_code(res) == "ALREADY_CHECKED_IN"
    assert "đã điểm danh" in res.json()["message"]


def test_students_outside_the_roster_cannot_be_checked_in(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    res = _check_in(world, session, world.outsider)
    assert res.status_code == 403 and res.json()["message"] == "Sinh viên không có trong danh sách ca học này."


def test_no_manual_check_in_before_the_session_opens(world):
    session = world.session(world.section_)
    assert _check_in(world, session, world.student).status_code == 409


def test_after_closing_the_lecturer_must_choose_a_status(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    res = _check_in(world, session, world.student)
    assert res.status_code == 422 and "chọn trạng thái" in res.json()["message"]
    res = _check_in(world, session, world.student, status="EXCUSED", note="Có giấy phép")
    assert res.status_code == 201 and res.json()["status"] == "EXCUSED" and res.json()["check_in_at"] is None


def test_admins_and_other_lecturers_cannot_check_in(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    assert _check_in(world, session, world.student, user=world.admin).status_code == 403
    assert _check_in(world, session, world.student, user=world.other_lecturer).status_code == 403


def test_attendance_list_is_paged_and_filterable(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    _check_in(world, session, world.student)
    _record(world, session, world.student2, status=AttendanceStatusEnum.ABSENT)
    url = f"/api/v1/sessions/{session.id}/attendance"
    headers = world.auth(world.lecturer)
    body = world.client.get(url, headers=headers).json()
    assert body["total"] == 2 and body["page"] == 1
    body = world.client.get(url, params={"status": "ABSENT"}, headers=headers).json()
    assert [r["student_id"] for r in body["items"]] == [world.student2.id]


def test_lecturer_corrects_a_record(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    record = _record(world, session, world.student, status=AttendanceStatusEnum.ABSENT)
    res = world.client.patch(f"/api/v1/attendance/{record.id}", headers=world.auth(world.lecturer),
                             json={"status": "EXCUSED", "note": "Ốm"})
    assert res.status_code == 200 and res.json()["status"] == "EXCUSED" and res.json()["reviewed_by"] == world.lecturer.id
    res = world.client.patch(f"/api/v1/attendance/{record.id}", headers=world.auth(world.other_lecturer), json={"status": "PRESENT"})
    assert res.status_code == 403


# ─── Review queue ───────────────────────────────────────────────────────────
def test_review_queue_approve_and_reject(world):
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    first = _record(world, session, world.student, status=AttendanceStatusEnum.PRESENT, review_status=ReviewStatusEnum.PENDING)
    second = _record(world, session, world.student2, status=AttendanceStatusEnum.PRESENT, review_status=ReviewStatusEnum.PENDING)
    headers = world.auth(world.lecturer)
    queue = world.client.get(f"/api/v1/sessions/{session.id}/review-queue", headers=headers).json()
    assert {r["id"] for r in queue} == {first.id, second.id}

    res = world.client.post(f"/api/v1/attendance/{first.id}/approve", headers=headers, json={})
    assert res.status_code == 200 and res.json()["review_status"] == "APPROVED" and res.json()["status"] == "PRESENT"
    res = world.client.post(f"/api/v1/attendance/{second.id}/reject", headers=headers, json={"note": "Không phải SV"})
    assert res.status_code == 200 and res.json()["review_status"] == "REJECTED" and res.json()["status"] == "ABSENT"
    # The student is told, and the record cannot be reviewed twice.
    assert "ATTENDANCE_REVIEWED" in {n.kind for n in world.query(Notification, user_id=world.student2.id)}
    assert world.client.post(f"/api/v1/attendance/{first.id}/approve", headers=headers, json={}).status_code == 409
    assert world.client.get(f"/api/v1/sessions/{session.id}/review-queue", headers=headers).json() == []


# ─── Appeals ────────────────────────────────────────────────────────────────
def test_student_appeals_an_absence_and_the_lecturer_accepts_it(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    record = _record(world, session, world.student, status=AttendanceStatusEnum.ABSENT, review_status=ReviewStatusEnum.AUTO_APPROVED)
    res = world.client.post(f"/api/v1/attendance/{record.id}/appeals", headers=world.auth(world.student),
                            json={"reason": "Em có mặt nhưng máy không nhận ra"})
    assert res.status_code == 201 and res.json()["status"] == "PENDING"
    appeal_id = res.json()["id"]
    assert "APPEAL_CREATED" in {n.kind for n in world.query(Notification, user_id=world.lecturer.id)}

    mine = world.client.get("/api/v1/appeals/me", headers=world.auth(world.student)).json()
    assert [a["id"] for a in mine] == [appeal_id]
    listed = world.client.get(f"/api/v1/sessions/{session.id}/appeals", headers=world.auth(world.lecturer)).json()
    assert [a["id"] for a in listed] == [appeal_id]

    headers = world.auth(world.lecturer)
    res = world.client.post(f"/api/v1/appeals/{appeal_id}/resolve", headers=headers, json={"decision": "APPROVED"})
    assert res.status_code == 422  # approving needs the corrected status
    res = world.client.post(f"/api/v1/appeals/{appeal_id}/resolve", headers=headers,
                            json={"decision": "APPROVED", "attendance_status": "PRESENT", "resolution_note": "Đã xem camera"})
    assert res.status_code == 200 and res.json()["status"] == "APPROVED"
    fixed = world.get(AttendanceRecord, record.id)
    assert fixed.status == AttendanceStatusEnum.PRESENT and fixed.verification_method == VerificationMethodEnum.MANUAL
    assert "APPEAL_RESOLVED" in {n.kind for n in world.query(Notification, user_id=world.student.id)}
    assert world.client.post(f"/api/v1/appeals/{appeal_id}/resolve", headers=headers,
                             json={"decision": "REJECTED"}).status_code == 409


def test_rejected_appeal_leaves_the_record_unchanged(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    record = _record(world, session, world.student, status=AttendanceStatusEnum.ABSENT)
    appeal_id = world.client.post(f"/api/v1/attendance/{record.id}/appeals", headers=world.auth(world.student),
                                  json={"reason": "Xin xem lại"}).json()["id"]
    res = world.client.post(f"/api/v1/appeals/{appeal_id}/resolve", headers=world.auth(world.lecturer),
                            json={"decision": "REJECTED", "resolution_note": "Không có mặt"})
    assert res.status_code == 200 and res.json()["status"] == "REJECTED"
    assert world.get(AttendanceRecord, record.id).status == AttendanceStatusEnum.ABSENT


def test_one_appeal_per_record_and_only_for_your_own_record(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    record = _record(world, session, world.student, status=AttendanceStatusEnum.ABSENT)
    url = f"/api/v1/attendance/{record.id}/appeals"
    assert world.client.post(url, headers=world.auth(world.student), json={"reason": "Lần 1"}).status_code == 201
    assert world.client.post(url, headers=world.auth(world.student), json={"reason": "Lần 2"}).status_code == 409
    assert world.client.post(url, headers=world.auth(world.student2), json={"reason": "Hộ bạn"}).status_code == 403
    assert world.client.post(url, headers=world.auth(world.lecturer), json={"reason": "x"}).status_code == 403
    assert world.client.post("/api/v1/attendance/99999/appeals", headers=world.auth(world.student),
                             json={"reason": "x"}).status_code == 404


def test_other_lecturers_cannot_resolve_appeals_of_my_section(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    record = _record(world, session, world.student, status=AttendanceStatusEnum.ABSENT)
    appeal_id = world.client.post(f"/api/v1/attendance/{record.id}/appeals", headers=world.auth(world.student),
                                  json={"reason": "Xin xem lại"}).json()["id"]
    res = world.client.post(f"/api/v1/appeals/{appeal_id}/resolve", headers=world.auth(world.other_lecturer),
                            json={"decision": "REJECTED"})
    assert res.status_code == 403


# ─── Student history & reports ──────────────────────────────────────────────
def test_student_sees_only_their_own_history(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    _record(world, session, world.student, status=AttendanceStatusEnum.PRESENT)
    _record(world, session, world.student2, status=AttendanceStatusEnum.ABSENT)
    res = world.client.get("/api/v1/students/me/attendance", headers=world.auth(world.student))
    assert res.status_code == 200 and [r["student_id"] for r in res.json()] == [world.student.id]
    general = world.client.get("/api/v1/attendance", headers=world.auth(world.student)).json()
    assert {r["student_id"] for r in general} == {world.student.id}
    assert world.client.get("/api/v1/students/me/attendance", headers=world.auth(world.lecturer)).status_code == 403


def test_session_report_and_csv_export(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    _record(world, session, world.student, status=AttendanceStatusEnum.PRESENT)
    _record(world, session, world.student2, status=AttendanceStatusEnum.LATE)
    _record(world, session, world.outsider, status=AttendanceStatusEnum.ABSENT)
    headers = world.auth(world.lecturer)
    summary = world.client.get(f"/api/v1/reports/sessions/{session.id}", headers=headers).json()
    assert summary == {"session_id": session.id, "total": 3, "present": 1, "late": 1, "absent": 1, "excused": 0}

    res = world.client.get(f"/api/v1/reports/sessions/{session.id}/export", headers=headers)
    assert res.status_code == 200 and res.headers["content-type"].startswith("text/csv")
    assert f'attendance-session-{session.id}.csv' in res.headers["content-disposition"]
    rows = list(csv.reader(io.StringIO(res.text)))
    assert rows[0][:3] == ["record_id", "student_id", "status"] and len(rows) == 4

    per_section = world.client.get(f"/api/v1/reports/sections/{world.section_.id}", headers=headers).json()
    assert [s["session_id"] for s in per_section] == [session.id]
    assert world.client.get(f"/api/v1/reports/sessions/{session.id}", headers=world.auth(world.other_lecturer)).status_code == 403
    assert world.client.get(f"/api/v1/reports/sessions/{session.id}", headers=world.auth(world.student)).status_code == 403


def test_evidence_is_404_when_no_photo_was_kept(world):
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    record = _record(world, session, world.student, status=AttendanceStatusEnum.PRESENT)
    res = world.client.get(f"/api/v1/attendance/{record.id}/evidence", headers=world.auth(world.lecturer))
    assert res.status_code == 404
    assert world.client.get(f"/api/v1/attendance/{record.id}/evidence", headers=world.auth(world.student)).status_code == 403
