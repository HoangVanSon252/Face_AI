"""Timetable generation shared by "create ca học", "change slot" and the batch planner."""
from datetime import date, datetime, timedelta

from fastapi import HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.time_slots import DEFAULT_LATE_MINUTES, TIME_SLOTS, WEEKDAY_LABELS
from app.models.attendance import AttendanceSession, SessionStatusEnum
from app.models.course import ClassSection


def local_to_utc(day: date, hour: int, minute: int) -> datetime:
    """Campus wall-clock time -> naive UTC as stored in the database."""
    return datetime.combine(day, datetime.min.time()).replace(hour=hour, minute=minute) - timedelta(
        minutes=settings.APP_UTC_OFFSET_MINUTES
    )


def _hm(value: str) -> tuple[int, int]:
    hour, minute = value.split(":")
    return int(hour), int(minute)


def generate_sessions(
    db: Session,
    section: ClassSection,
    *,
    days_of_week: list[int],
    start_time: str,
    end_time: str,
    start_date: date,
    end_date: date,
    late_minutes: int = DEFAULT_LATE_MINUTES,
    total_sessions: int | None = None,
    title_prefix: str = "Buổi",
) -> list[AttendanceSession]:
    """Replace the section's future SCHEDULED sessions with a weekly timetable.

    Sessions already held, opened or with attendance are never touched; days that
    have passed are skipped. Runs inside the caller's transaction (no commit).
    """
    now = datetime.utcnow()
    start_h, start_m = _hm(start_time)
    end_h, end_m = _hm(end_time)
    db.query(AttendanceSession).filter(
        AttendanceSession.section_id == section.id,
        AttendanceSession.status == SessionStatusEnum.SCHEDULED,
        AttendanceSession.scheduled_start_at >= now,
    ).delete(synchronize_session=False)
    db.flush()

    number = (
        db.query(func.max(AttendanceSession.session_no)).filter(AttendanceSession.section_id == section.id).scalar() or 0
    )
    created: list[AttendanceSession] = []
    day = start_date
    while day <= end_date:
        starts = local_to_utc(day, start_h, start_m)
        if day.weekday() in days_of_week and starts >= now:
            number += 1
            ends = local_to_utc(day, end_h, end_m)
            session = AttendanceSession(
                section_id=section.id,
                created_by=section.lecturer_id,
                session_no=number,
                title=f"{title_prefix} {number}",
                status=SessionStatusEnum.SCHEDULED,
                scheduled_start_at=starts,
                scheduled_end_at=ends,
                late_after_at=min(starts + timedelta(minutes=late_minutes), ends),
            )
            db.add(session)
            created.append(session)
            if total_sessions and len(created) >= total_sessions:
                break
        day += timedelta(days=1)
    return created


def generate_from_slot(db: Session, section: ClassSection) -> list[AttendanceSession]:
    """Sessions for the rest of the semester from the ca học's weekday + slot."""
    if section.weekday is None or section.slot not in TIME_SLOTS:
        return []
    slot = TIME_SLOTS[section.slot]
    semester = section.semester
    return generate_sessions(
        db, section,
        days_of_week=[section.weekday], start_time=slot.start, end_time=slot.end,
        start_date=semester.start_date, end_date=semester.end_date,
    )


def ensure_slot_is_free(
    db: Session, *, semester_id: int, weekday: int, slot: int, lecturer_id: int, room: str | None, exclude_id: int | None = None
) -> None:
    """A lecturer, or a room, cannot hold two ca học in the same weekly slot."""
    base = db.query(ClassSection).filter(
        ClassSection.semester_id == semester_id, ClassSection.weekday == weekday, ClassSection.slot == slot
    )
    if exclude_id is not None:
        base = base.filter(ClassSection.id != exclude_id)
    when = f"{WEEKDAY_LABELS[weekday]}, {TIME_SLOTS[slot].name.lower()}"
    busy = base.filter(ClassSection.lecturer_id == lecturer_id).first()
    if busy:
        raise HTTPException(status_code=409, detail=f"Giảng viên đã dạy ca {busy.section_code} vào {when}")
    if room and room.strip():
        taken = base.filter(func.lower(ClassSection.room) == room.strip().lower()).first()
        if taken:
            raise HTTPException(status_code=409, detail=f"Phòng {room.strip()} đã có ca {taken.section_code} vào {when}")
