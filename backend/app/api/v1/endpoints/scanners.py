"""Room scanner devices (kiosk phones).

* Admin: create a device for a room, issue a one-time 6-digit pairing code, revoke.
* Kiosk: pair with the code, then -- with its device token only -- poll the state
  of its room and send frames. A device token opens nothing else in the API.
* Lecturer: see whether the scanner of the session's room is online.
"""
import hashlib
import re
import secrets
from datetime import datetime, timedelta

from fastapi import APIRouter, Depends, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api import dependencies
from app.core import security
from app.core.config import settings
from app.core.limiter import limiter
from app.models.attendance import AttendanceRecord, AttendanceSession, SessionStatusEnum
from app.models.course import ClassSection
from app.models.scanner import ScannerDevice
from app.models.user import RoleEnum, Student, User
from app.schemas.face import RecognitionRequest
from app.services.audit_service import write_audit_log
from app.services.realtime import realtime_service

admin_router = APIRouter()
kiosk_router = APIRouter()
require_admin = dependencies.require_role([RoleEnum.ADMIN.value])
require_staff = dependencies.require_role([RoleEnum.ADMIN.value, RoleEnum.LECTURER.value])

PAIRING_TTL = timedelta(minutes=10)
# A kiosk polls every few seconds; silent for longer than this means offline.
ONLINE_WINDOW = timedelta(seconds=20)


def _sha(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def norm_room(room: str | None) -> str:
    return re.sub(r"\s+", "", (room or "")).upper()


def _iso(value) -> str | None:
    return value.isoformat() + "Z" if value else None


def _device_out(device: ScannerDevice) -> dict:
    now = datetime.utcnow()
    online = bool(device.token_hash and device.last_seen_at and now - device.last_seen_at <= ONLINE_WINDOW)
    return {
        "id": device.id,
        "name": device.name,
        "room": device.room,
        "paired": bool(device.token_hash),
        "online": online,
        "last_seen_at": _iso(device.last_seen_at),
        "paired_at": _iso(device.paired_at),
        "battery_percent": device.battery_percent,
        "user_agent": device.user_agent,
        "pairing_pending": bool(device.pairing_code_hash and device.pairing_expires_at and device.pairing_expires_at > now),
    }


# ─── Admin ──────────────────────────────────────────────────────────────────

class DeviceCreate(BaseModel):
    name: str = Field(min_length=2, max_length=100)
    room: str = Field(min_length=1, max_length=50)
    exit_pin: str = Field(min_length=4, max_length=8)

    @field_validator("exit_pin")
    @classmethod
    def digits_only(cls, value: str) -> str:
        if not value.isdigit():
            raise ValueError("Mã PIN chỉ gồm chữ số")
        return value


def _issue_pairing_code(db: Session, device: ScannerDevice) -> str:
    """6 digits, unique among codes still valid, valid for 10 minutes, stored hashed."""
    now = datetime.utcnow()
    for _ in range(20):
        code = f"{secrets.randbelow(1_000_000):06d}"
        clash = db.query(ScannerDevice.id).filter(
            ScannerDevice.pairing_code_hash == _sha(code), ScannerDevice.pairing_expires_at > now
        ).first()
        if not clash:
            device.pairing_code_hash = _sha(code)
            device.pairing_expires_at = now + PAIRING_TTL
            return code
    raise HTTPException(status_code=503, detail="Không tạo được mã ghép nối, thử lại")


@admin_router.get("")
def list_devices(db: Session = Depends(dependencies.get_db), _=Depends(require_admin)):
    return [_device_out(d) for d in db.query(ScannerDevice).order_by(ScannerDevice.room, ScannerDevice.name)]


@admin_router.get("/rooms")
def list_rooms(db: Session = Depends(dependencies.get_db), _=Depends(require_admin)):
    """Rooms used by class sections, to pick from when creating a device."""
    rooms = {r.strip() for (r,) in db.query(ClassSection.room).filter(ClassSection.room.isnot(None)) if r and r.strip()}
    return sorted(rooms)


@admin_router.post("", status_code=201)
def create_device(request: Request, data: DeviceCreate, db: Session = Depends(dependencies.get_db), current_user=Depends(require_admin)):
    device = ScannerDevice(
        name=data.name.strip(), room=data.room.strip(), exit_pin_hash=security.get_password_hash(data.exit_pin),
        created_by=current_user.id,
    )
    db.add(device)
    db.flush()
    code = _issue_pairing_code(db, device)
    write_audit_log(db, action="SCANNER_CREATED", actor_user_id=current_user.id, entity_type="SCANNER_DEVICE",
                    entity_id=device.id, request=request, details={"room": device.room})
    db.commit()
    db.refresh(device)
    return {**_device_out(device), "pairing_code": code, "pairing_expires_at": _iso(device.pairing_expires_at)}


@admin_router.post("/{device_id}/pairing-code")
def new_pairing_code(request: Request, device_id: int, db: Session = Depends(dependencies.get_db), current_user=Depends(require_admin)):
    """Pair (or re-pair) a phone. Any phone paired before is signed out."""
    device = db.get(ScannerDevice, device_id)
    if device is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    device.token_hash = None
    device.paired_at = None
    code = _issue_pairing_code(db, device)
    write_audit_log(db, action="SCANNER_PAIRING_CODE", actor_user_id=current_user.id, entity_type="SCANNER_DEVICE",
                    entity_id=device.id, request=request)
    db.commit()
    return {**_device_out(device), "pairing_code": code, "pairing_expires_at": _iso(device.pairing_expires_at)}


@admin_router.post("/{device_id}/revoke")
def revoke_device(request: Request, device_id: int, db: Session = Depends(dependencies.get_db), current_user=Depends(require_admin)):
    """Lost or stolen phone: its token stops working immediately."""
    device = db.get(ScannerDevice, device_id)
    if device is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    device.token_hash = None
    device.paired_at = None
    device.pairing_code_hash = None
    device.pairing_expires_at = None
    write_audit_log(db, action="SCANNER_REVOKED", actor_user_id=current_user.id, entity_type="SCANNER_DEVICE",
                    entity_id=device.id, request=request)
    db.commit()
    return _device_out(device)


@admin_router.delete("/{device_id}", status_code=204)
def delete_device(request: Request, device_id: int, db: Session = Depends(dependencies.get_db), current_user=Depends(require_admin)):
    device = db.get(ScannerDevice, device_id)
    if device is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy thiết bị")
    db.delete(device)
    write_audit_log(db, action="SCANNER_DELETED", actor_user_id=current_user.id, entity_type="SCANNER_DEVICE",
                    entity_id=device_id, request=request)
    db.commit()


@admin_router.get("/for-session/{session_id}")
def scanners_for_session(session_id: int, db: Session = Depends(dependencies.get_db), current_user=Depends(require_staff)):
    """Lecturer's live screen: the scanner(s) of the session's room and whether they are online."""
    session = dependencies.require_session_access(db, session_id, current_user)
    room = norm_room(session.section.room)
    devices = [d for d in db.query(ScannerDevice).all() if room and norm_room(d.room) == room]
    return {"room": session.section.room, "devices": [_device_out(d) for d in devices]}


# ─── Kiosk (device token only) ─────────────────────────────────────────────

def _device_token_key(request: Request) -> str:
    token = request.headers.get("x-device-token", "")
    return "device:" + _sha(token)[:16] if token else "device:anonymous"


def get_current_device(
    x_device_token: str | None = Header(default=None, alias="X-Device-Token"),
    db: Session = Depends(dependencies.get_db),
) -> ScannerDevice:
    if not x_device_token:
        raise HTTPException(status_code=401, detail="Thiết bị chưa được ghép nối")
    device = db.query(ScannerDevice).filter(ScannerDevice.token_hash == _sha(x_device_token)).first()
    if device is None:
        raise HTTPException(status_code=401, detail="Thiết bị đã bị thu hồi hoặc chưa ghép nối")
    return device


def open_session_for_room(db: Session, room: str) -> AttendanceSession | None:
    key = norm_room(room)
    if not key:
        return None
    candidates = (
        db.query(AttendanceSession)
        .join(ClassSection, AttendanceSession.section_id == ClassSection.id)
        .filter(AttendanceSession.status == SessionStatusEnum.OPEN, ClassSection.room.isnot(None))
        .order_by(AttendanceSession.opened_at.desc(), AttendanceSession.id.desc())
        .all()
    )
    return next((s for s in candidates if norm_room(s.section.room) == key), None)


def _session_out(session: AttendanceSession) -> dict:
    section = session.section
    return {
        "id": session.id,
        "title": session.title or f"Buổi {session.session_no}",
        "section_code": section.section_code,
        "course_name": section.course.course_name if section.course else "",
        "start": _iso(session.scheduled_start_at),
        "end": _iso(session.scheduled_end_at),
        "late_after": _iso(session.late_after_at),
        # When the scheduler opens it by itself (check-in counts from then).
        "opens_at": _iso(session.scheduled_start_at - timedelta(minutes=settings.SESSION_AUTO_OPEN_MINUTES_BEFORE)),
    }


class PairRequest(BaseModel):
    code: str = Field(min_length=6, max_length=6, pattern=r"^\d{6}$")


@kiosk_router.post("/pair")
@limiter.limit("10/minute")
def pair(request: Request, data: PairRequest, db: Session = Depends(dependencies.get_db)):
    """Exchange a valid pairing code for this phone's device token (shown only once)."""
    now = datetime.utcnow()
    device = db.query(ScannerDevice).filter(
        ScannerDevice.pairing_code_hash == _sha(data.code), ScannerDevice.pairing_expires_at > now
    ).first()
    if device is None:
        raise HTTPException(status_code=400, detail="Mã ghép nối không đúng hoặc đã hết hạn")
    token = secrets.token_urlsafe(32)
    device.token_hash = _sha(token)
    device.pairing_code_hash = None
    device.pairing_expires_at = None
    device.paired_at = now
    device.last_seen_at = now
    device.user_agent = (request.headers.get("user-agent") or "")[:255]
    write_audit_log(db, action="SCANNER_PAIRED", actor_user_id=None, entity_type="SCANNER_DEVICE",
                    entity_id=device.id, request=request)
    db.commit()
    return {"device_token": token, "device": {"id": device.id, "name": device.name, "room": device.room}}


@kiosk_router.get("/state")
def state(
    battery: int | None = None,
    db: Session = Depends(dependencies.get_db),
    device: ScannerDevice = Depends(get_current_device),
):
    """Heartbeat + what the kiosk should show: the open session of its room, else the next one."""
    device.last_seen_at = datetime.utcnow()
    if battery is not None and 0 <= battery <= 100:
        device.battery_percent = battery
    db.commit()
    session = open_session_for_room(db, device.room)
    upcoming = None
    if session is None:
        key = norm_room(device.room)
        now = datetime.utcnow()
        scheduled = (
            db.query(AttendanceSession)
            .join(ClassSection, AttendanceSession.section_id == ClassSection.id)
            .filter(
                AttendanceSession.status == SessionStatusEnum.SCHEDULED,
                AttendanceSession.scheduled_end_at > now,
                AttendanceSession.scheduled_start_at < now + timedelta(hours=16),
            )
            .order_by(AttendanceSession.scheduled_start_at)
            .all()
        )
        nxt = next((s for s in scheduled if norm_room(s.section.room) == key), None)
        upcoming = _session_out(nxt) if nxt else None
    return {
        "device": {"id": device.id, "name": device.name, "room": device.room},
        "server_time": _iso(datetime.utcnow()),
        "session": _session_out(session) if session else None,
        "upcoming": upcoming,
    }


def _student(db: Session, student_id: int):
    return db.query(Student.student_code, User.full_name).join(User, User.id == Student.user_id).filter(Student.user_id == student_id).first()


STATUS_TEXT = {"PRESENT": "Có mặt", "LATE": "Đi muộn", "EXCUSED": "Có phép", "ABSENT": "Vắng"}


@kiosk_router.post("/recognitions")
@limiter.limit("90/minute", key_func=_device_token_key)
async def kiosk_recognize(
    request: Request,
    data: RecognitionRequest,
    db: Session = Depends(dependencies.get_db),
    device: ScannerDevice = Depends(get_current_device),
):
    from app.api.v1.endpoints.faces import recognize_in_session

    session = open_session_for_room(db, device.room)
    if session is None:
        return {"result": "idle", "message": "Chưa mở điểm danh ở phòng này"}
    device_id, session_id = device.id, session.id
    try:
        response, event = await run_in_threadpool(recognize_in_session, session, data, db, device_id)
    except HTTPException as exc:
        if exc.status_code == 409 and "already" in str(exc.detail).lower():
            request.state.log_message = "Máy quét: sinh viên đã điểm danh trước đó"
            sid = (exc.headers or {}).get("X-Student-Id")
            who = _student(db, int(sid)) if sid and sid.isdigit() else None
            return {
                "result": "already",
                "name": who.full_name if who else "",
                "student_code": who.student_code if who else "",
                "message": "Sinh viên đã điểm danh buổi này rồi",
            }
        raise
    if event is not None:
        await realtime_service.publish(session_id, "attendance_detected", event)
    if not response.matched:
        request.state.log_message = f"Máy quét {device_id}: không khớp: {response.reason}"
        reason = response.reason or "Không khớp sinh viên nào trong lớp"
        # A face was read and judged (wrong person / spoof): a verdict. Otherwise (no face,
        # blurry, too small) the student just needs to adjust: a hint, no red card.
        judged = reason.startswith("Không khớp") or "giả mạo" in reason
        return {"result": "unmatched" if judged else "retry", "message": reason}
    record = db.get(AttendanceRecord, response.attendance_record_id)
    student = _student(db, response.student_id)
    request.state.log_message = f"Máy quét {device_id}: khớp SV {response.student_id}"
    return {
        "result": "review" if response.review_required else "ok",
        "name": student.full_name if student else "",
        "student_code": student.student_code if student else "",
        "status": STATUS_TEXT.get(record.status.value if record else "", ""),
        "time": _iso(record.check_in_at) if record else None,
        "message": "Đã ghi nhận, chờ giảng viên xác nhận" if response.review_required else "Điểm danh thành công",
    }


class UnpairRequest(BaseModel):
    pin: str = Field(min_length=4, max_length=8)


@kiosk_router.post("/unpair")
@limiter.limit("5/minute", key_func=_device_token_key)
def unpair(request: Request, data: UnpairRequest, db: Session = Depends(dependencies.get_db), device: ScannerDevice = Depends(get_current_device)):
    """Leaving kiosk mode needs the admin PIN, and the phone must be paired again afterwards."""
    if not security.verify_password(data.pin, device.exit_pin_hash):
        raise HTTPException(status_code=403, detail="Mã PIN không đúng")
    device.token_hash = None
    device.paired_at = None
    write_audit_log(db, action="SCANNER_UNPAIRED", actor_user_id=None, entity_type="SCANNER_DEVICE",
                    entity_id=device.id, request=request)
    db.commit()
    return {"ok": True}
