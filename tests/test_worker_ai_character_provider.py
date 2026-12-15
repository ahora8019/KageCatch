import hashlib
import hmac
import json
import unittest

import httpx

from kagecatch.recognition.worker_ai import WorkerBoundCharacterVisionModel


class WorkerBoundCharacterVisionModelTests(unittest.IsolatedAsyncioTestCase):
    async def test_signed_request_returns_only_an_untrusted_name_candidate(self):
        def respond(request):
            body = request.content
            timestamp = request.headers["X-KageCatch-Timestamp"]
            nonce = request.headers["X-KageCatch-Nonce"]
            signing_text = "\n".join([
                timestamp,
                nonce,
                "POST",
                "/internal/character-recognition",
                hashlib.sha256(body).hexdigest(),
            ])
            expected = hmac.new(
                b"test-secret-with-at-least-thirty-two-bytes",
                signing_text.encode(),
                hashlib.sha256,
            ).hexdigest()
            self.assertEqual(request.headers["X-KageCatch-Signature"], expected)
            payload = json.loads(body)
            self.assertEqual(payload["image_base64"], "aGVsbG8=")
            self.assertEqual(payload["media_type"], "image/jpeg")
            return httpx.Response(200, json={"character_name": "Sakura"})

        client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
        model = WorkerBoundCharacterVisionModel(
            "https://worker.example.test",
            "test-secret-with-at-least-thirty-two-bytes",
            client=client,
            clock=lambda: 1_800_000_000,
            nonce_factory=lambda: "characterworker0000001",
        )

        candidates = await model.predict(b"hello", media_type="image/jpeg")

        self.assertTrue(model.requires_human_review)
        self.assertEqual(len(candidates), 1)
        self.assertEqual(candidates[0].name, "Sakura")
        self.assertEqual(candidates[0].confidence, 0.5)
        await client.aclose()

    async def test_null_model_result_produces_no_candidates(self):
        client = httpx.AsyncClient(
            transport=httpx.MockTransport(
                lambda request: httpx.Response(200, json={"character_name": None})
            )
        )
        model = WorkerBoundCharacterVisionModel(
            "https://worker.example.test",
            "test-secret-with-at-least-thirty-two-bytes",
            client=client,
            nonce_factory=lambda: "characterworker0000002",
        )
        self.assertEqual(
            await model.predict(b"hello", media_type="image/jpeg"),
            [],
        )
        await client.aclose()

    async def test_invalid_images_and_media_types_are_rejected_before_network(self):
        def fail(request):
            raise AssertionError("invalid input must not reach the Worker")

        client = httpx.AsyncClient(transport=httpx.MockTransport(fail))
        model = WorkerBoundCharacterVisionModel(
            "https://worker.example.test",
            "test-secret-with-at-least-thirty-two-bytes",
            client=client,
        )
        with self.assertRaises(ValueError):
            await model.predict(b"", media_type="image/jpeg")
        with self.assertRaises(ValueError):
            await model.predict(b"hello", media_type="image/gif")
        await client.aclose()


if __name__ == "__main__":
    unittest.main()
