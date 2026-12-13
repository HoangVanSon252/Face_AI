from sqlalchemy import Column, BigInteger, String, DateTime, ForeignKey, SmallInteger
from sqlalchemy.sql import func

from app.database import Base


class ScannerDevice(Base):
    """A phone/tablet fixed in a room that only scans faces (kiosk).

    It never signs in as a person: after pairing it holds a device token (only
    its SHA-256 is stored) that is valid solely for the kiosk endpoints.
    """
    __tablename__ = "scanner_devices"

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    name = Column(String(100), nullable=False)
    room = Column(String(50), nullable=False, index=True)
    token_hash = Column(String(64), nullable=True, unique=True)
    pairing_code_hash = Column(String(64), nullable=True, index=True)
    pairing_expires_at = Column(DateTime, nullable=True)
    exit_pin_hash = Column(String(200), nullable=False)
    paired_at = Column(DateTime, nullable=True)
    last_seen_at = Column(DateTime, nullable=True)
    battery_percent = Column(SmallInteger, nullable=True)
    user_agent = Column(String(255), nullable=True)
    created_by = Column(BigInteger, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, nullable=False, default=func.now())
