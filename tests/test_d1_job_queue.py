import hashlib
import hmac
import json
import unittest

import httpx

from kagecatch.d1_job_queue import D1JobQueue

SECRET = "test-secret-with-at-least-thirty-two-bytes"
BASE_URL = "https://control.example.test"


class D1JobQueueTests(unittest.IsolatedAsyncioTestCase):
    async def test_enqueue_uses_signed_internal_endpoint_and_returns_job(self):
        observed = {}

        async def handler(request):
            observed["request"] = request
            return httpx.Response(201, json={"job": {
                "job_id": "a" * 32, "job_type": "recognize", "payload": {"spawn_id": 4},
                "priority": 2, "status": "queued", "attempts": 0, "max_attempts": 3,
                "worker_id": None, "lease_until": None, "lease_generation": 0,
            }})

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            queue = D1JobQueue(BASE_URL, SECRET, client=client,
                               clock=lambda: 1794140000, nonce_factory=lambda: "b" * 32)
            job = await queue.enqueue("recognize", {"spawn_id": 4}, priority=2,
                                      idempotency_key="spawn:4")

        request = observed["request"]
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.url.path, "/internal/job-queue")
        payload = json.loads(request.content)
        self.assertEqual(payload["action"], "enqueue")
        self.assertEqual(payload["idempotency_key"], "spawn:4")
        signing_text = "\n".join([
            request.headers["X-KageCatch-Timestamp"],
            request.headers["X-KageCatch-Nonce"], "POST", "/internal/job-queue",
            hashlib.sha256(request.content).hexdigest(),
        ])
        expected = hmac.new(SECRET.encode(), signing_text.encode(), hashlib.sha256).hexdigest()
        self.assertTrue(hmac.compare_digest(expected, request.headers["X-KageCatch-Signature"]))
        self.assertEqual(job.job_id, "a" * 32)
        self.assertEqual(job.payload, {"spawn_id": 4})

    async def test_claim_and_complete_are_fenced_by_worker_and_generation(self):
        calls = []

        async def handler(request):
            payload = json.loads(request.content)
            calls.append(payload)
            if payload["action"] == "claim":
                return httpx.Response(200, json={"job": {
                    "job_id": "c" * 32, "job_type": "recognize", "payload": {},
                    "priority": 0, "status": "running", "attempts": 1, "max_attempts": 3,
                    "worker_id": "worker-a", "lease_until": 1794140060, "lease_generation": 7,
                }})
            return httpx.Response(200, json={"status": "completed"})

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            queue = D1JobQueue(BASE_URL, SECRET, client=client)
            job = await queue.claim_next("worker-a", lease_seconds=60, job_types=["recognize"])
            await queue.complete(job.job_id, "worker-a", lease_generation=job.lease_generation)

        self.assertEqual(calls[0]["action"], "claim")
        self.assertEqual(calls[1], {
            "action": "complete", "job_id": "c" * 32,
            "worker_id": "worker-a", "lease_generation": 7,
        })

    async def test_lease_generation_must_be_positive_non_boolean_integer(self):
        async def handler(request):
            self.fail("invalid lease generation must be rejected before making a request")

        for method in ("complete", "dead_letter", "renew_lease", "fail"):
            for invalid in (True, False, 0, -1, 1.5, "7", None):
                async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
                    queue = D1JobQueue(BASE_URL, SECRET, client=client)
                    with self.subTest(method=method, value=invalid):
                        with self.assertRaises(ValueError):
                            if method == "complete":
                                await queue.complete("c" * 32, "worker-a", lease_generation=invalid)
                            elif method == "dead_letter":
                                await queue.dead_letter("c" * 32, "worker-a", lease_generation=invalid)
                            elif method == "renew_lease":
                                await queue.renew_lease("c" * 32, "worker-a", lease_generation=invalid)
                            else:
                                await queue.fail("c" * 32, "worker-a", lease_generation=invalid)

    async def test_renew_lease_rejects_malformed_lease_until_response(self):
        for invalid in (True, "1794140060", None, float("nan"), float("inf"), -float("inf")):
            async def handler(request, value=invalid):
                return httpx.Response(200, json={"lease_until": value})

            async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
                queue = D1JobQueue(BASE_URL, SECRET, client=client)
                with self.subTest(value=invalid):
                    with self.assertRaises(RuntimeError):
                        await queue.renew_lease("c" * 32, "worker-a", lease_generation=7)

    async def test_renew_lease_accepts_finite_numeric_timestamp(self):
        async def handler(request):
            return httpx.Response(200, json={"lease_until": 1794140060.5})

        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            queue = D1JobQueue(BASE_URL, SECRET, client=client)
            self.assertEqual(
                await queue.renew_lease("c" * 32, "worker-a", lease_generation=7),
                1794140060.5,
            )

    async def test_count_endpoints_reject_coercible_or_negative_values(self):
        methods = {
            "recover_expired": (lambda queue: queue.recover_expired(), "recovered"),
            "pending_count": (lambda queue: queue.pending_count(), "count"),
            "dead_letter_count": (lambda queue: queue.dead_letter_count(), "count"),
        }
        for method, (invoke, field) in methods.items():
            for invalid in (True, -1, 1.5, "2", None):
                async def handler(request, value=invalid, key=field):
                    return httpx.Response(200, json={key: value})

                async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
                    queue = D1JobQueue(BASE_URL, SECRET, client=client)
                    with self.subTest(method=method, value=invalid):
                        with self.assertRaises(RuntimeError):
                            await invoke(queue)

    async def test_rejects_insecure_url_and_short_secret(self):
        with self.assertRaises(ValueError):
            D1JobQueue("http://control.example.test", SECRET)
        with self.assertRaises(ValueError):
            D1JobQueue(BASE_URL, "short")


if __name__ == "__main__":
    unittest.main()
