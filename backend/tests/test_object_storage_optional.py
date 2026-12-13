from unittest.mock import patch

from app.core.config import settings
from app.services import object_storage


def test_startup_does_not_fail_without_object_storage():
    with patch.object(settings, "OBJECT_STORAGE_ENDPOINT", None), patch.object(object_storage, "_client") as client:
        assert object_storage.storage_configured() is False
        object_storage.ensure_bucket()  # must not raise
        client.assert_not_called()


def test_storage_configured_needs_all_three_settings():
    with patch.object(settings, "OBJECT_STORAGE_ENDPOINT", "https://s3.example"), \
         patch.object(settings, "OBJECT_STORAGE_ACCESS_KEY", "a"), \
         patch.object(settings, "OBJECT_STORAGE_SECRET_KEY", "b"):
        assert object_storage.storage_configured() is True
