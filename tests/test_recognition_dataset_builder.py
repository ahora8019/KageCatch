import csv
import hashlib
import tempfile
import unittest
from pathlib import Path

from kagecatch.recognition.dataset_builder import DatasetBuildError, build_dataset_manifest


class DatasetBuilderTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "images").mkdir()
        self.annotations = self.root / "annotations.csv"

    def image(self, name, data=None):
        path = self.root / "images" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data if data is not None else f"image-bytes:{name}".encode())
        return f"images/{name}"

    def write_csv(self, rows, fieldnames=None):
        fields = fieldnames or [
            "sample_id", "image", "expected_outcome", "expected_character_id"
        ]
        with self.annotations.open("w", encoding="utf-8", newline="") as handle:
            writer = csv.DictWriter(handle, fieldnames=fields)
            writer.writeheader()
            writer.writerows(rows)

    def row(self, sample_id="sample-1", image=None, outcome="known", character="sakura-001"):
        return {
            "sample_id": sample_id,
            "image": image or self.image(f"{sample_id}.jpg"),
            "expected_outcome": outcome,
            "expected_character_id": character or "",
        }

    def build(self):
        return build_dataset_manifest(
            self.annotations,
            dataset_root=self.root,
            dataset_id="anime-validation-v1",
            split="validation",
        )

    def test_builds_manifest_with_sha256_and_preserves_annotation_order(self):
        first = self.row("sakura-1", outcome="known", character="sakura-001")
        second = self.row("unknown-1", outcome="unknown", character=None)
        self.write_csv([first, second])

        manifest = self.build()

        self.assertEqual(manifest["schema_version"], 1)
        self.assertEqual(manifest["dataset_id"], "anime-validation-v1")
        self.assertEqual(manifest["split"], "validation")
        self.assertEqual([item["sample_id"] for item in manifest["samples"]], [
            "sakura-1", "unknown-1"
        ])
        self.assertEqual(
            manifest["samples"][0]["sha256"],
            hashlib.sha256((self.root / first["image"]).read_bytes()).hexdigest(),
        )
        self.assertIsNone(manifest["samples"][1]["expected_character_id"])

    def test_rejects_duplicate_sample_ids(self):
        self.write_csv([
            self.row("same", image=self.image("one.jpg")),
            self.row("same", image=self.image("two.jpg", b"different")),
        ])
        with self.assertRaisesRegex(DatasetBuildError, "duplicate sample_id"):
            self.build()

    def test_rejects_duplicate_image_bytes(self):
        self.write_csv([
            self.row("one", image=self.image("one.jpg", b"same")),
            self.row("two", image=self.image("two.jpg", b"same")),
        ])
        with self.assertRaisesRegex(DatasetBuildError, "duplicate image hash"):
            self.build()

    def test_rejects_path_traversal(self):
        self.write_csv([self.row("escape", image="../outside.jpg")])
        with self.assertRaisesRegex(DatasetBuildError, "relative path"):
            self.build()

    def test_rejects_symlink_outside_dataset_root(self):
        outside = self.root.parent / f"{self.root.name}-outside.jpg"
        outside.write_bytes(b"outside")
        self.addCleanup(lambda: outside.unlink(missing_ok=True))
        link = self.root / "images" / "escape.jpg"
        link.symlink_to(outside)
        self.write_csv([self.row("escape", image="images/escape.jpg")])
        with self.assertRaisesRegex(DatasetBuildError, "inside the dataset root"):
            self.build()

    def test_rejects_unsupported_media_type(self):
        self.write_csv([self.row("bad", image=self.image("bad.gif"))])
        with self.assertRaisesRegex(DatasetBuildError, "JPEG, PNG, or WebP"):
            self.build()

    def test_rejects_images_over_five_mib(self):
        self.write_csv([self.row("large", image=self.image(
            "large.jpg", b"x" * (5 * 1024 * 1024 + 1)
        ))])
        with self.assertRaisesRegex(DatasetBuildError, "5 MiB"):
            self.build()

    def test_requires_character_id_for_known_labels(self):
        self.write_csv([self.row("missing-id", character=None)])
        with self.assertRaisesRegex(DatasetBuildError, "expected_character_id"):
            self.build()

    def test_unknown_and_ambiguous_labels_cannot_have_character_ids(self):
        self.write_csv([self.row("unknown", outcome="unknown", character="sakura-001")])
        with self.assertRaisesRegex(DatasetBuildError, "must not have"):
            self.build()

    def test_rejects_unknown_label_values(self):
        self.write_csv([self.row("bad", outcome="maybe", character=None)])
        with self.assertRaisesRegex(DatasetBuildError, "expected_outcome"):
            self.build()

    def test_rejects_missing_or_extra_csv_columns(self):
        self.write_csv([{"sample_id": "sample-1", "image": "images/sample-1.jpg"}], fieldnames=["sample_id", "image"])
        with self.assertRaisesRegex(DatasetBuildError, "columns"):
            self.build()


if __name__ == "__main__":
    unittest.main()
