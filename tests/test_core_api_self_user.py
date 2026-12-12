import hashlib
import hmac
import time
import unittest

from fastapi.testclient import TestClient

from kagecatch.core_api import create_app


SECRET = "core-test-secret-0123456789abcdef"


def signed_headers(method: str, path: str, *, nonce: str) -> dict[str, str]:
    timestamp = str(int(time.time()))
    body_hash = hashlib.sha256(b"").hexdigest()
    signing_text = f"{timestamp}\n{nonce}\n{method.upper()}\n{path}\n{body_hash}"
    signature = hmac.new(
        SECRET.encode("utf-8"),
        signing_text.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return {
        "X-KageCatch-Timestamp": timestamp,
        "X-KageCatch-Nonce": nonce,
        "X-KageCatch-Signature": signature,
    }


class SelfUserCoreApiTests(unittest.TestCase):
    def test_blocks_account_routes_for_another_telegram_identity(self):
        app = create_app(
            core_secret=SECRET,
            self_user_telegram_id="12345",
        )
        with TestClient(app) as client:
            response = client.get(
                "/v1/accounts/67890",
                headers=signed_headers(
                    "GET", "/v1/accounts/67890", nonce="self-user-nonce-0001"
                ),
            )

        self.assertEqual(response.status_code, 403)
        self.assertEqual(response.json()["detail"], "self_user_account_mismatch")

    def test_allows_the_configured_identity_past_the_self_user_gate(self):
        app = create_app(
            core_secret=SECRET,
            self_user_telegram_id="12345",
        )
        with TestClient(app) as client:
            response = client.get(
                "/v1/accounts/12345",
                headers=signed_headers(
                    "GET", "/v1/accounts/12345", nonce="self-user-nonce-0002"
                ),
            )

        # The request reaches the account handler; no account store is injected
        # in this focused boundary test, so the handler returns its expected 503.
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"], "session_store_not_configured")

    def test_rejects_noncanonical_or_unsafe_self_user_ids(self):
        for invalid in ("0", "-1", "01", "1.5", str(2**52), "not-an-id"):
            with self.subTest(value=invalid):
                with self.assertRaises(ValueError):
                    create_app(
                        core_secret=SECRET,
                        self_user_telegram_id=invalid,
                    )

    def test_rejects_non_string_self_user_configuration(self):
        with self.assertRaises(ValueError):
            create_app(
                core_secret=SECRET,
                self_user_telegram_id=12345,  # type: ignore[arg-type]
            )

    def test_self_user_mode_is_disabled_by_default(self):
        app = create_app(core_secret=SECRET)
        with TestClient(app) as client:
            response = client.get(
                "/v1/accounts/67890",
                headers=signed_headers(
                    "GET", "/v1/accounts/67890", nonce="self-user-nonce-0003"
                ),
            )

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["detail"], "session_store_not_configured")


if __name__ == "__main__":
    unittest.main()
