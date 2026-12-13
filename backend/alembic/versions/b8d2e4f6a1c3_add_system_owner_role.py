"""single system owner role above the admins

Revision ID: b8d2e4f6a1c3
Revises: a7c1d2e3f4b5
"""
from alembic import op

revision = "b8d2e4f6a1c3"
down_revision = "a7c1d2e3f4b5"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE users MODIFY role ENUM('STUDENT','LECTURER','ADMIN','OWNER') NOT NULL")
    # Exactly one owner, enforced by the database: the generated column is 1 for the
    # owner and NULL for everyone else, and a UNIQUE index allows any number of NULLs.
    # VIRTUAL, not STORED: TiDB cannot add a stored generated column with ALTER TABLE,
    # and both MySQL and TiDB can put a unique index on a virtual one.
    op.execute("ALTER TABLE users ADD COLUMN owner_slot TINYINT GENERATED ALWAYS AS (IF(role = 'OWNER', 1, NULL)) VIRTUAL")
    op.execute("CREATE UNIQUE INDEX uq_users_single_owner ON users (owner_slot)")


def downgrade() -> None:
    op.execute("DROP INDEX uq_users_single_owner ON users")
    op.execute("ALTER TABLE users DROP COLUMN owner_slot")
    op.execute("DELETE FROM users WHERE role = 'OWNER'")
    op.execute("ALTER TABLE users MODIFY role ENUM('STUDENT','LECTURER','ADMIN') NOT NULL")
