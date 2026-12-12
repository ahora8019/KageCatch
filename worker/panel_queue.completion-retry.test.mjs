import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("queue retries completion persistence once after Telegram delivery", async () => {
  const source = await readFile(new URL("./panel_queue.mjs", import.meta.url), "utf8");
  assert.match(source, /for \(let completionAttempt = 0; completionAttempt < 2; completionAttempt \+= 1\)/);
  assert.match(source, /panel_queue_completion_persist_failed/);
  assert.match(source, /throw new Error\("completion_persist_failed"\)/);
  assert.match(
    source,
    /UPDATE panel_requests SET status = 'completed', panel_message_id = \?, updated_at = CURRENT_TIMESTAMP WHERE request_id = \? AND status = 'processing'/
  );
});
