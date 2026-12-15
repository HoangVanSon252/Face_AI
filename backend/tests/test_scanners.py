"""Room scanner (kiosk) devices: pairing, device-token scope, exit PIN, room matching."""
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api.v1.endpoints import scanners
from app.core import security


class _Q:
    def __init__(self, result=None):
        self.result = result

    def filter(self, *a):
        return self

    def first(self):
        return self.result


class _DB:
    def __init__(self, device=None):
        self.device = device
        self.commits = 0

    def query(self, *a):
        return _Q(self.device)

    def commit(self):
        self.commits += 1


def _device(**kw):
    base = dict(id=1, name="Máy A2-301", room="A2-301", token_hash=None, pairing_code_hash=None, pairing_expires_at=None,
                exit_pin_hash=security.get_password_hash("2468"), paired_at=None, last_seen_at=None, battery_percent=None, user_agent=None)
    base.update(kw)
    return SimpleNamespace(**base)


def test_room_names_match_ignoring_case_and_spaces():
    assert scanners.norm_room(" a2 - 301 ") == scanners.norm_room("A2-301")
    assert scanners.norm_room(None) == ""


def test_missing_or_unknown_device_token_is_rejected():
    with pytest.raises(HTTPException) as exc:
        scanners.get_current_device(None, _DB())
    assert exc.value.status_code == 401
    with pytest.raises(HTTPException) as exc:
        scanners.get_current_device("forged", _DB(device=None))
    assert exc.value.status_code == 401


def test_pairing_returns_a_token_whose_hash_only_is_stored(monkeypatch):
    device = _device(pairing_code_hash=scanners._sha("123456"), pairing_expires_at=datetime.utcnow() + timedelta(minutes=5))
    monkeypatch.setattr(scanners, "write_audit_log", lambda *a, **k: None)
    request = SimpleNamespace(headers={"user-agent": "Phone"}, client=None, state=SimpleNamespace())
    out = scanners.pair.__wrapped__(request, scanners.PairRequest(code="123456"), _DB(device))
    token = out["device_token"]
    assert device.token_hash == scanners._sha(token) and token not in device.token_hash
    assert device.pairing_code_hash is None  # a code works once


def test_wrong_pairing_code_is_refused():
    request = SimpleNamespace(headers={}, client=None, state=SimpleNamespace())
    with pytest.raises(HTTPException) as exc:
        scanners.pair.__wrapped__(request, scanners.PairRequest(code="000000"), _DB(device=None))
    assert exc.value.status_code == 400


def test_leaving_kiosk_mode_needs_the_pin(monkeypatch):
    device = _device(token_hash="x" * 64, paired_at=datetime.utcnow())
    monkeypatch.setattr(scanners, "write_audit_log", lambda *a, **k: None)
    request = SimpleNamespace(headers={}, client=None, state=SimpleNamespace())
    with pytest.raises(HTTPException) as exc:
        scanners.unpair.__wrapped__(request, scanners.UnpairRequest(pin="1111"), _DB(device), device)
    assert exc.value.status_code == 403 and device.token_hash
    scanners.unpair.__wrapped__(request, scanners.UnpairRequest(pin="2468"), _DB(device), device)
    assert device.token_hash is None


def test_online_status_uses_the_heartbeat_window():
    now = datetime.utcnow()
    assert scanners._device_out(_device(token_hash="h", last_seen_at=now))["online"] is True
    assert scanners._device_out(_device(token_hash="h", last_seen_at=now - timedelta(minutes=2)))["online"] is False
    assert scanners._device_out(_device(token_hash=None, last_seen_at=now))["online"] is False


def test_exit_pin_must_be_digits():
    with pytest.raises(ValueError):
        scanners.DeviceCreate(name="Máy 1", room="A1", exit_pin="12ab")


def test_device_token_does_not_open_user_endpoints():
    """User endpoints read the Bearer JWT only; the kiosk header is ignored there."""
    from app.api import dependencies
    import inspect
    assert "x_device_token" not in inspect.signature(dependencies.get_current_user).parameters
