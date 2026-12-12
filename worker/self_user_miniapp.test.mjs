import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker, { buildSelfUserDashboardKeyboard } from "./index.mjs";
import {
  handleSelfUserMiniAppApi,
  selfUserMiniAppPage,
  verifyTelegramWebAppInitData,
} from "./self_user_miniapp.mjs";

const BOT_TOKEN = "123456:unit-test-bot-token";
const OWNER_ID = "123456789";

function signedInitData(userId = Number(OWNER_ID), authDate = Math.floor(Date.now() / 1000)) {
  const values = new Map([
    ["auth_date", String(authDate)],
    ["query_id", "AAE-test-query"],
    ["user", JSON.stringify({ id: userId, first_name: "Owner" })],
  ]);
  const checkString = [...values.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => key + "=" + value)
    .join("\n");
  const secret = createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const hash = createHmac("sha256", secret).update(checkString).digest("hex");
  values.set("hash", hash);
  return [...values.entries()].map(([key, value]) => encodeURIComponent(key) + "=" + encodeURIComponent(value)).join("&");
}

function request(body) {
  return new Request("https://kagecatch.example/miniapp/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("Telegram Mini App initData is HMAC-verified and expires", async () => {
  const valid = signedInitData();
  const verified = await verifyTelegramWebAppInitData(valid, BOT_TOKEN);
  assert.equal(verified.userId, OWNER_ID);
  assert.equal(await verifyTelegramWebAppInitData(valid + "x", BOT_TOKEN), null);
  assert.equal(await verifyTelegramWebAppInitData(signedInitData(Number(OWNER_ID), 1), BOT_TOKEN), null);
});

test("Mini App rejects non-owner identities with Access Denied", async () => {
  const response = await handleSelfUserMiniAppApi(
    request({ initData: signedInitData(987654321), action: "status" }),
    { SELF_USER_MODE: "true", OWNER_TELEGRAM_ID: OWNER_ID, TELEGRAM_BOT_TOKEN: BOT_TOKEN },
  );
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error, "access_denied");
});

test("Mini App is fail-closed when Self-User mode is disabled", async () => {
  const response = await handleSelfUserMiniAppApi(
    request({ initData: signedInitData(), action: "status" }),
    { SELF_USER_MODE: "false", OWNER_TELEGRAM_ID: OWNER_ID, TELEGRAM_BOT_TOKEN: BOT_TOKEN },
  );
  assert.equal(response.status, 403);
});

test("Mini App status returns only sanitized account state and configured links", async () => {
  const calls = [];
  const env = {
    SELF_USER_MODE: "true",
    OWNER_TELEGRAM_ID: OWNER_ID,
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    SELF_USER_MESSENGER_URL: "https://t.me/safir_messenger",
    SELF_USER_CHANNEL_URL: "https://t.me/safir_channel",
    SELF_USER_GROUP_URL: "https://t.me/safir_group",
    CORE_API_URL: "https://core.example",
    CORE_API_SECRET: "core-test-secret-0123456789abcdef",
    FETCH: async (url) => {
      calls.push(String(url));
      if (String(url).endsWith("/v1/accounts/" + OWNER_ID)) {
        return new Response(JSON.stringify({
          telegram_user_id: Number(OWNER_ID), status: "connected", connected: true, session_saved: true,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (String(url).endsWith("/v1/accounts/" + OWNER_ID + "/catch")) {
        return new Response(JSON.stringify({ enabled: false, execution_ready: false }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      if (String(url).endsWith("/v1/health")) {
        return new Response(JSON.stringify({ status: "ready" }), {
          status: 200, headers: { "content-type": "application/json" },
        });
      }
      throw new Error("unexpected upstream");
    },
  };
  const response = await handleSelfUserMiniAppApi(
    request({ initData: signedInitData(), action: "status" }), env,
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.connected, true);
  assert.equal(body.enabled, false);
  assert.equal(body.execution_ready, false);
  assert.equal(body.metrics_available, false);
  assert.equal(body.masked_phone, null);
  assert.equal(body.links.channel, "https://t.me/safir_channel");
  assert.ok(calls.length >= 3);
  assert.equal(JSON.stringify(body).includes(BOT_TOKEN), false);
});

test("Mini App restores a pending 2FA step after reopening", async () => {
  const env = {
    SELF_USER_MODE: "true", OWNER_TELEGRAM_ID: OWNER_ID, TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    CORE_API_URL: "https://core.example",
    CORE_API_SECRET: "core-test-secret-0123456789abcdef",
    FETCH: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v1/accounts/" + OWNER_ID) {
        return new Response(JSON.stringify({ status: "not_connected", connected: false, session_saved: false }), { status: 200 });
      }
      if (path === "/v1/accounts/" + OWNER_ID + "/connect/status") {
        return new Response(JSON.stringify({ status: "pending", stage: "password", expires_in: 120 }), { status: 200 });
      }
      if (path === "/v1/health") return new Response(JSON.stringify({ status: "ready" }), { status: 200 });
      throw new Error("unexpected upstream");
    },
  };
  const response = await handleSelfUserMiniAppApi(
    request({ initData: signedInitData(), action: "status" }), env,
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.auth_pending, true);
  assert.equal(body.auth_stage, "password");
});

test("Mini App cannot enable Catch without the explicit safety approval flag", async () => {
  let upstreamCalls = 0;
  const response = await handleSelfUserMiniAppApi(
    request({ initData: signedInitData(), action: "catch:on" }),
    {
      SELF_USER_MODE: "true", OWNER_TELEGRAM_ID: OWNER_ID, TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      FETCH: async () => { upstreamCalls += 1; return new Response("{}", { status: 200 }); },
    },
  );
  assert.equal(response.status, 423);
  assert.equal((await response.json()).error, "catch_control_locked");
  assert.equal(upstreamCalls, 0);
});

test("Mini App rejects malformed credentials and oversized bodies", async () => {
  const env = { SELF_USER_MODE: "true", OWNER_TELEGRAM_ID: OWNER_ID, TELEGRAM_BOT_TOKEN: BOT_TOKEN };
  const invalidPhone = await handleSelfUserMiniAppApi(
    request({ initData: signedInitData(), action: "connect:start", phone: "09123456789" }), env,
  );
  assert.equal(invalidPhone.status, 400);
  assert.equal((await invalidPhone.json()).error, "invalid_phone");
  const oversized = new Request("https://kagecatch.example/miniapp/api", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pad: "x".repeat(9000) }),
  });
  const tooLarge = await handleSelfUserMiniAppApi(oversized, env);
  assert.equal(tooLarge.status, 413);
});

test("Self-User chat keyboard contains only single-owner actions and Bot API styles", () => {
  const keyboard = buildSelfUserDashboardKeyboard({
    SELF_USER_MINIAPP_URL: "https://kagecatch.example/miniapp",
    SELF_USER_CHANNEL_URL: "https://t.me/safir_channel",
    SELF_USER_GROUP_URL: "https://t.me/safir_group",
  });
  const buttons = keyboard.inline_keyboard.flat();
  const callbacks = buttons.map((button) => button.callback_data).filter(Boolean);
  assert.equal(keyboard.inline_keyboard.length, 6);
  assert.ok(buttons.some((button) => button.callback_data === "catch:on" && button.style === "success"));
  assert.ok(buttons.some((button) => button.callback_data === "catch:off" && button.style === "danger"));
  assert.ok(buttons.some((button) => button.web_app?.url === "https://kagecatch.example/miniapp"));
  assert.ok(!callbacks.some((value) => /members|invites|broadcast|monitor/.test(value)));
});

test("Mini App page is Persian RTL and served with no-store headers", async () => {
  const page = selfUserMiniAppPage();
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /text\/html/);
  assert.match(page.headers.get("cache-control"), /no-store/);
  const html = await page.text();
  assert.match(html, /lang="fa" dir="rtl"/);
  assert.match(html, /Safir Self/);
  assert.match(html, /روشن کردن ۲۰ بخش/);
});

test("Worker serves the Mini App route without exposing an owner-only API", async () => {
  const page = await worker.fetch(new Request("https://kagecatch.example/miniapp"), {});
  assert.equal(page.status, 200);
  const response = await worker.fetch(
    request({ initData: signedInitData(987654321), action: "status" }),
    { SELF_USER_MODE: "true", OWNER_TELEGRAM_ID: OWNER_ID, TELEGRAM_BOT_TOKEN: BOT_TOKEN },
  );
  assert.equal(response.status, 403);
});
