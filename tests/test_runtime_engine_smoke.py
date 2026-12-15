"""Safe end-to-end smoke test for recognition and Catch orchestration.

The vision provider and target adapter are deterministic fakes. No external
image service, Telegram account, or target bot receives a request.
"""
from __future__ import annotations

import unittest

from kagecatch.catch_pipeline import CatchPipeline
from kagecatch.engine import CatchEngine, CatchReceipt
from kagecatch.recognition.character_catalog import (
    CharacterRecognitionEngine,
    RecognitionCandidate,
    load_character_catalog,
)
from kagecatch.recognition.model_adapter import CharacterModelAdapter
from kagecatch.spawn_detector import SpawnDetector
from kagecatch.targets.senpai_catcher import SenpaiCatcherAdapter


class FakeVisionModel:
    async def predict(self, image: bytes, *, media_type: str):
        if image != b"test-frame" or media_type != "image/jpeg":
            raise AssertionError("unexpected smoke-test image input")
        return [RecognitionCandidate("Naruto", 0.99)]


class FakeFrameExtractor:
    async def extract_first_frame(self, event):
        return b"test-frame"


class FakeTraceMoe:
    async def search(self, image: bytes):
        return {
            "result": [{
                "anilist": {"title": {"english": "Naruto"}},
                "similarity": 0.99,
                "episode": 12,
            }]
        }


class FakeEvent:
    sender_id = 9001
    chat_id = -100123456
    id = 777
    raw_text = "A New Character Has Appeared!"
    video_bytes = b"fake-video"


class FakeAdmission:
    def __init__(self):
        self.reservations = []

    async def reserve(self, *, user_id: str, source: str, dedupe_key: str):
        self.reservations.append((user_id, source, dedupe_key))
        return "admitted"


class DryRunCatchAdapter:
    source = "senpai_catcher"
    media_kind = "video"

    def __init__(self):
        self.sent = []
        self.verified = []

    async def send_catch(self, spawn, character_name: str):
        self.sent.append((spawn, character_name))
        return CatchReceipt(reference="dry-run:spawn-777", character_name=character_name)

    async def verify_catch(self, receipt):
        self.verified.append(receipt.reference)
        return receipt.reference == "dry-run:spawn-777"


class FakeReviewPipeline:
    async def process_spawn(self, *, spawn, user_id: str, event):
        return {"status": "review_queued"}


class FakeDetector:
    def __init__(self, detected):
        self.detected = detected

    async def detect(self, _event):
        return self.detected


class RuntimeEngineSmokeTests(unittest.IsolatedAsyncioTestCase):
    async def test_recognition_to_verified_dry_run_catch_path(self):
        catalog = load_character_catalog()
        recognizer = CharacterModelAdapter(
            CharacterRecognitionEngine(catalog, confidence_threshold=0.85),
            FakeVisionModel(),
            timeout_seconds=1.0,
        )
        target = SenpaiCatcherAdapter(
            sender_id=9001,
            frame_extractor=FakeFrameExtractor(),
            trace_client=FakeTraceMoe(),
            character_recognizer=recognizer,
        )
        detector = SpawnDetector(adapters=(target,))
        event = FakeEvent()
        detected = await detector.detect(event)

        self.assertIsNotNone(detected)
        self.assertEqual(detected.metadata.character_name, "Naruto Uzumaki")
        self.assertEqual(detected.metadata.additional["character_recognition_status"], "known")

        admission = FakeAdmission()
        engine = CatchEngine(
            confidence_threshold=0.92,
            admission=admission,
            enabled=True,
        )
        dry_run_adapter = DryRunCatchAdapter()
        pipeline = CatchPipeline(
            detector=FakeDetector(detected),
            catch_engine=engine,
            adapter_factory=lambda user_id, incoming_event, spawn: dry_run_adapter,
            catch_is_enabled=lambda user_id: True,
            review_pipeline=FakeReviewPipeline(),
        )

        result = await pipeline.process(event=event, user_id="9001")

        self.assertEqual(result["status"], "verified")
        self.assertEqual(result["character_name"], "Naruto Uzumaki")
        self.assertEqual(len(dry_run_adapter.sent), 1)
        self.assertEqual(dry_run_adapter.verified, ["dry-run:spawn-777"])
        self.assertEqual(len(admission.reservations), 1)


if __name__ == "__main__":
    unittest.main()
