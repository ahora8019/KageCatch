import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("stale uncertain Telegram deliveries are failed, never requeued", async () => {
  const source = await readFile(new URL("./panel_queue.mjs", import.meta.url), "utf8");
  const pendingRecovery = source.match(/UPDATE panel_requests SET status = 'pending'[^"]+/)?.[0] || "";
  const failedRecovery = source.match(/UPDATE panel_requests SET status = 'failed'[^"]+/)?.[0] || "";

  assert.match(pendingRecovery, /last_error_code IS NOT 'completion_persist_uncertain'/);
  assert.match(failedRecovery, /last_error_code = 'completion_persist_uncertain'/);
  assert.match(failedRecovery, /attempts >= 3 OR last_error_code = 'completion_persist_uncertain'/);
  assert.match(failedRecovery, /THEN last_error_code ELSE 'delivery_attempts_exhausted'/);
});
