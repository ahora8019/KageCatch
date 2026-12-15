import asyncio
import os
import unittest
from unittest.mock import patch

from kagecatch.core_api import _configured_spawn_recognition


SECRET = "worker-ai-core-test-secret-0123456789"


class WorkerCharacterRecognitionConfigurationTests(unittest.TestCase):
    def test_worker_ai_provider_is_injected_as_review_only(self):
        with patch.dict(os.environ, {
            "KAGECATCH_PANEL_QUEUE_URL": "https://kagecatch-control.ahora-project.workers.dev",
            "KAGECATCH_CORE_SECRET": SECRET,
        }):
            detector, resolver = _configured_spawn_recognition(
                core_secret=SECRET,
            )

        recognizer = detector.adapters[0].character_recognizer
        self.assertIsNotNone(recognizer)
        self.assertEqual(len(detector.adapters), 1)
        self.assertIs(detector.adapters[0].character_recognizer, recognizer)
        self.assertTrue(recognizer.model.requires_human_review)
        self.assertGreaterEqual(len(recognizer.engine.catalog), 10)
        self.assertEqual(
            recognizer.engine.catalog.resolve("Sakura Haruno").canonical_name,
            "Sakura Haruno",
        )
        asyncio.run(recognizer.model.close())

    def test_character_provider_is_not_created_without_worker_url_or_core_secret(self):
        with patch.dict(os.environ, {
            "KAGECATCH_CHARACTER_RECOGNITION_URL": "",
            "KAGECATCH_PANEL_QUEUE_URL": "",
            "KAGECATCH_SESSION_STORE_URL": "",
            "KAGECATCH_CORE_SECRET": "",
        }):
            detector, resolver = _configured_spawn_recognition(
                core_secret="",
            )

        recognizer = detector.adapters[0].character_recognizer
        self.assertIsNone(recognizer)
        self.assertIsNone(detector.adapters[0].character_recognizer)


if __name__ == "__main__":
    unittest.main()
