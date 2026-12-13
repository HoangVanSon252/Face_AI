"""Errors reach people as plain Vietnamese, never as internals."""
from app.core.user_messages import to_user_message


def test_known_details_get_their_own_sentence_and_code():
    assert to_user_message(403, "Inactive or locked user") == (
        "Tài khoản của bạn đã bị khóa hoặc vô hiệu hóa. Hãy liên hệ quản trị viên.", "ACCOUNT_LOCKED")
    assert to_user_message(503, "AI service is busy")[1] == "AI_BUSY"
    assert to_user_message(404, "Active face profile not found")[0] == "Sinh viên chưa đăng ký khuôn mặt."


def test_formatted_details_keep_their_numbers():
    message, code = to_user_message(429, "Too many failed sign-in attempts. Try again in 15 minutes.")
    assert message == "Bạn đã nhập sai quá nhiều lần. Vui lòng thử lại sau 15 phút." and code == "LOGIN_LOCKED"


def test_vietnamese_details_pass_through():
    assert to_user_message(409, "Mã giảng viên đã tồn tại") == ("Mã giảng viên đã tồn tại", None)


def test_unknown_technical_details_never_leak():
    for status, detail in [(404, "Not Found"), (422, "image_base64 is not a valid JPEG"), (500, "KeyError: 'x'"),
                           (405, "Method Not Allowed"), (400, {"loc": ["body"]})]:
        message, _ = to_user_message(status, detail)
        assert message.isascii() is False and "image_base64" not in message and "Error" not in message


def test_api_errors_are_translated_in_responses():
    from fastapi.testclient import TestClient
    from app.main import app

    response = TestClient(app).get("/api/v1/no-such-endpoint", headers={"host": "localhost"})
    assert response.status_code == 404
    assert response.json()["message"] == "Không tìm thấy dữ liệu. Có thể nó đã bị xóa."


def test_face_server_details_become_photo_advice():
    assert to_user_message(422, "No face detected")[0].startswith("Không thấy khuôn mặt")
    assert "một người" in to_user_message(422, "Exactly one face must be present in the image")[0]
    assert to_user_message(422, "Image must be at least 80x80 pixels")[0] == "Ảnh bị lỗi hoặc quá nhỏ. Hãy chụp lại."
