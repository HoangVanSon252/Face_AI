"""Room scanner (phone kiosk): admin setup, pairing, room state and face check-in."""
from conftest import NO_FACE_IMAGE, face_image

from app.models.attendance import AttendanceRecord, SessionStatusEnum
from app.models.scanner import ScannerDevice

SCANNERS = "/api/v1/scanners"
KIOSK = "/api/v1/kiosk"


def _enroll(world, student):
    res = world.client.post(f"/api/v1/students/{student.id}/face-profiles", headers=world.auth(student), json={
        "consent": True, "samples": [{"image_base64": face_image(student.username)} for _ in range(3)]})
    assert res.status_code == 201


def _paired_device(world, room="A101"):
    created = world.client.post(SCANNERS, headers=world.auth(world.admin),
                                json={"name": "Máy cửa A101", "room": room, "exit_pin": "2468"})
    assert created.status_code == 201
    res = world.client.post(f"{KIOSK}/pair", json={"code": created.json()["pairing_code"]})
    assert res.status_code == 200
    return created.json()["id"], {"X-Device-Token": res.json()["device_token"]}


def _scan(world, device_headers, image):
    return world.client.post(f"{KIOSK}/recognitions", json={"image_base64": image}, headers=device_headers)


def test_admin_creates_a_device_with_a_six_digit_code(world):
    res = world.client.post(SCANNERS, headers=world.auth(world.admin), json={"name": "Máy A101", "room": "A101", "exit_pin": "2468"})
    assert res.status_code == 201
    body = res.json()
    assert len(body["pairing_code"]) == 6 and body["pairing_code"].isdigit()
    assert body["paired"] is False and body["pairing_pending"] is True
    # Neither the code nor the PIN is stored in clear.
    device = world.get(ScannerDevice, body["id"])
    assert body["pairing_code"] not in (device.pairing_code_hash or "") and device.exit_pin_hash != "2468"


def test_rooms_to_pick_from_come_from_the_timetable(world):
    world.section(world.course_, world.semester_, world.other_lecturer, code="X1", room=" B202 ")
    res = world.client.get(f"{SCANNERS}/rooms", headers=world.auth(world.admin))
    assert res.status_code == 200 and res.json() == ["A101", "B202"]


def test_only_admins_manage_devices(world):
    for user in (world.lecturer, world.student):
        assert world.client.post(SCANNERS, headers=world.auth(user), json={"name": "Máy", "room": "A101", "exit_pin": "1234"}).status_code == 403
        assert world.client.get(SCANNERS, headers=world.auth(user)).status_code == 403


def test_a_pairing_code_works_once(world):
    code = world.client.post(SCANNERS, headers=world.auth(world.admin),
                             json={"name": "Máy A101", "room": "A101", "exit_pin": "2468"}).json()["pairing_code"]
    assert world.client.post(f"{KIOSK}/pair", json={"code": code}).status_code == 200
    res = world.client.post(f"{KIOSK}/pair", json={"code": code})
    assert res.status_code == 400 and res.json()["message"] == "Mã ghép nối không đúng hoặc đã hết hạn"


def test_wrong_or_malformed_codes_are_refused(world):
    assert world.client.post(f"{KIOSK}/pair", json={"code": "000000"}).status_code == 400
    assert world.client.post(f"{KIOSK}/pair", json={"code": "12ab56"}).status_code == 422


def test_idle_room_shows_the_next_session(world):
    _, device = _paired_device(world)
    world.session(world.section_, start_offset_min=60)
    res = world.client.get(f"{KIOSK}/state", params={"battery": 77}, headers=device)
    assert res.status_code == 200
    body = res.json()
    assert body["session"] is None and body["upcoming"]["section_code"] == "INT1448-N1"
    assert body["device"]["room"] == "A101"
    devices = world.client.get(SCANNERS, headers=world.auth(world.admin)).json()
    assert devices[0]["online"] is True and devices[0]["battery_percent"] == 77


def test_kiosk_follows_the_open_session_of_its_room_ignoring_case_and_spaces(world):
    _, device = _paired_device(world, room=" a 101 ")
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    body = world.client.get(f"{KIOSK}/state", headers=device).json()
    assert body["session"]["id"] == session.id and body["session"]["course_name"] == "Phát triển phần mềm"


def test_scanning_with_no_open_session_is_idle(world):
    _, device = _paired_device(world)
    body = _scan(world, device, face_image("sv.son")).json()
    assert body == {"result": "idle", "message": "Chưa mở điểm danh ở phòng này"}


def test_kiosk_check_in_ok_then_already(world):
    _enroll(world, world.student)
    device_id, device = _paired_device(world)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    body = _scan(world, device, face_image("sv.son")).json()
    assert body["result"] == "ok" and body["name"] == "Hoàng Văn Sơn" and body["student_code"] == "RA25018"
    assert body["status"] == "Có mặt" and body["message"] == "Điểm danh thành công"
    record = world.query(AttendanceRecord, session_id=session.id)[0]
    assert record.scanner_device_id == device_id
    again = _scan(world, device, face_image("sv.son")).json()
    assert again["result"] == "already" and again["name"] == "Hoàng Văn Sơn"


def test_kiosk_unknown_face_and_no_face(world):
    _enroll(world, world.student)
    _, device = _paired_device(world)
    world.session(world.section_, status=SessionStatusEnum.OPEN)
    assert _scan(world, device, face_image("nguoi.la")).json()["result"] == "unmatched"
    assert _scan(world, device, face_image("sv.son", liveness=0.1)).json()["result"] == "unmatched"
    hint = _scan(world, device, NO_FACE_IMAGE).json()
    assert hint == {"result": "retry", "message": "Không thấy khuôn mặt trong ảnh"}


def test_kiosk_uncertain_liveness_waits_for_the_lecturer(world):
    _enroll(world, world.student)
    _, device = _paired_device(world)
    world.session(world.section_, status=SessionStatusEnum.OPEN)
    body = _scan(world, device, face_image("sv.son", liveness=0.65)).json()
    assert body["result"] == "review" and body["message"] == "Đã ghi nhận, chờ giảng viên xác nhận"


def test_kiosk_in_another_room_does_not_see_the_session(world):
    _enroll(world, world.student)
    _, device = _paired_device(world, room="C303")
    world.session(world.section_, status=SessionStatusEnum.OPEN)
    assert _scan(world, device, face_image("sv.son")).json()["result"] == "idle"


def test_a_device_token_opens_nothing_else(world):
    _, device = _paired_device(world)
    assert world.client.get("/api/v1/auth/me", headers=device).status_code == 401
    assert world.client.get(SCANNERS, headers=device).status_code == 401
    assert world.client.get(f"{KIOSK}/state").status_code == 401


def test_revoked_device_is_cut_off_and_can_be_paired_again(world):
    device_id, device = _paired_device(world)
    admin = world.auth(world.admin)
    assert world.client.post(f"{SCANNERS}/{device_id}/revoke", headers=admin).json()["paired"] is False
    res = world.client.get(f"{KIOSK}/state", headers=device)
    assert res.status_code == 401 and "thu hồi" in res.json()["message"]
    code = world.client.post(f"{SCANNERS}/{device_id}/pairing-code", headers=admin).json()["pairing_code"]
    assert world.client.post(f"{KIOSK}/pair", json={"code": code}).status_code == 200


def test_leaving_kiosk_mode_needs_the_pin(world):
    _, device = _paired_device(world)
    res = world.client.post(f"{KIOSK}/unpair", json={"pin": "1111"}, headers=device)
    assert res.status_code == 403 and res.json()["message"] == "Mã PIN không đúng"
    assert world.client.post(f"{KIOSK}/unpair", json={"pin": "2468"}, headers=device).json() == {"ok": True}
    assert world.client.get(f"{KIOSK}/state", headers=device).status_code == 401


def test_lecturer_sees_whether_the_rooms_scanner_is_online(world):
    _, device = _paired_device(world)
    world.client.get(f"{KIOSK}/state", headers=device)
    session = world.session(world.section_, status=SessionStatusEnum.OPEN)
    res = world.client.get(f"{SCANNERS}/for-session/{session.id}", headers=world.auth(world.lecturer))
    assert res.status_code == 200 and res.json()["room"] == "A101"
    assert [d["online"] for d in res.json()["devices"]] == [True]
    assert world.client.get(f"{SCANNERS}/for-session/{session.id}", headers=world.auth(world.other_lecturer)).status_code == 403


def test_deleting_a_device(world):
    device_id, device = _paired_device(world)
    assert world.client.delete(f"{SCANNERS}/{device_id}", headers=world.auth(world.admin)).status_code == 204
    assert world.client.get(f"{KIOSK}/state", headers=device).status_code == 401
    assert world.client.delete(f"{SCANNERS}/{device_id}", headers=world.auth(world.admin)).status_code == 404
