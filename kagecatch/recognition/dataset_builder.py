"""Build a versioned evaluation manifest from human-authored CSV labels."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import sys
import tempfile
from pathlib import Path, PurePosixPath
from typing import Literal

_MAX_IMAGE_BYTES = 5 * 1024 * 1024
_MEDIA_TYPES = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
}
_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}\\Z")
_REQUIRED_COLUMNS = (
    "sample_id",
    "image",
    "expected_outcome",
    "expected_character_id",
)


class DatasetBuildError(ValueError):
    """Raised when human annotations or referenced images are invalid."""


def _identifier(value: str, field: str) -> str:
    if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
        raise DatasetBuildError(f"{field} must be a safe identifier")
    return value


def _image_digest(root: Path, raw_path: str, sample_id: str) -> str:
    if (
        not isinstance(raw_path, str)
        or not raw_path
        or raw_path != raw_path.strip()
        or "\\\\" in raw_path
        or ":" in raw_path
    ):
        raise DatasetBuildError(f"sample {sample_id}: image must be a relative path")

    relative = PurePosixPath(raw_path)
    if (
        relative.is_absolute()
        or raw_path != relative.as_posix()
        or not relative.parts
        or any(part in {"", ".", ".."} for part in relative.parts)
    ):
        raise DatasetBuildError(f"sample {sample_id}: image must be a relative path")

    if Path(relative.name).suffix.lower() not in _MEDIA_TYPES:
        raise DatasetBuildError(
            f"sample {sample_id}: use JPEG, PNG, or WebP images"
        )

    try:
        image_path = root.joinpath(*relative.parts).resolve(strict=True)
        image_path.relative_to(root)
    except (OSError, ValueError) as exc:
        raise DatasetBuildError(
            f"sample {sample_id}: image must resolve inside the dataset root"
        ) from exc

    if not image_path.is_file():
        raise DatasetBuildError(f"sample {sample_id}: image is not a regular file")

    try:
        if image_path.stat().st_size <= 0:
            raise DatasetBuildError(f"sample {sample_id}: image file is empty")
        digest = hashlib.sha256()
        total = 0
        with image_path.open("rb") as handle:
            while chunk := handle.read(64 * 1024):
                total += len(chunk)
                if total > _MAX_IMAGE_BYTES:
                    raise DatasetBuildError(
                        f"sample {sample_id}: image exceeds the 5 MiB limit"
                    )
                digest.update(chunk)
    except OSError as exc:
        raise DatasetBuildError(f"sample {sample_id}: image could not be read") from exc

    return digest.hexdigest()


def build_dataset_manifest(
    annotations_csv: str | Path,
    *,
    dataset_root: str | Path,
    dataset_id: str,
    split: Literal["validation", "test"],
) -> dict[str, object]:
    """Validate labels and image files, then return a schema-v1 manifest.

    The CSV is the human annotation source of truth. This function never infers
    labels from image contents or model predictions.
    """
    dataset_id = _identifier(dataset_id, "dataset_id")
    if split not in {"validation", "test"}:
        raise DatasetBuildError("split must be validation or test")

    try:
        root = Path(dataset_root).expanduser().resolve(strict=True)
    except OSError as exc:
        raise DatasetBuildError("dataset root does not exist") from exc
    if not root.is_dir():
        raise DatasetBuildError("dataset root must be a directory")

    samples: list[dict[str, object]] = []
    seen_ids: set[str] = set()
    seen_hashes: set[str] = set()

    try:
        with Path(annotations_csv).expanduser().open(
            "r", encoding="utf-8-sig", newline=""
        ) as handle:
            reader = csv.DictReader(handle)
            if tuple(reader.fieldnames or ()) != _REQUIRED_COLUMNS:
                raise DatasetBuildError(
                    "annotation CSV columns must be exactly: "
                    + ", ".join(_REQUIRED_COLUMNS)
                )

            for line_number, row in enumerate(reader, start=2):
                if None in row or any(value is None for value in row.values()):
                    raise DatasetBuildError(
                        f"annotation row {line_number} has an invalid column count"
                    )

                sample_id = _identifier(row["sample_id"], "sample_id")
                if sample_id in seen_ids:
                    raise DatasetBuildError(f"duplicate sample_id: {sample_id}")
                seen_ids.add(sample_id)

                outcome = row["expected_outcome"]
                if outcome not in {"known", "unknown", "ambiguous"}:
                    raise DatasetBuildError(
                        f"sample {sample_id}: expected_outcome must be known, unknown, or ambiguous"
                    )

                raw_character_id = row["expected_character_id"].strip()
                if outcome == "known":
                    character_id = _identifier(
                        raw_character_id, "expected_character_id"
                    )
                else:
                    if raw_character_id:
                        raise DatasetBuildError(
                            f"sample {sample_id}: {outcome} labels must not have a character ID"
                        )
                    character_id = None

                digest = _image_digest(root, row["image"], sample_id)
                if digest in seen_hashes:
                    raise DatasetBuildError(
                        f"duplicate image hash in annotation CSV: {sample_id}"
                    )
                seen_hashes.add(digest)

                samples.append(
                    {
                        "sample_id": sample_id,
                        "image": row["image"],
                        "sha256": digest,
                        "expected_outcome": outcome,
                        "expected_character_id": character_id,
                    }
                )
    except DatasetBuildError:
        raise
    except (OSError, UnicodeError, csv.Error) as exc:
        raise DatasetBuildError("annotation CSV could not be read") from exc

    if not samples:
        raise DatasetBuildError("annotation CSV must contain at least one sample")

    return {
        "schema_version": 1,
        "dataset_id": dataset_id,
        "split": split,
        "samples": samples,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build a validated KageCatch recognition evaluation manifest."
    )
    parser.add_argument("--annotations", required=True, help="Human-authored CSV file")
    parser.add_argument("--dataset-root", required=True, help="Root containing image paths")
    parser.add_argument("--dataset-id", required=True)
    parser.add_argument("--split", required=True, choices=("validation", "test"))
    parser.add_argument("--output", required=True, help="Manifest JSON output path")
    args = parser.parse_args(argv)

    try:
        manifest = build_dataset_manifest(
            args.annotations,
            dataset_root=args.dataset_root,
            dataset_id=args.dataset_id,
            split=args.split,
        )
        output = Path(args.output).expanduser()
        output.parent.mkdir(parents=True, exist_ok=True)
        temporary_name = None
        try:
            with tempfile.NamedTemporaryFile(
                "w",
                encoding="utf-8",
                newline="\\n",
                dir=output.parent,
                prefix=f".{output.name}.",
                suffix=".tmp",
                delete=False,
            ) as handle:
                temporary_name = handle.name
                json.dump(manifest, handle, ensure_ascii=False, indent=2)
                handle.write("\\n")
            os.replace(temporary_name, output)
        finally:
            if temporary_name and os.path.exists(temporary_name):
                os.unlink(temporary_name)
    except (DatasetBuildError, OSError) as exc:
        print(f"dataset build failed: {exc}", file=sys.stderr)
        return 2

    print(f"wrote {len(manifest['samples'])} samples to {output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
