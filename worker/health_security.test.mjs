import test from "node:test";
import assert from "node:assert/strict";
import worker from "./index.mjs";

test("public health endpoint does not disclose bot identity, Telegram errors, queue counts, or D1 schema", async () => {
  const env = {
    TELEGRAM_BOT_TOKEN: "private-test-token",
    TELEGRAM_WEBHOOK_SECRET: "private-test-webhook-secret",
    CORE_API_URL: "https://core.example.test",
    CORE_API_SECRET: "private-test-core-secret-32-bytes",
    KAGECATCH_DB: {
      prepare(sql) {
        if (sql.includes("sqlite_master")) {
          return { all: async () => ({ results: [
            { name: "d1_migrations" },
            { name: "telegram_bot_safety" },
            { name: "telegram_bot_chat_pacing" },
            { name: "telegram_bot_chat_circuit_breaker" },
            { name: "internal_request_nonces" },
            { name: "telegram_sessions_private" },
          ] }) };
        }
        if (sql.includes("d1_migrations")) {
          return { all: async () => ({ results: [
            { name: "0001_private_migration.sql" },
            { name: "0011_private_latest_migration.sql" },
          ] }) };
        }
        throw new Error("unexpected query");
      },
    },
    FETCH: async (url) => {
      if (url.endsWith("/getWebhookInfo")) {
        return new Response(JSON.stringify({ ok: true, result: {
          url: "https://kagecatch-control.ahora-project.workers.dev/webhook",
          pending_update_count: 37,
          last_error_message: "private telegram endpoint failure details",
          last_error_date: 1794572719,
        } }));
      }
      if (url.endsWith("/getMe")) {
        return new Response(JSON.stringify({ ok: true, result: {
          id: 987654321, username: "private_bot_username", first_name: "Private Bot",
        } }));
      }
      assert.equal(url, "https://core.example.test/readyz");
      return new Response(JSON.stringify({ status: "ready" }), { status: 200 });
    },
  };

  const response = await worker.fetch(
    new Request("https://kagecatch-control.ahora-project.workers.dev/health"),
    env,
  );
  assert.equal(response.status, 200);
  const body = await response.text();

  for (const privateValue of [
    "987654321",
    "private_bot_username",
    "Private Bot",
    "private telegram endpoint failure details",
    "1794572719",
    "37",
    "telegram_sessions_private",
    "internal_request_nonces",
    "0001_private_migration.sql",
    "0011_private_latest_migration.sql",
  ]) {
    assert.equal(body.includes(privateValue), false, "public health leaked " + privateValue);
  }

  const health = JSON.parse(body);
  assert.equal(health.telegram_webhook, "configured");
  assert.equal(health.d1_storage, "ready");
  assert.equal(health.python_core, "connected");
});
