import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, createHash } from "node:crypto";
import { enqueuePanelRequest, processPanelQueue, handlePanelCallback, parsePanelCallback } from "./panel_queue.mjs";

class FakeD1 {
  constructor() { this.rows = new Map(); this.nonceRows = new Map(); }
  prepare(sql) {
    const db = this;
    return {
      values: [],
      bind(...values) { this.values = values; return this; },
      async run() {
        const v = this.values;
        if (sql.startsWith("INSERT INTO panel_requests")) {
          const [request_id, idempotency_key, owner_id, chat_id, source_message_id] = v;
          if (![...db.rows.values()].some((r) => r.idempotency_key === idempotency_key)) {
            db.rows.set(request_id, { request_id, idempotency_key, owner_id, chat_id, source_message_id, status: "pending", attempts: 0, panel_message_id: null, expires_at: new Date(Date.now() + 600000).toISOString().replace("T", " ").slice(0, 19) });
          }
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE panel_requests SET status = 'completed'")) {
          const [panel_message_id, request_id] = v;
          const row = db.rows.get(request_id); if (row) Object.assign(row, { status: "completed", panel_message_id });
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.startsWith("UPDATE panel_requests SET status = 'closed'")) {
          const [request_id] = v; const row = db.rows.get(request_id); if (row) row.status = "closed";
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.startsWith("UPDATE panel_requests SET status = ?, last_error_code")) {
          const [status, errorOrRequestId, maybeRequestId] = v;
          const request_id = maybeRequestId || errorOrRequestId;
          const row = db.rows.get(request_id);
          if (row) {
            row.status = status;
            if (maybeRequestId) row.last_error_code = errorOrRequestId;
            else row.last_error_code = "telegram_delivery_failed";
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        return { meta: { changes: 0 } };
      },
      async first() {
        const v = this.values;
        if (sql.includes("INSERT INTO internal_request_nonces")) {
          const [nonce, expiresAt, createdAt, now] = v;
          const existing = db.nonceRows.get(nonce);
          if (existing && existing.expires_at_ms > now) return null;
          db.nonceRows.set(nonce, { nonce, expires_at_ms: expiresAt, created_at_ms: createdAt });
          return { nonce };
        }
        if (sql.includes("WHERE idempotency_key = ?")) return [...db.rows.values()].find((r) => r.idempotency_key === v[0]) || null;
        if (sql.includes("WHERE request_id = ?") && sql.startsWith("UPDATE")) {
          const row = db.rows.get(v[0]);
          if (!row || row.status !== "pending") return null;
          row.status = "processing"; row.attempts += 1; return { ...row };
        }
        if (sql.includes("WHERE request_id = ?")) return db.rows.get(v[0]) || null;
        return null;
      },
      async all() {
        if (sql.includes("GROUP BY status")) {
          const counts = new Map();
          for (const row of db.rows.values()) counts.set(row.status, (counts.get(row.status) || 0) + 1);
          return { results: [...counts].map(([status, total]) => ({ status, total })) };
        }
        return { results: [...db.rows.values()].filter((r) => r.status === "pending").map((r) => ({ request_id: r.request_id })) };
      },
    };
  }
}

function envWithDb() {
  const db = new FakeD1();
  return { KAGECATCH_DB: db, CORE_API_SECRET: "s".repeat(40), db };
}

function signedRequest(env, payload, nonce = "a".repeat(32)) {
  const path = "/internal/panel-requests";
  const body = Buffer.from(JSON.stringify(payload));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const hash = createHash("sha256").update(body).digest("hex");
  const signingText = [timestamp, nonce, "POST", path, hash].join("\n");
  const signature = createHmac("sha256", env.CORE_API_SECRET).update(signingText).digest("hex");
  return new Request("https://worker.example" + path, {
    method: "POST",
    headers: { "content-type": "application/json", "X-KageCatch-Timestamp": timestamp, "X-KageCatch-Nonce": nonce, "X-KageCatch-Signature": signature },
    body,
  });
}

test("signed group panel requests are accepted once and idempotent on source message identity", async () => {
  const env = envWithDb();
  const payload = { owner_id: "12345", chat_id: -100123456, source_message_id: 987 };
  const first = await enqueuePanelRequest(signedRequest(env, payload), env);
  assert.equal(first.status, 202);
  const firstData = await first.json();
  assert.equal(firstData.accepted, true);
  const second = await enqueuePanelRequest(signedRequest(env, payload, "b".repeat(32)), env);
  const secondData = await second.json();
  assert.equal(secondData.request_id, firstData.request_id);
  assert.equal(secondData.duplicate, true);
  assert.equal(env.db.rows.size, 1);
});

test("panel queue rejects invalid payload and invalid signature", async () => {
  const env = envWithDb();
  const invalid = await enqueuePanelRequest(signedRequest(env, { owner_id: "abc", chat_id: 5, source_message_id: 0 }), env);
  assert.equal(invalid.status, 400);
  const req = signedRequest(env, { owner_id: "12345", chat_id: -1001, source_message_id: 1 });
  const headers = new Headers(req.headers); headers.set("X-KageCatch-Signature", "0".repeat(64));
  const forged = new Request(req.url, { method: "POST", headers, body: await req.arrayBuffer() });
  assert.equal((await enqueuePanelRequest(forged, env)).status, 401);
});

test("scheduler claims a queued request once and stores the delivered panel message id", async () => {
  const env = envWithDb();
  const accepted = await enqueuePanelRequest(signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }), env);
  const requestId = (await accepted.json()).request_id;
  const calls = [];
  const result = await processPanelQueue(env, async (method, payload) => {
    calls.push({ method, payload }); return { message_id: 444 };
  });
  assert.deepEqual(result, { processed: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "sendMessage");
  assert.equal(calls[0].payload.chat_id, -100123456);
  assert.match(calls[0].payload.text, /KageCatch \\| پنل سلف/);
  assert.match(calls[0].payload.text, /Python Core: در دسترس نیست/);
  assert.equal(calls[0].payload.reply_markup.inline_keyboard.length, 3);
  assert.ok(calls[0].payload.reply_markup.inline_keyboard.flat().some((button) => button.callback_data.endsWith(":close")));
  assert.equal(env.db.rows.get(requestId).status, "completed");
  assert.equal(env.db.rows.get(requestId).panel_message_id, 444);
  assert.match(calls[0].payload.reply_markup.inline_keyboard[0][0].callback_data, /^kp:[a-f0-9]{32}:stats$/);
});

test("panel callback is bound to owner, exact group and exact message", async () => {
  const env = envWithDb();
  env.CORE_API_URL = "https://core.example";
  env.CORE_API_FETCH = async () => Response.json({ telegram_user_id: 12345, enabled: false, execution_ready: false });
  const accepted = await enqueuePanelRequest(signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }), env);
  const requestId = (await accepted.json()).request_id;
  const row = env.db.rows.get(requestId); Object.assign(row, { status: "completed", panel_message_id: 444 });
  const calls = [];
  const telegram = async (_env, method, payload) => calls.push({ method, payload });
  const callback = (from, chat, message) => ({
    id: "cb-1", from: { id: from }, message: { chat: { id: chat, type: "supergroup" }, message_id: message },
    data: "kp:" + requestId + ":engine",
  });
  assert.equal(await handlePanelCallback(callback(99999, -100123456, 444), env, telegram), true);
  assert.match(calls[0].payload.text, /دسترسی/);
  calls.length = 0;
  assert.equal(await handlePanelCallback(callback(12345, -100999, 444), env, telegram), true);
  assert.match(calls[0].payload.text, /دسترسی/);
  calls.length = 0;
  assert.equal(await handlePanelCallback(callback(12345, -100123456, 444), env, telegram), true);
  assert.match(calls.at(-1).payload.text, /ارسال زنده: قفل ایمنی فعال/);
});

test("panel callback payload is short, strict and rejects modified data", () => {
  assert.deepEqual(parsePanelCallback("kp:" + "a".repeat(32) + ":close"), { requestId: "a".repeat(32), action: "close" });
  assert.deepEqual(parsePanelCallback("kp:" + "a".repeat(32) + ":recognition"), { requestId: "a".repeat(32), action: "recognition" });
  assert.equal(parsePanelCallback("kp:" + "a".repeat(32) + ":owner"), null);
  assert.ok(Buffer.byteLength("kp:" + "a".repeat(32) + ":settings") <= 64);
});


test("simultaneous owners in separate groups receive independent panel queue records", async () => {
  const env = envWithDb();
  const payloads = [
    { owner_id: "12345", chat_id: -100123456, source_message_id: 1001 },
    { owner_id: "67890", chat_id: -100654321, source_message_id: 2002 },
  ];
  const [first, second] = await Promise.all(payloads.map((payload, index) =>
    enqueuePanelRequest(signedRequest(env, payload, String(index + 1).repeat(32)), env)
  ));
  const firstId = (await first.json()).request_id;
  const secondId = (await second.json()).request_id;
  assert.notEqual(firstId, secondId);
  const sent = [];
  const result = await processPanelQueue(env, async (_method, payload) => {
    sent.push(payload.chat_id);
    return { message_id: 5000 + sent.length };
  });
  assert.equal(result.processed, 2);
  assert.deepEqual(sent.sort((a, b) => a - b), [-100654321, -100123456]);
  assert.equal(env.db.rows.get(firstId).status, "completed");
  assert.equal(env.db.rows.get(secondId).status, "completed");
});

test("only the owner can close a panel and closed panels reject later callbacks", async () => {
  const env = envWithDb();
  const accepted = await enqueuePanelRequest(signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }), env);
  const requestId = (await accepted.json()).request_id;
  Object.assign(env.db.rows.get(requestId), { status: "completed", panel_message_id: 444 });
  const calls = [];
  const telegram = async (_env, method, payload) => calls.push({ method, payload });
  const close = {
    id: "cb-close", from: { id: 12345 },
    message: { chat: { id: -100123456, type: "supergroup" }, message_id: 444 },
    data: "kp:" + requestId + ":close",
  };
  assert.equal(await handlePanelCallback(close, env, telegram), true);
  assert.equal(env.db.rows.get(requestId).status, "closed");
  calls.length = 0;
  const later = { ...close, id: "cb-after-close", data: "kp:" + requestId + ":stats" };
  await handlePanelCallback(later, env, telegram);
  assert.match(calls[0].payload.text, /دسترسی/);
});


test("panel delivery retries are bounded and eventually mark the request failed", async () => {
  const env = envWithDb();
  const accepted = await enqueuePanelRequest(signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 654 }), env);
  const requestId = (await accepted.json()).request_id;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await processPanelQueue(env, async () => { throw new Error("synthetic Telegram failure"); });
    assert.equal(env.db.rows.get(requestId).attempts, attempt);
    assert.equal(env.db.rows.get(requestId).status, attempt === 3 ? "failed" : "pending");
  }
});


test("accepted panel requests dispatch immediately through waitUntil without waiting for Cron", async () => {
  const { enqueuePanelRequestAndDispatch } = await import("./panel_queue.mjs");
  const env = envWithDb();
  const sent = [];
  let backgroundTask;
  const response = await enqueuePanelRequestAndDispatch(
    signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 777 }),
    env,
    { waitUntil(promise) { backgroundTask = promise; } },
    async (method, payload) => {
      sent.push({ method, payload });
      return { message_id: 909 };
    },
  );
  assert.equal(response.status, 202);
  assert.equal(typeof backgroundTask?.then, "function");
  await backgroundTask;
  assert.equal(sent.length, 1);
  assert.equal(sent[0].method, "sendMessage");
  const row = [...env.db.rows.values()][0];
  assert.equal(row.status, "completed");
  assert.equal(row.panel_message_id, 909);
});


test("stats callback edits the group panel with live persisted queue counts", async () => {
  const env = envWithDb();
  const accepted = await enqueuePanelRequest(signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }), env);
  const requestId = (await accepted.json()).request_id;
  Object.assign(env.db.rows.get(requestId), { status: "completed", panel_message_id: 444 });
  const calls = [];
  const telegram = async (_env, method, payload) => calls.push({ method, payload });
  const callback = {
    id: "cb-stats", from: { id: 12345 },
    message: { chat: { id: -100123456, type: "supergroup" }, message_id: 444 },
    data: "kp:" + requestId + ":stats",
  };
  await handlePanelCallback(callback, env, telegram);
  assert.equal(calls.filter((call) => call.method === "answerCallbackQuery").length, 1);
  const edit = calls.find((call) => call.method === "editMessageText");
  assert.ok(edit, "stats should update the visible panel message");
  assert.match(edit.payload.text, /ثبت‌شده: 1/);
  assert.match(edit.payload.text, /تکمیل: 1/);
});


test("engine panel reads real Core state and renders explicit enable/disable controls", async () => {
  const env = envWithDb();
  env.CORE_API_URL = "https://core.example";
  env.CORE_API_SECRET = "core-test-secret-0123456789abcdef";
  env.CORE_API_DEBUG = true;
  env.CORE_API_FETCH = async (url, init) => {
    assert.equal(init.method, "GET");
    const path = new URL(url).pathname;
    if (path === "/v1/accounts/12345/catch") {
      return Response.json({
        telegram_user_id: 12345, enabled: false, mode: "review_only",
        execution_ready: false, review_ready: true,
      });
    }
    assert.equal(path, "/v1/catch/engine");
    return Response.json({
      mode: "review_only", engine_enabled: false, detector_configured: true,
      review_ready: true, admission_configured: false, enabled_targets: [],
      character_catalog_size: 14, character_model_configured: true,
      response_verifier_configured: false, dispatch_ready: false,
    });
  };
  const accepted = await enqueuePanelRequest(signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }), env);
  const requestId = (await accepted.json()).request_id;
  Object.assign(env.db.rows.get(requestId), { status: "completed", panel_message_id: 444 });
  const calls = [];
  await handlePanelCallback({
    id: "cb-engine", from: { id: 12345 },
    message: { chat: { id: -100123456, type: "supergroup" }, message_id: 444 },
    data: "kp:" + requestId + ":engine",
  }, env, async (_env, method, payload) => calls.push({ method, payload }));
  const edit = calls.find((call) => call.method === "editMessageText");
  assert.match(edit.payload.text, /نظارت: ⚪ خاموش/);
  assert.match(edit.payload.text, /ارسال زنده: قفل ایمنی فعال/);
  assert.equal(edit.payload.reply_markup.inline_keyboard[0][0].callback_data, "kp:" + requestId + ":engine_on");
  assert.equal(edit.payload.reply_markup.inline_keyboard[1][1].callback_data, "kp:" + requestId + ":engine");
});

test("engine callback refuses to claim a mode change when Core is unavailable", async () => {
  const env = envWithDb();
  env.CORE_API_URL = "https://core.example";
  env.CORE_API_SECRET = "core-test-secret-0123456789abcdef";
  env.CORE_API_FETCH = async () => { throw new Error("offline"); };
  const accepted = await enqueuePanelRequest(signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }), env);
  const requestId = (await accepted.json()).request_id;
  Object.assign(env.db.rows.get(requestId), { status: "completed", panel_message_id: 444 });
  const calls = [];
  await handlePanelCallback({
    id: "cb-engine-offline", from: { id: 12345 },
    message: { chat: { id: -100123456, type: "supergroup" }, message_id: 444 },
    data: "kp:" + requestId + ":engine",
  }, env, async (_env, method, payload) => calls.push({ method, payload }));
  assert.match(calls.find((call) => call.method === "editMessageText").payload.text, /Core در دسترس نیست/);
});


test("engine enable callback sends an authenticated Core state change and refreshes the controls", async () => {
  const env = envWithDb();
  env.CORE_API_URL = "https://core.example";
  env.CORE_API_SECRET = "core-test-secret-0123456789abcdef";
  env.CORE_API_DEBUG = true;
  env.SELF_USER_CATCH_ENABLE_APPROVED = "true";
  const captured = [];
  env.CORE_API_FETCH = async (url, init) => {
    captured.push({ url, init });
    const path = new URL(url).pathname;
    const data = path === "/v1/catch/engine"
      ? {
          mode: "review_only", engine_enabled: false, detector_configured: true,
          review_ready: true, admission_configured: false, enabled_targets: [],
          character_catalog_size: 14, character_model_configured: true,
          response_verifier_configured: false, dispatch_ready: false,
        }
      : { telegram_user_id: 12345, enabled: true, mode: "review_only", execution_ready: false, review_ready: true };
    return new Response(JSON.stringify(data), {
      status: 200, headers: { "content-type": "application/json" },
    });
  };
  const accepted = await enqueuePanelRequest(signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }), env);
  const requestId = (await accepted.json()).request_id;
  Object.assign(env.db.rows.get(requestId), { status: "completed", panel_message_id: 444 });
  const calls = [];
  await handlePanelCallback({
    id: "cb-engine-on", from: { id: 12345 },
    message: { chat: { id: -100123456, type: "supergroup" }, message_id: 444 },
    data: "kp:" + requestId + ":engine_on",
  }, env, async (_env, method, payload) => calls.push({ method, payload }));
  const edit = calls.find((call) => call.method === "editMessageText");
  assert.equal(env.CORE_API_DEBUG_ERROR, undefined);
  const putRequest = captured.find((item) => item.init.method === "PUT");
  const engineRequest = captured.find((item) => new URL(item.url).pathname === "/v1/catch/engine");
  assert.equal(putRequest.url, "https://core.example/v1/accounts/12345/catch");
  assert.deepEqual(JSON.parse(putRequest.init.body), { enabled: true });
  assert.ok(engineRequest);
  const signedHeaders = new Headers(putRequest.init.headers);
  assert.match(signedHeaders.get("X-KageCatch-Signature"), /^[a-f0-9]{64}$/);
  assert.match(signedHeaders.get("X-KageCatch-Nonce"), /^[a-f0-9]{32}$/);
  assert.match(edit.payload.text, /حالت موتور: review_only/);
  assert.match(edit.payload.text, /کاتالوگ/);
  assert.equal(edit.payload.reply_markup.inline_keyboard[0][0].callback_data, "kp:" + requestId + ":engine_off");
});


test("engine enable callback refuses the opt-in until the explicit safety gate is set", async () => {
  const env = envWithDb();
  let coreCalls = 0;
  env.CORE_API_URL = "https://core.example";
  env.CORE_API_SECRET = "core-test-secret-0123456789abcdef";
  env.CORE_API_FETCH = async () => {
    coreCalls += 1;
    return Response.json({ enabled: true });
  };
  const accepted = await enqueuePanelRequest(
    signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }),
    env,
  );
  const requestId = (await accepted.json()).request_id;
  Object.assign(env.db.rows.get(requestId), { status: "completed", panel_message_id: 444 });
  const calls = [];
  await handlePanelCallback({
    id: "cb-engine-on-locked",
    from: { id: 12345 },
    message: { chat: { id: -100123456, type: "supergroup" }, message_id: 444 },
    data: "kp:" + requestId + ":engine_on",
  }, env, async (_env, method, payload) => calls.push({ method, payload }));

  assert.equal(coreCalls, 0);
  assert.equal(calls.filter((call) => call.method === "answerCallbackQuery")[0].payload.show_alert, true);
  assert.match(calls[0].payload.text, /قفل است/);
  assert.equal(calls.some((call) => call.method === "editMessageText"), false);
});


test("private Saved Messages panel requests are accepted only for their owner", async () => {
  const env = envWithDb();
  const privateRequest = await enqueuePanelRequest(
    signedRequest(env, { owner_id: "12345", chat_id: 12345, source_message_id: 111 }),
    env,
  );
  assert.equal(privateRequest.status, 202);
  const payload = await privateRequest.json();
  assert.equal(payload.accepted, true);

  const sent = [];
  const processed = await processPanelQueue(env, async (method, body) => {
    sent.push({ method, body });
    return { message_id: 900 };
  });
  assert.deepEqual(processed, { processed: 1 });
  assert.equal(sent[0].body.chat_id, 12345);
  assert.equal(env.db.rows.get(payload.request_id).status, "completed");

  const otherUser = await enqueuePanelRequest(
    signedRequest(env, { owner_id: "12345", chat_id: 54321, source_message_id: 112 }, "c".repeat(32)),
    env,
  );
  assert.equal(otherUser.status, 400);
});

test("Core GET callback requests omit the request body", async () => {
  const env = envWithDb();
  let fetchArgs;
  env.CORE_API_URL = "https://core.example";
  env.CORE_API_FETCH = async (url, init) => {
    fetchArgs = { url, init };
    return Response.json({
      telegram_user_id: 12345,
      enabled: false,
      mode: "review_only",
      execution_ready: false,
      review_ready: true,
    });
  };
  const accepted = await enqueuePanelRequest(
    signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }),
    env,
  );
  const requestId = (await accepted.json()).request_id;
  Object.assign(env.db.rows.get(requestId), { status: "completed", panel_message_id: 444 });
  const calls = [];
  await handlePanelCallback({
    id: "cb-get",
    from: { id: 12345 },
    message: { chat: { id: -100123456, type: "supergroup" }, message_id: 444 },
    data: "kp:" + requestId + ":engine",
  }, env, async (_env, method, payload) => calls.push({ method, payload }));

  assert.equal(fetchArgs.init.method, "GET");
  assert.equal(Object.hasOwn(fetchArgs.init, "body"), false);
  assert.match(calls.at(-1).payload.text, /ارسال زنده: قفل ایمنی فعال/);
});

test("recognition callback displays the live model and catalog gates", async () => {
  const env = envWithDb();
  env.CORE_API_URL = "https://core.example";
  const requestedPaths = [];
  env.CORE_API_FETCH = async (url) => {
    const path = new URL(url).pathname;
    requestedPaths.push(path);
    if (path.startsWith("/v1/accounts/")) {
      return Response.json({
        enabled: false,
        mode: "review_only",
        execution_ready: false,
        review_ready: true,
      });
    }
    return Response.json({
      character_model_configured: true,
      character_catalog_size: 14,
      detector_configured: true,
      review_ready: true,
      recognition_worker_running: true,
    });
  };
  const accepted = await enqueuePanelRequest(
    signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 987 }),
    env,
  );
  const requestId = (await accepted.json()).request_id;
  Object.assign(env.db.rows.get(requestId), { status: "completed", panel_message_id: 444 });
  const calls = [];
  await handlePanelCallback({
    id: "cb-recognition",
    from: { id: 12345 },
    message: { chat: { id: -100123456, type: "supergroup" }, message_id: 444 },
    data: "kp:" + requestId + ":recognition",
  }, env, async (_env, method, payload) => calls.push({ method, payload }));

  assert.deepEqual(requestedPaths.sort(), [
    "/v1/accounts/12345/catch",
    "/v1/catch/engine",
  ]);
  assert.match(calls.at(-1).payload.text, /مدل بینایی Worker: متصل/);
  assert.match(calls.at(-1).payload.text, /کاتالوگ: 14 هویت/);
  assert.match(calls.at(-1).payload.text, /تأیید انسانی/);
});


test("Telegram-accepted panel is quarantined when the fenced completion update changes no row", async () => {
  const env = envWithDb();
  const accepted = await enqueuePanelRequest(
    signedRequest(env, { owner_id: "12345", chat_id: -100123456, source_message_id: 765 }),
    env,
  );
  const requestId = (await accepted.json()).request_id;
  const originalPrepare = env.db.prepare.bind(env.db);
  env.db.prepare = (sql) => {
    if (sql.startsWith("UPDATE panel_requests SET status = 'completed'")) {
      return { bind() { return this; }, async run() { return { meta: { changes: 0 } }; } };
    }
    return originalPrepare(sql);
  };
  let deliveries = 0;
  const first = await processPanelQueue(env, async () => {
    deliveries += 1;
    return { message_id: 880 };
  });
  assert.equal(first.processed, 0);
  assert.equal(deliveries, 1);
  assert.equal(env.db.rows.get(requestId).status, "failed");
  assert.equal(env.db.rows.get(requestId).last_error_code, "completion_persist_uncertain");
  const second = await processPanelQueue(env, async () => {
    deliveries += 1;
    return { message_id: 881 };
  });
  assert.equal(second.processed, 0);
  assert.equal(deliveries, 1);
});
