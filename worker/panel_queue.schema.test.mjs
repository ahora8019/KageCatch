import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("panel request schema enforces a strictly positive TTL", async () => {
  const migration = await readFile(new URL("../migrations/0004_panel_requests.sql", import.meta.url), "utf8");
  assert.match(migration, /expires_at TEXT NOT NULL CHECK \(expires_at > created_at\)/);
  assert.match(migration, /created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP/);
});

test("queue insertion uses a future expiry and cannot encode zero or negative TTL", async () => {
  const source = await readFile(new URL("./panel_queue.mjs", import.meta.url), "utf8");
  assert.match(source, /expires_at\) VALUES \(\?, \?, \?, \?, \?, 'pending', datetime\('now', '\+10 minutes'\)\)/);
  assert.doesNotMatch(source, /datetime\('now', '\+(?:0|-\d+) minutes'\)/);
});
