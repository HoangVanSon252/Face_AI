"""A crash must still carry CORS headers, or a cross-site frontend reports 'cannot connect'."""
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.core import middleware
from app.core.config import settings

ORIGIN = "https://face-ai-web.example"


def _app() -> FastAPI:
    app = FastAPI()

    @app.get("/boom")
    def boom():
        raise RuntimeError("database went away")

    with patch.object(type(settings), "allowed_origins_list", property(lambda _s: [ORIGIN])), \
         patch.object(type(settings), "allowed_hosts_list", property(lambda _s: ["testserver"])):
        middleware.setup_middlewares(app)
    return app


def test_unhandled_error_is_a_json_500_with_cors_headers():
    client = TestClient(_app(), raise_server_exceptions=False)
    res = client.get("/boom", headers={"Origin": ORIGIN})
    assert res.status_code == 500
    assert res.json()["code"] == "INTERNAL_SERVER_ERROR"
    assert "database went away" not in res.text
    assert res.headers["access-control-allow-origin"] == ORIGIN


def test_kiosk_device_token_header_is_allowed_cross_site():
    client = TestClient(_app())
    res = client.options("/boom", headers={
        "Origin": ORIGIN, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "x-device-token",
    })
    assert res.status_code == 200
    assert "x-device-token" in res.headers["access-control-allow-headers"].lower()
