import test from "node:test";
import assert from "node:assert/strict";
import { claimInternalNonce, claimReplayNonce, cleanupExpiredReplayNonces } from "./replay_nonce.mjs";

function createReplayDb() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      let values = [];
      return {
        bind(...args) { values = args; return this; },
        async first() {
          if (!sql.includes("INSERT INTO internal_request_nonces")) {
            throw new Error("unexpected D1 first: " + sql);
          }
          const [nonce, expiresAt, createdAt, now] = values;
          const existing = rows.get(nonce);
          if (existing && existing.expires_at_ms > now) return null;
          rows.set(nonce, { nonce, expires_at_ms: expiresAt, created_at_ms: createdAt });
          return { nonce };
        },
        async run() {
          if (!sql.includes("DELETE FROM internal_request_nonces")) {
            throw new Error("unexpected D1 run: " + sql);
          }
          const [now, limit] = values;
          const expired = [...rows.values()]
            .filter((row) => row.expires_at_ms <= now)
            .sort((a, b) => a.expires_at_ms - b.expires_at_ms)
            .slice(0, limit);
          for (const row of expired) rows.delete(row.nonce);
          return { meta: { changes: expired.length } };
        },
      };
    },
  };
}

test("D1 replay nonce claim is single-use and idempotently rejects duplicates", async () => {
  const db = createReplayDb();
  const nonce = "replay-nonce-00000001";
  assert.equal(await claimReplayNonce(db, nonce, { nowMs: 1_000_000 }), true);
  assert.equal(await claimReplayNonce(db, nonce, { nowMs: 1_000_100 }), false);
  assert.equal(db.rows.size, 1);
});

test("expired D1 replay nonces can be claimed again without a full-table scan", async () => {
  const db = createReplayDb();
  const nonce = "replay-nonce-00000002";
  assert.equal(await claimReplayNonce(db, nonce, { nowMs: 1_000_000, ttlMs: 1_000 }), true);
  assert.equal(await claimReplayNonce(db, nonce, { nowMs: 1_002_000, ttlMs: 1_000 }), true);
  assert.equal(db.rows.get(nonce).expires_at_ms, 1_003_000);
});

test("expired replay cleanup is indexed and bounded by its requested batch size", async () => {
  const db = createReplayDb();
  for (let index = 0; index < 5; index += 1) {
    await claimReplayNonce(db, "replay-nonce-" + String(index).padStart(6, "0"), {
      nowMs: 1_000_000,
      ttlMs: 1_000,
    });
  }
  assert.equal(await cleanupExpiredReplayNonces(db, { nowMs: 1_002_000, limit: 2 }), 2);
  assert.equal(db.rows.size, 3);
  assert.equal(await cleanupExpiredReplayNonces(db, { nowMs: 1_002_000, limit: 10 }), 3);
  assert.equal(db.rows.size, 0);
});

test("invalid nonce and cleanup parameters fail closed", async () => {
  const db = createReplayDb();
  await assert.rejects(() => claimReplayNonce(db, "short"), /invalid_replay_nonce/);
  await assert.rejects(() => cleanupExpiredReplayNonces(db, { limit: 0 }), /invalid_replay_nonce_cleanup_options/);
});


test("D1 replay storage failure fails closed without falling back to another store", async () => {
  let fallbackCalls = 0;
  const env = {
    KAGECATCH_DB: { prepare() { throw new Error("D1 unavailable"); } },
    CONNECT_LINKS: {
      idFromName() { fallbackCalls += 1; return "connection-links-v1"; },
      get() { fallbackCalls += 1; return { fetch: async () => new Response("ok") }; },
    },
  };
  await assert.rejects(
    () => claimInternalNonce(env, "replay-nonce-fail-closed-001"),
    /D1 unavailable/,
  );
  assert.equal(fallbackCalls, 0);
});
