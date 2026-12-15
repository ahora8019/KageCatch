import sqlite3
import unittest
from pathlib import Path


class WorkerReplayNonceMigrationTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        migration = Path("migrations/0011_worker_replay_nonces.sql").read_text()
        self.db.executescript(migration)

    def tearDown(self):
        self.db.close()

    def test_table_and_expiry_index_are_created(self):
        table = self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='internal_request_nonces'"
        ).fetchone()
        index = self.db.execute(
            "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_internal_request_nonces_expiry'"
        ).fetchone()
        self.assertIsNotNone(table)
        self.assertIsNotNone(index)

    def test_nonce_is_unique_and_can_be_reclaimed_after_expiry(self):
        insert = (
            "INSERT INTO internal_request_nonces(nonce, expires_at_ms, created_at_ms) "
            "VALUES (?, ?, ?) ON CONFLICT(nonce) DO UPDATE SET "
            "expires_at_ms=excluded.expires_at_ms, created_at_ms=excluded.created_at_ms "
            "WHERE internal_request_nonces.expires_at_ms <= ? RETURNING nonce"
        )
        first = self.db.execute(insert, ("nonce-value-123456", 2_000, 1_000, 1_000)).fetchone()
        duplicate = self.db.execute(insert, ("nonce-value-123456", 3_000, 1_500, 1_500)).fetchone()
        reclaimed = self.db.execute(insert, ("nonce-value-123456", 4_000, 2_100, 2_100)).fetchone()
        self.assertEqual(first[0], "nonce-value-123456")
        self.assertIsNone(duplicate)
        self.assertEqual(reclaimed[0], "nonce-value-123456")

    def test_nonce_length_check_rejects_short_values(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO internal_request_nonces(nonce, expires_at_ms, created_at_ms) VALUES (?, ?, ?)",
                ("short", 2_000, 1_000),
            )


if __name__ == "__main__":
    unittest.main()
