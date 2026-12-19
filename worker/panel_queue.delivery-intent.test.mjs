import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("persisted delivery intent is never recovered into automatic redelivery", async () => {
  const source = await readFile(new URL("./panel_queue.mjs", import.meta.url), "utf8");
  const pendingRecovery = source.match(/UPDATE panel_requests SET status = 'pending'[^"]+/)?.[0] || "";
  const failedRecovery = source.match(/UPDATE panel_requests SET status = 'failed'[^"]+/)?.[0] || "";
  const intent = source.match(/UPDATE panel_requests SET last_error_code = 'delivery_in_flight'[^"]+/)?.[0] || "";

  assert.match(intent, /WHERE request_id = \? AND status = 'processing'/);
  assert.match(pendingRecovery, /last_error_code IS NULL OR last_error_code NOT IN \('completion_persist_uncertain', 'delivery_in_flight'\)/);
  assert.match(failedRecovery, /last_error_code IN \('completion_persist_uncertain', 'delivery_in_flight'\)/);
});
