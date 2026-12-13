import test from "node:test";
import assert from "node:assert/strict";
import { processPanelQueue } from "./panel_queue.mjs";

class CompletionRetryD1 {
  constructor() {
    this.rows = new Map([[
      "a".repeat(32),
      {
        request_id: "a".repeat(32),
        owner_id: "12345",
        chat_id: -100123456,
        source_message_id: 987,
        status: "pending",
        attempts: 0,
        panel_message_id: null,
        expires_at: "2999-01-01 00:00:00",
      },
    ]]);
    this.completionAttempts = 0;
  }
  async batch(statements) { return Promise.all(statements.map((statement) => statement.run())); }
  prepare(sql) {
    const db = this;
    return {
      values: [],
      bind(...values) { this.values = values; return this; },
      async run() {
        const [first, second] = this.values;
        if (sql.startsWith("UPDATE panel_requests SET status = 'completed'")) {
          db.completionAttempts += 1;
          if (db.completionAttempts === 1) throw new Error("transient_d1_failure");
          const row = db.rows.get(second);
          if (!row || row.status !== "processing") return { meta: { changes: 0 } };
          row.status = "completed";
          row.panel_message_id = first;
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE panel_requests SET status = ?, last_error_code")) {
          const [status, requestId] = this.values;
          const row = db.rows.get(requestId);
          if (row && row.status === "processing") row.status = status;
          return { meta: { changes: row ? 1 : 0 } };
        }
        return { meta: { changes: 0 } };
      },
      async first() {
        const row = [...db.rows.values()].find((candidate) => candidate.status === "pending");
        if (!row) return null;
        row.status = "processing";
        row.attempts += 1;
        return { ...row };
      },
      async all() {
        return { results: [...db.rows.values()].filter((row) => row.status === "pending").map((row) => ({ request_id: row.request_id })) };
      },
    };
  }
}

test("completion persistence retry prevents Telegram redelivery", async () => {
  const db = new CompletionRetryD1();
  const env = { KAGECATCH_DB: db };
  const deliveries = [];

  const first = await processPanelQueue(env, async (method, payload) => {
    deliveries.push({ method, payload });
    return { message_id: 444 };
  });

  assert.deepEqual(first, { processed: 1 });
  assert.equal(db.completionAttempts, 2);
  assert.equal(deliveries.length, 1);
  assert.equal(db.rows.get("a".repeat(32)).status, "completed");
  assert.equal(db.rows.get("a".repeat(32)).panel_message_id, 444);

  const second = await processPanelQueue(env, async () => {
    throw new Error("redelivery_should_not_happen");
  });

  assert.deepEqual(second, { processed: 0 });
  assert.equal(deliveries.length, 1);
});
