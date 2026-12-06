import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const migrationPath = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations", "0004_panel_requests.sql");

test("panel queue migration exposes the runtime recovery contract", async () => {
  const sql = await readFile(migrationPath, "utf8");

  for (const column of [
    "request_id TEXT PRIMARY KEY NOT NULL",
    "status TEXT NOT NULL DEFAULT 'pending'",
    "attempts INTEGER NOT NULL DEFAULT 0",
    "created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP",
    "updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP",
    "expires_at TEXT NOT NULL",
    "last_error_code TEXT",
  ]) {
    assert.ok(sql.includes(column), "missing queue schema contract: " + column);
  }

  assert.ok(sql.includes("CHECK (status IN ('pending', 'processing', 'completed', 'failed', 'closed', 'expired'))"));
  assert.ok(sql.includes("CHECK (attempts >= 0 AND attempts <= 3)"));
  assert.ok(sql.includes("idx_panel_requests_pending"));
});
