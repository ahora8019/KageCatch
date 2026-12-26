import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from kagecatch.recognition.evaluation import (
    EvaluationDatasetError,
    EvaluationPrediction,
    evaluate_predictions,
    load_evaluation_dataset,
    load_evaluation_predictions,
)


class CharacterRecognitionEvaluationTests(unittest.TestCase):
    def setUp(self):
        self.temporary_directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary_directory.cleanup)
        self.root = Path(self.temporary_directory.name)
        (self.root / "images").mkdir()

    def _add_image(self, name, payload=None):
        content = payload if payload is not None else f"image:{name}".encode()
        path = self.root / "images" / name
        path.write_bytes(content)
        return {
            "image": f"images/{name}",
            "sha256": hashlib.sha256(content).hexdigest(),
        }

    def _sample(
        self,
        sample_id,
        *,
        expected_outcome="known",
        expected_character_id="sakura-001",
        image_name=None,
        payload=None,
    ):
        image = self._add_image(image_name or f"{sample_id}.jpg", payload)
        return {
            "sample_id": sample_id,
            **image,
            "expected_outcome": expected_outcome,
            "expected_character_id": expected_character_id,
        }

    def _write_manifest(self, samples, *, split="validation", dataset_id="fixture-v1"):
        path = self.root / "dataset.json"
        path.write_text(
            json.dumps({
                "schema_version": 1,
                "dataset_id": dataset_id,
                "split": split,
                "samples": samples,
            }),
            encoding="utf-8",
        )
        return path

    def _write_predictions(self, predictions, *, dataset_id="fixture-v1"):
        path = self.root / "predictions.json"
        path.write_text(
            json.dumps({
                "schema_version": 1,
                "dataset_id": dataset_id,
                "predictions": predictions,
            }),
            encoding="utf-8",
        )
        return path

    def test_loads_versioned_dataset_and_resolves_verified_image_paths(self):
        manifest = self._write_manifest([self._sample("sakura-1")])

        dataset = load_evaluation_dataset(manifest)

        self.assertEqual(dataset.dataset_id, "fixture-v1")
        self.assertEqual(dataset.split, "validation")
        self.assertEqual(len(dataset.samples), 1)
        self.assertEqual(dataset.samples[0].expected_character_id, "sakura-001")
        self.assertEqual(dataset.samples[0].media_type, "image/jpeg")
        self.assertEqual(dataset.samples[0].image_path, self.root / "images" / "sakura-1.jpg")

    def test_rejects_unknown_dataset_schema_version(self):
        manifest = self._write_manifest([self._sample("sakura-1")])
        payload = json.loads(manifest.read_text(encoding="utf-8"))
        payload["schema_version"] = 2
        manifest.write_text(json.dumps(payload), encoding="utf-8")

        with self.assertRaisesRegex(EvaluationDatasetError, "schema_version"):
            load_evaluation_dataset(manifest)

    def test_rejects_empty_dataset(self):
        manifest = self._write_manifest([])

        with self.assertRaisesRegex(EvaluationDatasetError, "at least one sample"):
            load_evaluation_dataset(manifest)

    def test_rejects_duplicate_sample_ids(self):
        first = self._sample("duplicate")
        second = self._sample("duplicate", image_name="other.jpg")
        manifest = self._write_manifest([first, second])

        with self.assertRaisesRegex(EvaluationDatasetError, "duplicate sample_id"):
            load_evaluation_dataset(manifest)

    def test_rejects_duplicate_image_content_to_reduce_dataset_leakage(self):
        first = self._sample("first", payload=b"same-image")
        second = self._sample("second", payload=b"same-image")
        manifest = self._write_manifest([first, second])

        with self.assertRaisesRegex(EvaluationDatasetError, "duplicate image hash"):
            load_evaluation_dataset(manifest)

    def test_rejects_path_traversal_outside_dataset_root(self):
        image = self._add_image("unused.jpg")
        sample = {
            "sample_id": "outside",
            **image,
            "image": "../outside.jpg",
            "expected_outcome": "known",
            "expected_character_id": "sakura-001",
        }
        manifest = self._write_manifest([sample])

        with self.assertRaisesRegex(EvaluationDatasetError, "relative path"):
            load_evaluation_dataset(manifest)

    def test_rejects_symlink_that_resolves_outside_dataset_root(self):
        outside = self.root.parent / f"{self.root.name}-outside.jpg"
        outside.write_bytes(b"outside")
        self.addCleanup(lambda: outside.unlink(missing_ok=True))
        link = self.root / "images" / "escape.jpg"
        link.symlink_to(outside)
        sample = {
            "sample_id": "escape",
            "image": "images/escape.jpg",
            "sha256": hashlib.sha256(b"outside").hexdigest(),
            "expected_outcome": "known",
            "expected_character_id": "sakura-001",
        }
        manifest = self._write_manifest([sample])

        with self.assertRaisesRegex(EvaluationDatasetError, "inside the dataset root"):
            load_evaluation_dataset(manifest)

    def test_rejects_image_hash_mismatch(self):
        sample = self._sample("tampered")
        sample["sha256"] = "0" * 64
        manifest = self._write_manifest([sample])

        with self.assertRaisesRegex(EvaluationDatasetError, "SHA-256 mismatch"):
            load_evaluation_dataset(manifest)

    def test_rejects_unsupported_image_extension(self):
        sample = self._sample("unsupported", image_name="unsupported.gif")
        manifest = self._write_manifest([sample])

        with self.assertRaisesRegex(EvaluationDatasetError, "unsupported image type"):
            load_evaluation_dataset(manifest)

    def test_rejects_images_larger_than_worker_limit(self):
        sample = self._sample("oversized", payload=b"x" * (5 * 1024 * 1024 + 1))
        manifest = self._write_manifest([sample])

        with self.assertRaisesRegex(EvaluationDatasetError, "5 MiB"):
            load_evaluation_dataset(manifest)

    def test_requires_character_id_only_for_known_ground_truth(self):
        sample = self._sample(
            "invalid-label",
            expected_outcome="unknown",
            expected_character_id="sakura-001",
        )
        manifest = self._write_manifest([sample])

        with self.assertRaisesRegex(EvaluationDatasetError, "expected_character_id"):
            load_evaluation_dataset(manifest)

    def test_rejects_train_split_for_model_evaluation(self):
        manifest = self._write_manifest([self._sample("train")], split="train")

        with self.assertRaisesRegex(EvaluationDatasetError, "validation or test"):
            load_evaluation_dataset(manifest)

    def test_loads_complete_predictions_bound_to_dataset_id(self):
        dataset = load_evaluation_dataset(
            self._write_manifest([self._sample("sakura-1")])
        )
        prediction_file = self._write_predictions([{
            "sample_id": "sakura-1",
            "decision": "known",
            "character_id": "sakura-001",
            "confidence": 0.5,
        }])

        predictions = load_evaluation_predictions(prediction_file, dataset)

        self.assertEqual(len(predictions), 1)
        self.assertEqual(predictions[0].decision, "known")
        self.assertEqual(predictions[0].character_id, "sakura-001")
        self.assertEqual(predictions[0].confidence, 0.5)

    def test_rejects_predictions_for_a_different_dataset(self):
        dataset = load_evaluation_dataset(
            self._write_manifest([self._sample("sakura-1")])
        )
        prediction_file = self._write_predictions(
            [{"sample_id": "sakura-1", "decision": "review"}],
            dataset_id="another-dataset",
        )

        with self.assertRaisesRegex(EvaluationDatasetError, "dataset_id"):
            load_evaluation_predictions(prediction_file, dataset)

    def test_rejects_missing_prediction_rows(self):
        dataset = load_evaluation_dataset(
            self._write_manifest([
                self._sample("sakura-1"),
                self._sample("sakura-2", image_name="sakura-2.jpg"),
            ])
        )
        prediction_file = self._write_predictions([{
            "sample_id": "sakura-1",
            "decision": "known",
            "character_id": "sakura-001",
        }])

        with self.assertRaisesRegex(EvaluationDatasetError, "missing sample"):
            load_evaluation_predictions(prediction_file, dataset)

    def test_rejects_duplicate_prediction_rows(self):
        dataset = load_evaluation_dataset(
            self._write_manifest([self._sample("sakura-1")])
        )
        row = {
            "sample_id": "sakura-1",
            "decision": "known",
            "character_id": "sakura-001",
        }
        prediction_file = self._write_predictions([row, row])

        with self.assertRaisesRegex(EvaluationDatasetError, "duplicate prediction"):
            load_evaluation_predictions(prediction_file, dataset)

    def test_rejects_prediction_confidence_outside_probability_range(self):
        with self.assertRaisesRegex(ValueError, "confidence"):
            EvaluationPrediction(
                sample_id="sakura-1",
                decision="known",
                character_id="sakura-001",
                confidence=1.01,
            )

    def test_requires_character_id_for_known_decisions(self):
        with self.assertRaisesRegex(ValueError, "character_id"):
            EvaluationPrediction(sample_id="sakura-1", decision="known")

    def test_rejects_character_id_on_abstaining_decisions(self):
        with self.assertRaisesRegex(ValueError, "must not include"):
            EvaluationPrediction(
                sample_id="sakura-1",
                decision="review",
                character_id="sakura-001",
            )

    def test_evaluator_reports_accuracy_abstention_and_unsafe_acceptance(self):
        samples = [
            self._sample("sakura-correct"),
            self._sample("sakura-wrong", image_name="sakura-wrong.jpg"),
            self._sample("rei-review", expected_character_id="rei-001"),
            self._sample(
                "unknown-review",
                expected_outcome="unknown",
                expected_character_id=None,
            ),
            self._sample(
                "ambiguous-accepted",
                expected_outcome="ambiguous",
                expected_character_id=None,
            ),
        ]
        dataset = load_evaluation_dataset(self._write_manifest(samples))
        predictions = [
            EvaluationPrediction("sakura-correct", "known", "sakura-001", 0.5),
            EvaluationPrediction("sakura-wrong", "known", "rei-001", 0.5),
            EvaluationPrediction("rei-review", "review"),
            EvaluationPrediction("unknown-review", "review"),
            EvaluationPrediction("ambiguous-accepted", "known", "sakura-001", 0.5),
        ]

        report = evaluate_predictions(dataset, predictions).to_dict()

        self.assertEqual(report["sample_count"], 5)
        self.assertEqual(report["correct_count"], 2)
        self.assertEqual(report["accuracy"], 0.4)
        self.assertEqual(report["known_sample_count"], 3)
        self.assertEqual(report["correct_known_count"], 1)
        self.assertAlmostEqual(report["known_accuracy"], 1 / 3, places=6)
        self.assertEqual(report["accepted_count"], 3)
        self.assertEqual(report["correct_accepted_count"], 1)
        self.assertEqual(report["unsafe_acceptance_count"], 1)
        self.assertEqual(report["unsafe_acceptance_rate"], 0.5)
        self.assertEqual(report["abstention_count"], 2)
        self.assertEqual(report["abstention_rate"], 0.4)
        self.assertAlmostEqual(report["per_character"]["sakura-001"]["recall"], 0.5)
        self.assertEqual(report["per_character"]["rei-001"]["recall"], 0.0)
        self.assertEqual(
            report["confusion_matrix"]["ambiguous"]["sakura-001"],
            1,
        )

    def test_evaluator_rejects_incomplete_prediction_iterables(self):
        dataset = load_evaluation_dataset(
            self._write_manifest([self._sample("sakura-1")])
        )

        with self.assertRaisesRegex(EvaluationDatasetError, "exactly one prediction"):
            evaluate_predictions(dataset, [])

    def test_test_split_requires_explicit_final_evaluation_flag(self):
        dataset = load_evaluation_dataset(
            self._write_manifest([self._sample("test-sample")], split="test")
        )
        prediction = [
            EvaluationPrediction("test-sample", "known", "sakura-001", 0.5)
        ]

        with self.assertRaisesRegex(EvaluationDatasetError, "final_test=True"):
            evaluate_predictions(dataset, prediction)

        report = evaluate_predictions(
            dataset,
            prediction,
            final_test=True,
        ).to_dict()
        self.assertEqual(report["split"], "test")


    def test_rejects_non_string_split_without_leaking_type_error(self):
        manifest = self._write_manifest([self._sample("sample")], split=[])
        with self.assertRaisesRegex(EvaluationDatasetError, "validation or test"):
            load_evaluation_dataset(manifest)

    def test_rejects_non_string_expected_outcome_without_leaking_type_error(self):
        sample = self._sample("sample")
        sample["expected_outcome"] = ["known"]
        manifest = self._write_manifest([sample])
        with self.assertRaisesRegex(EvaluationDatasetError, "expected_outcome"):
            load_evaluation_dataset(manifest)

    def test_rejects_non_string_prediction_decision(self):
        with self.assertRaisesRegex(ValueError, "decision"):
            EvaluationPrediction(sample_id="sample", decision=["known"])

    def test_report_uses_null_for_metrics_without_a_denominator(self):
        dataset = load_evaluation_dataset(
            self._write_manifest([self._sample("known-only")])
        )
        report = evaluate_predictions(
            dataset,
            [EvaluationPrediction("known-only", "known", "sakura-001")],
        ).to_dict()
        self.assertIsNone(report["unsafe_acceptance_rate"])
        self.assertIsNone(report["unknown_rejection_rate"])
        self.assertIsNone(report["ambiguous_review_rate"])

    def test_command_line_writes_a_machine_readable_report(self):
        from contextlib import redirect_stdout
        import io
        from kagecatch.recognition.evaluation import main

        dataset_path = self._write_manifest([self._sample("sakura-1")])
        prediction_path = self._write_predictions([{
            "sample_id": "sakura-1",
            "decision": "known",
            "character_id": "sakura-001",
        }])
        output = io.StringIO()

        with redirect_stdout(output):
            exit_code = main([
                "--dataset", str(dataset_path),
                "--predictions", str(prediction_path),
            ])

        self.assertEqual(exit_code, 0)
        report = json.loads(output.getvalue())
        self.assertEqual(report["dataset_id"], "fixture-v1")
        self.assertEqual(report["accuracy"], 1.0)

    def test_loads_review_prediction_with_model_suggestion(self):
        dataset = load_evaluation_dataset(
            self._write_manifest([self._sample("review-sample")])
        )
        prediction_path = self._write_predictions([{
            "sample_id": "review-sample",
            "decision": "review",
            "character_id": None,
            "proposed_name": "Sakura Haruno",
        }])

        predictions = load_evaluation_predictions(prediction_path, dataset)

        self.assertEqual(predictions[0].decision, "review")
        self.assertEqual(predictions[0].proposed_name, "Sakura Haruno")


if __name__ == "__main__":
    unittest.main()
