import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("D1 claim stays single-winner and lease-safe", async () => {
  const source = await readFile(new URL("./panel_queue.mjs", import.meta.url), "utf8");

  const claim = source.match(
    /UPDATE panel_requests SET status = 'processing',[\\s\\S]*?RETURNING request_id, owner_id, chat_id, source_message_id, attempts/
  );
  assert.ok(claim, "queue must claim with UPDATE ... RETURNING");

  const sql = claim[0];
  assert.match(sql, /WHERE request_id = \\?/);
  assert.match(sql, /status = 'pending'/);
  assert.match(sql, /expires_at > CURRENT_TIMESTAMP/);
  assert.match(sql, /attempts = attempts \\+ 1/);
  assert.match(sql, /updated_at = CURRENT_TIMESTAMP/);

  const predicateOrder = [
    sql.indexOf("request_id = ?"),
    sql.indexOf("status = 'pending'"),
    sql.indexOf("expires_at > CURRENT_TIMESTAMP"),
  ];
  assert.ok(predicateOrder.every((value) => value >= 0));
  assert.deepEqual([...predicateOrder].sort((a, b) => a - b), predicateOrder);
});

test("recovery uses D1 batch before any pending-row claim", async () => {
  const source = await readFile(new URL("./panel_queue.mjs", import.meta.url), "utf8");
  const recoveryStart = source.indexOf("await env.KAGECATCH_DB.batch([");
  const claimStart = source.indexOf("UPDATE panel_requests SET status = 'processing'");
  assert.ok(recoveryStart >= 0);
  assert.ok(claimStart > recoveryStart);
});
