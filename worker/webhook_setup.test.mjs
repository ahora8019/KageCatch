import test from "node:test";
import assert from "node:assert/strict";
import { ensureTelegramWebhook, EXPECTED_WEBHOOK_URL } from "./webhook_setup.mjs";

test("does not call Telegram when required credentials are missing or malformed", async () => {
  let calls = 0;
  const telegramApi = async () => { calls += 1; throw new Error("must not call Telegram"); };

  const missing = await ensureTelegramWebhook({
    env: { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_WEBHOOK_SECRET: "" },
    telegramApi,
  });
  const malformed = await ensureTelegramWebhook({
    env: { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_WEBHOOK_SECRET: "contains spaces" },
    telegramApi,
  });

  assert.deepEqual(missing, { status: "not_configured" });
  assert.deepEqual(malformed, { status: "not_configured" });
  assert.equal(calls, 0);
});

test("keeps an already-correct webhook without resetting pending updates", async () => {
  const calls = [];
  const telegramApi = async (method, payload) => {
    calls.push({ method, payload });
    return { url: EXPECTED_WEBHOOK_URL, pending_update_count: 2 };
  };

  const result = await ensureTelegramWebhook({
    env: { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_123" },
    telegramApi,
  });

  assert.deepEqual(result, { status: "already_configured" });
  assert.deepEqual(calls, [{ method: "getWebhookInfo", payload: undefined }]);
});

test("repairs a mismatched webhook and verifies the exact target", async () => {
  const calls = [];
  let currentUrl = "https://old.example/webhook";
  const telegramApi = async (method, payload) => {
    calls.push({ method, payload });
    if (method === "getWebhookInfo") return { url: currentUrl, pending_update_count: 3 };
    if (method === "setWebhook") {
      currentUrl = payload.url;
      return true;
    }
    throw new Error("unexpected Telegram method");
  };

  const result = await ensureTelegramWebhook({
    env: { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_123" },
    telegramApi,
  });

  assert.deepEqual(result, { status: "configured", verified: true });
  assert.equal(currentUrl, EXPECTED_WEBHOOK_URL);
  assert.deepEqual(calls.map((call) => call.method), ["getWebhookInfo", "setWebhook", "getWebhookInfo"]);
  assert.deepEqual(calls[1].payload, {
    url: EXPECTED_WEBHOOK_URL,
    secret_token: "test_webhook_secret_123",
    allowed_updates: ["message", "callback_query"],
    drop_pending_updates: false,
  });
});

test("does not report success when Telegram rejects setWebhook", async () => {
  const telegramApi = async (method) => {
    if (method === "getWebhookInfo") return { url: "https://old.example/webhook" };
    throw new Error("telegram rejected setWebhook");
  };

  const result = await ensureTelegramWebhook({
    env: { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_123" },
    telegramApi,
  });

  assert.deepEqual(result, { status: "failed", stage: "set_webhook" });
});

test("does not report success when post-update verification finds a different URL", async () => {
  let reads = 0;
  const telegramApi = async (method) => {
    if (method === "getWebhookInfo") {
      reads += 1;
      return { url: reads === 1 ? "https://old.example/webhook" : "https://other.example/webhook" };
    }
    if (method === "setWebhook") return true;
    throw new Error("unexpected Telegram method");
  };

  const result = await ensureTelegramWebhook({
    env: { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_WEBHOOK_SECRET: "test_webhook_secret_123" },
    telegramApi,
  });

  assert.deepEqual(result, { status: "failed", stage: "verify_webhook" });
});
