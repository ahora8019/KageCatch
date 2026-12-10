import test from "node:test";
import assert from "node:assert/strict";
import { processPanelQueue } from "./panel_queue.mjs";

class RaceD1 {
  constructor() {
    this.row = {
      request_id: "a".repeat(32),
      status: "processing",
      attempts: 1,
      expires_at: "2999-01-01 00:00:00",
      owner_id: "12345",
      chat_id: "-100123456",
      source_message_id: 987,
    };
    this.recoveryRuns = 0;
    this.claims = 0;
  }

  async batch(statements) {
    this.recoveryRuns += 1;
    await Promise.resolve();
    if (this.row.status === "processing" && this.row.attempts < 3) {
      this.row.status = "pending";
    }
    return Promise.all(statements.map((statement) => statement.run()));
  }

  prepare(sql) {
    const db = this;
    return {
      values: [],
      bind(...values) {
        this.values = values;
        return this;
      },
      async run() {
        return { meta: { changes: 0 } };
      },
      async first() {
        if (!sql.includes("RETURNING request_id")) return null;
        if (db.row.status !== "pending" || db.claims > 0) return null;
        db.claims += 1;
        db.row.status = "processing";
        db.row.attempts += 1;
        return { ...db.row };
      },
      async all() {
        if (sql.includes("FROM panel_requests WHERE status = 'pending'")) {
          return { results: db.row.status === "pending" ? [{ request_id: db.row.request_id }] : [] };
        }
        return { results: [] };
      },
    };
  }
}

test("concurrent recovery and dispatch delivers a stale claim exactly once", async () => {
  const db = new RaceD1();
  const env = { KAGECATCH_DB: db };
  const sent = [];

  const sendTelegram = async (_method, payload) => {
    sent.push(payload);
    return { message_id: 444 };
  };

  const results = await Promise.all([
    processPanelQueue(env, sendTelegram),
    processPanelQueue(env, sendTelegram),
  ]);

  assert.equal(db.recoveryRuns, 2);
  assert.equal(db.claims, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(results.map((result) => result.processed).sort(), [0, 1]);
  assert.equal(db.row.status, "processing");
  assert.equal(db.row.attempts, 2);
});
