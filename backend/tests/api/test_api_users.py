"""Account management by the admin, through the HTTP API."""
from conftest import PASSWORD, error_code

from app.models.user import RoleEnum, User, UserStatusEnum

USERS = "/api/v1/users/"


def _student_payload(username="sv.moi", code="RA25100", email=None):
    return {
        "username": username, "email": email or f"{username}@test.edu.vn", "password": "Eduface@2026",
        "full_name": "Sinh Viên Mới", "role": "STUDENT", "student": {"student_code": code},
    }


def test_admin_creates_a_student_who_can_then_sign_in(world):
    res = world.client.post(USERS, json=_student_payload(), headers=world.auth(world.admin))
    assert res.status_code == 201
    assert res.json()["student_profile"]["student_code"] == "RA25100"
    login = world.client.post("/api/v1/auth/login", data={"username": "RA25100", "password": "Eduface@2026"})
    assert login.status_code == 200


def test_admin_creates_a_lecturer(world):
    payload = {"username": "gv.moi", "email": "gv.moi@test.edu.vn", "password": "Eduface@2026", "full_name": "GV Mới",
               "role": "LECTURER", "lecturer": {"lecturer_code": "GV-09", "academic_title": "ThS."}}
    res = world.client.post(USERS, json=payload, headers=world.auth(world.admin))
    assert res.status_code == 201 and res.json()["lecturer_profile"]["lecturer_code"] == "GV-09"


def test_duplicates_are_409_with_a_vietnamese_reason(world):
    headers = world.auth(world.admin)
    res = world.client.post(USERS, json=_student_payload(username="sv.son"), headers=headers)
    assert res.status_code == 409 and res.json()["message"] == "Tên đăng nhập đã tồn tại"
    res = world.client.post(USERS, json=_student_payload(username="sv.x", email="sv.son@test.edu.vn"), headers=headers)
    assert res.status_code == 409 and res.json()["message"] == "Email đã được sử dụng"
    res = world.client.post(USERS, json=_student_payload(username="sv.y", code="RA25018"), headers=headers)
    assert res.status_code == 409 and error_code(res) == "STUDENT_CODE_ALREADY_EXISTS"
    # Nothing half-created by the refused requests.
    assert not world.query(User, username="sv.y")


def test_student_role_needs_a_student_code(world):
    payload = _student_payload()
    payload.pop("student")
    res = world.client.post(USERS, json=payload, headers=world.auth(world.admin))
    assert res.status_code == 422 and res.json()["message"] == "Tài khoản sinh viên cần có mã sinh viên"


def test_admin_accounts_cannot_be_created_through_the_api(world):
    payload = {**_student_payload(), "role": "ADMIN"}
    payload.pop("student")
    assert world.client.post(USERS, json=payload, headers=world.auth(world.admin)).status_code == 403


def test_only_admins_create_accounts(world):
    for user in (world.lecturer, world.student):
        res = world.client.post(USERS, json=_student_payload(), headers=world.auth(user))
        assert res.status_code == 403 and error_code(res) == "FORBIDDEN"


def test_list_is_paged_with_a_total_and_searchable(world):
    headers = world.auth(world.admin)
    res = world.client.get(USERS, params={"limit": 2}, headers=headers)
    assert res.status_code == 200 and len(res.json()) == 2
    assert int(res.headers["X-Total-Count"]) == 6  # admin, 2 lecturers, 3 students
    res = world.client.get(USERS, params={"query": "RA25018"}, headers=headers)
    assert [u["username"] for u in res.json()] == ["sv.son"]
    res = world.client.get(USERS, params={"role": "LECTURER"}, headers=headers)
    assert {u["username"] for u in res.json()} == {"gv.the", "gv.hieu"}


def test_lecturer_sees_students_only_and_student_sees_nothing(world):
    res = world.client.get(USERS, headers=world.auth(world.lecturer))
    roles = {u["role"] for u in res.json()}
    assert res.status_code == 200 and "ADMIN" not in roles
    assert {u["username"] for u in res.json() if u["role"] == "LECTURER"} == {"gv.the"}
    assert world.client.get(USERS, headers=world.auth(world.student)).status_code == 403


def test_locking_an_account_signs_it_out_immediately(world):
    student_headers = world.auth(world.student)
    assert world.client.get("/api/v1/auth/me", headers=student_headers).status_code == 200
    res = world.client.patch(f"{USERS}{world.student.id}", json={"status": "LOCKED"}, headers=world.auth(world.admin))
    assert res.status_code == 200 and res.json()["status"] == "LOCKED"
    assert world.client.get("/api/v1/auth/me", headers=student_headers).status_code == 401
    login = world.client.post("/api/v1/auth/login", data={"username": "sv.son", "password": PASSWORD})
    assert login.status_code == 400 and error_code(login) == "ACCOUNT_LOCKED"


def test_admin_cannot_lock_themself(world):
    res = world.client.patch(f"{USERS}{world.admin.id}", json={"status": "LOCKED"}, headers=world.auth(world.admin))
    assert res.status_code == 400


def test_reset_password_replaces_the_old_one(world):
    res = world.client.post(f"{USERS}{world.student.id}/reset-password", json={"new_password": "MatKhauReset@2026"},
                            headers=world.auth(world.admin))
    assert res.status_code == 204
    login = lambda pw: world.client.post("/api/v1/auth/login", data={"username": "sv.son", "password": pw})  # noqa: E731
    assert login(PASSWORD).status_code == 401
    assert login("MatKhauReset@2026").status_code == 200


def test_delete_disables_the_account_but_keeps_its_history(world):
    res = world.client.delete(f"{USERS}{world.student.id}", headers=world.auth(world.admin))
    assert res.status_code == 204
    assert world.get(User, world.student.id).status == UserStatusEnum.LOCKED


def test_student_reads_only_their_own_account(world):
    headers = world.auth(world.student)
    assert world.client.get(f"{USERS}{world.student.id}", headers=headers).status_code == 200
    assert world.client.get(f"{USERS}{world.student2.id}", headers=headers).status_code == 403


def test_lecturer_cannot_read_an_admin_account(world):
    res = world.client.get(f"{USERS}{world.admin.id}", headers=world.auth(world.lecturer))
    assert res.status_code == 403


def test_unknown_user_is_404_in_vietnamese(world):
    res = world.client.get(f"{USERS}99999", headers=world.auth(world.admin))
    assert res.status_code == 404 and res.json()["message"] == "Không tìm thấy tài khoản"


def test_role_of_an_account_is_fixed(world):
    res = world.client.patch(f"{USERS}{world.student.id}", json={"role": "LECTURER"}, headers=world.auth(world.admin))
    assert res.status_code == 403
    assert world.get(User, world.student.id).role == RoleEnum.STUDENT
