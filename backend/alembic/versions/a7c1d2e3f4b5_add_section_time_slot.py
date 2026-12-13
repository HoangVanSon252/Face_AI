"""ca học meets on a fixed weekday + teaching slot

Revision ID: a7c1d2e3f4b5
Revises: f2a3b4c5d6e7
"""
import os
from collections import Counter
from datetime import timedelta

from alembic import op
import sqlalchemy as sa

revision = "a7c1d2e3f4b5"
down_revision = "f2a3b4c5d6e7"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Nullable: ca học created before slots existed keep working until a slot is set.
    op.add_column("class_sections", sa.Column("weekday", sa.SmallInteger(), nullable=True))
    op.add_column("class_sections", sa.Column("slot", sa.SmallInteger(), nullable=True))
    op.create_check_constraint("ck_sections_weekday", "class_sections", "weekday IS NULL OR weekday BETWEEN 0 AND 6")
    op.create_check_constraint("ck_sections_slot", "class_sections", "slot IS NULL OR slot BETWEEN 1 AND 3")
    op.create_index("idx_sections_semester_slot", "class_sections", ["semester_id", "weekday", "slot"])
    _backfill_from_sessions()


def _slot_for_hour(hour: int) -> int:
    # Ca sáng 07-10, ca chiều 13-16, ca tối 18-21: pick the band the class starts in.
    return 1 if hour < 12 else 2 if hour < 17 else 3


def _backfill_from_sessions() -> None:
    """Give existing ca học the weekday/slot most of their sessions already use.

    Only the two columns are set: no session is moved or regenerated.
    """
    offset = timedelta(minutes=int(os.getenv("APP_UTC_OFFSET_MINUTES", "420")))
    bind = op.get_bind()
    rows = bind.execute(sa.text(
        "SELECT section_id, scheduled_start_at FROM attendance_sessions "
        "WHERE status <> 'CANCELLED' AND scheduled_start_at IS NOT NULL"
    )).fetchall()
    usage: dict[int, Counter] = {}
    for section_id, start in rows:
        local = start + offset
        usage.setdefault(section_id, Counter())[(local.weekday(), _slot_for_hour(local.hour))] += 1
    for section_id, counter in usage.items():
        (weekday, slot), _ = counter.most_common(1)[0]
        bind.execute(
            sa.text("UPDATE class_sections SET weekday = :w, slot = :s WHERE id = :id AND weekday IS NULL"),
            {"w": weekday, "s": slot, "id": section_id},
        )


def downgrade() -> None:
    op.drop_index("idx_sections_semester_slot", table_name="class_sections")
    op.drop_constraint("ck_sections_slot", "class_sections", type_="check")
    op.drop_constraint("ck_sections_weekday", "class_sections", type_="check")
    op.drop_column("class_sections", "slot")
    op.drop_column("class_sections", "weekday")
