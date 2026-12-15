from pydantic import BaseModel, EmailStr, Field, ValidationError

from app.core.exceptions import describe_validation_error


class Form(BaseModel):
    email: EmailStr
    password: str = Field(min_length=12)
    full_name: str


def first_error(**data):
    try:
        Form(**data)
    except ValidationError as exc:
        return exc.errors()[0] | {"loc": ("body",) + exc.errors()[0]["loc"]}
    raise AssertionError("expected a validation error")


def test_bad_email_names_the_field():
    msg = describe_validation_error(first_error(email="son.hv.ptit@edu", password="x" * 12, full_name="A"))
    assert msg == "Dữ liệu không hợp lệ — Email: không đúng định dạng (ví dụ: ten@truong.edu.vn)"


def test_short_password_gives_the_minimum_and_not_the_value():
    msg = describe_validation_error(first_error(email="a@b.edu.vn", password="short-pass", full_name="A"))
    assert "Mật khẩu: quá ngắn (tối thiểu 12 ký tự)" in msg
    assert "short-pass" not in msg


def test_missing_field():
    msg = describe_validation_error(first_error(email="a@b.edu.vn", password="x" * 12))
    assert msg.endswith("Họ và tên: bắt buộc phải nhập")
