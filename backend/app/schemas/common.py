"""One rule for every timestamp the API sends: UTC, ISO 8601, ending in "Z".

The database stores naive UTC (datetime.utcnow()). A naive value sent as is
("2026-12-15T09:14:33") is read by browsers as *local* time, which put every
such time 7 hours early in Vietnam. Response schemas use `UTCDateTime` instead
of `datetime`, so the offset can never be left out again.
"""
from datetime import datetime, timezone
from typing import Annotated

from pydantic import PlainSerializer


def utc_iso(value: datetime | None) -> str | None:
    if value is None:
        return None
    if value.tzinfo is not None:
        value = value.astimezone(timezone.utc).replace(tzinfo=None)
    return value.isoformat() + "Z"


UTCDateTime = Annotated[datetime, PlainSerializer(utc_iso, return_type=str, when_used="json")]
