import { claimInternalNonce } from "./replay_nonce.mjs";

const QUEUE_PATH = "/internal/panel-requests";
const MAX_QUEUE_BODY_BYTES = 4096;
const PANEL_TTL_MINUTES = 10;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function validPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
    || typeof payload.owner_id !== "string"
    || !/^[1-9][0-9]{0,15}$/.test(payload.owner_id)
    || Number(payload.owner_id) > 2 ** 52 - 1
    || !Number.isSafeInteger(payload.chat_id)
    || !Number.isSafeInteger(payload.source_message_id)
    || payload.source_message_id <= 0) return false;

  // A private Saved Messages panel is allowed only when the destination is
  // the same owner. Group/supergroup requests retain a negative chat id.
  return payload.chat_id < 0
    || (payload.chat_id > 0 && payload.chat_id === Number(payload.owner_id));
}

async function verifySignedRequest(request, env, rawBody) {
  if (!env.CORE_API_SECRET || String(env.CORE_API_SECRET).length < 32) return 503;
  const timestampRaw = request.headers.get("X-KageCatch-Timestamp") || "";
  const nonce = request.headers.get("X-KageCatch-Nonce") || "";
  const supplied = request.headers.get("X-KageCatch-Signature") || "";
  if (!/^\d{10,12}$/.test(timestampRaw) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(supplied)) return 401;
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestampRaw)) > 60) return 401;
  const bodyHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", rawBody)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const path = new URL(request.url).pathname;
  const signingText = [timestampRaw, nonce, request.method, path, bodyHash].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.CORE_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expectedBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingText)));
  const expected = Array.from(expectedBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  let difference = expected.length ^ supplied.length;
  for (let i = 0; i < expected.length; i += 1) difference |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  if (difference !== 0) return 401;
  try {
    const claimed = await claimInternalNonce(env, nonce);
    if (!claimed) return 409;
    return 200;
  } catch {
    return 503;
  }
}

export async function enqueuePanelRequestAndDispatch(request, env, ctx, sendTelegram) {
  const response = await enqueuePanelRequest(request, env);
  if (response.status !== 202) return response;

  const dispatch = processPanelQueue(env, sendTelegram).catch((error) => {
    console.error(JSON.stringify({
      event: "panel_queue_dispatch_failed",
      error_name: error?.name || "Error",
    }));
    return { processed: 0, error: "dispatch_failed" };
  });

  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(dispatch);
  else await dispatch;
  return response;
}

export async function enqueuePanelRequest(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return json({ error: "unsupported_media_type" }, 415);
  if (!env.KAGECATCH_DB) return json({ error: "panel_queue_not_configured" }, 503);
  let rawBody;
  try { rawBody = new Uint8Array(await request.arrayBuffer()); } catch { return json({ error: "invalid_request" }, 400); }
  if (rawBody.byteLength > MAX_QUEUE_BODY_BYTES) return json({ error: "request_too_large" }, 413);
  const auth = await verifySignedRequest(request, env, rawBody);
  if (auth !== 200) return json({ error: auth === 409 ? "request_replayed" : auth === 503 ? "panel_queue_not_configured" : "unauthorized" }, auth);
  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(rawBody)); } catch { return json({ error: "invalid_request" }, 400); }
  if (!validPayload(payload)) return json({ error: "invalid_panel_request" }, 400);

  const identity = [payload.owner_id, String(payload.chat_id), String(payload.source_message_id)].join(":");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const idempotencyKey = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const requestId = crypto.randomUUID().replaceAll("-", "");
  try {
    await env.KAGECATCH_DB.prepare(
      "INSERT INTO panel_requests (request_id, idempotency_key, owner_id, chat_id, source_message_id, status, expires_at) VALUES (?, ?, ?, ?, ?, 'pending', datetime('now', '+10 minutes')) ON CONFLICT(idempotency_key) DO NOTHING"
    ).bind(requestId, idempotencyKey, payload.owner_id, String(payload.chat_id), payload.source_message_id).run();
    const row = await env.KAGECATCH_DB.prepare(
      "SELECT request_id, status FROM panel_requests WHERE idempotency_key = ?"
    ).bind(idempotencyKey).first();
    if (!row) return json({ error: "panel_queue_unavailable" }, 503);
    return json({ accepted: true, request_id: row.request_id, duplicate: row.request_id !== requestId, status: row.status }, 202);
  } catch {
    return json({ error: "panel_queue_unavailable" }, 503);
  }
}

export async function processPanelQueue(env, sendTelegram) {
  if (!env.KAGECATCH_DB || typeof sendTelegram !== "function") return { processed: 0 };
  // Recover claims abandoned by a Worker restart, while bounding retries.
  await env.KAGECATCH_DB.prepare(
    "UPDATE panel_requests SET status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE status = 'processing' AND updated_at < datetime('now', '-2 minutes') AND attempts < 3 AND (last_error_code IS NULL OR last_error_code NOT IN ('completion_persist_uncertain', 'delivery_in_flight'))"
  ).run();
  await env.KAGECATCH_DB.prepare(
    "UPDATE panel_requests SET status = 'failed', last_error_code = CASE WHEN last_error_code IN ('completion_persist_uncertain', 'delivery_in_flight') THEN last_error_code ELSE 'delivery_attempts_exhausted' END, updated_at = CURRENT_TIMESTAMP WHERE status = 'processing' AND updated_at < datetime('now', '-2 minutes') AND (attempts >= 3 OR last_error_code IN ('completion_persist_uncertain', 'delivery_in_flight'))"
  ).run();
  await env.KAGECATCH_DB.prepare(
    "UPDATE panel_requests SET status = 'expired', updated_at = CURRENT_TIMESTAMP WHERE status = 'pending' AND expires_at <= CURRENT_TIMESTAMP"
  ).run();
  const rows = await env.KAGECATCH_DB.prepare(
    "SELECT request_id FROM panel_requests WHERE status = 'pending' AND expires_at > CURRENT_TIMESTAMP AND attempts < 3 ORDER BY created_at LIMIT 10"
  ).all();
  let processed = 0;
  for (const item of rows.results || []) {
    const row = await env.KAGECATCH_DB.prepare(
      "UPDATE panel_requests SET status = 'processing', attempts = attempts + 1, updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'pending' AND expires_at > CURRENT_TIMESTAMP RETURNING request_id, owner_id, chat_id, source_message_id, attempts"
    ).bind(item.request_id).first();
    if (!row) continue;
    let deliveryAccepted = false;
    try {
      const callback = (action) => "kp:" + row.request_id + ":" + action;
      const intent = await env.KAGECATCH_DB.prepare(
        "UPDATE panel_requests SET last_error_code = 'delivery_in_flight', updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'processing'"
      ).bind(row.request_id).run();
      if (intent?.meta?.changes !== 1) continue;
      let engineState = null;
      try {
        engineState = await requestCore(env, "GET", "/v1/catch/engine");
      } catch {
        // Panel delivery remains available even while the Python Core is offline.
      }
      const sent = await sendTelegram("sendMessage", {
        chat_id: Number(row.chat_id),
        text: panelDashboardText(engineState),
        reply_markup: panelDashboardKeyboard(row.request_id),
      });
      const messageId = sent?.message_id;
      if (!Number.isSafeInteger(messageId) || messageId <= 0) throw new Error("invalid_telegram_message");
      deliveryAccepted = true;
      const completion = await env.KAGECATCH_DB.prepare(
        "UPDATE panel_requests SET status = 'completed', panel_message_id = ?, updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'processing'"
      ).bind(messageId, row.request_id).run();
      if (completion?.meta?.changes !== 1) throw new Error("completion_transition_uncertain");
      processed += 1;
    } catch (error) {
      // Once Telegram accepted the message, never put this request back into
      // pending: a retry could create a duplicate panel. Quarantine it instead.
      const nextStatus = deliveryAccepted ? "failed" : row.attempts >= 3 ? "failed" : "pending";
      const errorCode = deliveryAccepted ? "completion_persist_uncertain" : "telegram_delivery_failed";
      await env.KAGECATCH_DB.prepare(
        "UPDATE panel_requests SET status = ?, last_error_code = ?, updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'processing'"
      ).bind(nextStatus, errorCode, row.request_id).run();
      if (deliveryAccepted) {
        console.error(JSON.stringify({
          event: "panel_queue_completion_uncertain",
          request_id: row.request_id,
          error_name: error?.name || "Error",
        }));
      }
    }
  }
  return { processed };
}

export function parsePanelCallback(data) {
  if (typeof data !== "string") return null;
  const match = data.match(/^kp:([a-f0-9]{32}):(stats|engine|engine_on|engine_off|recognition|settings|refresh|close)$/);
  return match ? { requestId: match[1], action: match[2] } : null;
}

async function requestCore(env, method, path, payload) {
  if (!env.CORE_API_URL || !env.CORE_API_SECRET || String(env.CORE_API_SECRET).length < 32) {
    throw new Error("core_api_not_configured");
  }
  const body = payload === undefined ? "" : JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const bodyHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signingText = [timestamp, nonce, method, path, bodyHash].join("\n");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.CORE_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signatureBytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingText)));
  const signature = Array.from(signatureBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const fetcher = env.CORE_API_FETCH || fetch;
  const response = await fetcher(env.CORE_API_URL.replace(/\/$/, "") + path, {
    method,
    headers: {
      "content-type": "application/json",
      "X-KageCatch-Timestamp": timestamp,
      "X-KageCatch-Nonce": nonce,
      "X-KageCatch-Signature": signature,
    },
    ...(payload === undefined ? {} : { body }),
  });
  let result = {};
  try { result = await response.json(); } catch {}
  if (!response.ok) throw new Error(result.detail || "core_api_request_failed");
  return result;
}

function panelDashboardKeyboard(requestId) {
  return { inline_keyboard: [
    [
      { text: "📊 آمار", callback_data: "kp:" + requestId + ":stats" },
      { text: "🎯 موتور Catch", callback_data: "kp:" + requestId + ":engine" },
    ],
    [
      { text: "👁 تشخیص کاراکتر", callback_data: "kp:" + requestId + ":recognition" },
      { text: "🔄 بروزرسانی", callback_data: "kp:" + requestId + ":refresh" },
    ],
    [{ text: "✖️ بستن", callback_data: "kp:" + requestId + ":close" }],
  ] };
}

function panelDashboardText(state) {
  if (!state) {
    return [
      "🌸 KageCatch | پنل سلف",
      "━━━━━━━━━━━━━━━━",
      "Python Core: در دسترس نیست",
      "پنل Worker فعال است؛ وضعیت زندهٔ موتورها خوانده نشد.",
      "برای بررسی اتصال، بروزرسانی را بزن.",
    ].join("\n");
  }
  return [
    "🌸 KageCatch | پنل سلف",
    "━━━━━━━━━━━━━━━━",
    "Python Core: متصل",
    "تشخیص کاراکتر: " + (state.character_model_configured ? "متصل" : "پیکربندی نشده"),
    "کاتالوگ هویت: " + (Number(state.character_catalog_size) || 0) + " کاراکتر",
    "پردازشگر صف تشخیص: " + (state.recognition_worker_running ? "فعال" : "غیرفعال"),
    "موتور Catch: " + (state.engine_enabled ? "روشن" : "خاموش"),
    "حالت: " + (state.mode || "unavailable"),
    "اجرای زنده: " + (state.dispatch_ready ? "آماده" : "قفل ایمنی فعال"),
  ].join("\n");
}

function engineKeyboard(requestId, enabled) {
  return { inline_keyboard: [
    [{
      text: enabled ? "⏸ توقف نظارت" : "🟢 شروع نظارت",
      callback_data: "kp:" + requestId + (enabled ? ":engine_off" : ":engine_on"),
    }],
    [
      { text: "👁 تشخیص کاراکتر", callback_data: "kp:" + requestId + ":recognition" },
      { text: "🔄 بروزرسانی", callback_data: "kp:" + requestId + ":engine" },
    ],
    [{ text: "⬅️ پنل سلف", callback_data: "kp:" + requestId + ":refresh" }],
  ] };
}

function engineText(state) {
  return [
    "🎯 موتور Catch",
    "",
    "نظارت: " + (state.enabled ? "🟢 روشن" : "⚪ خاموش"),
    "حالت موتور: " + (state.mode || "unavailable"),
    "مدل بینایی: " + (state.character_model_configured ? "متصل" : "متصل نیست"),
    "کاتالوگ هویت: " + (Number(state.character_catalog_size) || 0),
    "خط تشخیص: " + (state.detector_configured ? "متصل" : "متصل نیست"),
    "صف بازبینی: " + (state.review_ready ? "آماده" : "آماده نیست"),
    "پذیرش اتمیک: " + (state.admission_configured ? "آماده" : "آماده نیست"),
    "مقصد فعال: " + ((state.enabled_targets || []).length),
    "تأیید پاسخ مقصد: " + (state.response_verifier_configured ? "پیکربندی شده" : "پیکربندی نشده"),
    "ارسال زنده: " + (state.dispatch_ready ? "آماده" : "قفل ایمنی فعال"),
  ].join("\n");
}

function recognitionText(state) {
  return [
    "👁 موتور تشخیص کاراکتر",
    "",
    "مدل بینایی Worker: " + (state.character_model_configured ? "متصل" : "پیکربندی نشده"),
    "کاتالوگ: " + (Number(state.character_catalog_size) || 0) + " هویت",
    "تشخیص Spawn: " + (state.detector_configured ? "فعال" : "غیرفعال"),
    "صف بازبینی: " + (state.review_ready ? "متصل" : "متصل نیست"),
    "پردازشگر صف: " + (state.recognition_worker_running ? "فعال" : "غیرفعال"),
    "",
    "پیشنهاد مدل بدون تأیید انسانی، هویت قطعی محسوب نمی‌شود.",
  ].join("\n");
}

async function readPanelQueueStats(db) {
  const result = await db.prepare(
    "SELECT status, COUNT(*) AS total FROM panel_requests GROUP BY status"
  ).all();
  const counts = { pending: 0, processing: 0, completed: 0, failed: 0, expired: 0, closed: 0 };
  if (!Array.isArray(result?.results)) throw new Error("invalid_panel_queue_stats");
  for (const row of result.results) {
    if (!row || !Object.hasOwn(counts, row.status)) {
      throw new Error("invalid_panel_queue_stats_status");
    }
    const total = Number(row.total);
    if (!Number.isSafeInteger(total) || total < 0) {
      throw new Error("invalid_panel_queue_stats_count");
    }
    counts[row.status] = total;
  }
  return counts;
}

export async function handlePanelCallback(callback, env, telegramApi) {
  const parsed = parsePanelCallback(callback?.data);
  if (!parsed) return false;
  const message = callback.message;
  const chatId = message?.chat?.id;
  const messageId = message?.message_id;
  const actorId = callback.from?.id;
  const deny = async () => telegramApi(env, "answerCallbackQuery", {
    callback_query_id: callback.id,
    text: "⛔ شما به این پنل دسترسی ندارید!",
    show_alert: true,
  });
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(messageId) || !Number.isSafeInteger(actorId) || !env.KAGECATCH_DB) {
    await deny();
    return true;
  }
  let row;
  try {
    row = await env.KAGECATCH_DB.prepare(
      "SELECT request_id, owner_id, chat_id, panel_message_id, status, expires_at FROM panel_requests WHERE request_id = ?"
    ).bind(parsed.requestId).first();
  } catch { row = null; }
  if (!row || String(actorId) !== row.owner_id || String(chatId) !== row.chat_id
    || messageId !== row.panel_message_id || row.status !== "completed"
    || Date.parse(row.expires_at + "Z") <= Date.now()) {
    await deny();
    return true;
  }
  if (parsed.action === "engine_on" && env.SELF_USER_CATCH_ENABLE_APPROVED !== "true") {
    await telegramApi(env, "answerCallbackQuery", {
      callback_query_id: callback.id,
      text: "روشن‌کردن حالت Catch تا تأیید مستقل ایمنی قفل است.",
      show_alert: true,
    });
    return true;
  }
  await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id });
  if (parsed.action === "close") {
    await env.KAGECATCH_DB.prepare(
      "UPDATE panel_requests SET status = 'closed', updated_at = CURRENT_TIMESTAMP WHERE request_id = ? AND status = 'completed'"
    ).bind(parsed.requestId).run();
    await telegramApi(env, "editMessageText", {
      chat_id: chatId, message_id: messageId,
      text: "🌸 پنل KageCatch بسته شد.",
    });
    return true;
  }

  let text;
  let replyMarkup;
  if (["engine", "engine_on", "engine_off", "recognition", "refresh", "settings"].includes(parsed.action)) {
    try {
      const accountPath = "/v1/accounts/" + row.owner_id + "/catch";
      let state;
      if (parsed.action === "engine_on" || parsed.action === "engine_off") {
        const accountState = await requestCore(
          env, "PUT", accountPath, { enabled: parsed.action === "engine_on" },
        );
        const engineState = await requestCore(env, "GET", "/v1/catch/engine");
        state = { ...engineState, ...accountState };
      } else {
        const [accountState, engineState] = await Promise.all([
          requestCore(env, "GET", accountPath),
          requestCore(env, "GET", "/v1/catch/engine"),
        ]);
        state = { ...engineState, ...accountState };
      }
      if (parsed.action === "settings") {
        text = [
          "⚙️ وضعیت تنظیمات KageCatch",
          "━━━━━━━━━━━━━━",
          "حالت نظارت: " + (state.enabled ? "روشن" : "خاموش"),
          "تشخیص کاراکتر: " + (state.character_model_configured ? "متصل" : "متصل نیست"),
          "کاتالوگ هویت: " + (Number(state.character_catalog_size) || 0),
          "اجرای Catch: " + (state.dispatch_ready ? "آماده" : "قفل ایمنی فعال"),
        ].join("\n");
        replyMarkup = engineKeyboard(parsed.requestId, state.enabled);
      } else if (parsed.action === "recognition") {
        text = recognitionText(state);
        replyMarkup = engineKeyboard(parsed.requestId, state.enabled);
      } else if (parsed.action === "refresh") {
        const stats = await readPanelQueueStats(env.KAGECATCH_DB);
        text = panelDashboardText(state) + "\n\nصف پنل: " + stats.pending + " در انتظار، " + stats.failed + " ناموفق";
        replyMarkup = panelDashboardKeyboard(parsed.requestId);
      } else {
        text = engineText(state);
        replyMarkup = engineKeyboard(parsed.requestId, state.enabled);
      }
    } catch {
      text = "⚠️ Core در دسترس نیست یا حساب متصل نیست؛ هیچ تغییری تأیید نشد. کمی بعد دوباره تلاش کن.";
    }
  } else if (parsed.action === "stats") {
    try {
      const stats = await readPanelQueueStats(env.KAGECATCH_DB);
      const total = Object.values(stats).reduce((sum, value) => sum + value, 0);
      text = [
        "📊 آمار پنل",
        `ثبت‌شده: ${total}`,
        `⏳ انتظار: ${stats.pending}  ·  ⚙️ پردازش: ${stats.processing}`,
        `✅ تکمیل: ${stats.completed}  ·  ❌ ناموفق: ${stats.failed}`,
        `⌛ منقضی: ${stats.expired}  ·  🔒 بسته: ${stats.closed}`,
      ].join("\n");
      replyMarkup = panelDashboardKeyboard(parsed.requestId);
    } catch {
      text = "⚠️ دریافت آمار از پایگاه داده ممکن نشد؛ دوباره بروزرسانی کن.";
    }
  } else if (parsed.action === "engine") {
    text = "🎯 موتور Catch\n\nوضعیت: ⚪ خاموش\nاجرای زنده تا اتصال و تأیید کامل غیرفعال است.";
  } else if (parsed.action === "settings") {
    text = "⚙️ تنظیمات\n\nتنظیمات عملیاتی هنوز متصل نیستند؛ تغییری اعمال نشده است.";
  } else {
    text = "🌸 KAGECATCH\nپنل به‌روزرسانی شد.\nموتور Catch: ⚪ خاموش";
  }
  await telegramApi(env, "editMessageText", {
    chat_id: chatId, message_id: messageId, text,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
  return true;
}
