# Recognition dataset source register

## Candidate A: AOT Characters Dataset (Mendeley Data)

- Dataset: AOT Characters Dataset, version 2
- DOI: https://doi.org/10.17632/fzrj2xc9rt.2
- Landing page: https://data.mendeley.com/datasets/fzrj2xc9rt/2
- Contributor: Guldasta Imraj
- Published: 2025-09-29
- Reported size: 4,041 images
- Reported classes: 14 Attack on Titan characters
- Reported collection: manually collected HD screenshots; blurry and obstructed frames removed
- Declared dataset licence: CC BY 4.0
- Intended role: narrow, single-franchise pilot for validating the dataset ingestion and evaluation pipeline; not a representative KageCatch-wide benchmark.

### Acquisition and rights status

The public landing page exposes the dataset metadata and declared CC BY 4.0 licence, but its file listing is not exposed by the page extractor/API route used during this preparation (the public API request returned HTTP 401). No image archive has been downloaded or copied into this repository.

The source description says images are screenshots from a copyrighted anime. The dataset-level CC BY declaration does not, by itself, establish that every underlying frame/image has been relicensed by the relevant rightsholders. Before redistributing images or using them in a public training artifact, review the dataset's full terms and image-level rights. Keep any acquired archive outside Git until that review is complete.

### Ingestion protocol

1. Obtain the archive from the dataset landing page through an authorized download path.
2. Preserve the original archive and record its SHA-256, retrieval date, DOI/version, and source URL.
3. Inspect the archive structure and class folders; do not infer labels from a model.
4. Create a human-reviewed annotation CSV using the schema in `CHARACTER_EVALUATION.md`.
5. Group frames from the same episode, scene, or near-duplicate sequence before assigning splits to prevent leakage.
6. Use training data for fitting, validation for prompt/model/threshold selection, and keep the final test split sealed until the evaluation protocol is frozen.
7. Do not commit the image archive or private/local annotations to Git.

### Current status

- Source identified: yes.
- Dataset metadata and declared licence recorded: yes.
- Archive acquired and hash recorded: no.
- Image labels independently audited: no.
- Train/validation/test manifests generated: no.
- Suitable as a complete KageCatch benchmark: no; it covers one franchise only.
