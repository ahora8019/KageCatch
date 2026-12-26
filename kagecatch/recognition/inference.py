"""Run a vision provider over a verified evaluation dataset.

Every model suggestion is recorded for human review. This runner never turns
provider output into an automatically accepted character identity.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any, Callable

from .evaluation import EvaluationDatasetError, load_evaluation_dataset


async def run_inference(
    dataset: Any,
    model: Any,
    *,
    image_reader: Callable[[Path], bytes] | None = None,
    concurrency: int = 3,
) -> dict[str, object]:
    """Infer every sample and return a complete prediction artifact.

    A model candidate is always a review suggestion. Empty model output is an
    explicit abstention. Confidence is intentionally omitted because the
    current Worker provider's 0.5 value is a placeholder, not calibration.
    """
    if not isinstance(concurrency, int) or isinstance(concurrency, bool) or not 1 <= concurrency <= 8:
        raise ValueError("concurrency must be an integer from 1 to 8")
    if not callable(getattr(model, "predict", None)):
        raise TypeError("model must expose async predict(image, media_type=...)")
    reader = image_reader or (lambda path: path.read_bytes())
    semaphore = asyncio.Semaphore(concurrency)

    async def infer(sample: Any) -> dict[str, object]:
        async with semaphore:
            image = await asyncio.to_thread(reader, sample.image_path)
            if not isinstance(image, bytes) or not image:
                raise ValueError(f"sample {sample.sample_id}: image reader returned no bytes")
            candidates = await model.predict(image, media_type=sample.media_type)
            candidates = list(candidates)
            if not candidates:
                return {
                    "sample_id": sample.sample_id,
                    "decision": "unknown",
                    "character_id": None,
                }
            candidate = candidates[0]
            name = getattr(candidate, "name", None)
            if not isinstance(name, str) or not name.strip() or len(name.strip()) > 100:
                raise ValueError(f"sample {sample.sample_id}: model returned an invalid candidate")
            if any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in name):
                raise ValueError(f"sample {sample.sample_id}: model returned an invalid candidate")
            return {
                "sample_id": sample.sample_id,
                "decision": "review",
                "character_id": None,
                "proposed_name": name.strip(),
            }

    predictions = await asyncio.gather(*(infer(sample) for sample in dataset.samples))
    return {
        "schema_version": 1,
        "dataset_id": dataset.dataset_id,
        "predictions": predictions,
    }


def _write_json_atomically(path: Path, payload: dict[str, object]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    try:
        temporary.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
            encoding="utf-8",
        )
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


async def _run_cli(args: argparse.Namespace) -> int:
    worker_url = os.getenv("KAGECATCH_CHARACTER_RECOGNITION_URL", "").strip()
    secret = os.getenv("KAGECATCH_CORE_SECRET", "")
    if not worker_url or not secret:
        print(
            "Set KAGECATCH_CHARACTER_RECOGNITION_URL and KAGECATCH_CORE_SECRET.",
            file=sys.stderr,
        )
        return 2

    dataset = load_evaluation_dataset(args.dataset)
    if dataset.split == "test" and not args.final_test:
        raise EvaluationDatasetError(
            "test data is reserved for one final frozen-model run; pass --final-test explicitly"
        )

    from .worker_ai import WorkerBoundCharacterVisionModel

    model = WorkerBoundCharacterVisionModel(worker_url, secret)
    try:
        result = await run_inference(dataset, model, concurrency=args.concurrency)
    finally:
        await model.close()
    _write_json_atomically(Path(args.output).expanduser(), result)
    print(f"Wrote {len(result['predictions'])} predictions for {dataset.dataset_id} to {args.output}")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run the configured review-only vision provider over a verified dataset."
    )
    parser.add_argument("--dataset", required=True, help="Path to schema-v1 dataset.json")
    parser.add_argument("--output", required=True, help="Prediction JSON output path")
    parser.add_argument("--concurrency", type=int, default=3, help="Parallel image requests (1-8)")
    parser.add_argument("--final-test", action="store_true", help="Explicitly authorize the one final test run")
    args = parser.parse_args(argv)
    try:
        return asyncio.run(_run_cli(args))
    except (EvaluationDatasetError, OSError, ValueError, RuntimeError) as exc:
        print(f"Inference failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
