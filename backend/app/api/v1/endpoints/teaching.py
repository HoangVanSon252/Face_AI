"""Lecturer workspace: review queue across sessions, attendance alerts and reminders.

Lecturers only ever see their own sections; administrators see every section.
"""
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api import dependencies
from app.models.attendance import (
    AttendanceRecord,
    AttendanceSession,
    AttendanceStatusEnum,
    ReviewStatusEnum,
    SessionStatusEnum,
)
from app.models.course import ClassSection, Enrollment, EnrollmentStatusEnum, SectionStatusEnum
from app.models.face import FaceProfile, FaceProfileStatusEnum
from app.models.user import RoleEnum, Student, User
from app.services import notifications
from app.services.audit_service import write_audit_log

router = APIRouter()
require_staff = dependencies.require_role([RoleEnum.ADMIN.value, RoleEnum.LECTURER.value])

# Missing more than this share of held sessions puts a student at risk of being barred from the exam.
DEFAULT_ABSENCE_LIMIT = 0.2


def _iso(value) -> str | None:
    return value.isoformat() + "Z" if value else None


def _my_sections(db: Session, user):
    query = db.query(ClassSection)
    if user.role == RoleEnum.LECTURER:
        query = query.filter(ClassSection.lecturer_id == user.id)
    return query


@router.get("/review-queue")
def review_queue(db: Session = Depends(dependencies.get_db), current_user=Depends(require_staff)):
    """Every face check-in still waiting for a decision, across all of the lecturer's sessions."""
    section_ids = [s.id for s in _my_sections(db, current_user).with_entities(ClassSection.id)]
    if not section_ids:
        return []
    rows = (
        db.query(AttendanceRecord, AttendanceSession, ClassSection, Student, User)
        .join(AttendanceSession, AttendanceRecord.session_id == AttendanceSession.id)
        .join(ClassSection, AttendanceSession.section_id == ClassSection.id)
        .join(Student, Student.user_id == AttendanceRecord.student_id)
        .join(User, User.id == AttendanceRecord.student_id)
        .filter(ClassSection.id.in_(section_ids), AttendanceRecord.review_status == ReviewStatusEnum.PENDING)
        .order_by(AttendanceRecord.check_in_at.desc(), AttendanceRecord.id.desc())
        .limit(500)
        .all()
    )
    return [
        {
            "id": record.id,
            "session_id": session.id,
            "session_title": notifications.session_name(session),
            "session_start": _iso(session.scheduled_start_at),
            "session_status": session.status.value,
            "section_id": section.id,
            "section_code": section.section_code,
            "course_name": section.course.course_name,
            "student_id": student.user_id,
            "student_code": student.student_code,
            "student_name": user.full_name,
            "status": record.status.value,
            "check_in_at": _iso(record.check_in_at),
            "confidence_score": float(record.confidence_score) if record.confidence_score is not None else None,
            "liveness_score": float(record.liveness_score) if record.liveness_score is not None else None,
            "has_evidence": bool(record.evidence_image_uri),
        }
        for record, session, section, student, user in rows
    ]


@router.get("/alerts")
def attendance_alerts(
    absence_limit: float = Query(default=DEFAULT_ABSENCE_LIMIT, gt=0, lt=1),
    db: Session = Depends(dependencies.get_db),
    current_user=Depends(require_staff),
):
    """Per active section: students over the absence limit and students without a face profile."""
    sections = (
        _my_sections(db, current_user)
        .filter(ClassSection.status.in_([SectionStatusEnum.PLANNED, SectionStatusEnum.OPEN]))
        .order_by(ClassSection.section_code)
        .all()
    )
    result = []
    for section in sections:
        students = (
            db.query(Student.user_id, Student.student_code, Student.administrative_class, User.full_name)
            .join(Enrollment, Enrollment.student_id == Student.user_id)
            .join(User, User.id == Student.user_id)
            .filter(Enrollment.section_id == section.id, Enrollment.status == EnrollmentStatusEnum.ENROLLED)
            .order_by(Student.student_code)
            .all()
        )
        held = (
            db.query(func.count(AttendanceSession.id))
            .filter(AttendanceSession.section_id == section.id, AttendanceSession.status == SessionStatusEnum.CLOSED)
            .scalar()
            or 0
        )
        attended: dict[int, int] = dict(
            db.query(AttendanceRecord.student_id, func.count(AttendanceRecord.id))
            .join(AttendanceSession)
            .filter(
                AttendanceSession.section_id == section.id,
                AttendanceSession.status == SessionStatusEnum.CLOSED,
                AttendanceRecord.status.in_([AttendanceStatusEnum.PRESENT, AttendanceStatusEnum.LATE, AttendanceStatusEnum.EXCUSED]),
                AttendanceRecord.review_status != ReviewStatusEnum.REJECTED,
            )
            .group_by(AttendanceRecord.student_id)
            .all()
        )
        with_face = {
            sid for (sid,) in db.query(FaceProfile.student_id).filter(
                FaceProfile.status == FaceProfileStatusEnum.ACTIVE,
                FaceProfile.student_id.in_([s.user_id for s in students] or [0]),
            )
        }
        at_risk, no_face = [], []
        for s in students:
            base = {"id": s.user_id, "student_code": s.student_code, "full_name": s.full_name, "administrative_class": s.administrative_class}
            if held:
                absent = max(held - attended.get(s.user_id, 0), 0)
                rate = absent / held
                if rate >= absence_limit:
                    at_risk.append({**base, "absent": absent, "held": held, "absence_rate": round(rate, 4), "barred": rate > absence_limit})
            if s.user_id not in with_face:
                no_face.append(base)
        at_risk.sort(key=lambda item: -item["absence_rate"])
        result.append({
            "section_id": section.id,
            "section_code": section.section_code,
            "course_name": section.course.course_name,
            "semester_code": section.semester.code,
            "student_count": len(students),
            "held_sessions": held,
            "at_risk": at_risk,
            "no_face_profile": no_face,
        })
    return {"absence_limit": absence_limit, "sections": result}


class ReminderRequest(BaseModel):
    kind: Literal["ATTENDANCE", "FACE_REGISTRATION"]
    student_ids: list[int] = Field(min_length=1, max_length=500)
    message: str | None = Field(default=None, max_length=300)


@router.post("/sections/{section_id}/reminders")
def send_reminders(
    request: Request,
    section_id: int,
    data: ReminderRequest,
    db: Session = Depends(dependencies.get_db),
    current_user=Depends(require_staff),
):
    """Notify selected students of the section (only students enrolled in it)."""
    section = dependencies.require_section_access(db, section_id, current_user)
    enrolled = {
        sid for (sid,) in db.query(Enrollment.student_id).filter(
            Enrollment.section_id == section_id, Enrollment.status == EnrollmentStatusEnum.ENROLLED
        )
    }
    targets = sorted(set(data.student_ids) & enrolled)
    if not targets:
        raise HTTPException(status_code=422, detail="Không có sinh viên nào thuộc ca học này trong danh sách")
    label = notifications.section_label(section)
    if data.kind == "ATTENDANCE":
        title, link = f"Nhắc nhở chuyên cần: {label}", "/attendance/history"
        body = data.message or "Bạn đã vắng nhiều buổi, có nguy cơ không đủ điều kiện dự thi. Hãy đi học đầy đủ."
    else:
        title, link = "Nhắc đăng ký khuôn mặt", "/face-registration"
        body = data.message or f"Hãy đăng ký khuôn mặt để được điểm danh tự động ở {label}."
    notifications.notify(db, targets, f"REMINDER_{data.kind}", title, body, link=link)
    write_audit_log(
        db, action=f"REMINDER_{data.kind}", actor_user_id=current_user.id, entity_type="CLASS_SECTION",
        entity_id=section_id, request=request, details={"student_count": len(targets)},
    )
    db.commit()
    return {"sent": len(targets)}
