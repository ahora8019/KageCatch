-- Isolated Human Test Lab schema. This migration directory is intentionally separate
-- from the main KageCatch database migrations.
CREATE TABLE IF NOT EXISTS recognition_test_runs (
  test_id TEXT PRIMARY KEY NOT NULL CHECK (length(test_id) = 32),
  image_sha256 TEXT NOT NULL CHECK (length(image_sha256) = 64),
  media_type TEXT NOT NULL CHECK (media_type IN ('image/jpeg', 'image/png', 'image/webp')),
  image_size_bytes INTEGER NOT NULL CHECK (image_size_bytes BETWEEN 12 AND 5242880),
  suggested_name TEXT CHECK (suggested_name IS NULL OR length(suggested_name) BETWEEN 1 AND 100),
  human_decision TEXT CHECK (human_decision IS NULL OR human_decision IN ('confirmed', 'corrected', 'rejected', 'unknown')),
  human_name TEXT CHECK (human_name IS NULL OR length(human_name) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  CHECK (
    (human_decision IS NULL AND human_name IS NULL AND reviewed_at IS NULL)
    OR
    (human_decision IS NOT NULL AND reviewed_at IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_recognition_test_runs_created
  ON recognition_test_runs(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_recognition_test_runs_pending
  ON recognition_test_runs(human_decision, created_at DESC);
