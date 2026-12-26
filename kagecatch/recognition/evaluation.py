"""Offline evaluation for versioned character-recognition datasets.

This module validates image manifests and recorded model decisions. It does not
call a vision provider, tune confidence thresholds, or authorize Catch actions.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Iterable, Literal

_MAX_IMAGE_BYTES = 5 * 1024 * 1024
_SUPPORTED_MEDIA_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}
_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\Z")
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")


class EvaluationDatasetError(ValueError):
    """Raised when an evaluation manifest or prediction file is unsafe/invalid."""


@dataclass(frozen=True, slots=True)
class EvaluationSample:
    sample_id: str
    image_path: Path
    media_type: str
    sha256: str
    expected_outcome: Literal["known", "unknown", "ambiguous"]
    expected_character_id: str | None


@dataclass(frozen=True, slots=True)
class EvaluationDataset:
    dataset_id: str
    split: Literal["validation", "test"]
    samples: tuple[EvaluationSample, ...]


@dataclass(frozen=True, slots=True)
class EvaluationPrediction:
    sample_id: str
    decision: Literal["known", "unknown", "review"]
    character_id: str | None = None
    confidence: float | None = None
    proposed_name: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.sample_id, str) or not _IDENTIFIER.fullmatch(self.sample_id):
            raise ValueError("sample_id must be a safe non-empty identifier")
        if not isinstance(self.decision, str) or self.decision not in {"known", "unknown", "review"}:
            raise ValueError("decision must be known, unknown, or review")
        if self.decision == "known":
            if not isinstance(self.character_id, str) or not self.character_id.strip():
                raise ValueError("known decisions require a non-empty character_id")
        elif self.character_id is not None:
            raise ValueError("abstaining decisions must not include a character_id")
        if self.proposed_name is not None and (
            not isinstance(self.proposed_name, str)
            or not self.proposed_name.strip()
            or len(self.proposed_name.strip()) > 100
            or any(ord(char) < 32 or 127 <= ord(char) <= 159 for char in self.proposed_name)
        ):
            raise ValueError("proposed_name must be a safe string of at most 100 characters")
        if self.decision != "review" and self.proposed_name is not None:
            raise ValueError("proposed_name is only valid for review decisions")
        if self.confidence is not None:
            if isinstance(self.confidence, bool) or not isinstance(self.confidence, (int, float)):
                raise ValueError("confidence must be a finite number from 0 to 1")
            try:
                confidence = float(self.confidence)
            except (OverflowError, TypeError, ValueError) as exc:
                raise ValueError("confidence must be a finite number from 0 to 1") from exc
            if not math.isfinite(confidence) or not 0.0 <= confidence <= 1.0:
                raise ValueError("confidence must be a finite number from 0 to 1")


@dataclass(frozen=True, slots=True)
class EvaluationReport:
    _payload: dict[str, object]

    def to_dict(self) -> dict[str, object]:
        """Return a detached JSON-safe copy of the report."""
        return json.loads(json.dumps(self._payload, allow_nan=False))


def _read_json(path: str | Path, *, description: str) -> dict[str, object]:
    file_path = Path(path).expanduser()
    try:
        raw = file_path.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise EvaluationDatasetError(f"{description} could not be read") from exc
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise EvaluationDatasetError(f"{description} is not valid JSON") from exc
    if not isinstance(payload, dict):
        raise EvaluationDatasetError(f"{description} must contain a JSON object")
    return payload


def _require_exact_keys(
    payload: dict[str, object],
    expected: set[str],
    *,
    description: str,
) -> None:
    actual = set(payload)
    if actual != expected:
        missing = sorted(expected - actual)
        extra = sorted(actual - expected)
        raise EvaluationDatasetError(
            f"{description} fields are invalid (missing={missing}, extra={extra})"
        )


def _require_identifier(value: object, *, field: str) -> str:
    if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
        raise EvaluationDatasetError(f"{field} must be a safe non-empty identifier")
    return value


def _resolve_image(root: Path, raw_path: object, sample_id: str) -> tuple[Path, str, str]:
    if not isinstance(raw_path, str) or not raw_path or raw_path != raw_path.strip():
        raise EvaluationDatasetError(f"sample {sample_id}: image must be a relative path")
    if "\\" in raw_path or ":" in raw_path:
        raise EvaluationDatasetError(f"sample {sample_id}: image must be a relative path")

    relative = PurePosixPath(raw_path)
    if (
        relative.is_absolute()
        or raw_path != relative.as_posix()
        or not relative.parts
        or any(part in {"", ".", ".."} for part in relative.parts)
    ):
        raise EvaluationDatasetError(f"sample {sample_id}: image must be a relative path")

    media_type = _SUPPORTED_MEDIA_TYPES.get(Path(relative.name).suffix.lower())
    if media_type is None:
        raise EvaluationDatasetError(
            f"sample {sample_id}: unsupported image type; use JPEG, PNG, or WebP"
        )

    try:
        image_path = root.joinpath(*relative.parts).resolve(strict=True)
        image_path.relative_to(root)
    except (OSError, ValueError) as exc:
        raise EvaluationDatasetError(
            f"sample {sample_id}: image must resolve to a file inside the dataset root"
        ) from exc

    if not image_path.is_file():
        raise EvaluationDatasetError(f"sample {sample_id}: image path is not a regular file")

    try:
        size = image_path.stat().st_size
        if size <= 0:
            raise EvaluationDatasetError(f"sample {sample_id}: image file is empty")
        if size > _MAX_IMAGE_BYTES:
            raise EvaluationDatasetError(
                f"sample {sample_id}: image exceeds the 5 MiB Worker limit"
            )
        digest = hashlib.sha256()
        bytes_read = 0
        with image_path.open("rb") as handle:
            while chunk := handle.read(64 * 1024):
                bytes_read += len(chunk)
                if bytes_read > _MAX_IMAGE_BYTES:
                    raise EvaluationDatasetError(
                        f"sample {sample_id}: image exceeds the 5 MiB Worker limit"
                    )
                digest.update(chunk)
    except OSError as exc:
        raise EvaluationDatasetError(f"sample {sample_id}: image could not be read") from exc

    return image_path, media_type, digest.hexdigest()


def load_evaluation_dataset(path: str | Path) -> EvaluationDataset:
    """Load and verify a schema-v1 dataset manifest and every referenced image."""
    manifest_path = Path(path).expanduser()
    try:
        manifest_path = manifest_path.resolve(strict=True)
        root = manifest_path.parent.resolve(strict=True)
    except OSError as exc:
        raise EvaluationDatasetError("dataset manifest path does not exist") from exc
    if not manifest_path.is_file():
        raise EvaluationDatasetError("dataset manifest path is not a file")

    payload = _read_json(manifest_path, description="dataset manifest")
    _require_exact_keys(
        payload,
        {"schema_version", "dataset_id", "split", "samples"},
        description="dataset manifest",
    )
    if type(payload["schema_version"]) is not int or payload["schema_version"] != 1:
        raise EvaluationDatasetError("dataset schema_version must be 1")

    dataset_id = _require_identifier(payload["dataset_id"], field="dataset_id")
    split = payload["split"]
    if not isinstance(split, str) or split not in {"validation", "test"}:
        raise EvaluationDatasetError("dataset split must be validation or test")
    raw_samples = payload["samples"]
    if not isinstance(raw_samples, list) or not raw_samples:
        raise EvaluationDatasetError("dataset must contain at least one sample")

    samples: list[EvaluationSample] = []
    seen_ids: set[str] = set()
    seen_hashes: set[str] = set()

    for index, raw_sample in enumerate(raw_samples):
        if not isinstance(raw_sample, dict):
            raise EvaluationDatasetError(f"sample at index {index} must be an object")
        _require_exact_keys(
            raw_sample,
            {
                "sample_id",
                "image",
                "sha256",
                "expected_outcome",
                "expected_character_id",
            },
            description=f"sample at index {index}",
        )

        sample_id = _require_identifier(raw_sample["sample_id"], field="sample_id")
        if sample_id in seen_ids:
            raise EvaluationDatasetError(f"duplicate sample_id: {sample_id}")
        seen_ids.add(sample_id)

        expected_outcome = raw_sample["expected_outcome"]
        if not isinstance(expected_outcome, str) or expected_outcome not in {"known", "unknown", "ambiguous"}:
            raise EvaluationDatasetError(
                f"sample {sample_id}: expected_outcome must be known, unknown, or ambiguous"
            )
        expected_character_id = raw_sample["expected_character_id"]
        if expected_outcome == "known":
            if (
                not isinstance(expected_character_id, str)
                or not expected_character_id.strip()
            ):
                raise EvaluationDatasetError(
                    f"sample {sample_id}: expected_character_id is required for known labels"
                )
            expected_character_id = expected_character_id.strip()
        elif expected_character_id is not None:
            raise EvaluationDatasetError(
                f"sample {sample_id}: expected_character_id must be null for unknown/ambiguous labels"
            )

        declared_hash = raw_sample["sha256"]
        if not isinstance(declared_hash, str) or not _SHA256.fullmatch(declared_hash):
            raise EvaluationDatasetError(
                f"sample {sample_id}: sha256 must be a lowercase 64-character SHA-256 digest"
            )

        image_path, media_type, actual_hash = _resolve_image(
            root, raw_sample["image"], sample_id
        )
        if declared_hash != actual_hash:
            raise EvaluationDatasetError(f"sample {sample_id}: SHA-256 mismatch")
        if actual_hash in seen_hashes:
            raise EvaluationDatasetError(
                f"duplicate image hash in dataset: sample {sample_id}"
            )
        seen_hashes.add(actual_hash)

        samples.append(EvaluationSample(
            sample_id=sample_id,
            image_path=image_path,
            media_type=media_type,
            sha256=actual_hash,
            expected_outcome=expected_outcome,
            expected_character_id=expected_character_id,
        ))

    return EvaluationDataset(
        dataset_id=dataset_id,
        split=split,
        samples=tuple(samples),
    )


def load_evaluation_predictions(
    path: str | Path,
    dataset: EvaluationDataset,
) -> list[EvaluationPrediction]:
    """Load one recorded decision per sample, bound to the manifest's dataset ID."""
    if not isinstance(dataset, EvaluationDataset):
        raise TypeError("dataset must be an EvaluationDataset")

    payload = _read_json(path, description="prediction file")
    _require_exact_keys(
        payload,
        {"schema_version", "dataset_id", "predictions"},
        description="prediction file",
    )
    if type(payload["schema_version"]) is not int or payload["schema_version"] != 1:
        raise EvaluationDatasetError("prediction schema_version must be 1")
    if payload["dataset_id"] != dataset.dataset_id:
        raise EvaluationDatasetError("prediction dataset_id does not match the manifest")

    raw_predictions = payload["predictions"]
    if not isinstance(raw_predictions, list):
        raise EvaluationDatasetError("predictions must be a list")

    expected_ids = {sample.sample_id for sample in dataset.samples}
    by_id: dict[str, EvaluationPrediction] = {}

    for index, item in enumerate(raw_predictions):
        if not isinstance(item, dict):
            raise EvaluationDatasetError(f"prediction at index {index} must be an object")
        allowed = {"sample_id", "decision", "character_id", "confidence", "proposed_name"}
        required = {"sample_id", "decision"}
        if not required.issubset(item) or not set(item).issubset(allowed):
            raise EvaluationDatasetError(
                f"prediction at index {index} must contain sample_id/decision and only supported fields"
            )
        try:
            prediction = EvaluationPrediction(
                sample_id=item["sample_id"],
                decision=item["decision"],
                character_id=item.get("character_id"),
                confidence=item.get("confidence"),
                proposed_name=item.get("proposed_name"),
            )
        except (TypeError, ValueError) as exc:
            raise EvaluationDatasetError(
                f"prediction at index {index} is invalid: {exc}"
            ) from exc

        if prediction.sample_id not in expected_ids:
            raise EvaluationDatasetError(
                f"prediction references unknown sample: {prediction.sample_id}"
            )
        if prediction.sample_id in by_id:
            raise EvaluationDatasetError(
                f"duplicate prediction for sample: {prediction.sample_id}"
            )
        by_id[prediction.sample_id] = prediction

    missing = sorted(expected_ids - set(by_id))
    if missing:
        raise EvaluationDatasetError(f"missing sample predictions: {missing}")

    return [by_id[sample.sample_id] for sample in dataset.samples]


def _rate(numerator: int, denominator: int) -> float | None:
    if denominator == 0:
        return None
    return round(numerator / denominator, 6)


def evaluate_predictions(
    dataset: EvaluationDataset,
    predictions: Iterable[EvaluationPrediction],
    *,
    final_test: bool = False,
) -> EvaluationReport:
    """Compare recorded decisions with labels without fitting or tuning anything."""
    if not isinstance(dataset, EvaluationDataset):
        raise TypeError("dataset must be an EvaluationDataset")
    if not isinstance(final_test, bool):
        raise TypeError("final_test must be a boolean")
    if dataset.split == "test" and not final_test:
        raise EvaluationDatasetError(
            "test data is reserved for one final frozen-model report; pass final_test=True explicitly"
        )

    rows = list(predictions)
    if any(not isinstance(row, EvaluationPrediction) for row in rows):
        raise TypeError("predictions must contain EvaluationPrediction values")
    by_id: dict[str, EvaluationPrediction] = {}
    for row in rows:
        if row.sample_id in by_id:
            raise EvaluationDatasetError(f"duplicate prediction for sample: {row.sample_id}")
        by_id[row.sample_id] = row

    expected_ids = {sample.sample_id for sample in dataset.samples}
    if set(by_id) != expected_ids:
        raise EvaluationDatasetError(
            "evaluation requires exactly one prediction per sample "
            f"(missing={sorted(expected_ids - set(by_id))}, "
            f"extra={sorted(set(by_id) - expected_ids)})"
        )

    correct_count = 0
    known_sample_count = 0
    correct_known_count = 0
    accepted_count = 0
    correct_accepted_count = 0
    unsafe_acceptance_count = 0
    abstention_count = 0
    unknown_count = 0
    unknown_rejected_count = 0
    ambiguous_count = 0
    ambiguous_review_count = 0
    per_character_counts: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    confusion: dict[str, Counter[str]] = defaultdict(Counter)

    for sample in dataset.samples:
        prediction = by_id[sample.sample_id]
        accepted = prediction.decision == "known"
        if accepted:
            accepted_count += 1
        else:
            abstention_count += 1

        if sample.expected_outcome == "known":
            expected_label = sample.expected_character_id
            known_sample_count += 1
            per_character_counts[expected_label][0] += 1
            is_correct = (
                accepted and prediction.character_id == sample.expected_character_id
            )
            if is_correct:
                correct_known_count += 1
                correct_accepted_count += 1
                per_character_counts[expected_label][1] += 1
        elif sample.expected_outcome == "unknown":
            expected_label = "unknown"
            unknown_count += 1
            is_correct = prediction.decision in {"unknown", "review"}
            if is_correct:
                unknown_rejected_count += 1
            if accepted:
                unsafe_acceptance_count += 1
        else:
            expected_label = "ambiguous"
            ambiguous_count += 1
            is_correct = prediction.decision == "review"
            if is_correct:
                ambiguous_review_count += 1
            if accepted:
                unsafe_acceptance_count += 1

        if is_correct:
            correct_count += 1

        predicted_label = (
            prediction.character_id if accepted else prediction.decision
        )
        confusion[expected_label][predicted_label] += 1

    per_character: dict[str, dict[str, int | float | None]] = {}
    recalls: list[float] = []
    for character_id in sorted(per_character_counts):
        count, correct = per_character_counts[character_id]
        recall = _rate(correct, count)
        per_character[character_id] = {
            "samples": count,
            "correct": correct,
            "recall": recall,
        }
        if recall is not None:
            recalls.append(recall)

    confusion_matrix = {
        expected: dict(sorted(predicted.items()))
        for expected, predicted in sorted(confusion.items())
    }

    payload: dict[str, object] = {
        "schema_version": 1,
        "dataset_id": dataset.dataset_id,
        "split": dataset.split,
        "sample_count": len(dataset.samples),
        "correct_count": correct_count,
        "accuracy": _rate(correct_count, len(dataset.samples)),
        "known_sample_count": known_sample_count,
        "correct_known_count": correct_known_count,
        "known_accuracy": _rate(correct_known_count, known_sample_count),
        "accepted_count": accepted_count,
        "correct_accepted_count": correct_accepted_count,
        "accepted_accuracy": _rate(correct_accepted_count, accepted_count),
        "coverage": _rate(accepted_count, len(dataset.samples)),
        "abstention_count": abstention_count,
        "abstention_rate": _rate(abstention_count, len(dataset.samples)),
        "unsafe_acceptance_count": unsafe_acceptance_count,
        "unsafe_acceptance_rate": _rate(
            unsafe_acceptance_count, unknown_count + ambiguous_count
        ),
        "unknown_count": unknown_count,
        "unknown_rejected_count": unknown_rejected_count,
        "unknown_rejection_rate": _rate(unknown_rejected_count, unknown_count),
        "ambiguous_count": ambiguous_count,
        "ambiguous_review_count": ambiguous_review_count,
        "ambiguous_review_rate": _rate(ambiguous_review_count, ambiguous_count),
        "macro_character_recall": _rate(sum(recalls), len(recalls)),
        "per_character": per_character,
        "confusion_matrix": confusion_matrix,
        "confidence_note": (
            "Confidence values are recorded as supplied and are not used in metrics; "
            "the current Worker provider's 0.5 value is a placeholder, not a calibrated probability."
        ),
    }
    return EvaluationReport(payload)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Validate a KageCatch recognition dataset and score recorded predictions."
    )
    parser.add_argument("--dataset", required=True, type=Path)
    parser.add_argument("--predictions", required=True, type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument(
        "--final-test",
        action="store_true",
        help="explicitly permit the one final report for a frozen test-set evaluation",
    )
    args = parser.parse_args(argv)

    try:
        dataset = load_evaluation_dataset(args.dataset)
        predictions = load_evaluation_predictions(args.predictions, dataset)
        report = evaluate_predictions(
            dataset,
            predictions,
            final_test=args.final_test,
        ).to_dict()
        rendered = json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
        if args.output is not None:
            args.output.write_text(rendered, encoding="utf-8")
        else:
            sys.stdout.write(rendered)
    except (EvaluationDatasetError, OSError, TypeError, ValueError) as exc:
        parser.exit(2, f"evaluation error: {exc}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
