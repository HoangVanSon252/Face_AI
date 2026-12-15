from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict
from app.schemas.common import UTCDateTime


class AuditLogResponse(BaseModel):
    id: int
    actor_user_id: int | None
    action: str
    entity_type: str | None
    entity_id: str | None
    ip_address: str | None
    user_agent: str | None
    details: dict[str, Any] | None
    created_at: UTCDateTime

    model_config = ConfigDict(from_attributes=True)
