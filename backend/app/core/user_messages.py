"""What a person reads when a request fails: plain Vietnamese, never internals.

Endpoints raise with short English details (they stay in the logs and tests); the
exception handlers pass every outgoing message through `to_user_message`. A known
detail gets its own sentence, anything else a generic one for its status, so no
field name, service name or stack text ever reaches the screen.
"""
import re

# English detail -> (Vietnamese sentence, stable code the frontend may branch on).
KNOWN: dict[str, tuple[str, str | None]] = {
    # Sign-in and permissions
    "Could not validate credentials": ("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.", "SESSION_EXPIRED"),
    "Incorrect username or password": ("Tên đăng nhập hoặc mật khẩu không đúng.", "BAD_CREDENTIALS"),
    "Inactive or locked user": ("Tài khoản của bạn đã bị khóa hoặc vô hiệu hóa. Hãy liên hệ quản trị viên.", "ACCOUNT_LOCKED"),
    "Inactive user": ("Tài khoản của bạn đã bị khóa hoặc vô hiệu hóa. Hãy liên hệ quản trị viên.", "ACCOUNT_LOCKED"),
    "You don't have enough permission": ("Bạn không có quyền thực hiện thao tác này.", "FORBIDDEN"),
    "Forbidden": ("Bạn không có quyền thực hiện thao tác này.", "FORBIDDEN"),
    "Refresh token not found in cookies": ("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.", "SESSION_EXPIRED"),
    "Invalid refresh token": ("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.", "SESSION_EXPIRED"),
    "Refresh token expired": ("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.", "SESSION_EXPIRED"),
    "Refresh token reuse detected. All sessions revoked.": (
        "Phát hiện phiên đăng nhập bất thường nên mọi thiết bị đã bị đăng xuất. Vui lòng đăng nhập lại.", "SESSION_EXPIRED"),
    "CSRF token missing": ("Phiên làm việc không hợp lệ. Hãy tải lại trang rồi thử lại.", None),
    "CSRF token mismatch": ("Phiên làm việc không hợp lệ. Hãy tải lại trang rồi thử lại.", None),
    "CSRF token signature is invalid": ("Phiên làm việc không hợp lệ. Hãy tải lại trang rồi thử lại.", None),
    "Authentication store is unavailable": ("Hệ thống đăng nhập đang tạm gián đoạn. Vui lòng thử lại sau ít phút.", None),
    # Accounts
    "User not found": ("Không tìm thấy tài khoản.", None),
    "Email already exists": ("Email này đã được dùng cho một tài khoản khác.", None),
    "Admin cannot lock or demote their own account": ("Bạn không thể tự khóa hoặc hạ quyền tài khoản của chính mình.", None),
    "Admin cannot delete their own account": ("Bạn không thể xóa tài khoản của chính mình.", None),
    "Cannot remove or lock the last active admin": ("Không thể xóa hoặc khóa quản trị viên cuối cùng đang hoạt động.", None),
    "A student role requires a student profile": ("Tài khoản sinh viên cần có mã sinh viên.", None),
    "A lecturer role requires a lecturer profile": ("Tài khoản giảng viên cần có mã giảng viên.", None),
    "Student not found": ("Không tìm thấy sinh viên.", None),
    # Academic data
    "Semester not found": ("Không tìm thấy học kỳ.", None),
    "Course not found": ("Không tìm thấy môn học.", None),
    "Section not found": ("Không tìm thấy ca học.", None),
    "Enrollment not found": ("Sinh viên không có trong ca học này.", None),
    "Administrative class not found": ("Không tìm thấy lớp.", None),
    "Administrative class already exists": ("Lớp này đã tồn tại.", None),
    "Class or student not found": ("Không tìm thấy lớp hoặc sinh viên.", None),
    "Student is not in this class": ("Sinh viên không thuộc lớp này.", None),
    "Subject or class not found": ("Không tìm thấy môn học hoặc ca học.", None),
    "Class is already assigned to this subject": ("Ca học này đã được gán cho môn học.", None),
    "Class is not assigned to this subject": ("Ca học này chưa được gán cho môn học.", None),
    "end_date must not be before start_date": ("Ngày kết thúc phải sau ngày bắt đầu.", None),
    # Sessions and attendance
    "Attendance session not found": ("Không tìm thấy buổi điểm danh.", None),
    "Attendance record not found": ("Không tìm thấy lượt điểm danh.", None),
    "Attendance session is not open": ("Buổi học này chưa mở điểm danh hoặc đã đóng.", None),
    "Attendance has not started yet": ("Buổi điểm danh chưa bắt đầu.", None),
    "Attendance session has ended": ("Buổi điểm danh đã kết thúc.", None),
    "Session number already exists in this section": ("Số buổi này đã có trong ca học. Hãy tải lại trang rồi thử lại.", None),
    "Only scheduled sessions can be updated": ("Chỉ sửa được buổi học chưa diễn ra.", None),
    "Only scheduled or cancelled sessions can be deleted": ("Chỉ xóa được buổi học chưa diễn ra hoặc đã hủy.", None),
    "Cannot delete session that already has attendance records": ("Không thể xóa buổi học đã có dữ liệu điểm danh.", None),
    "Student is not enrolled in this section": ("Sinh viên không có trong danh sách ca học này.", None),
    "ALREADY_CHECKED_IN": ("Sinh viên đã điểm danh buổi này rồi.", "ALREADY_CHECKED_IN"),
    "Student has already checked in": ("Sinh viên đã điểm danh buổi này rồi.", "ALREADY_CHECKED_IN"),
    "Only pending records can be reviewed": ("Lượt điểm danh này đã được xử lý trước đó.", None),
    "A pending or prior appeal already exists for this record": ("Bạn đã gửi khiếu nại cho buổi này rồi.", None),
    "Appeal not found": ("Không tìm thấy khiếu nại.", None),
    "Only pending appeals can be resolved": ("Khiếu nại này đã được xử lý trước đó.", None),
    "attendance_status is required when approving an appeal": ("Hãy chọn trạng thái điểm danh khi chấp nhận khiếu nại.", None),
    "Notification not found": ("Không tìm thấy thông báo.", None),
    "Project task not found": ("Không tìm thấy công việc.", None),
    # Faces and evidence
    "Active face profile not found": ("Sinh viên chưa đăng ký khuôn mặt.", "NO_FACE_PROFILE"),
    "Only the student or an administrator can erase face data": (
        "Chỉ chính sinh viên hoặc quản trị viên mới xóa được dữ liệu khuôn mặt.", None),
    "No evidence image is available": ("Không có ảnh bằng chứng cho lượt điểm danh này.", None),
    "Evidence image not found": ("Không tìm thấy ảnh bằng chứng.", None),
    "Biometric consent is required": ("Bạn cần đồng ý cho phép dùng dữ liệu khuôn mặt.", None),
    "Only JPEG and PNG data URLs are accepted": ("Ảnh không hợp lệ. Hãy chụp lại.", None),
    "Invalid image Base64 payload": ("Ảnh không hợp lệ. Hãy chụp lại.", None),
    "Image payload is empty": ("Ảnh không hợp lệ. Hãy chụp lại.", None),
    "Image exceeds the configured request size limit": ("Ảnh quá lớn. Hãy chụp lại.", None),
    # Face recognition server
    "AI service is busy": ("Máy chủ nhận diện đang bận. Vui lòng thử lại sau vài giây.", "AI_BUSY"),
    "AI service is unavailable": ("Máy chủ nhận diện khuôn mặt chưa sẵn sàng. Vui lòng thử lại sau ít phút.", "AI_UNAVAILABLE"),
    "AI service rejected the internal API key": (
        "Máy chủ nhận diện khuôn mặt chưa sẵn sàng. Hãy báo quản trị viên.", "AI_UNAVAILABLE"),
    "Request body exceeds the allowed size": ("Dữ liệu gửi lên quá lớn.", None),
}

PATTERNS: list[tuple[re.Pattern[str], str, str | None]] = [
    (re.compile(r"Too many failed sign-in attempts\. Try again in (\d+) minutes\."),
     "Bạn đã nhập sai quá nhiều lần. Vui lòng thử lại sau {0} phút.", "LOGIN_LOCKED"),
    (re.compile(r"AI service answered HTTP \d+"),
     "Máy chủ nhận diện khuôn mặt chưa sẵn sàng. Hãy báo quản trị viên.", "AI_UNAVAILABLE"),
    (re.compile(r"Rate limit exceeded"), "Bạn thao tác quá nhanh. Vui lòng chờ một chút rồi thử lại.", "RATE_LIMITED"),
    # Details the face recognition server sends back about a photo.
    (re.compile(r"no face", re.I), "Không thấy khuôn mặt trong ảnh. Hãy nhìn thẳng vào camera, đủ ánh sáng.", None),
    (re.compile(r"exactly one face|multiple", re.I), "Có nhiều hơn một khuôn mặt trong khung hình. Mỗi lần chỉ một người.", None),
    (re.compile(r"decode|base64|at least 80x80|face crop is empty", re.I), "Ảnh bị lỗi hoặc quá nhỏ. Hãy chụp lại.", None),
    (re.compile(r"embedding model|liveness model", re.I),
     "Máy chủ nhận diện khuôn mặt chưa sẵn sàng. Vui lòng thử lại sau ít phút.", "AI_UNAVAILABLE"),
]

BY_STATUS = {
    400: "Yêu cầu không hợp lệ. Vui lòng kiểm tra lại thông tin.",
    401: "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.",
    403: "Bạn không có quyền thực hiện thao tác này.",
    404: "Không tìm thấy dữ liệu. Có thể nó đã bị xóa.",
    405: "Thao tác này không được hỗ trợ.",
    409: "Thao tác không thực hiện được vì dữ liệu đã thay đổi. Hãy tải lại trang rồi thử lại.",
    413: "Dữ liệu gửi lên quá lớn.",
    422: "Dữ liệu không hợp lệ. Vui lòng kiểm tra lại thông tin.",
    429: "Bạn thao tác quá nhanh. Vui lòng chờ một chút rồi thử lại.",
}
SERVER_ERROR = "Hệ thống đang gặp sự cố. Vui lòng thử lại sau ít phút."

_VIETNAMESE = re.compile(r"[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]", re.IGNORECASE)


def to_user_message(status_code: int, detail: object) -> tuple[str, str | None]:
    """(sentence for the person, optional stable code) for an outgoing error."""
    if isinstance(detail, str):
        text = detail.strip()
        if text in KNOWN:
            return KNOWN[text]
        for pattern, template, code in PATTERNS:
            match = pattern.search(text)
            if match:
                return template.format(*match.groups()), code
        if _VIETNAMESE.search(text):
            return text, None  # already written for people
    if status_code >= 500:
        return SERVER_ERROR, None
    return BY_STATUS.get(status_code, BY_STATUS[400]), None
