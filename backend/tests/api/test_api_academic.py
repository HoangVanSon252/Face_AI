"""Semesters, subjects, ca học (class sections), timetable and rosters through the HTTP API."""
from datetime import date, timedelta

from conftest import error_code

from app.models.attendance import AttendanceSession, SessionStatusEnum
from app.models.course import Enrollment, EnrollmentStatusEnum
from app.models.notification import Notification
from app.models.user import RoleEnum, Student

A = "/api/v1/academic"


def _section_payload(world, **overrides):
    body = {"section_code": "INT1448-N9", "course_id": world.course_.id, "semester_id": world.semester_.id,
            "lecturer_id": world.lecturer.id, "room": "B202", "weekday": 0, "slot": 1}
    body.update(overrides)
    return body


# ─── Semesters & courses ────────────────────────────────────────────────────
def test_admin_creates_a_semester(world):
    res = world.client.post(f"{A}/semesters", headers=world.auth(world.admin), json={
        "code": "2027-HK2", "name": "Học kỳ 2", "start_date": "2027-01-05", "end_date": "2027-05-30"})
    assert res.status_code == 201 and res.json()["status"] == "PLANNED"


def test_semester_must_end_after_it_starts(world):
    res = world.client.post(f"{A}/semesters", headers=world.auth(world.admin), json={
        "code": "X", "name": "X", "start_date": "2027-05-30", "end_date": "2027-01-05"})
    assert res.status_code == 422 and error_code(res) == "INVALID_SEMESTER_DATES"


def test_duplicate_semester_and_course_codes_are_409(world):
    headers = world.auth(world.admin)
    res = world.client.post(f"{A}/semesters", headers=headers, json={
        "code": "2026-HK1", "name": "Trùng", "start_date": "2026-01-01", "end_date": "2026-05-01"})
    assert res.status_code == 409 and res.json()["message"] == "Mã học kỳ đã tồn tại."
    res = world.client.post(f"{A}/courses", headers=headers, json={"course_code": "INT1448", "course_name": "Trùng", "credits": 3})
    assert res.status_code == 409 and res.json()["message"] == "Mã môn học đã tồn tại."


def test_only_admin_manages_the_catalogue(world):
    res = world.client.post(f"{A}/courses", headers=world.auth(world.lecturer),
                            json={"course_code": "INT9999", "course_name": "Môn mới", "credits": 3})
    assert res.status_code == 403
    assert world.client.get(f"{A}/semesters", headers=world.auth(world.student)).status_code == 403
    # Everyone signed in can read the course list.
    assert world.client.get(f"{A}/courses", headers=world.auth(world.student)).status_code == 200


def test_semester_or_course_in_use_cannot_be_deleted(world):
    headers = world.auth(world.admin)
    res = world.client.delete(f"{A}/semesters/{world.semester_.id}", headers=headers)
    assert res.status_code == 409 and "ca học" in res.json()["message"]
    res = world.client.delete(f"{A}/courses/{world.course_.id}", headers=headers)
    assert res.status_code == 409


def test_time_slots_are_the_three_fixed_slots(world):
    res = world.client.get(f"{A}/time-slots", headers=world.auth(world.student))
    assert res.status_code == 200
    text = str(res.json())
    assert "07:00" in text and "13:00" in text and "18:00" in text


# ─── Ca học & timetable ─────────────────────────────────────────────────────
def test_creating_a_section_with_a_slot_generates_its_sessions(world):
    res = world.client.post(f"{A}/sections", headers=world.auth(world.admin), json=_section_payload(world))
    assert res.status_code == 201
    section_id = res.json()["id"]
    sessions = world.query(AttendanceSession, section_id=section_id)
    assert sessions, "a weekly slot must create the semester's sessions"
    assert all(s.status == SessionStatusEnum.SCHEDULED for s in sessions)
    # Monday morning (07:00 local) every time, numbered 1..n.
    assert sorted(s.session_no for s in sessions) == list(range(1, len(sessions) + 1))
    assert all((s.scheduled_end_at - s.scheduled_start_at) == timedelta(hours=3) for s in sessions)
    # The lecturer is told about the new assignment.
    assert world.query(Notification, user_id=world.lecturer.id)


def test_a_lecturer_cannot_teach_two_sections_in_the_same_slot(world):
    headers = world.auth(world.admin)
    assert world.client.post(f"{A}/sections", headers=headers, json=_section_payload(world)).status_code == 201
    res = world.client.post(f"{A}/sections", headers=headers, json=_section_payload(world, section_code="N10", room="C303"))
    assert res.status_code == 409 and "Giảng viên đã dạy ca" in res.json()["message"]


def test_a_room_cannot_host_two_sections_in_the_same_slot(world):
    headers = world.auth(world.admin)
    assert world.client.post(f"{A}/sections", headers=headers, json=_section_payload(world)).status_code == 201
    res = world.client.post(f"{A}/sections", headers=headers, json=_section_payload(
        world, section_code="N11", lecturer_id=world.other_lecturer.id, room=" b202 "))
    assert res.status_code == 409 and "phòng b202" in res.json()["message"].lower()


def test_weekday_and_slot_go_together(world):
    res = world.client.post(f"{A}/sections", headers=world.auth(world.admin), json=_section_payload(world, slot=None))
    assert res.status_code == 422 and res.json()["message"] == "Chọn cả thứ và ca học"


def test_duplicate_section_code_in_a_semester_is_409(world):
    res = world.client.post(f"{A}/sections", headers=world.auth(world.admin),
                            json=_section_payload(world, section_code="INT1448-N1", weekday=None, slot=None))
    assert res.status_code == 409 and error_code(res) == "DUPLICATE_SECTION"


def test_moving_a_section_to_another_slot_regenerates_future_sessions(world):
    headers = world.auth(world.admin)
    section_id = world.client.post(f"{A}/sections", headers=headers, json=_section_payload(world)).json()["id"]
    res = world.client.patch(f"{A}/sections/{section_id}", headers=headers, json={"weekday": 2, "slot": 2})
    assert res.status_code == 200 and (res.json()["weekday"], res.json()["slot"]) == (2, 2)
    starts = [s.scheduled_start_at for s in world.query(AttendanceSession, section_id=section_id)]
    assert starts and all(s.hour == 6 for s in starts)  # 13:00 local (UTC+7) is 06:00 UTC


def test_only_admin_reassigns_the_lecturer(world):
    res = world.client.patch(f"{A}/sections/{world.section_.id}", headers=world.auth(world.lecturer),
                             json={"lecturer_id": world.other_lecturer.id})
    assert res.status_code == 403


def test_lecturer_sees_only_their_sections_and_student_only_enrolled_ones(world):
    other = world.section(world.course_, world.semester_, world.other_lecturer, code="INT1448-N2", room="A102")
    mine = world.client.get(f"{A}/sections", headers=world.auth(world.lecturer)).json()
    assert [s["id"] for s in mine] == [world.section_.id]
    theirs = world.client.get(f"{A}/sections", headers=world.auth(world.student)).json()
    assert other.id not in [s["id"] for s in theirs] and world.section_.id in [s["id"] for s in theirs]


def test_another_lecturers_section_is_forbidden(world):
    res = world.client.get(f"{A}/sections/{world.section_.id}/enrollments", headers=world.auth(world.other_lecturer))
    assert res.status_code == 403 and error_code(res) == "FORBIDDEN"


def test_section_with_attendance_cannot_be_deleted_but_an_empty_one_can(world):
    from app.models.attendance import AttendanceRecord
    session = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    with world.db_factory() as db:
        db.add(AttendanceRecord(session_id=session.id, student_id=world.student.id))
        db.commit()
    headers = world.auth(world.admin)
    res = world.client.delete(f"{A}/sections/{world.section_.id}", headers=headers)
    assert res.status_code == 409 and "điểm danh" in res.json()["message"]
    empty = world.section(world.course_, world.semester_, world.other_lecturer, code="TRONG", room="Z9")
    assert world.client.delete(f"{A}/sections/{empty.id}", headers=headers).status_code == 204


# ─── Rosters ────────────────────────────────────────────────────────────────
def test_enrolling_a_student_twice_is_409(world):
    url = f"{A}/sections/{world.section_.id}/enrollments"
    headers = world.auth(world.lecturer)
    res = world.client.post(url, headers=headers, json={"student_id": world.outsider.id})
    assert res.status_code == 201 and res.json()["status"] == "ENROLLED"
    res = world.client.post(url, headers=headers, json={"student_id": world.outsider.id})
    assert res.status_code == 409 and res.json()["message"] == "Sinh viên đã đăng ký lớp học phần này."


def test_unenrolling_removes_the_student_from_the_roster(world):
    url = f"{A}/sections/{world.section_.id}/enrollments"
    headers = world.auth(world.admin)
    assert world.client.delete(f"{url}/{world.student2.id}", headers=headers).status_code == 204
    roster = {e["student_id"] for e in world.client.get(url, headers=headers).json() if e["status"] == "ENROLLED"}
    assert world.student2.id not in roster
    assert world.client.delete(f"{url}/{world.student2.id}", headers=headers).status_code in (204, 404)
    assert world.client.delete(f"{url}/99999", headers=headers).status_code == 404


def test_administrative_class_crud_and_bulk_enrolment(world):
    headers = world.auth(world.admin)
    res = world.client.post(f"{A}/student-classes", headers=headers, json={"code": "RA25", "name": "Lớp RA25"})
    assert res.status_code == 201
    class_id = res.json()["id"]
    assert world.client.post(f"{A}/student-classes", headers=headers, json={"code": "RA25"}).status_code == 409
    for student in (world.student, world.outsider):
        assert world.client.post(f"{A}/student-classes/{class_id}/students/{student.id}", headers=headers).status_code == 204
    assert world.get(Student, world.outsider.id).administrative_class == "RA25"

    res = world.client.post(f"{A}/sections/{world.section_.id}/classes/RA25", headers=world.auth(world.lecturer))
    # sv.son was already enrolled; only the outsider is added.
    assert res.status_code == 200 and res.json() == {"class_code": "RA25", "added_count": 1, "total_class_students": 2}
    enrolled = world.query(Enrollment, section_id=world.section_.id, status=EnrollmentStatusEnum.ENROLLED)
    assert world.outsider.id in {e.student_id for e in enrolled}

    res = world.client.post(f"{A}/sections/{world.section_.id}/classes/KHONGCO", headers=headers)
    assert res.status_code == 404 and "KHONGCO" in res.json()["message"]


def test_renaming_an_administrative_class_moves_its_students(world):
    headers = world.auth(world.admin)
    class_id = world.client.post(f"{A}/student-classes", headers=headers, json={"code": "RA25"}).json()["id"]
    world.client.post(f"{A}/student-classes/{class_id}/students/{world.student.id}", headers=headers)
    assert world.client.patch(f"{A}/student-classes/{class_id}", headers=headers, json={"code": "RA25A"}).status_code == 200
    assert world.get(Student, world.student.id).administrative_class == "RA25A"
    assert world.client.delete(f"{A}/student-classes/{class_id}", headers=headers).status_code == 204
    assert world.get(Student, world.student.id).administrative_class is None


def test_section_overview_counts_the_roster(world):
    res = world.client.get(f"{A}/sections/{world.section_.id}/overview", headers=world.auth(world.lecturer))
    assert res.status_code == 200
    assert "RA25018" in str(res.json()) and "RA25001" in str(res.json())


def test_students_cannot_change_rosters(world):
    res = world.client.post(f"{A}/sections/{world.section_.id}/enrollments", headers=world.auth(world.student),
                            json={"student_id": world.outsider.id})
    assert res.status_code == 403


def test_semester_update_validates_dates(world):
    headers = world.auth(world.admin)
    today = date.today()
    res = world.client.patch(f"{A}/semesters/{world.semester_.id}", headers=headers,
                             json={"end_date": str(today - timedelta(days=365))})
    assert res.status_code == 422
    res = world.client.patch(f"{A}/semesters/{world.semester_.id}", headers=headers, json={"name": "HK1 sửa"})
    assert res.status_code == 200 and res.json()["name"] == "HK1 sửa"
    assert world.client.patch(f"{A}/semesters/99999", headers=headers, json={"name": "x"}).status_code == 404


def test_lecturer_resolves_students_by_code(world):
    res = world.client.get("/api/v1/users/", params={"query": "RA25", "role": "STUDENT"}, headers=world.auth(world.lecturer))
    assert res.status_code == 200 and len(res.json()) == 3
    assert all(u["role"] == RoleEnum.STUDENT.value for u in res.json())
