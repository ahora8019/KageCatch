import unittest
from dataclasses import replace
from unittest.mock import patch

from kagecatch.adapters import TARGETS
from kagecatch.engine import Spawn, Candidate
from kagecatch.telegram_catch_adapter import TelethonCatchAdapter


class FakeMessage:
    def __init__(self, message_id):
        self.id = message_id


class FakeClient:
    def __init__(self):
        self.sent = []

    async def send_message(self, username, text):
        self.sent.append((username, text))
        return FakeMessage(77)


class TelegramCatchAdapterTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        # These tests exercise the adapter mechanics with an explicit test-only
        # opt-in; production TARGETS remain disabled until command syntax approval.
        enabled_targets = {
            source: replace(target, enabled=True)
            for source, target in TARGETS.items()
        }
        self._target_patch = patch.dict(TARGETS, enabled_targets)
        self._target_patch.start()

    def tearDown(self):
        self._target_patch.stop()

    async def test_disabled_production_target_rejects_adapter_construction(self):
        with patch.dict(TARGETS, {"henta_catcher": replace(TARGETS["henta_catcher"], enabled=False)}):
            with self.assertRaisesRegex(RuntimeError, "disabled"):
                TelethonCatchAdapter(
                    client=FakeClient(), source="henta_catcher", dispatch_enabled=True
                )

    def spawn(self):
        return Spawn(
            source="henta_catcher",
            chat_id=100,
            message_id=200,
            media_kind="image",
            candidates=(Candidate("Sakura", 0.99),),
        )

    async def test_sends_only_when_target_response_verifier_is_configured(self):
        client = FakeClient()

        async def verifier(*args):
            return True

        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=True,
        )
        receipt = await adapter.send_catch(self.spawn(), "Sakura")

        self.assertEqual(client.sent, [("HentaCatcherBot", "/catch Sakura")])
        self.assertEqual(receipt.reference, "HentaCatcherBot:77")
        self.assertTrue(await adapter.verify_catch(receipt))

    async def test_dispatch_cannot_be_enabled_without_target_response_verifier(self):
        client = FakeClient()
        with self.assertRaisesRegex(ValueError, "response verifier"):
            TelethonCatchAdapter(
                client=client, source="henta_catcher", dispatch_enabled=True
            )
        self.assertEqual(client.sent, [])

    async def test_missing_verifier_after_construction_still_blocks_send(self):
        client = FakeClient()

        async def verifier(*args):
            return True

        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=True,
        )
        adapter.response_verifier = None
        with self.assertRaisesRegex(RuntimeError, "response verification"):
            await adapter.send_catch(self.spawn(), "Sakura")
        self.assertEqual(client.sent, [])

    async def test_only_target_response_verifier_can_confirm_success(self):
        client = FakeClient()
        async def verifier(actual_client, target, outgoing, receipt):
            return (
                actual_client is client
                and target == "HentaCatcherBot"
                and outgoing.id == 77
                and receipt.character_name == "Sakura"
            )

        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=True,
        )
        receipt = await adapter.send_catch(self.spawn(), "Sakura")
        self.assertTrue(await adapter.verify_catch(receipt))

    async def test_verifier_must_return_literal_true(self):
        client = FakeClient()

        async def verifier(*args):
            return "verified"

        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=True,
        )
        receipt = await adapter.send_catch(self.spawn(), "Sakura")

        self.assertFalse(await adapter.verify_catch(receipt))

    async def test_modified_receipt_cannot_reuse_a_sent_message(self):
        from kagecatch.engine import CatchReceipt

        client = FakeClient()

        async def verifier(*args):
            return True

        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=True,
        )
        receipt = await adapter.send_catch(self.spawn(), "Sakura")
        forged = CatchReceipt(reference=receipt.reference, character_name="Other")

        self.assertFalse(await adapter.verify_catch(forged))

    async def test_verifier_exception_fails_closed(self):
        client = FakeClient()

        async def verifier(*args):
            raise RuntimeError("listener unavailable")

        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=True,
        )
        receipt = await adapter.send_catch(self.spawn(), "Sakura")

        self.assertFalse(await adapter.verify_catch(receipt))

    async def test_rejects_spawn_from_another_source_before_sending(self):
        client = FakeClient()

        async def verifier(*args):
            return True

        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=True,
        )
        spawn = self.spawn()
        wrong = Spawn(
            source="character_catcher",
            chat_id=spawn.chat_id,
            message_id=spawn.message_id,
            media_kind=spawn.media_kind,
            candidates=spawn.candidates,
        )
        with self.assertRaises(ValueError):
            await adapter.send_catch(wrong, "Sakura")
        self.assertEqual(client.sent, [])


    async def test_dispatch_is_disabled_by_default(self):
        client = FakeClient()
        adapter = TelethonCatchAdapter(client=client, source="henta_catcher")
        with self.assertRaises(RuntimeError):
            await adapter.send_catch(self.spawn(), "Sakura")
        self.assertEqual(client.sent, [])

    async def test_dispatch_requires_explicit_opt_in(self):
        client = FakeClient()

        async def verifier(*args):
            return True

        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=False,
        )
        with self.assertRaisesRegex(RuntimeError, "dispatch is disabled"):
            await adapter.send_catch(self.spawn(), "Sakura")
        self.assertEqual(client.sent, [])


    async def test_sent_message_cache_is_bounded_and_evicts_oldest_receipts(self):
        class IncrementingClient(FakeClient):
            def __init__(self):
                super().__init__()
                self.next_id = 0

            async def send_message(self, username, text):
                self.next_id += 1
                self.sent.append((username, text))
                return FakeMessage(self.next_id)

        async def verifier(*args):
            return True

        client = IncrementingClient()
        adapter = TelethonCatchAdapter(
            client=client,
            source="henta_catcher",
            response_verifier=verifier,
            dispatch_enabled=True,
        )
        receipts = [
            await adapter.send_catch(self.spawn(), f"Sakura-{index}")
            for index in range(257)
        ]

        self.assertFalse(await adapter.verify_catch(receipts[0]))
        self.assertTrue(await adapter.verify_catch(receipts[-1]))


if __name__ == "__main__":
    unittest.main()
