"""Signed client for the Worker's review-only visual character suggestion endpoint."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
import uuid
from urllib.parse import urlsplit

import httpx

from .character_catalog import RecognitionCandidate

_SUPPORTED_MEDIA_TYPES = frozenset({"image/jpeg", "image/png", "image/webp"})
_MAX_IMAGE_BYTES = 5 * 1024 * 1024
_MAX_RESPONSE_BYTES = 16 * 1024
_PATH = "/internal/character-recognition"


class WorkerBoundCharacterVisionModel:
    """Request a visual name suggestion through the authenticated Cloudflare Worker.

    The provider deliberately has no calibrated confidence and therefore marks
    every non-empty suggestion as requiring human review.
    """

    requires_human_review = True

    def __init__(
        self,
        base_url: str,
        secret: str,
        *,
        client: httpx.AsyncClient | None = None,
        timeout: float = 12.0,
        clock=time.time,
        nonce_factory=uuid.uuid4,
        max_image_bytes: int = _MAX_IMAGE_BYTES,
    ) -> None:
        parsed = urlsplit(base_url) if isinstance(base_url, str) else None
        loopback = bool(
            parsed
            and parsed.scheme == "http"
            and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
            and parsed.port
            and not parsed.username
            and not parsed.password
            and not parsed.query
            and not parsed.fragment
        )
        if not parsed or (parsed.scheme != "https" and not loopback):
            raise ValueError("character recognition Worker URL must use HTTPS except for loopback")
        if parsed.query or parsed.fragment or parsed.username or parsed.password:
            raise ValueError("character recognition Worker URL must not contain credentials or query data")
        if not isinstance(secret, str) or len(secret.encode("utf-8")) < 32:
            raise ValueError("character recognition secret must contain at least 32 bytes")
        if (
            isinstance(timeout, bool)
            or not isinstance(timeout, (int, float))
            or timeout <= 0
            or timeout > 60
        ):
            raise ValueError("timeout must be greater than 0 and at most 60 seconds")
        if (
            isinstance(max_image_bytes, bool)
            or not isinstance(max_image_bytes, int)
            or not 1 <= max_image_bytes <= _MAX_IMAGE_BYTES
        ):
            raise ValueError("max_image_bytes must be from 1 to 5242880")

        self._base_url = base_url.rstrip("/")
        self._secret = secret.encode("utf-8")
        self._client = client or httpx.AsyncClient(
            timeout=httpx.Timeout(float(timeout), connect=min(float(timeout), 5.0)),
            follow_redirects=False,
        )
        self._owns_client = client is None
        self._clock = clock
        self._nonce_factory = nonce_factory
        self._max_image_bytes = max_image_bytes

    async def predict(self, image: bytes, *, media_type: str) -> list[RecognitionCandidate]:
        if not isinstance(image, bytes) or not image:
            raise ValueError("image must be non-empty bytes")
        if len(image) > self._max_image_bytes:
            raise ValueError("image exceeds the configured byte limit")
        if not isinstance(media_type, str) or media_type not in _SUPPORTED_MEDIA_TYPES:
            raise ValueError("unsupported image media type")

        payload = {
            "image_base64": base64.b64encode(image).decode("ascii"),
            "media_type": media_type,
        }
        body = json.dumps(
            payload,
            separators=(",", ":"),
            ensure_ascii=True,
            allow_nan=False,
        ).encode("utf-8")
        timestamp = str(int(self._clock()))
        nonce_value = self._nonce_factory()
        nonce = nonce_value.hex if hasattr(nonce_value, "hex") else str(nonce_value)
        nonce = nonce.replace("-", "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", nonce):
            raise ValueError("nonce factory returned an invalid value")
        signing_text = (
            f"{timestamp}\n{nonce}\nPOST\n{_PATH}\n{hashlib.sha256(body).hexdigest()}"
        )
        signature = hmac.new(
            self._secret, signing_text.encode("utf-8"), hashlib.sha256
        ).hexdigest()

        response = await self._client.post(
            self._base_url + _PATH,
            content=body,
            headers={
                "content-type": "application/json",
                "X-KageCatch-Timestamp": timestamp,
                "X-KageCatch-Nonce": nonce,
                "X-KageCatch-Signature": signature,
            },
        )
        if len(response.content) > _MAX_RESPONSE_BYTES:
            raise RuntimeError("character recognition Worker response exceeded its size limit")
        response.raise_for_status()
        try:
            result = response.json()
        except ValueError as exc:
            raise RuntimeError("character recognition Worker returned invalid JSON") from exc
        if not isinstance(result, dict) or set(result) != {"character_name"}:
            raise RuntimeError("character recognition Worker returned an invalid response")
        name = result["character_name"]
        if name is None:
            return []
        if (
            not isinstance(name, str)
            or not name.strip()
            or len(name.strip()) > 100
            or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in name)
        ):
            raise RuntimeError("character recognition Worker returned an invalid name")

        # A fixed placeholder score is never a calibrated probability. The model
        # adapter enforces review-only behavior for this provider.
        return [RecognitionCandidate(name=name.strip(), confidence=0.5)]

    async def close(self) -> None:
        if self._owns_client:
            await self._client.aclose()
