import asyncio
import unittest
from pathlib import Path
from types import SimpleNamespace

from kagecatch.recognition.inference import run_inference


class FakeVisionModel:
    requires_human_review = True

    def __init__(self):
        self.calls = []

    async def predict(self, image, *, media_type):
        self.calls.append((image, media_type))
        if image == b"ambiguous":
            return []
        return [SimpleNamespace(name="Sakura Haruno", confidence=0.5)]


class RecognitionInferenceRunnerTests(unittest.IsolatedAsyncioTestCase):
    async def test_runs_every_dataset_image_and_preserves_review_only_suggestions(self):
        dataset = SimpleNamespace(
            dataset_id="validation-v1",
            split="validation",
            samples=(
                SimpleNamespace(
                    sample_id="sakura-1",
                    image_path=Path("sakura.jpg"),
                    media_type="image/jpeg",
                ),
                SimpleNamespace(
                    sample_id="ambiguous-1",
                    image_path=Path("ambiguous.png"),
                    media_type="image/png",
                ),
            ),
        )
        images = {"sakura.jpg": b"sakura", "ambiguous.png": b"ambiguous"}
        model = FakeVisionModel()

        result = await run_inference(
            dataset,
            model,
            image_reader=lambda path: images[path.name],
            concurrency=2,
        )

        self.assertEqual(result["dataset_id"], "validation-v1")
        self.assertEqual(
            result["predictions"],
            [
                {
                    "sample_id": "sakura-1",
                    "decision": "review",
                    "character_id": None,
                    "proposed_name": "Sakura Haruno",
                },
                {
                    "sample_id": "ambiguous-1",
                    "decision": "unknown",
                    "character_id": None,
                },
            ],
        )
        self.assertEqual(len(model.calls), 2)
