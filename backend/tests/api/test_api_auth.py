"""Sign-in, session tokens, lockout and password change through the real HTTP API."""
from app.core.config import settings
from app.models.user import RoleEnum, UserStatusEnum

from conftest import PASSWORD, error_code

LOGIN = "/api/v1/auth/login"


def _login(client, username, password=PASSWORD):
    return client.post(LOGIN, data={"username": username, "password": password})


def test_login_by_username_returns_a_token_and_sets_cookies(world):
    res = _login(world.client, "sv.son")
    assert res.status_code == 200
    assert res.json()["token_type"] == "bearer" and res.json()["access_token"]
    assert "refresh_token" in res.cookies and "csrf_token" in res.cookies


def test_login_by_student_code_in_any_case(world):
    assert _login(world.client, "ra25018").status_code == 200
    assert _login(world.client, "GV-01").status_code == 200


def test_wrong_password_is_answered_in_plain_vietnamese(world):
    res = _login(world.client, "sv.son", "sai-mat-khau")
    assert res.status_code == 401
    assert error_code(res) == "BAD_CREDENTIALS"
    assert res.json()["message"] == "Tên đăng nhập hoặc mật khẩu không đúng."


def test_unknown_account_gets_the_same_answer_as_a_wrong_password(world):
    res = _login(world.client, "khong-ton-tai", "abc")
    assert res.status_code == 401 and error_code(res) == "BAD_CREDENTIALS"


def test_account_is_locked_after_repeated_failures(world, monkeypatch):
    monkeypatch.setattr(settings, "LOGIN_MAX_FAILURES", 3)
    for _ in range(3):
        assert _login(world.client, "sv.son", "sai").status_code == 401
    # Even the right password is refused while locked; switching to the code does not help.
    res = _login(world.client, "RA25018")
    assert res.status_code == 429
    assert error_code(res) == "LOGIN_LOCKED"
    assert "phút" in res.json()["message"]


def test_successful_login_resets_the_failure_counter(world, monkeypatch):
    monkeypatch.setattr(settings, "LOGIN_MAX_FAILURES", 3)
    _login(world.client, "sv.son", "sai")
    _login(world.client, "sv.son", "sai")
    assert _login(world.client, "sv.son").status_code == 200
    _login(world.client, "sv.son", "sai")
    _login(world.client, "sv.son", "sai")
    assert _login(world.client, "sv.son").status_code == 200


def test_locked_account_cannot_sign_in(world):
    world.user(RoleEnum.STUDENT, "sv.khoa", status=UserStatusEnum.LOCKED)
    res = _login(world.client, "sv.khoa")
    assert res.status_code == 400 and error_code(res) == "ACCOUNT_LOCKED"


def test_me_returns_the_profile_of_the_token_owner(world):
    res = world.client.get("/api/v1/auth/me", headers=world.auth(world.student))
    assert res.status_code == 200
    body = res.json()
    assert body["role"] == "STUDENT" and body["student_profile"]["student_code"] == "RA25018"
    assert body["has_face_registered"] is False


def test_requests_without_or_with_a_forged_token_are_401(world):
    assert world.client.get("/api/v1/auth/me").status_code == 401
    res = world.client.get("/api/v1/auth/me", headers={"Authorization": "Bearer abc.def.ghi"})
    assert res.status_code == 401 and error_code(res) == "SESSION_EXPIRED"


def test_logout_revokes_the_access_token_at_once(world):
    client = world.client
    token = _login(client, "sv.son").json()["access_token"]
    headers = {"Authorization": f"Bearer {token}", "X-CSRF-Token": client.cookies.get("csrf_token")}
    assert client.get("/api/v1/auth/me", headers=headers).status_code == 200
    assert client.post("/api/v1/auth/logout", headers=headers).status_code == 204
    assert client.get("/api/v1/auth/me", headers=headers).status_code == 401


def test_logout_without_the_csrf_header_is_refused(world):
    client = world.client
    _login(client, "sv.son")
    assert client.post("/api/v1/auth/logout").status_code == 403


def test_refresh_rotates_the_refresh_token_and_detects_reuse(world):
    client = world.client
    _login(client, "sv.son")
    old_refresh = client.cookies.get("refresh_token")
    res = client.post("/api/v1/auth/refresh", headers={"X-CSRF-Token": client.cookies.get("csrf_token")})
    assert res.status_code == 200 and res.json()["access_token"]
    assert client.cookies.get("refresh_token") != old_refresh
    # Replaying the old (stolen) refresh token signs every session out.
    client.cookies.clear()
    from app.core.csrf import generate_csrf_token
    csrf = generate_csrf_token(old_refresh)
    client.cookies.set("refresh_token", old_refresh, path="/api/v1/auth")
    client.cookies.set("csrf_token", csrf, path="/")
    res = client.post("/api/v1/auth/refresh", headers={"X-CSRF-Token": csrf})
    assert res.status_code == 401
    from app.models.token import RefreshToken
    assert all(t.revoked_at is not None for t in world.query(RefreshToken, user_id=world.student.id))


def test_change_password_checks_the_current_one_and_signs_out(world):
    client = world.client
    headers = world.auth(world.student)
    res = client.post("/api/v1/auth/change-password", headers=headers,
                      json={"current_password": "sai-roi", "new_password": "MatKhauMoi@2026"})
    assert res.status_code == 400 and res.json()["message"] == "Mật khẩu hiện tại không đúng"
    res = client.post("/api/v1/auth/change-password", headers=headers,
                      json={"current_password": PASSWORD, "new_password": "sv.son-Moi@2026"})
    assert res.status_code == 400 and "tên đăng nhập" in res.json()["message"]
    res = client.post("/api/v1/auth/change-password", headers=headers,
                      json={"current_password": PASSWORD, "new_password": "MatKhauMoi@2026"})
    assert res.status_code == 204
    assert client.get("/api/v1/auth/me", headers=headers).status_code == 401
    assert _login(client, "sv.son", PASSWORD).status_code == 401
    assert _login(client, "sv.son", "MatKhauMoi@2026").status_code == 200


def test_ws_ticket_is_single_use(world):
    from app.services import token_store
    res = world.client.post("/api/v1/auth/ws-ticket", headers=world.auth(world.student))
    assert res.status_code == 200
    ticket = res.json()["ticket"]
    assert token_store.consume_ws_ticket(ticket) == world.student.id
    assert token_store.consume_ws_ticket(ticket) is None


def test_owner_token_is_refused_outside_owner_routes(world):
    owner = world.user(RoleEnum.OWNER, "owner")
    res = world.client.get("/api/v1/academic/courses", headers=world.auth(owner))
    assert res.status_code == 403
    assert world.client.get("/api/v1/auth/me", headers=world.auth(owner)).status_code == 200
