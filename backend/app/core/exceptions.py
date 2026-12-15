from typing import List, Optional
from fastapi.responses import JSONResponse
from fastapi.exceptions import RequestValidationError
from starlette.exceptions import HTTPException as StarletteHTTPException
from fastapi import Request, status
from datetime import datetime

from app.core.user_messages import to_user_message
from app.schemas.common import utc_iso

# Vietnamese labels for the form fields users actually type into.
FIELD_LABELS = {
    "email": "Email", "password": "Mật khẩu", "new_password": "Mật khẩu mới",
    "current_password": "Mật khẩu hiện tại", "username": "Tên đăng nhập", "full_name": "Họ và tên",
    "student_code": "Mã sinh viên", "lecturer_code": "Mã giảng viên", "role": "Vai trò",
    "name": "Tên", "room": "Phòng học", "exit_pin": "Mã PIN", "code": "Mã",
    "date_of_birth": "Ngày sinh", "phone": "Số điện thoại",
    "scheduled_start_at": "Giờ bắt đầu", "scheduled_end_at": "Giờ kết thúc", "late_after_at": "Tính trễ sau",
}


def describe_validation_error(error: dict) -> str:
    """'Email: không đúng định dạng' instead of a bare 'invalid data'. Never echoes the input."""
    if not error:
        return "Dữ liệu không hợp lệ"
    field = next((str(p) for p in reversed(error.get("loc", ())) if isinstance(p, str) and p != "body"), "")
    label = FIELD_LABELS.get(field, field or "Dữ liệu")
    kind = error.get("type", "")
    ctx = error.get("ctx") or {}
    msg = str(error.get("msg", ""))
    if kind == "missing":
        reason = "bắt buộc phải nhập"
    elif "email" in msg.lower():
        reason = "không đúng định dạng (ví dụ: ten@truong.edu.vn)"
    elif kind == "string_too_short":
        reason = f"quá ngắn (tối thiểu {ctx.get('min_length', '?')} ký tự)"
    elif kind == "string_too_long":
        reason = f"quá dài (tối đa {ctx.get('max_length', '?')} ký tự)"
    elif kind == "string_pattern_mismatch":
        reason = "sai định dạng"
    elif kind in {"enum", "literal_error"}:
        reason = "giá trị không hợp lệ"
    elif kind == "value_error":
        reason = msg.removeprefix("Value error, ")
    else:
        reason = "không hợp lệ"
    return f"Dữ liệu không hợp lệ — {label}: {reason}"


# Lớp Exception tùy chỉnh để ném ra các lỗi có kiểm soát trong hệ thống
class APIException(Exception):
    def __init__(self, status_code: int, code: str, message: str, error: Optional[List] = None):
        self.status_code = status_code
        self.code = code
        self.message = message
        self.error = error

# Đăng ký các Handler bắt lỗi tập trung (Global Exception Handling)
def setup_exception_handler(app):
    @app.exception_handler(APIException)
    async def api_exception_handler(request: Request, exc: APIException):
        request.state.log_message = f"{exc.code}: {exc.message}"
        message, _ = to_user_message(exc.status_code, exc.message)
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "success": False,
                "code": exc.code,
                "message": message,
                "data": None,
                "error": exc.error,
                "time_stamp": utc_iso(datetime.utcnow())
            }
        )

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(request: Request, exc: RequestValidationError):
        errors = exc.errors()
        first_error = errors[0] if errors else {}
        location = ".".join(str(part) for part in first_error.get("loc", ()))
        # Field location and rule only: never the submitted value (it may be a password).
        request.state.log_message = f"Validation: {location} {first_error.get('msg', '')}".strip()
        message = describe_validation_error(first_error)
        return JSONResponse(
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
            content={
                "success": False,
                "code": "VALIDATION_ERROR",
                "message": message,
                "data": None,
                "error": {"type": first_error.get("type", "validation_error"), "message": message},
            }
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_exception_handler(request: Request, exc: StarletteHTTPException):
        request.state.log_message = str(exc.detail)
        message, code = to_user_message(exc.status_code, exc.detail)
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "success": False,
                "code": code or "HTTP_EXCEPTION",
                "message": message,
                "data": None,
                "error": None
            },
            headers=getattr(exc, "headers", None),
        )

    @app.exception_handler(Exception)
    async def exception_handler(request: Request, exc: Exception):
        return JSONResponse(
            status_code=500,
            content={
                "success": False,
                "code": "INTERNAL_SERVER_ERROR",
                "message": "Hệ thống đang gặp sự cố. Vui lòng thử lại sau ít phút.",
                "data": None,
                "error": None,
            }
        )
