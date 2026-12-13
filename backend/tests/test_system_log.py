"""The owner's technical log: every call is recorded with its outcome, never with secrets."""
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.core.exceptions import setup_exception_handler
from app.core.request_log import RequestLogMiddleware
from app.services import system_log


class FakeRedis:
    def __init__(self):
        self.lists, self.values = {}, {}

    def pipeline(self, transaction=False):
        return self

    def execute(self):
        return []

    def lpush(self, key, value):
        self.lists.setdefault(key, []).insert(0, value)

    def ltrim(self, key, start, end):
        self.lists[key] = self.lists.get(key, [])[start:end + 1]

    def lrange(self, key, start, end):
        return self.lists.get(key, [])[start:None if end == -1 else end + 1]

    def set(self, key, value):
        self.values[key] = value

    def mget(self, keys):
        return [self.values.get(k) for k in keys]


class Login(BaseModel):
    password: str


def _app():
    app = FastAPI()
    setup_exception_handler(app)
    app.add_middleware(RequestLogMiddleware)

    @app.get("/api/v1/ok/{item_id}")
    def ok(item_id: int):
        return {"id": item_id}

    @app.get("/api/v1/denied")
    def denied():
        raise HTTPException(status_code=403, detail="Không đủ quyền")

    @app.get("/api/v1/crash")
    def crash():
        raise RuntimeError("database exploded")

    @app.post("/api/v1/login")
    def login(data: Login):
        return {}

    @app.get("/health")
    def health():
        return {}

    @app.get("/api/v1/system/health")
    def console_poll():
        return {}
    return app


def test_requests_are_logged_with_outcome_route_and_error(monkeypatch):
    fake = FakeRedis()
    monkeypatch.setattr(system_log, "_client", lambda: fake)
    client = TestClient(_app(), raise_server_exceptions=False)
    client.get("/api/v1/ok/42?secret=abc")
    client.get("/api/v1/denied")
    client.get("/api/v1/crash")
    client.post("/api/v1/login", json={"password": 123})
    client.get("/health")
    client.get("/api/v1/system/health")

    items, total = system_log.search()
    assert total == 4  # neither /health nor the owner console's polling is logged
    assert len({e["id"] for e in items}) == 4  # every entry has its own stable id
    crash, denied, ok = items[1], items[2], items[3]
    assert ok["outcome"] == "success" and ok["route"] == "/api/v1/ok/{item_id}" and ok["path"] == "/api/v1/ok/42"
    assert denied["status"] == 403 and denied["outcome"] == "client_error" and denied["message"] == "Không đủ quyền"
    assert crash["status"] == 500 and crash["error_type"] == "RuntimeError" and "database exploded" in crash["traceback"]
    # Server errors also land in the long-lived error list.
    assert [e["path"] for e in system_log.search(errors_only=True)[0]] == ["/api/v1/crash"]
    # Neither the query string nor submitted values are stored.
    raw = " ".join(fake.lists[system_log.REQUESTS_KEY])
    assert "secret=abc" not in raw and "123" not in raw


def test_summary_counts_and_filters(monkeypatch):
    fake = FakeRedis()
    monkeypatch.setattr(system_log, "_client", lambda: fake)
    client = TestClient(_app(), raise_server_exceptions=False)
    for _ in range(3):
        client.get("/api/v1/ok/1")
    client.get("/api/v1/denied")
    client.get("/api/v1/crash")
    s = system_log.summary(24)
    assert (s["total"], s["success"], s["client_error"], s["server_error"]) == (5, 3, 1, 1)
    assert s["success_rate"] == 0.6
    assert s["top_failing"][0]["route"] == "GET /api/v1/crash"
    assert sum(b["success"] for b in s["timeline"]) == 3
    assert system_log.search(outcome="client_error")[1] == 1
    assert system_log.search(query="crash")[1] == 1


def test_logging_never_breaks_a_request_when_redis_is_down(monkeypatch):
    from redis.exceptions import ConnectionError as RedisDown

    class Down(FakeRedis):
        def execute(self):
            raise RedisDown("down")
    monkeypatch.setattr(system_log, "_client", lambda: Down())
    assert TestClient(_app()).get("/api/v1/ok/1").status_code == 200
