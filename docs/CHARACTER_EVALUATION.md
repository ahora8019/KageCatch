# Character Recognition Evaluation

**Status:** The manifest validator and offline scorer are implemented. A real model evaluation has not yet run because the repository contains no labeled evaluation images or prediction records.

## Purpose

The evaluator scores recorded recognition decisions against a versioned set of human labels. It is deliberately separate from the vision provider and Catch pipeline. It does not contact Cloudflare Workers AI, send Telegram requests, fit a model, select thresholds, or authorize Catch.

The current Worker provider emits a fixed confidence value of 0.5 and requires human review. That value is a placeholder, not a calibrated probability. The scorer records an optional confidence field for traceability but does not use it in any metric.

## Dataset layout

Keep private or licensed images, labels, and prediction files outside Git. The root /datasets/ directory is ignored by Git.

~~~text
datasets/
  character-eval-v1/
    dataset.json
    images/
      sample-0001.jpg
      sample-0002.png
    validation-predictions.json
~~~

The manifest is schema version 1:

~~~json
{
  "schema_version": 1,
  "dataset_id": "character-eval-v1-validation",
  "split": "validation",
  "samples": [
    {
      "sample_id": "sample-0001",
      "image": "images/sample-0001.jpg",
      "sha256": "REPLACE_WITH_THE_IMAGE_SHA256",
      "expected_outcome": "known",
      "expected_character_id": "sakura-001"
    },
    {
      "sample_id": "sample-0002",
      "image": "images/sample-0002.png",
      "sha256": "REPLACE_WITH_THE_IMAGE_SHA256",
      "expected_outcome": "unknown",
      "expected_character_id": null
    }
  ]
}
~~~

Allowed expected outcomes:

- known: the image has one unambiguous character identity in the catalog; provide its exact character ID.
- unknown: the image does not contain a character represented in the catalog; the character ID must be null.
- ambiguous: the image does not support one defensible identity; the character ID must be null.

Only validation and test splits are accepted. Training data is not an evaluation input. Each sample ID must be unique. Exact duplicate image hashes are rejected within one manifest. Group near-duplicate frames from the same source video, scene, episode, or image sequence into the same split; exact-hash checks cannot detect visual near-duplicates across separate manifests.

The image path must be relative to the directory containing dataset.json. Only JPEG, PNG, and WebP are accepted. Each image must be non-empty, no larger than 5 MiB, and match its declared lowercase SHA-256 digest. Path traversal and symlinks resolving outside the dataset directory are rejected.

## Prediction format

The prediction file must use the same dataset ID and contain exactly one row for every sample ID. Rows may appear in any order.

~~~json
{
  "schema_version": 1,
  "dataset_id": "character-eval-v1-validation",
  "predictions": [
    {
      "sample_id": "sample-0001",
      "decision": "known",
      "character_id": "sakura-001",
      "confidence": 0.5
    },
    {
      "sample_id": "sample-0002",
      "decision": "review",
      "character_id": null,
      "proposed_name": "Sakura Haruno"
    }
  ]
}
~~~

Decision values:

- known: the system accepted one catalog character; character_id is required.
- unknown: the system explicitly abstained because no catalog identity was accepted; character_id must be null.
- review: a human decision is required; character_id must be null.

The optional `proposed_name` field preserves a model suggestion attached to a review decision; it never represents an accepted identity. The confidence field is optional, must be between 0 and 1 when present, and is currently informational only. It is not used to compute accuracy or to infer calibration.

## Build a manifest from human labels

Prepare a CSV with exactly these columns:

~~~csv
sample_id,image,expected_outcome,expected_character_id
sakura-001,images/sakura-001.jpg,known,sakura-001
unknown-001,images/unknown-001.jpg,unknown,
ambiguous-001,images/ambiguous-001.jpg,ambiguous,
~~~

The image paths are relative to the dataset root and must resolve inside it. Labels are written by a human; the builder never derives labels from model output. Use `known` only when one catalog identity is defensible, `unknown` when the character is outside the catalog, and `ambiguous` when the image does not support one identity. For non-known labels, leave `expected_character_id` empty.

Run the builder:

~~~bash
python -m kagecatch.recognition.dataset_builder \\
  --annotations datasets/character-eval-v1/annotations.csv \\
  --dataset-root datasets/character-eval-v1 \\
  --dataset-id character-eval-v1-validation \\
  --split validation \\
  --output datasets/character-eval-v1/dataset.json
~~~

The builder rejects unsafe paths, symlinks escaping the dataset root, unsupported extensions, empty or oversized files, duplicate sample IDs, duplicate image bytes, invalid labels, and malformed CSV columns. It records each image's SHA-256 digest and writes the manifest atomically. It does not verify that a human label is semantically correct; a second reviewer should independently check labels before inference.

Keep validation and test images in separate roots and manifests. Group frames from the same video, scene, episode, or near-duplicate sequence into one split before annotation. Do not construct or inspect the final test split while selecting prompts, catalog entries, or decision policies. Only use images you have permission to process, and keep private image files and annotation CSVs outside Git.

## Run real batch inference

The batch runner reads every verified image, calls the configured signed Cloudflare Worker recognition endpoint, and writes one dataset-bound prediction per sample. It never accepts a character automatically: model suggestions are recorded as `review`, while empty model output becomes `unknown`. The current provider's fixed 0.5 confidence placeholder is deliberately omitted.

Set the endpoint and shared secret in the environment, then run:

~~~bash
export KAGECATCH_CHARACTER_RECOGNITION_URL="https://YOUR-WORKER.workers.dev"
export KAGECATCH_CORE_SECRET="[the existing Core/Worker shared secret]"

python -m kagecatch.recognition.inference \
  --dataset datasets/character-eval-v1/dataset.json \
  --output datasets/character-eval-v1/validation-predictions.json \
  --concurrency 3
~~~

The runner supports concurrency from 1 to 8 and defaults to 3. It writes the output atomically. It does not run automatically in CI and does not upload any images unless explicitly invoked against a configured Worker.

For the one final frozen-model test run, add `--final-test` to the inference command. Do not use that flag during model or prompt development.

## Run the offline scorer

After inference has produced a complete prediction file:

~~~bash
python -m kagecatch.recognition.evaluation \
  --dataset datasets/character-eval-v1/dataset.json \
  --predictions datasets/character-eval-v1/validation-predictions.json \
  --output datasets/character-eval-v1/validation-report.json
~~~

The offline scorer validates the prediction artifact against the same manifest and computes decision-level metrics. A real model-performance result still requires a curated, labeled image dataset and an explicitly invoked inference run.

### Test-set protection

Use validation results for model comparison and threshold/calibration decisions. Freeze the model, prompt, catalog, and decision policy before opening the test results. The test split is refused unless the caller explicitly supplies --final-test:

~~~bash
python -m kagecatch.recognition.evaluation \
  --dataset datasets/character-eval-v1/test/dataset.json \
  --predictions datasets/character-eval-v1/test/predictions.json \
  --output datasets/character-eval-v1/test/report.json \
  --final-test
~~~

The flag is an explicit release gate, not a technical mechanism that can prevent a user from rerunning the test or tuning from its results. The project process must keep the test set sealed until the final evaluation.

## Report metrics

- accuracy: strict correctness across all samples. Known samples require an exact character-ID match. Unknown samples are considered safely handled when the decision is unknown or review. Ambiguous samples are correct only when sent to review.
- known_accuracy: exact identity matches divided by all samples labeled known.
- accepted_accuracy: correctly accepted known identities divided by every accepted known decision, including unsafe acceptances on unknown or ambiguous samples.
- coverage: fraction of all samples accepted as known.
- abstention_rate: fraction of all samples classified as unknown or review rather than accepted as known.
- unsafe_acceptance_rate: accepted-known decisions on unknown or ambiguous ground truth divided by all unknown and ambiguous samples.
- unknown_rejection_rate and ambiguous_review_rate: the corresponding safe-rejection rates for those label groups.
- macro_character_recall and per_character: per-identity recall, so frequent characters do not hide weak performance on less common identities.
- confusion_matrix: expected label versus predicted character ID or abstention decision.

A missing denominator is reported as null, not zero. No metric is a claim of production readiness. Human-reviewed predictions are not automatically correct identity recognitions; the metric definitions deliberately distinguish safe abstention from correct known-character identification.

## Evaluation protocol

1. Curate representative images from the actual capture conditions and label them independently of model output.
2. Include supported catalog characters, unknown characters, and genuinely ambiguous examples. Avoid a dataset containing only easy, centered character portraits.
3. Keep labels and image sources versioned. Record the dataset ID and preserve image hashes so a result can be reproduced against the same bytes.
4. Use validation data to compare prompts, catalog revisions, or thresholds. Record every validation experiment separately.
5. Freeze the complete decision policy before the one final test-set evaluation. Never use test outcomes to select a model, prompt, catalog entry, or threshold.
6. Keep Catch disabled regardless of the evaluation score. Recognition metrics do not replace explicit account consent, target-command verification, admission controls, or release authorization.
