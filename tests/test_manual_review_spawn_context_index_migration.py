import sqlite3
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "migrations" / "0012_manual_review_spawn_context_index.sql"


class ManualReviewSpawnContextIndexMigrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.db = sqlite3.connect(":memory:")
        self.db.executescript(
            (ROOT / "migrations" / "0003_manual_review_items.sql").read_text(encoding="utf-8")
        )
        self.db.executescript(
            (ROOT / "migrations" / "0006_manual_review_spawn_context.sql").read_text(encoding="utf-8")
        )

    def tearDown(self) -> None:
        self.db.close()

    def test_creates_index_with_live_preview_column_order(self) -> None:
        self.assertTrue(MIGRATION.is_file(), "the Preview index must be reproducible from source control")
        self.db.executescript(MIGRATION.read_text(encoding="utf-8"))

        index = self.db.execute(
            "SELECT sql FROM sqlite_master WHERE type='index' "
            "AND name='idx_manual_review_spawn_context'"
        ).fetchone()
        self.assertIsNotNone(index)
        self.assertIn("(user_id, review_id, status)", index[0])

    def test_is_idempotent_when_preview_index_already_exists(self) -> None:
        self.db.execute(
            "CREATE INDEX idx_manual_review_spawn_context "
            "ON manual_review_items (user_id, review_id, status)"
        )
        self.db.executescript(MIGRATION.read_text(encoding="utf-8"))

        indexes = {
            row[1] for row in self.db.execute("PRAGMA index_list(manual_review_items)")
        }
        self.assertIn("idx_manual_review_spawn_context", indexes)


if __name__ == "__main__":
    unittest.main()
