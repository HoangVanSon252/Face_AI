"""Fixed teaching slots: a ca học meets once a week on one weekday in one slot.

Campus wall-clock times (APP_UTC_OFFSET_MINUTES); sessions are generated from them.
"""
from dataclasses import dataclass


@dataclass(frozen=True)
class TimeSlot:
    number: int
    name: str
    start: str  # HH:MM
    end: str  # HH:MM


TIME_SLOTS: dict[int, TimeSlot] = {
    1: TimeSlot(1, "Ca sáng", "07:00", "10:00"),
    2: TimeSlot(2, "Ca chiều", "13:00", "16:00"),
    3: TimeSlot(3, "Ca tối", "18:00", "21:00"),
}

# Python weekday numbers: 0 = Monday ... 6 = Sunday.
WEEKDAY_LABELS = ["Thứ 2", "Thứ 3", "Thứ 4", "Thứ 5", "Thứ 6", "Thứ 7", "Chủ nhật"]

# Late when checking in more than this many minutes after the slot start, unless a
# session says otherwise (arriving any time from the auto-open, 15 min before, is on time).
DEFAULT_LATE_MINUTES = 5


def slot_label(weekday: int | None, slot: int | None) -> str | None:
    if weekday is None or slot not in TIME_SLOTS:
        return None
    s = TIME_SLOTS[slot]
    return f"{WEEKDAY_LABELS[weekday]} · {s.name} ({s.start}–{s.end})"


def slots_payload() -> list[dict]:
    return [{"slot": s.number, "name": s.name, "start": s.start, "end": s.end} for s in TIME_SLOTS.values()]
