"""late threshold 15 -> 5 minutes for sessions that have not started yet

Sessions are now counted LATE more than 5 minutes after the start (they open by
themselves 15 minutes before). Only future SCHEDULED sessions still on the old
default (start + 15 min) change; one a lecturer set by hand keeps its value.

Revision ID: d4f6a8b0c2e3
Revises: c3e5f7a9b1d2
"""
from alembic import op

revision = "d4f6a8b0c2e3"
down_revision = "c3e5f7a9b1d2"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "UPDATE attendance_sessions"
        " SET late_after_at = DATE_ADD(scheduled_start_at, INTERVAL 5 MINUTE)"
        " WHERE status = 'SCHEDULED'"
        " AND scheduled_start_at > UTC_TIMESTAMP()"
        " AND late_after_at = DATE_ADD(scheduled_start_at, INTERVAL 15 MINUTE)"
    )


def downgrade() -> None:
    op.execute(
        "UPDATE attendance_sessions"
        " SET late_after_at = DATE_ADD(scheduled_start_at, INTERVAL 15 MINUTE)"
        " WHERE status = 'SCHEDULED'"
        " AND scheduled_start_at > UTC_TIMESTAMP()"
        " AND late_after_at = DATE_ADD(scheduled_start_at, INTERVAL 5 MINUTE)"
        " AND scheduled_end_at >= DATE_ADD(scheduled_start_at, INTERVAL 15 MINUTE)"
    )
