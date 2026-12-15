"""Technical log of the API for the system owner: which calls succeeded, which failed and why.

Every API request is kept as one small JSON entry in Redis (capped lists, so the log
never grows without bound and costs no database writes):

* ``syslog:requests``: the latest REQUEST_CAP calls, successful or not;
* ``syslog:errors``: the latest ERROR_CAP server errors (5xx) with their traceback,
  kept apart so a burst of normal traffic does not push them out.

Background jobs report their last run in ``syslog:job:<name>``.
No request bodies, query strings, tokens or passwords are ever stored.
Logging must never break a request: every Redis failure is swallowed.
"""
import json
import logging
import traceback
from datetime import datetime, timedelta, timezone

from redis import Redis
from redis.exceptions import RedisError

from app.core.config import settings

logger = logging.getLogger(__name__)

REQUESTS_KEY = "syslog:requests"
ERRORS_KEY = "syslog:errors"
JOB_KEY = "syslog:job:{name}"
REQUEST_CAP = 20000
ERROR_CAP = 1000
MESSAGE_LIMIT = 500
TRACEBACK_LIMIT = 6000

_redis: Redis | None = None


def _client() -> Redis:
    global _redis
    if _redis is None:
        _redis = Redis.from_url(settings.REDIS_URL, decode_responses=True, socket_connect_timeout=1, socket_timeout=1)
    return _redis


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def outcome_of(status: int) -> str:
    if status >= 500:
        return "server_error"
    if status >= 400:
        return "client_error"
    return "success"


def format_exception(exc: BaseException) -> str:
    return "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))[-TRACEBACK_LIMIT:]


def record_request(entry: dict) -> None:
    """Store one finished request; 5xx entries also go to the error list."""
    entry = dict(entry)
    if entry.get("message"):
        entry["message"] = str(entry["message"])[:MESSAGE_LIMIT]
    try:
        pipe = _client().pipeline(transaction=False)
        payload = json.dumps(entry, ensure_ascii=False, default=str)
        pipe.lpush(REQUESTS_KEY, payload)
        pipe.ltrim(REQUESTS_KEY, 0, REQUEST_CAP - 1)
        if entry.get("outcome") == "server_error":
            pipe.lpush(ERRORS_KEY, payload)
            pipe.ltrim(ERRORS_KEY, 0, ERROR_CAP - 1)
        pipe.execute()
    except RedisError:
        logger.warning("system_log_unavailable")


def record_job(name: str, ok: bool, summary: dict | None = None, error: str | None = None) -> None:
    try:
        _client().set(JOB_KEY.format(name=name), json.dumps(
            {"name": name, "ok": ok, "at": now_iso(), "summary": summary or {}, "error": (error or "")[:TRACEBACK_LIMIT]},
            ensure_ascii=False, default=str,
        ))
    except RedisError:
        logger.warning("system_log_unavailable")


def read_jobs(names: list[str]) -> list[dict]:
    try:
        values = _client().mget([JOB_KEY.format(name=n) for n in names])
    except RedisError:
        return []
    return [json.loads(v) if v else {"name": n, "ok": None, "at": None} for n, v in zip(names, values)]


def _load(key: str, limit: int) -> list[dict]:
    try:
        raw = _client().lrange(key, 0, limit - 1)
    except RedisError:
        return []
    entries = []
    for item in raw:
        try:
            entries.append(json.loads(item))
        except ValueError:
            continue
    return entries


def search(*, outcome: str | None = None, query: str | None = None, method: str | None = None,
           errors_only: bool = False, offset: int = 0, limit: int = 100) -> tuple[list[dict], int]:
    """Newest first. ``errors_only`` reads the long-lived 5xx list."""
    entries = _load(ERRORS_KEY if errors_only else REQUESTS_KEY, ERROR_CAP if errors_only else REQUEST_CAP)
    if outcome:
        entries = [e for e in entries if e.get("outcome") == outcome]
    if method:
        entries = [e for e in entries if e.get("method") == method.upper()]
    if query:
        q = query.lower()
        entries = [e for e in entries if q in " ".join(str(e.get(k, "")) for k in ("path", "route", "message", "error_type", "user_id", "ip", "status")).lower()]
    return entries[offset:offset + limit], len(entries)


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    return round(ordered[min(len(ordered) - 1, int(round(pct * (len(ordered) - 1))))], 1)


def summary(hours: int = 24) -> dict:
    """Counts, latency and the worst endpoints over the last ``hours``, plus an hourly timeline."""
    now = datetime.now(timezone.utc)
    since = now - timedelta(hours=hours)
    window = []
    for e in _load(REQUESTS_KEY, REQUEST_CAP):
        try:
            at = datetime.fromisoformat(e["ts"].replace("Z", "+00:00"))
        except (KeyError, ValueError):
            continue
        if at < since:
            break  # newest first: everything after is older
        e["_at"] = at
        window.append(e)

    counts = {"success": 0, "client_error": 0, "server_error": 0}
    per_route: dict[str, dict] = {}
    buckets = [{"hour": (now - timedelta(hours=hours - 1 - i)).replace(minute=0, second=0, microsecond=0).isoformat().replace("+00:00", "Z"),
                "success": 0, "client_error": 0, "server_error": 0} for i in range(hours)]
    for e in window:
        outcome = e.get("outcome", "success")
        counts[outcome] = counts.get(outcome, 0) + 1
        key = f"{e.get('method')} {e.get('route')}"
        stats = per_route.setdefault(key, {"route": key, "total": 0, "client_error": 0, "server_error": 0, "ms": []})
        stats["total"] += 1
        if outcome != "success":
            stats[outcome] += 1
        stats["ms"].append(float(e.get("ms") or 0))
        index = hours - 1 - int((now - e["_at"]).total_seconds() // 3600)
        if 0 <= index < hours:
            buckets[index][outcome] += 1

    total = len(window)
    durations = [float(e.get("ms") or 0) for e in window]
    failing = sorted((r for r in per_route.values() if r["client_error"] + r["server_error"]),
                     key=lambda r: (r["server_error"], r["client_error"]), reverse=True)[:6]
    slow = sorted((r for r in per_route.values() if r["total"] >= 3), key=lambda r: _percentile(r["ms"], 0.95) or 0, reverse=True)[:6]
    shape = lambda r: {"route": r["route"], "total": r["total"], "client_error": r["client_error"],
                       "server_error": r["server_error"], "p95_ms": _percentile(r["ms"], 0.95)}
    return {
        "hours": hours,
        "total": total,
        **counts,
        "success_rate": round(counts["success"] / total, 4) if total else None,
        "avg_ms": round(sum(durations) / total, 1) if total else None,
        "p95_ms": _percentile(durations, 0.95),
        "top_failing": [shape(r) for r in failing],
        "slowest": [shape(r) for r in slow],
        "timeline": buckets,
    }
