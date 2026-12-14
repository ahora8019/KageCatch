import test from "node:test";
import assert from "node:assert/strict";
import { processPanelQueue } from "./panel_queue.mjs";

class FencedCompletionDb {
  constructor() {
    this.row = {
      request_id: "a".repeat(32),
      owner_id: "12345",
      chat_id: "-100123456",
      source_message_id: 7,
      status: "pending",
      attempts: 0,
      expires_at: "2999-01-01 00:00:00",
    };
  }

  async batch(statements) {
    await Promise.all(statements.map((statement) => statement.run()));
  }

  prepare(sql) {
    const db = this;
    return {
      values: [],
      bind(...values) { this.values = values; return this; },
      async all() {
        if (sql.includes("SELECT request_id FROM panel_requests")) {
          return { results: db.row.status === "pending" ? [{ request_id: db.row.request_id }] : [] };
        }
        return { results: [] };
      },
      async first() {
        if (sql.startsWith("UPDATE panel_requests SET status = 'processing'")) {
          if (db.row.status !== "pending") return null;
          db.row.status = "processing";
          db.row.attempts += 1;
          return { ...db.row };
        }
        return null;
      },
      async run() {
        if (sql.startsWith("UPDATE panel_requests SET status = 'completed'")) {
          return { meta: { changes: 0 } };
        }
        if (sql.startsWith("UPDATE panel_requests SET status = ?, last_error_code")) {
          db.row.status = this.values[0];
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      },
    };
  }
}

test("lost fenced completion is not counted as processed and is retried", async () => {
  const db = new FencedCompletionDb();
  const calls = [];
  const result = await processPanelQueue(
    { KAGECATCH_DB: db },
    async (method, payload) => {
      calls.push({ method, payload });
      return { message_id: 123 };
    },
  );

  assert.deepEqual(result, { processed: 0 });
  assert.equal(calls.length, 1);
  assert.equal(db.row.attempts, 1);
  assert.equal(db.row.status, "pending");
});
