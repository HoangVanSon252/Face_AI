"""room scanner devices (kiosk phones) and the device behind each face check-in

Revision ID: c3e5f7a9b1d2
Revises: b8d2e4f6a1c3
"""
import sqlalchemy as sa
from alembic import op

revision = "c3e5f7a9b1d2"
down_revision = "b8d2e4f6a1c3"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "scanner_devices",
        sa.Column("id", sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column("name", sa.String(100), nullable=False),
        sa.Column("room", sa.String(50), nullable=False),
        sa.Column("token_hash", sa.String(64), nullable=True),
        sa.Column("pairing_code_hash", sa.String(64), nullable=True),
        sa.Column("pairing_expires_at", sa.DateTime(), nullable=True),
        sa.Column("exit_pin_hash", sa.String(200), nullable=False),
        sa.Column("paired_at", sa.DateTime(), nullable=True),
        sa.Column("last_seen_at", sa.DateTime(), nullable=True),
        sa.Column("battery_percent", sa.SmallInteger(), nullable=True),
        sa.Column("user_agent", sa.String(255), nullable=True),
        sa.Column("created_by", sa.BigInteger(), sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("token_hash", name="uq_scanner_devices_token_hash"),
    )
    op.create_index("ix_scanner_devices_room", "scanner_devices", ["room"])
    op.create_index("ix_scanner_devices_pairing_code_hash", "scanner_devices", ["pairing_code_hash"])
    op.add_column("attendance_records", sa.Column("scanner_device_id", sa.BigInteger(), nullable=True))
    op.create_foreign_key(
        "fk_attendance_records_scanner_device", "attendance_records", "scanner_devices",
        ["scanner_device_id"], ["id"], ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint("fk_attendance_records_scanner_device", "attendance_records", type_="foreignkey")
    op.drop_column("attendance_records", "scanner_device_id")
    op.drop_index("ix_scanner_devices_pairing_code_hash", table_name="scanner_devices")
    op.drop_index("ix_scanner_devices_room", table_name="scanner_devices")
    op.drop_table("scanner_devices")
