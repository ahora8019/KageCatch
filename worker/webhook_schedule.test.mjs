import test from "node:test";
import assert from "node:assert/strict";
import worker from "./index.mjs";
import { EXPECTED_WEBHOOK_URL } from "./webhook_setup.mjs";

test("scheduled maintenance reconciles Telegram webhook through the Worker safety boundary", async () => {
  const calls = [];
  const env = {
    TELEGRAM_BOT_TOKEN: "test-bot-token",
    TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_123",
    FETCH: async (url, init) => {
      if (String(url).startsWith("https://api.telegram.org/")) {
        const method = String(url).split("/").pop();
        calls.push({ method, payload: JSON.parse(init.body) });
        return new Response(JSON.stringify({
          ok: true,
          result: { url: EXPECTED_WEBHOOK_URL, pending_update_count: 1 },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("ok", { status: 200 });
    },
  };

  await worker.scheduled({ cron: "*/10 * * * *" }, env, {});

  assert.deepEqual(calls.map((call) => call.method), ["getWebhookInfo"]);
});
