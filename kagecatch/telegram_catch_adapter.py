"""Telethon-backed command adapter for supported character catcher bots.

Dispatch is intentionally separate from verification: sending a command never
counts as a successful catch. A target-specific response verifier must be
provided before a receipt can be marked verified.
"""
from __future__ import annotations

from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from .adapters import TARGETS, build_catch_command
from .engine import CatchReceipt, Spawn


@dataclass(frozen=True, slots=True)
class SentCatch:
    receipt: CatchReceipt
    target_username: str
    outgoing_message: Any


ResponseVerifier = Callable[[Any, str, Any, CatchReceipt], Awaitable[bool]]

# Keep only recent pending verification contexts; each entry retains a Telethon
# message object and must not grow without bound in a long-lived Core process.
_MAX_SENT_CATCHES = 256


class TelethonCatchAdapter:
    """Send a catch command through an already-authorized Telethon client."""

    def __init__(
        self,
        *,
        client: Any,
        source: str,
        response_verifier: ResponseVerifier | None = None,
        dispatch_enabled: bool = False,
    ) -> None:
        target = TARGETS.get(source)
        if target is None:
            raise ValueError("unsupported catch source")
        if not target.enabled:
            raise RuntimeError("catch source is disabled pending explicit command approval")
        if dispatch_enabled and not callable(response_verifier):
            raise ValueError("a target-specific response verifier is required before enabling dispatch")
        self.client = client
        self.source = source
        self.media_kind = target.media_kind
        self.target_username = target.username
        self.response_verifier = response_verifier
        # Live Telegram commands require both an explicit opt-in and a verifier.
        self.dispatch_enabled = bool(dispatch_enabled)
        self._sent: OrderedDict[str, SentCatch] = OrderedDict()

    async def send_catch(self, spawn: Spawn, character_name: str) -> CatchReceipt:
        if not self.dispatch_enabled:
            raise RuntimeError("live catch dispatch is disabled")
        if not callable(self.response_verifier):
            raise RuntimeError("target-specific response verification is required before sending")
        if spawn.source != self.source or spawn.media_kind != self.media_kind:
            raise ValueError("spawn does not match this catcher")
        command = build_catch_command(self.source, character_name)
        message = await self.client.send_message(self.target_username, command)
        message_id = getattr(message, "id", None)
        if not isinstance(message_id, int) or message_id <= 0:
            raise RuntimeError("Telegram did not return a sent message identifier")
        reference = f"{self.target_username}:{message_id}"
        receipt = CatchReceipt(reference=reference, character_name=character_name)
        self._sent[reference] = SentCatch(
            receipt=receipt,
            target_username=self.target_username,
            outgoing_message=message,
        )
        while len(self._sent) > _MAX_SENT_CATCHES:
            self._sent.popitem(last=False)
        return receipt

    async def verify_catch(self, receipt: CatchReceipt) -> bool:
        sent = self._sent.get(receipt.reference)
        if (
            sent is None
            or self.response_verifier is None
            or sent.receipt != receipt
            or sent.target_username != self.target_username
        ):
            return False
        try:
            result = await self.response_verifier(
                self.client,
                sent.target_username,
                sent.outgoing_message,
                sent.receipt,
            )
        except Exception:
            # A missing listener or verifier failure must never become success.
            return False
        # Do not coerce arbitrary truthy values (e.g. "false" or 1) to success.
        return result is True
