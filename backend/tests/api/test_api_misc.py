"""Notifications, project tasks, the owner console, audit logs and profile lookups."""
from conftest import PASSWORD

from app.models.attendance import AttendanceRecord, ReviewStatusEnum, SessionStatusEnum
from app.models.notification import Notification
from app.models.user import RoleEnum


def _notify(world, user, n=1):
    with world.db_factory() as db:
        for i in range(n):
            db.add(Notification(user_id=user.id, kind="TEST", title=f"Thông báo {i}", is_read=False))
        db.commit()


# ─── Notifications ──────────────────────────────────────────────────────────
def test_notifications_are_private_and_can_be_marked_read(world):
    _notify(world, world.student, 3)
    _notify(world, world.student2, 1)
    headers = world.auth(world.student)
    body = world.client.get("/api/v1/notifications", headers=headers).json()
    assert len(body["items"]) == 3 and body["unread_count"] == 3
    first = body["items"][0]["id"]
    assert world.client.post(f"/api/v1/notifications/{first}/read", headers=headers).status_code == 204
    assert world.client.get("/api/v1/notifications", headers=headers).json()["unread_count"] == 2
    assert world.client.post("/api/v1/notifications/read-all", headers=headers).status_code == 204
    assert world.client.get("/api/v1/notifications", headers=headers).json()["unread_count"] == 0
    # Someone else's notification looks like it does not exist.
    theirs = world.query(Notification, user_id=world.student2.id)[0].id
    assert world.client.post(f"/api/v1/notifications/{theirs}/read", headers=headers).status_code == 404


# ─── Project tasks (admin board) ────────────────────────────────────────────
def test_admin_tracks_project_tasks(world):
    headers = world.auth(world.admin)
    res = world.client.post("/api/v1/project-tasks", headers=headers,
                            json={"title": "Lắp máy quét phòng A101", "priority": "HIGH", "assignee_user_id": world.lecturer.id})
    assert res.status_code == 201 and res.json()["status"] == "TODO"
    task_id = res.json()["id"]
    res = world.client.patch(f"/api/v1/project-tasks/{task_id}", headers=headers, json={"status": "DONE"})
    assert res.status_code == 200 and res.json()["status"] == "DONE"
    assert [t["id"] for t in world.client.get("/api/v1/project-tasks", headers=headers).json()] == [task_id]
    assert world.client.patch("/api/v1/project-tasks/99999", headers=headers, json={"status": "DONE"}).status_code == 404
    assert world.client.post("/api/v1/project-tasks", headers=headers, json={"title": "ab"}).status_code == 422
    assert world.client.get("/api/v1/project-tasks", headers=world.auth(world.lecturer)).status_code == 403


# ─── Owner console ──────────────────────────────────────────────────────────
def test_owner_creates_and_locks_an_admin(world):
    owner = world.user(RoleEnum.OWNER, "owner")
    headers = world.auth(owner)
    res = world.client.post("/api/v1/system/admins", headers=headers, json={
        "username": "admin.moi", "email": "admin.moi@test.edu.vn", "full_name": "Admin Mới", "password": "AdminMoi@2026!"})
    assert res.status_code == 201
    admin_id = res.json()["id"]
    login = world.client.post("/api/v1/auth/login", data={"username": "admin.moi", "password": "AdminMoi@2026!"})
    admin_token = {"Authorization": f"Bearer {login.json()['access_token']}"}
    assert world.client.get("/api/v1/academic/courses", headers=admin_token).status_code == 200

    res = world.client.patch(f"/api/v1/system/admins/{admin_id}/status", headers=headers, json={"status": "LOCKED"})
    assert res.status_code == 200 and res.json()["status"] == "LOCKED"
    assert world.client.get("/api/v1/academic/courses", headers=admin_token).status_code == 401

    dup = world.client.post("/api/v1/system/admins", headers=headers, json={
        "username": "admin.moi", "email": "x@test.edu.vn", "full_name": "X", "password": "AdminMoi@2026!"})
    assert dup.status_code == 409 and dup.json()["message"] == "Tên đăng nhập hoặc email đã tồn tại"
    overview = world.client.get("/api/v1/system/overview", headers=headers).json()
    assert overview["admins"] == {"total": 2, "active": 1, "locked": 1}
    assert overview["users"] == {"students": 3, "lecturers": 2}


def test_owner_resets_an_admin_password(world):
    owner = world.user(RoleEnum.OWNER, "owner")
    res = world.client.post(f"/api/v1/system/admins/{world.admin.id}/reset-password", headers=world.auth(owner),
                            json={"new_password": "AdminReset@2026!"})
    assert res.status_code == 204
    login = lambda pw: world.client.post("/api/v1/auth/login", data={"username": "admin", "password": pw})  # noqa: E731
    assert login(PASSWORD).status_code == 401 and login("AdminReset@2026!").status_code == 200
    assert world.client.post(f"/api/v1/system/admins/{world.student.id}/reset-password", headers=world.auth(owner),
                             json={"new_password": "AdminReset@2026!"}).status_code == 404


def test_admins_cannot_use_the_owner_console(world):
    for path in ("/api/v1/system/admins", "/api/v1/system/overview", "/api/v1/system/logs"):
        assert world.client.get(path, headers=world.auth(world.admin)).status_code == 403


def test_owner_log_records_requests_with_their_outcome(world):
    owner = world.user(RoleEnum.OWNER, "owner")
    world.client.get("/api/v1/sessions/99999", headers=world.auth(world.lecturer))  # a 404
    body = world.client.get("/api/v1/system/logs", headers=world.auth(owner), params={"outcome": "client_error"}).json()
    assert body["total"] >= 1 and any("/api/v1/sessions/99999" in str(item) for item in body["items"])
    summary = world.client.get("/api/v1/system/logs/summary", headers=world.auth(owner))
    assert summary.status_code == 200


def test_audit_log_keeps_who_did_what(world):
    world.client.post("/api/v1/academic/courses", headers=world.auth(world.admin),
                      json={"course_code": "INT2000", "course_name": "Môn mới", "credits": 2})
    res = world.client.get("/api/v1/audit-logs", headers=world.auth(world.admin))
    assert res.status_code == 200
    assert any(entry["action"] == "COURSE_CREATED" and entry["actor_user_id"] == world.admin.id for entry in res.json())
    assert world.client.get("/api/v1/audit-logs", headers=world.auth(world.lecturer)).status_code == 403


# ─── Lecturer workspace & profiles ──────────────────────────────────────────
def test_lecturer_review_queue_spans_all_their_sessions(world):
    first = world.session(world.section_, status=SessionStatusEnum.CLOSED)
    second = world.session(world.section_, status=SessionStatusEnum.OPEN)
    with world.db_factory() as db:
        db.add(AttendanceRecord(session_id=first.id, student_id=world.student.id, review_status=ReviewStatusEnum.PENDING))
        db.add(AttendanceRecord(session_id=second.id, student_id=world.student2.id, review_status=ReviewStatusEnum.PENDING))
        db.commit()
    mine = world.client.get("/api/v1/teaching/review-queue", headers=world.auth(world.lecturer))
    assert mine.status_code == 200 and len(mine.json()) == 2
    assert world.client.get("/api/v1/teaching/review-queue", headers=world.auth(world.other_lecturer)).json() == []


def test_student_and_lecturer_profiles(world):
    admin = world.auth(world.admin)
    res = world.client.get(f"/api/v1/students/{world.student.id}", headers=admin)
    assert res.status_code == 200 and res.json()["student_code"] == "RA25018"
    assert world.client.get("/api/v1/students/99999", headers=admin).status_code == 404
    res = world.client.patch(f"/api/v1/students/{world.student.id}", headers=admin,
                             json={"student_code": "RA25018", "major": "Kỹ thuật phần mềm"})
    assert res.status_code == 200 and res.json()["major"] == "Kỹ thuật phần mềm"
    lecturers = world.client.get("/api/v1/lecturers/", headers=world.auth(world.lecturer)).json()
    assert {l["lecturer_code"] for l in lecturers} == {"GV-01", "GV-02"}
    assert world.client.get("/api/v1/lecturers/", headers=world.auth(world.student)).status_code == 403
