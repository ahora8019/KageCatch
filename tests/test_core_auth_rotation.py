import hashlib
import hmac
import os
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from kagecatch.core_api import InMemoryNonceStore, create_app


CURRENT_SECRET = "current-core-secret-0123456789abcdef"
PREVIOUS_SECRET = "previous-core-secret-0123456789ab"


def signed_headers(secret: str, *, nonce: str) -> dict[str, str]:
    timestamp = int(time.time())
    path = "/v1/health"
    body_hash = hashlib.sha256(b"").hexdigest()
    message = f"{timestamp}\n{nonce}\nGET\n{path}\n{body_hash}".encode()
    signature = hmac.new(secret.encode(), message, hashlib.sha256).hexdigest()
    return {
        "X-KageCatch-Timestamp": str(timestamp),
        "X-KageCatch-Nonce": nonce,
        "X-KageCatch-Signature": signature,
    }


class CoreSecretRotationTests(unittest.TestCase):
    def make_client(self) -> TestClient:
        app = create_app(
            core_secret=CURRENT_SECRET,
            runtime=object(),
            session_manager=object(),
            nonce_store=InMemoryNonceStore(),
        )
        return TestClient(app)

    def test_current_secret_remains_accepted_during_rotation(self):
        with patch.dict(os.environ, {"KAGECATCH_CORE_SECRET_PREVIOUS": PREVIOUS_SECRET}):
            with self.make_client() as client:
                response = client.get(
                    "/v1/health",
                    headers=signed_headers(CURRENT_SECRET, nonce="current-key-nonce-0001"),
                )
        self.assertEqual(response.status_code, 200)

    def test_previous_secret_is_accepted_during_rotation(self):
        with patch.dict(os.environ, {"KAGECATCH_CORE_SECRET_PREVIOUS": PREVIOUS_SECRET}):
            with self.make_client() as client:
                response = client.get(
                    "/v1/health",
                    headers=signed_headers(PREVIOUS_SECRET, nonce="previous-key-nonce-001"),
                )
        self.assertEqual(response.status_code, 200)

    def test_unknown_secret_is_rejected_during_rotation(self):
        unknown = "unknown-core-secret-0123456789abcdef"
        with patch.dict(os.environ, {"KAGECATCH_CORE_SECRET_PREVIOUS": PREVIOUS_SECRET}):
            with self.make_client() as client:
                response = client.get(
                    "/v1/health",
                    headers=signed_headers(unknown, nonce="unknown-key-nonce-00001"),
                )
        self.assertEqual(response.status_code, 401)

    def test_short_previous_secret_fails_closed_at_startup(self):
        with patch.dict(os.environ, {"KAGECATCH_CORE_SECRET_PREVIOUS": "too-short"}):
            with self.assertRaisesRegex(ValueError, "KAGECATCH_CORE_SECRET_PREVIOUS"):
                create_app(
                    core_secret=CURRENT_SECRET,
                    runtime=object(),
                    session_manager=object(),
                    nonce_store=InMemoryNonceStore(),
                )

    def test_previous_secret_is_not_accepted_when_not_configured(self):
        with patch.dict(os.environ, {"KAGECATCH_CORE_SECRET_PREVIOUS": ""}):
            with self.make_client() as client:
                response = client.get(
                    "/v1/health",
                    headers=signed_headers(PREVIOUS_SECRET, nonce="no-previous-key-nonce-1"),
                )
        self.assertEqual(response.status_code, 401)


if __name__ == "__main__":
    unittest.main()
