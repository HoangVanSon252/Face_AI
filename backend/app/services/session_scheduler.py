"""Sessions follow the timetable by themselves.

* Auto-open: a SCHEDULED session opens SESSION_AUTO_OPEN_MINUTES_BEFORE its start
  (15 min), when check-in starts counting (ATTENDANCE_EARLY_CHECKIN_MINUTES), so
  nobody waits for the lecturer to press "open". The room scanner picks it up on
  its next poll. A lecturer may still open earlier by hand.
* Auto-close: an OPEN session closes SESSION_AUTO_CLOSE_GRACE_MINUTES after its
  end, and every enrolled student without a record is marked ABSENT.

Both are safe to run from several processes at once (API workers, the
maintenance job): a session changes state only through a conditional UPDATE, so
exactly one runner wins and only that one notifies people.
"""
import logging
from datetime import datetime, timedelta

from sqlalchemy import or_, update
from sqlalchemy.orm import Session

from app.core.config import settings
from app.crud import crud_attendance
from app.models.attendance import AttendanceSession, SessionStatusEnum
from app.models.course import ClassSection
from app.services import notifications
from app.services.audit_service import write_audit_log

logger = logging.getLogger("face_attendance")


def _claim(db: Session, session_id: int, old: SessionStatusEnum, new: SessionStatusEnum, now: datetime) -> bool:
    """Move one session from `old` to `new`; False when another runner got there first."""
    values = {"status": new, "opened_at": now} if new == SessionStatusEnum.OPEN else {"status": new, "closed_at": now}
    result = db.execute(
        update(AttendanceSession)
        .where(AttendanceSession.id == session_id, AttendanceSession.status == old)
        .values(**values)
        .execution_options(synchronize_session=False)
    )
    return result.rowcount == 1


def _close(db: Session, session: AttendanceSession, now: datetime, reason: str) -> bool:
    if not _claim(db, session.id, SessionStatusEnum.OPEN, SessionStatusEnum.CLOSED, now):
        db.rollback()
        return False
    db.refresh(session)
    absent = crud_attendance.mark_missing_as_absent(db, session)
    write_audit_log(
        db, action="SESSION_AUTO_CLOSED", entity_type="ATTENDANCE_SESSION", entity_id=session.id,
        details={"absent_marked": absent, "reason": reason, "scheduled_end_at": session.scheduled_end_at.isoformat() + "Z"},
    )
    db.commit()
    return True


def close_expired_sessions(db: Session, now: datetime) -> list[int]:
    cutoff = now - timedelta(minutes=settings.SESSION_AUTO_CLOSE_GRACE_MINUTES)
    expired = (
        db.query(AttendanceSession)
        .filter(AttendanceSession.status == SessionStatusEnum.OPEN, AttendanceSession.scheduled_end_at < cutoff)
        .all()
    )
    return [s.id for s in expired if _close(db, s, now, "grace_period_over")]


def open_due_sessions(db: Session, now: datetime) -> tuple[list[int], list[int]]:
    """Open every SCHEDULED session whose check-in window has started and not ended.

    Returns (opened ids, ids closed to make room): a session of the same lecturer or
    the same ca học that is still OPEN after its own end is closed first."""
    lead = timedelta(minutes=settings.SESSION_AUTO_OPEN_MINUTES_BEFORE)
    due = (
        db.query(AttendanceSession)
        .filter(
            AttendanceSession.status == SessionStatusEnum.SCHEDULED,
            AttendanceSession.scheduled_start_at <= now + lead,
            AttendanceSession.scheduled_end_at > now,
        )
        .order_by(AttendanceSession.scheduled_start_at, AttendanceSession.id)
        .all()
    )
    opened: list[int] = []
    closed: list[int] = []
    for session in due:
        section = session.section
        blocking = (
            db.query(AttendanceSession)
            .join(ClassSection, AttendanceSession.section_id == ClassSection.id)
            .filter(
                AttendanceSession.status == SessionStatusEnum.OPEN,
                AttendanceSession.id != session.id,
                or_(ClassSection.lecturer_id == section.lecturer_id, AttendanceSession.section_id == section.id),
            )
            .all()
        )
        still_running = False
        for other in blocking:
            if other.scheduled_end_at <= now:
                if _close(db, other, now, "next_session_starting"):
                    closed.append(other.id)
            else:
                still_running = True
        if still_running:
            # Overlapping sessions (an ad-hoc one running long): the lecturer decides.
            logger.warning("session_auto_open_skipped", extra={"session_id": session.id})
            continue
        if not _claim(db, session.id, SessionStatusEnum.SCHEDULED, SessionStatusEnum.OPEN, now):
            db.rollback()
            continue
        db.refresh(session)
        name = session.title or f"Buổi {session.session_no}"
        label = notifications.section_label(section)
        notifications.notify(
            db, notifications.section_student_ids(db, session.section_id), "SESSION_OPENED",
            f"Đang mở điểm danh: {name}",
            f"{label}. Hãy đứng trước camera của lớp để điểm danh.", link="/schedule",
        )
        notifications.notify(
            db, [section.lecturer_id], "SESSION_AUTO_OPENED", f"Đã tự mở điểm danh: {name}",
            f"{label} · bắt đầu {notifications.local_time(session.scheduled_start_at)}.", link="/schedule",
        )
        write_audit_log(
            db, action="SESSION_AUTO_OPENED", entity_type="ATTENDANCE_SESSION", entity_id=session.id,
            details={"section_id": session.section_id, "scheduled_start_at": session.scheduled_start_at.isoformat() + "Z"},
        )
        db.commit()
        opened.append(session.id)
    return opened, closed


def tick(db: Session, now: datetime | None = None) -> dict[str, list[int]]:
    """One pass: close what ran over, then open what is due."""
    now = now or datetime.utcnow()
    closed = close_expired_sessions(db, now)
    opened, made_room = open_due_sessions(db, now)
    if opened or closed or made_room:
        logger.info("session_scheduler", extra={"opened": opened, "closed": closed + made_room})
    return {"opened": opened, "closed": closed + made_room}


async def run_forever(interval_seconds: int) -> None:
    """Background loop of the API process: tick, then tell live screens what changed."""
    import asyncio

    from fastapi.concurrency import run_in_threadpool

    from app.database import SessionLocal
    from app.services.realtime import realtime_service

    def _tick_once() -> dict[str, list[int]]:
        db = SessionLocal()
        try:
            return tick(db)
        finally:
            db.close()

    while True:
        try:
            result = await run_in_threadpool(_tick_once)
            for session_id in result["opened"]:
                await realtime_service.publish(session_id, "session_status", {"status": "OPEN"})
            for session_id in result["closed"]:
                await realtime_service.publish(session_id, "session_status", {"status": "CLOSED"})
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - try again on the next tick (DB restarting, ...)
            logger.exception("session_scheduler_failed")
        await asyncio.sleep(interval_seconds)
