"""Daily data-retention job (runs in the `maintenance` compose service).

- Attendance evidence photos older than EVIDENCE_RETENTION_DAYS are deleted from
  object storage and unlinked from their records (the attendance result stays);
  photos of records with a pending appeal are kept until the appeal is resolved.
- Embeddings left on REVOKED face profiles are erased (data minimisation).
- Refresh tokens expired for more than 30 days are purged.
- Every few minutes: OPEN sessions whose scheduled end passed more than
  SESSION_AUTO_CLOSE_GRACE_MINUTES ago are closed and missing students marked
  ABSENT (a lecturer who forgets to close would otherwise block their next
  session and leave absences unrecorded).

Usage: python -m app.jobs.maintenance [--once]
"""
import argparse
import json
import logging
import time
from datetime import datetime, timedelta

from botocore.exceptions import ClientError

from app.core.logging import setup_logging
from app.database import SessionLocal
from app.services import system_log
from app.crud import crud_attendance
from app.models.attendance import AppealStatusEnum, AttendanceAppeal, AttendanceRecord, AttendanceSession, SessionStatusEnum
from app.models.face import FaceEmbedding, FaceProfile, FaceProfileStatusEnum
from app.models.token import RefreshToken
from app.core.config import settings
from app.services.audit_service import write_audit_log
from app.services.object_storage import delete_object

logger = logging.getLogger("face_attendance")
BATCH_SIZE = 500
RUN_INTERVAL_SECONDS = 24 * 60 * 60
AUTO_CLOSE_INTERVAL_SECONDS = 5 * 60


def _publish_session_closed(session_ids: list[int]) -> None:
    """Best effort: tell open live screens over the shared Redis channel."""
    if not session_ids or not settings.REDIS_URL:
        return
    try:
        import redis

        from app.services.realtime import CHANNEL

        client = redis.Redis.from_url(settings.REDIS_URL)
        for session_id in session_ids:
            client.publish(CHANNEL, json.dumps({"session_id": session_id, "event": "session_status", "payload": {"status": "CLOSED"}}))
        client.close()
    except Exception:  # noqa: BLE001 - the close itself is already committed
        logger.warning("auto_close_publish_failed", extra={"session_ids": session_ids})


def auto_close_expired_sessions(db, now: datetime) -> int:
    cutoff = now - timedelta(minutes=settings.SESSION_AUTO_CLOSE_GRACE_MINUTES)
    sessions = (
        db.query(AttendanceSession)
        .filter(AttendanceSession.status == SessionStatusEnum.OPEN, AttendanceSession.scheduled_end_at < cutoff)
        .all()
    )
    closed: list[int] = []
    for session in sessions:
        session.status = SessionStatusEnum.CLOSED
        session.closed_at = now
        absent = crud_attendance.mark_missing_as_absent(db, session)
        write_audit_log(
            db, action="SESSION_AUTO_CLOSED", entity_type="ATTENDANCE_SESSION", entity_id=session.id,
            details={"absent_marked": absent, "scheduled_end_at": session.scheduled_end_at.isoformat()},
        )
        db.commit()
        closed.append(session.id)
    _publish_session_closed(closed)
    if closed:
        logger.info("sessions_auto_closed", extra={"session_ids": closed})
    return len(closed)


def purge_expired_evidence(db, now: datetime) -> int:
    if settings.EVIDENCE_RETENTION_DAYS <= 0:
        return 0
    cutoff = now - timedelta(days=settings.EVIDENCE_RETENTION_DAYS)
    purged = 0
    while True:
        # Evidence is uploaded when the record is created; keep it while an appeal is open.
        open_appeals = db.query(AttendanceAppeal.attendance_record_id).filter(AttendanceAppeal.status == AppealStatusEnum.PENDING)
        records = (
            db.query(AttendanceRecord)
            .filter(
                AttendanceRecord.evidence_image_uri.isnot(None),
                AttendanceRecord.created_at < cutoff,
                AttendanceRecord.id.notin_(open_appeals),
            )
            .limit(BATCH_SIZE)
            .all()
        )
        if not records:
            return purged
        for record in records:
            try:
                delete_object(record.evidence_image_uri)
            except ClientError:
                # Leave the link so the next run retries; S3 delete of a missing key succeeds.
                logger.warning("evidence_delete_failed", extra={"record_id": record.id})
                continue
            record.evidence_image_uri = None
            purged += 1
        db.commit()
        if len(records) < BATCH_SIZE:
            return purged


def purge_revoked_embeddings(db) -> int:
    revoked = db.query(FaceProfile.id).filter(FaceProfile.status == FaceProfileStatusEnum.REVOKED)
    erased = db.query(FaceEmbedding).filter(FaceEmbedding.face_profile_id.in_(revoked)).delete(synchronize_session=False)
    db.commit()
    return erased


def purge_expired_refresh_tokens(db, now: datetime) -> int:
    removed = 0
    while True:
        # Ids first: MySQL rejects a subquery on the table being updated (error 1093).
        expired = [
            row.id
            for row in db.query(RefreshToken.id).filter(RefreshToken.expires_at < now - timedelta(days=30)).limit(BATCH_SIZE)
        ]
        if not expired:
            return removed
        # Clear self-references first so rows can be deleted in any order.
        db.query(RefreshToken).filter(RefreshToken.replaced_by_token_id.in_(expired)).update(
            {"replaced_by_token_id": None}, synchronize_session=False
        )
        removed += db.query(RefreshToken).filter(RefreshToken.id.in_(expired)).delete(synchronize_session=False)
        db.commit()


def run_once() -> dict[str, int]:
    now = datetime.utcnow()
    db = SessionLocal()
    try:
        summary = {
            "evidence_purged": purge_expired_evidence(db, now),
            "revoked_embeddings_erased": purge_revoked_embeddings(db),
            "refresh_tokens_purged": purge_expired_refresh_tokens(db, now),
        }
        write_audit_log(db, action="DATA_RETENTION_RUN", entity_type="SYSTEM", details=summary, commit=True)
        logger.info("data_retention_run", extra=summary)
        return summary
    finally:
        db.close()


def run_auto_close() -> int:
    db = SessionLocal()
    try:
        return auto_close_expired_sessions(db, datetime.utcnow())
    finally:
        db.close()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--once", action="store_true", help="run a single pass and exit")
    args = parser.parse_args()
    setup_logging()
    last_retention = 0.0
    while True:
        try:
            closed = run_auto_close()
            system_log.record_job("auto_close_sessions", True, {"sessions_closed": closed})
            if closed:
                print({"sessions_auto_closed": closed}, flush=True)
        except Exception as exc:
            system_log.record_job("auto_close_sessions", False, error=system_log.format_exception(exc))
            logger.exception("auto_close_failed")
            if args.once:
                raise
        if args.once or time.monotonic() - last_retention >= RUN_INTERVAL_SECONDS or last_retention == 0.0:
            try:
                result = run_once()
                system_log.record_job("data_retention", True, result)
                print(result, flush=True)
            except Exception as exc:
                system_log.record_job("data_retention", False, error=system_log.format_exception(exc))
                logger.exception("data_retention_failed")
                if args.once:
                    raise
            last_retention = time.monotonic()
        if args.once:
            return
        time.sleep(AUTO_CLOSE_INTERVAL_SECONDS)


if __name__ == "__main__":
    main()
