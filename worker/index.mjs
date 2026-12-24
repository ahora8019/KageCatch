import { enqueuePanelRequestAndDispatch, processPanelQueue, handlePanelCallback } from "./panel_queue.mjs";
import { ensureTelegramWebhook } from "./webhook_setup.mjs";
import { claimInternalNonce, cleanupExpiredReplayNonces } from "./replay_nonce.mjs";
import { handleCharacterRecognition } from "./character_recognition.mjs";
import { buildLoginCodeKeyboard, maskLoginCode, parseLoginCodeCallback, validatePhoneNumber } from "./telegram_login_ui.mjs";
import { TelegramApiError, waitForTelegramSendPermit, waitForTelegramChatPermit, recordTelegramApiFailure, assertTelegramChatCircuitClosed, recordTelegramChatApiFailure, recordTelegramChatApiSuccess, getTelegramSafetySnapshot, recoverTelegramGlobalPause, recoverTelegramChatCircuit, isTelegramMutatingMethod, isValidTelegramMethod } from "./telegram_safety.mjs";
const WEBHOOK_PATH = "/webhook";
const MAX_BODY_BYTES = 256 * 1024;
const VERSION = "0.9.0";

export function isSavedAccountStatus(status) {
  return status === "connected" || status === "authorized";
}

export function isPendingAuthorizationConflict(status, data) {
  return status === 409 && (data?.detail === "authorization_already_pending" || data?.error === "authorization_already_pending");
}


const RENDER_CORE_HEALTH_URL = "https://kagecatch-core-preview.onrender.com/healthz";
const RENDER_KEEPALIVE_TIMEOUT_MS = 75_000;

async function keepRenderCoreWarm(env, controller) {
  const requestFetch = env.FETCH || fetch;
  const startedAt = Date.now();
  try {
    const response = await requestFetch(RENDER_CORE_HEALTH_URL, {
      method: "GET",
      headers: {
        accept: "application/json",
        "cache-control": "no-cache",
        "user-agent": "KageCatch-KeepAlive/1.0",
      },
      // Render may need around a minute to cold-start after an unusually long idle period.
      signal: AbortSignal.timeout(RENDER_KEEPALIVE_TIMEOUT_MS),
    });
    const result = {
      status: response.status,
      ok: response.ok,
      duration_ms: Date.now() - startedAt,
    };
    const log = JSON.stringify({
      event: "render_keepalive",
      target: "kagecatch-core-preview",
      cron: controller?.cron ?? null,
      ...result,
    });
    if (response.ok) console.log(log);
    else console.warn(log);
    return { status: result.status, ok: result.ok };
  } catch (error) {
    console.error(JSON.stringify({
      event: "render_keepalive",
      target: "kagecatch-core-preview",
      cron: controller?.cron ?? null,
      status: 0,
      ok: false,
      duration_ms: Date.now() - startedAt,
      error_name: typeof error?.name === "string" ? error.name.slice(0, 64) : "Error",
    }));
    return { status: 0, ok: false };
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

async function verifySecret(provided, expected) {
  if (!provided || !expected) return false;
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}

async function coreRequest(env, method, path, payload = null) {
  if (!env.CORE_API_URL || !env.CORE_API_SECRET || String(env.CORE_API_SECRET).length < 32) {
    return { status: 503, data: { error: "core_not_configured" } };
  }
  let base;
  try {
    base = new URL(env.CORE_API_URL);
    if (base.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(base.hostname)) {
      return { status: 503, data: { error: "invalid_core_url" } };
    }
  } catch {
    return { status: 503, data: { error: "invalid_core_url" } };
  }
  const baseUrl = base.href.endsWith("/") ? base.href.slice(0, -1) : base.href;
  const body = payload === null ? "" : JSON.stringify(payload);
  const encoder = new TextEncoder();
  const bodyDigest = await crypto.subtle.digest("SHA-256", encoder.encode(body));
  const bodyHash = Array.from(new Uint8Array(bodyDigest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const signingText = [timestamp, nonce, method.toUpperCase(), path, bodyHash].join("\n");
  const signingKey = await crypto.subtle.importKey("raw", encoder.encode(env.CORE_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signatureBytes = new Uint8Array(await crypto.subtle.sign("HMAC", signingKey, encoder.encode(signingText)));
  const signature = Array.from(signatureBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  try {
    const requestFetch = env.FETCH || fetch;
    const response = await requestFetch(baseUrl + path, {
      method: method.toUpperCase(),
      headers: {
        "X-KageCatch-Timestamp": timestamp,
        "X-KageCatch-Nonce": nonce,
        "X-KageCatch-Signature": signature,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body } : {}),
    });
    let data;
    try { data = await response.json(); } catch { data = { error: "invalid_core_response" }; }
    return { status: response.status, data };
  } catch {
    return { status: 502, data: { error: "core_unavailable" } };
  }
}

// Export the central Bot API boundary so integration tests exercise the same safety gate used by webhook handlers.

export async function telegramApi(env, method, payload = {}) {
  if (!isValidTelegramMethod(method)) throw new Error("invalid_telegram_method");
  if (!env.TELEGRAM_BOT_TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const requestPayload = payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
  if (isTelegramMutatingMethod(method)) {
    if (requestPayload.chat_id !== undefined) {
      let chatId = requestPayload.chat_id;
      let intervalMs = 3100;
      if (Number.isSafeInteger(chatId)) {
        intervalMs = chatId < 0 ? 3100 : 1000;
      } else if (typeof chatId === "string" && chatId.trim()) {
        chatId = chatId.trim();
      } else {
        throw new Error("telegram_chat_id_invalid");
      }
      await assertTelegramChatCircuitClosed(env.KAGECATCH_DB, chatId);
      await waitForTelegramChatPermit(env.KAGECATCH_DB, chatId, intervalMs, intervalMs + 900);
    }
    await waitForTelegramSendPermit(env.KAGECATCH_DB, 100, 1500);
  }
  const requestFetch = env.FETCH || fetch;
  const response = await requestFetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestPayload),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    const error = new TelegramApiError(result, response.status);
    if (requestPayload.chat_id !== undefined && [400, 403].includes(error.errorCode)) {
      await recordTelegramChatApiFailure(env.KAGECATCH_DB, requestPayload.chat_id, error, Date.now());
    }
    if (error.kind === "rate_limited" || error.kind === "invalid_credentials") {
      await recordTelegramApiFailure(env.KAGECATCH_DB, error, Date.now());
    }
    throw error;
  }
  if (isTelegramMutatingMethod(method) && requestPayload.chat_id !== undefined) {
    await recordTelegramChatApiSuccess(env.KAGECATCH_DB, requestPayload.chat_id, Date.now());
  }
  return result.result;
}

export function buildRoleMenu(role = "MEMBER", selfUserMode = false) {
  if (role === "OWNER" && selfUserMode) return { inline_keyboard: [
    [{ text: "📊 وضعیت سامانه", callback_data: "owner:stats" }],
    [{ text: "⚙️ تنظیمات", callback_data: "owner:settings" }, { text: "🛡️ ایمنی", callback_data: "owner:safety" }],
    [{ text: "🛑 توقف اضطراری", callback_data: "owner:emergency" }],
  ] };
  if (role === "OWNER") return { inline_keyboard: [
    [{ text: "📊 نمای کلی سامانه", callback_data: "owner:stats" }, { text: "👁️ نظارت کاربران", callback_data: "owner:monitor" }],
    [{ text: "👥 مدیریت اعضا", callback_data: "owner:members" }, { text: "🎟️ دعوت‌نامه‌ها", callback_data: "owner:invites" }],
    [{ text: "⚙️ تنظیمات", callback_data: "owner:settings" }, { text: "🛡️ مرکز ایمنی", callback_data: "owner:safety" }],
    [{ text: "📣 پیام همگانی", callback_data: "owner:broadcast" }, { text: "🛑 توقف اضطراری", callback_data: "owner:emergency" }],
  ] };
  return { inline_keyboard: [
    [{ text: "🎯 موتور شکار", callback_data: "catch:open" }, { text: "👤 حساب و نشست", callback_data: "account:open" }],
    [{ text: "🤖 بات‌های مقصد", callback_data: "bots:open" }, { text: "📊 گزارش عملیات", callback_data: "stats:open" }],
    [{ text: "⚙️ تنظیمات", callback_data: "settings:open" }, { text: "❓ راهنما", callback_data: "help:open" }],
  ] };
}

export function buildMainMenu() { return buildRoleMenu("MEMBER"); }

export function buildStartMenu(role = "MEMBER", selfUserMode = false) {
  return buildRoleMenu(role, selfUserMode);
}

export function resolveRole(userId, ownerTelegramId, storedRole = "DENIED", status = "active", selfUserMode = false) {
  if (status === "blocked") return "BLOCKED";
  if (!Number.isSafeInteger(userId)) return "DENIED";
  if (/^\d+$/.test(String(ownerTelegramId || "")) && String(userId) === String(ownerTelegramId)) return "OWNER";
  if (selfUserMode) return "DENIED";
  return storedRole === "MEMBER" ? "MEMBER" : "DENIED";
}

export function buildSelfUserDashboardKeyboard(env = {}) {
  const link = (value) => {
    if (typeof value !== "string") return null;
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.href : null;
    } catch { return null; }
  };
  const messenger = link(env.SELF_USER_MESSENGER_URL);
  const channel = link(env.SELF_USER_CHANNEL_URL);
  const group = link(env.SELF_USER_GROUP_URL);
  const rows = [
    [{ text: "🎯 وضعیت Catch Engine", callback_data: "catch:engine" }, { text: "👤 حساب و نشست", callback_data: "account:open" }],
    [{ text: "📥 صف بازبینی", callback_data: "self:category:review" }, { text: "🩺 سلامت هسته", callback_data: "self:category:health" }],
    [{ text: "🔄 بروزرسانی وضعیت", callback_data: "self:refresh" }, { text: "🔌 بازیابی اتصال", callback_data: "self:recover" }],
  ];
  if (messenger) rows.push([{ text: "پیام‌رسان اختصاصی", url: messenger }]);
  const links = [{ text: "⌂ داشبورد اصلی", callback_data: "menu:main" }];
  if (channel) links.push({ text: "کانال", url: channel });
  if (group) links.push({ text: "گروه", url: group });
  rows.push(links);
  return { inline_keyboard: rows };
}

export function buildSelfUserCategoriesKeyboard() {
  const rows = [
    [{ text: "👤 حساب و نشست", callback_data: "self:category:account" }, { text: "🩺 سلامت هسته", callback_data: "self:category:health" }],
    [{ text: "🎯 موتور Catch", callback_data: "self:category:catch" }, { text: "🤖 مقصدها", callback_data: "self:category:targets" }],
    [{ text: "📥 صف بازبینی", callback_data: "self:category:review" }, { text: "🛡️ امنیت و حریم خصوصی", callback_data: "self:category:security" }],
    [{ text: "📊 گزارش عملیات", callback_data: "self:category:stats" }, { text: "⚙️ تنظیمات", callback_data: "self:category:settings" }],
    [{ text: "❓ راهنما", callback_data: "self:help" }, { text: "⌂ بازگشت به داشبورد", callback_data: "menu:main" }],
  ];
  return { inline_keyboard: rows };
}

export function buildSelfUserReplyKeyboard() {
  return { keyboard: [[{ text: "پنل" }]], resize_keyboard: true, is_persistent: true, input_field_placeholder: "یک دستور یا پیام بفرستید…" };
}

function buildSubmenuKeyboard(rows = [], parent = null) {
  const keyboard = rows.filter((row) => Array.isArray(row) && row.length > 0);
  if (parent && typeof parent.callback_data === "string" && typeof parent.text === "string") {
    keyboard.push([{ text: parent.text, callback_data: parent.callback_data }]);
  }
  keyboard.push([{ text: "⌂ داشبورد اصلی", callback_data: "menu:main" }]);
  return { inline_keyboard: keyboard };
}

const BACK_MENU = buildSubmenuKeyboard();

export function buildOwnerSubmenuKeyboard(keyboard = {}) {
  const rows = Array.isArray(keyboard?.inline_keyboard)
    ? keyboard.inline_keyboard
        .map((row) => Array.isArray(row)
          ? row.filter((button) => button?.callback_data !== "menu:main" && button?.callback_data !== "home:admin")
          : [])
        .filter((row) => row.length > 0)
    : [];
  rows.push([{ text: "⬅️ داشبورد مدیریت", callback_data: "home:admin" }]);
  return { inline_keyboard: rows };
}

export function formatOwnerSubmenuText(value) {
  const body = typeof value === "string" ? value.trim() : "";
  return [
    "🌸 KAGECATCH | مدیریت",
    "━━━━━━━━━━━━━━━━━━━━",
    body || "اطلاعاتی برای نمایش وجود ندارد.",
  ].join("\n");
}

export function formatSelfUserReviewItem(item, position = 1, total = 1) {
  const candidates = Array.isArray(item?.candidates) ? item.candidates : [];
  const anime = typeof item?.anime_name === "string" ? item.anime_name.slice(0, 300) : "نامشخص";
  const safeCandidates = candidates.filter((name) => typeof name === "string").slice(0, 30);
  return [
    "◈ KAGECATCH / صف بازبینی",
    "━━━━━━━━━━━━━━━━━━",
    "مورد " + position + " از " + total,
    "شناسه رویداد: " + String(item?.spawn_id ?? "—"),
    "عنوان انیمه: " + anime,
    "",
    "پیشنهادهای تشخیص:",
    ...safeCandidates.map((name, index) => (index + 1) + ". " + name.slice(0, 100)),
    "",
    "تأیید این مورد فقط تصمیم بازبینی را ثبت می‌کند؛ هیچ فرمان Catch ارسال نمی‌شود.",
  ].join("\n").slice(0, 3900);
}

export function buildSelfUserReviewKeyboard(item, position = 1, total = 1) {
  if (!Number.isSafeInteger(position) || !Number.isSafeInteger(total)
    || position < 1 || total < position) {
    throw new RangeError("invalid review page");
  }
  const reviewId = item?.review_id;
  const candidates = Array.isArray(item?.candidates) ? item.candidates : [];
  if (typeof reviewId !== "string" || !/^[a-f0-9]{32}$/.test(reviewId)
    || candidates.length < 1 || candidates.length > 30
    || candidates.some((name) => typeof name !== "string" || !name.trim() || name.length > 100)) {
    throw new TypeError("invalid review item");
  }
  const rows = [];
  for (let index = 0; index < candidates.length; index += 2) {
    rows.push(candidates.slice(index, index + 2).map((name, offset) => ({
      text: name.slice(0, 48),
      callback_data: "self:review:approve:" + reviewId + ":" + (index + offset),
      style: "primary",
    })));
  }
  rows.push([{ text: "رد این پیشنهاد", callback_data: "self:review:reject:" + reviewId, style: "danger" }]);
  const navigation = [];
  if (position > 1) navigation.push({ text: "مورد قبلی", callback_data: "self:review:page:" + (position - 1) });
  if (position < total) navigation.push({ text: "مورد بعدی", callback_data: "self:review:page:" + (position + 1) });
  if (navigation.length) rows.push(navigation);
  rows.push([
    { text: "بروزرسانی صف", callback_data: "self:category:review" },
    { text: "مرکز عملیات", callback_data: "menu:main" },
  ]);
  if (rows.flat().some((button) => new TextEncoder().encode(button.callback_data).byteLength > 64)) {
    throw new RangeError("review callback data exceeds Telegram's limit");
  }
  return { inline_keyboard: rows };
}

export async function listSelfUserPendingReviews(db, userId) {
  if (!db || typeof userId !== "string" || !/^[1-9][0-9]{0,15}$/.test(userId)) {
    throw new TypeError("valid review owner and database are required");
  }
  const now = new Date().toISOString();
  await db.prepare(
    "UPDATE manual_review_items SET status = 'expired' WHERE user_id = ? AND status = 'pending' AND expires_at <= ?"
  ).bind(userId, now).run();
  const result = await db.prepare(
    "SELECT review_id, user_id, spawn_id, anime_name, candidates_json, created_at, expires_at, status, selected_character FROM manual_review_items WHERE user_id = ? AND status = 'pending' ORDER BY created_at, review_id LIMIT 100"
  ).bind(userId).all();
  return (result?.results || []).map((row) => reviewRowToItem(row));
}

export async function resolveSelfUserReview(db, userId, reviewId, action, candidateIndex = null) {
  if (!db || typeof userId !== "string" || !/^[1-9][0-9]{0,15}$/.test(userId)
    || typeof reviewId !== "string" || !/^[a-f0-9]{32}$/.test(reviewId)
    || !["approve", "reject"].includes(action)) {
    throw new TypeError("invalid review resolution request");
  }
  const row = await db.prepare(
    "SELECT review_id, user_id, spawn_id, anime_name, candidates_json, created_at, expires_at, status, selected_character FROM manual_review_items WHERE review_id = ? AND user_id = ?"
  ).bind(reviewId, userId).first();
  if (!row) throw new Error("review_item_not_found");
  if (row.status !== "pending") throw new Error("review_item_already_resolved");
  const candidates = JSON.parse(row.candidates_json);
  if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 30
    || candidates.some((name) => typeof name !== "string" || !name.trim() || name.length > 100)) {
    throw new Error("invalid_stored_review_candidates");
  }
  const now = new Date().toISOString();
  if (!Number.isFinite(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= Date.parse(now)) {
    await db.prepare(
      "UPDATE manual_review_items SET status = 'expired' WHERE review_id = ? AND user_id = ? AND status = 'pending'"
    ).bind(reviewId, userId).run();
    return { status: "expired", selected_character: null };
  }
  let selected = null;
  if (action === "approve") {
    if (!Number.isSafeInteger(candidateIndex) || candidateIndex < 0 || candidateIndex >= candidates.length) {
      throw new RangeError("candidate_index_out_of_range");
    }
    selected = candidates[candidateIndex];
  }
  const nextStatus = action === "approve" ? "approved" : "rejected";
  const update = await db.prepare(
    "UPDATE manual_review_items SET status = ?, selected_character = ? WHERE review_id = ? AND user_id = ? AND status = 'pending' AND expires_at > ?"
  ).bind(nextStatus, selected, reviewId, userId, now).run();
  if (Number(update?.meta?.changes || 0) !== 1) throw new Error("review_item_already_resolved");
  return { status: nextStatus, selected_character: selected };
}

export function resolveCallback(data) {
  switch (data) {
    case "account:open":
      return {
        text: "👤 حساب و نشست\n━━━━━━━━━━━━━━━━━━\nاین بخش برای اتصال حساب تلگرام، مشاهده وضعیت نشست و کنترل امنیت ورود است.\n\nاتصال حساب فقط در گفت‌وگوی خصوصی انجام می‌شود.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "🔗 اتصال حساب تلگرام", callback_data: "account:connect" }],
          [{ text: "📋 وضعیت حساب و نشست", callback_data: "account:list" }, { text: "🛡️ امنیت حساب", callback_data: "security:open" }],
          [{ text: "⏏️ قطع اتصال فعلی", callback_data: "account:disconnect" }],
        ]),
      };
    case "account:connect":
      return {
        text: "🔗 اتصال حساب تلگرام\n━━━━━━━━━━━━━━━━━━\nشماره تلفن را با پیش‌شماره کشور بفرست. کد ورود از طریق صفحه‌کلید امن داخل همین گفت‌وگو وارد می‌شود.\n\nدرخواست ورود پنج دقیقه اعتبار دارد و می‌توانی آن را لغو کنی.",
        keyboard: buildSubmenuKeyboard([], { text: "⬅️ بازگشت به حساب و نشست", callback_data: "account:open" }),
      };
    case "account:list":
      return {
        text: "📋 وضعیت حساب و نشست\n━━━━━━━━━━━━━━━━━━\nوضعیت حساب از Python Core دریافت می‌شود. اگر Core در دسترس نباشد، وضعیت به‌صورت نامشخص نمایش داده خواهد شد.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "🔄 بررسی دوباره", callback_data: "account:list" }],
          [{ text: "🔗 اتصال حساب", callback_data: "account:connect" }, { text: "🛡️ امنیت", callback_data: "security:open" }],
        ], { text: "⬅️ بازگشت به حساب و نشست", callback_data: "account:open" }),
      };
    case "account:disconnect":
      return {
        text: "⏏️ قطع اتصال حساب\n━━━━━━━━━━━━━━━━━━\nبا تأیید، کلاینت فعال تلگرام قطع می‌شود؛ نشست رمزنگاری‌شده برای اتصال مجدد باقی می‌ماند. برای حذف دائمی نشست از مسیر لغو مجوز استفاده خواهد شد.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "تأیید قطع اتصال فعلی", callback_data: "account:disconnect:confirm" }],
          [{ text: "لغو", callback_data: "account:open" }],
        ]),
      };
    case "catch:open":
      return {
        text: "🎯 KAGECATCH / مرکز شکار\n━━━━━━━━━━━━━━━━━━\nحالت فعلی: بازبینی‌محور و Fail-Closed\nتشخیص تصویر: پیشنهاد مدل، نه هویت قطعی\nتأیید هویت: نیازمند کاتالوگ معتبر\nاجرای فرمان: قفل تا تأیید آداپتور و پاسخ مقصد\n\nبازبینی دستی مستقل از اجرای Catch است؛ تأیید یک پیشنهاد به‌تنهایی هیچ فرمانی ارسال نمی‌کند.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "🧠 وضعیت واقعی Catch Engine", callback_data: "catch:engine" }],
          [{ text: "🤖 مقصدها و آداپتورها", callback_data: "catch:targets" }, { text: "📚 فهرست بات‌ها", callback_data: "bots:open" }],
          [{ text: "📊 گزارش عملیات", callback_data: "stats:open" }],
        ]),
      };
    case "catch:engine":
      return {
        text: "🧠 وضعیت Catch Engine\n━━━━━━━━━━━━━━━━━━\nوضعیت زنده از Python Core خوانده می‌شود.\n\nتا زمان وجود هویت معتبر، پذیرش اتمیک، آداپتور مجاز و تأیید پاسخ مقصد، اجرای زنده غیرفعال می‌ماند.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "🔄 بروزرسانی وضعیت موتور", callback_data: "catch:engine" }],
          [{ text: "🤖 وضعیت مقصدها", callback_data: "catch:targets" }],
        ], { text: "⬅️ بازگشت به مرکز شکار", callback_data: "catch:open" }),
      };
    case "catch:targets":
      return {
        text: "🤖 مقصدها و آداپتورها\n━━━━━━━━━━━━━━━━━━\nSenpaiCatcherBot · ویدیو · Frozen؛ غیرفعال\nHentaCatcherBot · تصویر · آداپتور/تأیید پاسخ آماده نیست\nCharacter_Catcher_Bot · تصویر · آداپتور/تأیید پاسخ آماده نیست\n\nوجود نام یک بات در فهرست به معنی دسترسی، مجوز ارسال یا موفقیت عملیاتی نیست.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "🧠 وضعیت Catch Engine", callback_data: "catch:engine" }],
          [{ text: "📚 فهرست بات‌ها", callback_data: "bots:open" }],
        ], { text: "⬅️ بازگشت به مرکز شکار", callback_data: "catch:open" }),
      };
    case "bots:open":
      return {
        text: "🤖 فهرست بات‌های مقصد\n━━━━━━━━━━━━━━━━━━\n۱. HentaCatcherBot — تصویر — غیرفعال\n۲. Character_Catcher_Bot — تصویر — غیرفعال\n۳. SenpaiCatcherBot — ویدیو — Frozen\n\nهیچ مقصدی در حال حاضر فرمان Catch دریافت نمی‌کند. فعال‌سازی هر مقصد به تست مستقل و تأیید دستور/پاسخ آن نیاز دارد.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "🎯 مرکز شکار", callback_data: "catch:open" }],
          [{ text: "🧠 وضعیت موتور", callback_data: "catch:engine" }],
        ]),
      };
    case "settings:open":
      return {
        text: "⚙️ تنظیمات KageCatch\n━━━━━━━━━━━━━━━━━━\nتنظیمات عملیاتی این نصب هنوز از پنل قابل تغییر نیستند. وضعیت حساب، امنیت، Catch و مقصدها در صفحات جداگانه نمایش داده می‌شوند؛ گزینهٔ غیرفعال به‌عنوان تنظیم فعال نمایش داده نمی‌شود.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "👤 حساب و نشست", callback_data: "account:open" }, { text: "🛡️ امنیت", callback_data: "security:open" }],
          [{ text: "🎯 Catch Engine", callback_data: "catch:engine" }, { text: "🤖 مقصدها", callback_data: "catch:targets" }],
          [{ text: "❓ راهنما", callback_data: "help:open" }],
        ]),
      };
    case "stats:open":
      return {
        text: "📊 گزارش عملیات\n━━━━━━━━━━━━━━━━━━\nهنوز Catch تأییدشده‌ای ثبت نشده است. تعداد پیشنهادهای بازبینی، فرمان‌های ارسال‌شده و نتیجهٔ تأییدشده باید جدا از هم گزارش شوند؛ در حال حاضر هیچ نتیجهٔ شکار زنده‌ای ادعا نمی‌شود.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "🧠 وضعیت موتور", callback_data: "catch:engine" }],
          [{ text: "🤖 مقصدها", callback_data: "catch:targets" }],
        ]),
      };
    case "security:open":
      return {
        text: "🛡️ امنیت حساب و نشست\n━━━━━━━━━━━━━━━━━━\nکد ورود و رمز دومرحله‌ای در گفت‌وگوی خصوصی بات دریافت می‌شوند و از Core عبور می‌کنند. وضعیت ورود موقت با AES-GCM رمزنگاری می‌شود و مقادیر حساس در لاگ ذخیره نمی‌شوند.\n\nحذف پیام فقط بهترین تلاش است؛ گفت‌وگوی بات تلگرام رمزنگاری سرتاسری نیست و حذف از زیرساخت تلگرام تضمین نمی‌شود.",
        keyboard: buildSubmenuKeyboard([
          [{ text: "👤 مدیریت حساب و نشست", callback_data: "account:open" }],
          [{ text: "📋 وضعیت نشست", callback_data: "account:list" }],
        ]),
      };
    case "help:open":
      return {
        text: "❓ راهنمای KageCatch\n━━━━━━━━━━━━━━━━━━\n🎯 موتور شکار: وضعیت Engine و قفل‌های اجرا\n🤖 مقصدها: آداپتورها و وضعیت هر بات\n👤 حساب و نشست: اتصال و وضعیت Telegram\n🛡️ امنیت: محدودیت‌ها و حفاظت ورود\n📊 گزارش عملیات: تفکیک پیشنهاد، ارسال و نتیجهٔ تأییدشده\n\nمیانبرها: /start داشبورد · /panel پنل · /status سلامت · /help راهنما",
        keyboard: buildSubmenuKeyboard([
          [{ text: "🎯 مرکز شکار", callback_data: "catch:open" }, { text: "👤 حساب و نشست", callback_data: "account:open" }],
          [{ text: "🤖 مقصدها", callback_data: "catch:targets" }, { text: "📊 گزارش عملیات", callback_data: "stats:open" }],
        ]),
      };
    case "menu:main":
      return { text: "🌸 KAGECATCH | داشبورد\n━━━━━━━━━━━━━━━━━━━━\nبرای ادامه یک بخش را انتخاب کن:", keyboard: buildStartMenu() };
    default:
      return { text: "این گزینه معتبر نیست. به داشبورد اصلی برگرد.", keyboard: BACK_MENU, alert: true };
  }
}


export function buildCatchEngineStatusPage(snapshot, targetsOnly = false) {
  const safe = snapshot && typeof snapshot === "object" ? snapshot : {};
  const targets = Array.isArray(safe.targets) ? safe.targets.slice(0, 10) : [];
  if (targetsOnly) {
    const lines = targets.map((target) => {
      const name = String(target?.username || target?.source || "مقصد").slice(0, 64);
      const media = target?.media_kind === "video" ? "ویدیو" : target?.media_kind === "image" ? "تصویر" : "رسانه نامشخص";
      const status = target?.enabled ? "فعال" : "غیرفعال";
      const listener = target?.listener_configured ? "شنونده متصل" : "شنونده متصل نیست";
      return "• " + name + " · " + media + " · " + status + " · " + listener;
    });
    return {
      text: [
        "🤖 وضعیت زنده مقصدها",
        "━━━━━━━━━━━━━━━━━━",
        ...(lines.length ? lines : ["فهرست مقصدها از Core دریافت نشد."]),
        "━━━━━━━━━━━━━━━━━━",
        "هیچ مقصدی به‌دلیل وجود نام در فهرست، مجاز به دریافت فرمان محسوب نمی‌شود.",
      ].join("\n"),
      keyboard: buildSubmenuKeyboard([
        [{ text: "🧠 وضعیت Catch Engine", callback_data: "catch:engine" }],
      ], { text: "⬅️ بازگشت به مرکز شکار", callback_data: "catch:open" }),
    };
  }
  const modeLabels = {
    dispatch: "ارسال زنده (نیازمند بررسی نهایی)",
    review_only: "بازبینی دستی",
    detection_only: "تشخیص بدون صف بازبینی",
    unavailable: "در دسترس نیست",
  };
  const checks = [
    ["Engine", safe.engine_enabled === true ? "فعال" : "خاموش"],
    ["Pipeline", safe.pipeline_configured === true ? "پیکربندی شده" : "پیکربندی نشده"],
    ["Detector", safe.detector_configured === true ? "متصل" : "متصل نیست"],
    ["صف بازبینی", safe.review_ready === true ? "آماده" : "آماده نیست"],
    ["کاتالوگ هویت", Number.isSafeInteger(safe.character_catalog_size) && safe.character_catalog_size > 0 ? safe.character_catalog_size + " رکورد معتبر" : "خالی"],
    ["پذیرش اتمیک", safe.admission_configured === true ? "متصل" : "متصل نیست"],
    ["تأیید پاسخ مقصد", safe.response_verifier_configured === true ? "پیکربندی شده" : "پیکربندی نشده"],
    ["Worker تشخیص", safe.recognition_worker_running === true ? "در حال اجرا" : "متوقف/پیکربندی نشده"],
    ["ارسال زنده", safe.dispatch_ready === true ? "آماده" : "قفل ایمنی فعال"],
  ];
  return {
    text: [
      "🧠 KAGECATCH | وضعیت Catch Engine",
      "━━━━━━━━━━━━━━━━━━",
      "حالت اجرا: " + (modeLabels[safe.mode] || "نامشخص"),
      ...checks.map(([label, value]) => label + ": " + value),
      "مقصدهای فعال: " + (Array.isArray(safe.enabled_targets) && safe.enabled_targets.length ? safe.enabled_targets.join(", ") : "هیچ‌کدام"),
      "━━━━━━━━━━━━━━━━━━",
      safe.dispatch_ready === true
        ? "وضعیت اجرای زنده آماده گزارش شده است؛ پیش از استفاده، آزمون کنترل‌شدهٔ مقصد لازم است."
        : "ارسال واقعی قفل است. هیچ فرمانی ارسال نمی‌شود و رویدادهای قابل تشخیص به بازبینی دستی می‌روند.",
    ].join("\n"),
    keyboard: buildSubmenuKeyboard([
      [{ text: "🔄 بروزرسانی وضعیت موتور", callback_data: "catch:engine" }],
      [{ text: "🤖 مشاهده مقصدها", callback_data: "catch:targets" }],
    ], { text: "⬅️ بازگشت به مرکز شکار", callback_data: "catch:open" }),
  };
}

export function commandReply(text) {
  const command = (text || "").trim().split(/\s+/, 1)[0].split("@", 1)[0].toLowerCase();
  if (command === "/start") {
    return {
      text: "◈ ━━━ KAGECATCH ━━━\nپنل کنترل / CONTROL CENTER\n\nبخش موردنظر را انتخاب کن:",
      reply_markup: buildStartMenu(),
    };
  }
  if (command === "/panel") {
    return {
      text: "◈ ━━━ KAGECATCH ━━━\nپنل کنترل / CONTROL CENTER\n\nبخش موردنظر را انتخاب کن:",
      reply_markup: buildMainMenu(),
    };
  }
  if (command === "/status") {
    return {
      text: "📊 وضعیت KageCatch\n\nControl Worker: فعال\nPython Core: متصل نیست\nاتصال حساب: هنوز فعال نشده\nاجرای Catch: غیرفعال",
    };
  }
  if (command === "/help") {
    return {
      text: "📖 راهنمای KageCatch\n\n🎯 کنترل Catch — وضعیت اجرای خودکار\n🤖 بات‌های مقصد — فهرست مقصدها و فرمان‌ها\n👤 حساب متصل — اتصال و امنیت حساب\n📊 آمار من — آمار تأییدشده\n⚙️ تنظیمات — تنظیمات حساب و Catch\n\n/status — وضعیت سرویس\n/help — راهنما\n/admin — مدیریت مالک.",
      reply_markup: buildMainMenu(),
    };
  }
  if (command === "/admin") {
    return { text: "🔐 بخش مدیریت تا زمان تعریف و تأیید شناسه مالک غیرفعال است." };
  }
  return null;
}

async function manualWebhookSetup(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!env.CORE_API_SECRET || String(env.CORE_API_SECRET).length < 32) {
    return json({ error: "admin_auth_not_configured" }, 503);
  }
  const authorization = request.headers.get("authorization") || "";
  const match = authorization.match(/^Bearer (.+)$/i);
  if (!match || !(await verifySecret(match[1], env.CORE_API_SECRET))) {
    return json({ error: "unauthorized" }, 401);
  }
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    return json({ error: "telegram_secrets_not_configured" }, 503);
  }
  const expectedUrl = new URL(WEBHOOK_PATH, request.url).toString();
  try {
    const current = await telegramApi(env, "getWebhookInfo");
    if (current.url === expectedUrl) return json({ status: "already_configured", verified: true });
    await telegramApi(env, "setWebhook", {
      url: expectedUrl,
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
    });
    const verified = await telegramApi(env, "getWebhookInfo");
    if (verified.url !== expectedUrl) return json({ error: "webhook_verification_failed" }, 502);
    return json({ status: "configured", verified: true });
  } catch {
    return json({ error: "telegram_webhook_setup_failed" }, 502);
  }
}

async function health(env) {
  const configured = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_WEBHOOK_SECRET);
  if (!configured) {
    return json({ service: "KageCatch Control", status: "degraded", webhook_auth: Boolean(env.TELEGRAM_WEBHOOK_SECRET), version: VERSION }, 503);
  }
  try {
    const corePromise = env.CORE_API_URL && env.CORE_API_SECRET
      ? coreRequest(env, "GET", "/readyz")
      : Promise.resolve({ status: 503, data: { status: "not_connected" } });
    const d1Promise = (async () => {
      try {
        if (!env.KAGECATCH_DB) return null;
        const tableResult = await env.KAGECATCH_DB.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        ).all();
        const tableNames = Array.isArray(tableResult?.results)
          ? tableResult.results.map((row) => String(row.name))
          : [];
        let migrationNames = null;
        if (tableNames.includes("d1_migrations")) {
          const migration = await env.KAGECATCH_DB.prepare(
            "SELECT name FROM d1_migrations ORDER BY id"
          ).all();
          migrationNames = Array.isArray(migration?.results)
            ? migration.results.map((row) => String(row.name))
            : [];
        }
        return { tableNames, migrationNames };
      } catch {
        return null;
      }
    })();
    const [webhook, bot, core, d1] = await Promise.all([
      telegramApi(env, "getWebhookInfo"),
      telegramApi(env, "getMe"),
      corePromise,
      d1Promise,
    ]);
    const requiredD1Tables = ["telegram_bot_safety", "telegram_bot_chat_pacing", "telegram_bot_chat_circuit_breaker", "internal_request_nonces"];
    const d1RequiredTables = d1 ? requiredD1Tables.filter((name) => d1.tableNames.includes(name)).length : null;
    const expectedUrl = new URL(WEBHOOK_PATH, "https://kagecatch-control.ahora-project.workers.dev").toString();
    return json({
      service: "KageCatch Control",
      status: webhook.url === expectedUrl ? "webhook_ready" : "degraded",
      telegram_webhook: webhook.url === expectedUrl ? "configured" : "misconfigured",
      webhook_auth: "enabled",
      bot: { id: bot.id, username: bot.username, first_name: bot.first_name },
      pending_updates: webhook.pending_update_count ?? 0,
      last_telegram_error: webhook.last_error_message ?? null,
      last_telegram_error_at: Number.isSafeInteger(webhook.last_error_date)
        ? new Date(webhook.last_error_date * 1000).toISOString()
        : null,
      d1_storage: d1RequiredTables === requiredD1Tables.length ? "ready" : d1RequiredTables === null ? "unavailable" : "schema_incomplete",
      d1_required_tables: d1RequiredTables,
      d1_tables: d1?.tableNames ?? [],
      d1_migration_count: d1?.migrationNames?.length ?? null,
      d1_latest_migration: d1?.migrationNames?.at(-1) ?? null,
      d1_migration_names: d1?.migrationNames ?? null,
      python_core: core.status === 200 && core.data?.status === "ready" ? "connected" : core.status === 503 && core.data?.status === "degraded" ? "degraded" : "unreachable",
      version: VERSION,
    });
  } catch {
    return json({ service: "KageCatch Control", status: "degraded", webhook_auth: "enabled", version: VERSION }, 503);
  }
}

export class ConnectionLinkStore {
  constructor(state) { this.state = state; }
  async fetch(request) {
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'POST' } });
    const url = new URL(request.url);
    let body;
    try { if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json')) throw new Error('content type'); body = await request.json(); }
    catch { return json({ error: 'invalid_request' }, 400); }
    if (url.pathname === '/auth-state') {
      const { telegramUserId, action, state: authState } = body || {};
      if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0 || !['get', 'set', 'delete'].includes(action)) return json({ error: 'invalid_request' }, 400);
      const key = 'telegram-auth-state:' + telegramUserId;
      if (action === 'delete') { await this.state.storage.delete(key); return json({ status: 'deleted' }); }
      if (action === 'set') {
        if (!authState || !Array.isArray(authState.iv) || authState.iv.length !== 12 || !Array.isArray(authState.ciphertext) || authState.ciphertext.length < 16 || authState.ciphertext.length > 2048 || !Number.isSafeInteger(authState.expiresAt) || authState.expiresAt <= Date.now() || authState.expiresAt > Date.now() + 300000) return json({ error: 'invalid_auth_state' }, 400);
        await this.state.storage.put(key, authState);
        return json({ status: 'saved' });
      }
      const stored = await this.state.storage.get(key);
      if (!stored || stored.expiresAt <= Date.now()) {
        if (stored) await this.state.storage.delete(key);
        return json({ state: null });
      }
      return json({ state: stored });
    }
    if (url.pathname === '/claim-nonce') {
      const { nonce, expiresAt } = body || {};
      if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 180000) return json({ error: 'invalid_request' }, 400);
      const claimed = await this.state.storage.transaction(async (txn) => {
        const prefix = 'internal-nonce:';
        const cursorKey = 'internal-nonce-cleanup-cursor';
        const cursor = await txn.get(cursorKey);
        const entries = await txn.list({ prefix, limit: 50, ...(typeof cursor === 'string' ? { startAfter: cursor } : {}) });
        let lastKey = null;
        for (const [storedKey, storedExpiry] of entries) {
          lastKey = storedKey;
          if (storedExpiry <= Date.now()) await txn.delete(storedKey);
        }
        if (entries.size === 50 && lastKey) await txn.put(cursorKey, lastKey);
        else await txn.delete(cursorKey);
        const key = prefix + nonce;
        const existing = await txn.get(key);
        if (existing && existing > Date.now()) return false;
        await txn.put(key, expiresAt);
        return true;
      });
      return claimed ? json({ claimed: true }) : json({ error: 'request_replayed' }, 409);
    }
    if (url.pathname === '/invite/create') {
      const { maxUses, ttlSeconds } = body || {};
      if (![1, 2, 5, 10, 25, 100].includes(maxUses) || ![3600, 86400, 604800].includes(ttlSeconds)) return json({ error: 'invalid_invite_options' }, 400);
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
      const token = btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
      const tokenHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const idBytes = crypto.getRandomValues(new Uint8Array(9));
      const id = Array.from(idBytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
      const record = { id, tokenHash, maxUses, uses: 0, createdAt: Date.now(), expiresAt: Date.now() + ttlSeconds * 1000, revokedAt: null };
      await this.state.storage.put('invite:' + id, record);
      await this.state.storage.put('invite-token:' + tokenHash, id);
      return json({ token, id, maxUses, expiresIn: ttlSeconds }, 201);
    }
    if (url.pathname === '/invite/list') {
      const entries = await this.state.storage.list({ prefix: 'invite:' });
      const invites = Array.from(entries.values()).map(({ id, maxUses, uses, createdAt, expiresAt, revokedAt }) => ({ id, maxUses, uses, createdAt, expiresAt, revokedAt }));
      invites.sort((a, b) => b.createdAt - a.createdAt);
      return json({ invites: invites.slice(0, 30) });
    }
    if (url.pathname === '/invite/revoke') {
      const id = body?.id;
      if (typeof id !== 'string' || !/^[a-f0-9]{18}$/.test(id)) return json({ error: 'invalid_invite_id' }, 400);
      const key = 'invite:' + id;
      const record = await this.state.storage.get(key);
      if (!record) return json({ error: 'not_found' }, 404);
      if (!record.revokedAt) {
        record.revokedAt = Date.now();
        await this.state.storage.put(key, record);
        await this.state.storage.delete('invite-token:' + record.tokenHash);
      }
      return json({ status: 'revoked' });
    }
    if (url.pathname === '/invite/consume') {
      const { token, telegramUserId } = body || {};
      if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{40,}$/.test(token) || !Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) return json({ error: 'invalid_invite' }, 400);
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
      const tokenHash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
      const result = await this.state.storage.transaction(async (txn) => {
        const userKey = 'user:' + telegramUserId;
        const existingUser = await txn.get(userKey);
        if (existingUser) return existingUser.status === 'blocked' ? { error: 'blocked' } : { user: existingUser, existing: true };
        const id = await txn.get('invite-token:' + tokenHash);
        if (!id) return { error: 'invalid_or_expired_invite' };
        const inviteKey = 'invite:' + id;
        const invite = await txn.get(inviteKey);
        if (!invite || invite.revokedAt || invite.expiresAt <= Date.now() || invite.uses >= invite.maxUses) return { error: 'invalid_or_expired_invite' };
        const user = { telegramUserId, role: 'MEMBER', status: 'active', createdAt: Date.now(), updatedAt: Date.now(), invitedBy: 'OWNER' };
        invite.uses += 1;
        invite.updatedAt = Date.now();
        await txn.put(inviteKey, invite);
        if (invite.uses >= invite.maxUses) await txn.delete('invite-token:' + tokenHash);
        await txn.put(userKey, user);
        return { user, existing: false };
      });
      if (result.error === 'blocked') return json({ error: 'blocked' }, 403);
      if (result.error) return json({ error: result.error }, 410);
      return json({ user: result.user, existing: result.existing }, 200);
    }
    if (url.pathname === '/register') {
      const { telegramUserId, ownerTelegramId } = body || {};
      if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0) return json({ error: 'invalid_request' }, 400);
      const key = 'user:' + telegramUserId;
      const existing = await this.state.storage.get(key);
      const isOwner = /^\d+$/.test(String(ownerTelegramId || '')) && String(telegramUserId) === String(ownerTelegramId);
      const record = existing?.status === 'blocked' && !isOwner
        ? existing
        : { telegramUserId, role: isOwner ? 'OWNER' : 'MEMBER', status: 'active', createdAt: existing?.createdAt || Date.now(), updatedAt: Date.now() };
      await this.state.storage.put(key, record);
      return json(record);
    }
    if (url.pathname === '/user') {
      const id = body?.telegramUserId;
      if (!Number.isSafeInteger(id) || id <= 0) return json({ error: 'invalid_request' }, 400);
      return json({ user: await this.state.storage.get('user:' + id) || null });
    }
    if (url.pathname === '/activity/record') {
      const { telegramUserId, action, firstName, username } = body || {};
      if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0 || typeof action !== 'string' || !/^(start|panel|message|command|catch:open|bots:open|account:connect|account:list|stats:open|settings:open|security:open|account:disconnect|account:disconnect:confirm|help:open|owner:[a-z0-9:_-]+|home:[a-z]+)$/.test(action)) return json({ error: 'invalid_activity' }, 400);
      const key = 'user:' + telegramUserId;
      const existing = await this.state.storage.get(key);
      if (!existing) return json({ error: 'user_not_found' }, 404);
      const now = Date.now();
      const event = { at: now, action };
      const events = Array.isArray(existing.recentActivity) ? existing.recentActivity : [];
      existing.lastSeenAt = now;
      existing.lastAction = action;
      existing.recentActivity = [event, ...events].slice(0, 10);
      if (typeof firstName === 'string') existing.firstName = firstName.slice(0, 64);
      if (typeof username === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(username)) existing.username = username;
      await this.state.storage.put(key, existing);
      return json({ recorded: true, lastSeenAt: now });
    }
    if (url.pathname === '/activity/list') {
      const id = body?.telegramUserId;
      if (!Number.isSafeInteger(id) || id <= 0) return json({ error: 'invalid_request' }, 400);
      const user = await this.state.storage.get('user:' + id);
      return json({ events: Array.isArray(user?.recentActivity) ? user.recentActivity : [] });
    }
    if (url.pathname === '/users') {
      const entries = await this.state.storage.list({ prefix: 'user:' });
      return json({ users: Array.from(entries.values()) });
    }
    if (url.pathname === '/manage-user') {
      const { telegramUserId, action } = body || {};
      if (!Number.isSafeInteger(telegramUserId) || telegramUserId <= 0 || !['block','unblock'].includes(action)) return json({ error: 'invalid_request' }, 400);
      const key = 'user:' + telegramUserId;
      const record = await this.state.storage.get(key);
      if (!record) return json({ error: 'not_found' }, 404);
      if (record.role === 'OWNER') return json({ error: 'owner_protected' }, 403);
      record.status = action === 'block' ? 'blocked' : 'active';
      record.updatedAt = Date.now();
      await this.state.storage.put(key, record);
      return json(record);
    }
    if (url.pathname === '/broadcast') {
      const { ownerTelegramId, action, text } = body || {};
      if (!Number.isSafeInteger(ownerTelegramId) || ownerTelegramId <= 0 || !['begin','get','save','claim','clear'].includes(action)) return json({ error: 'invalid_request' }, 400);
      const key = 'broadcast:' + ownerTelegramId;
      if (action === 'begin') {
        await this.state.storage.put(key, { status: 'awaiting_text', text: null, updatedAt: Date.now() });
        return json({ status: 'awaiting_text' });
      }
      if (action === 'get') return json({ draft: await this.state.storage.get(key) || null });
      if (action === 'clear') {
        await this.state.storage.delete(key);
        return json({ status: 'cleared' });
      }
      if (action === 'save') {
        if (typeof text !== 'string' || !text.trim() || text.length > 4096) return json({ error: 'invalid_broadcast_text' }, 400);
        const current = await this.state.storage.get(key);
        if (!current || current.status !== 'awaiting_text') return json({ error: 'no_broadcast_draft' }, 409);
        const draft = { status: 'awaiting_confirmation', text, updatedAt: Date.now() };
        await this.state.storage.put(key, draft);
        return json(draft);
      }
      if (action === 'claim') {
        const draft = await this.state.storage.transaction(async (txn) => {
          const current = await txn.get(key);
          if (!current || current.status !== 'awaiting_confirmation') return null;
          await txn.put(key, { ...current, status: 'sending', updatedAt: Date.now() });
          return current;
        });
        return draft ? json({ draft }) : json({ error: 'no_confirmable_broadcast' }, 409);
      }
    }
    return json({ error: 'not_found' }, 404);
  }
}

async function registryRequest(env, path, payload) {
  if (!env.CONNECT_LINKS) throw new Error('User registry unavailable');
  const stub = env.CONNECT_LINKS.get(env.CONNECT_LINKS.idFromName('connection-links-v1'));
  const response = await stub.fetch('https://connect-links.internal' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  if (!response.ok) { const error = new Error('User registry unavailable'); error.status = response.status; throw error; }
  return response.json();
}

// OTP and 2FA flow state is encrypted at rest with AES-GCM and authenticated to its Telegram user ID.
async function authStateRequest(env, telegramUserId, action, state = null) {
  if (!env.CONNECT_LINKS) throw new Error("Temporary auth state store unavailable");
  const stub = env.CONNECT_LINKS.get(env.CONNECT_LINKS.idFromName("connection-links-v1"));
  let encrypted = null;
  if (action === "set") {
    if (!env.CORE_API_SECRET || !state || !Number.isSafeInteger(state.expiresAt)) throw new Error("Auth state encryption is not configured");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.CORE_API_SECRET));
    const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(String(telegramUserId)) }, key, new TextEncoder().encode(JSON.stringify(state)));
    encrypted = { iv: Array.from(iv), ciphertext: Array.from(new Uint8Array(ciphertext)), expiresAt: state.expiresAt };
  }
  const response = await stub.fetch("https://connect-links.internal/auth-state", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ telegramUserId, action, state: encrypted }),
  });
  if (!response.ok) throw new Error("Temporary auth state operation failed");
  const result = await response.json();
  if (action !== "get" || !result.state) return result;
  if (!env.CORE_API_SECRET) throw new Error("Auth state encryption is not configured");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.CORE_API_SECRET));
  const key = await crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(result.state.iv), additionalData: new TextEncoder().encode(String(telegramUserId)) }, key, new Uint8Array(result.state.ciphertext));
  return { state: JSON.parse(new TextDecoder().decode(plaintext)) };
}

async function beginTelegramLogin(env, telegramUserId, phone) {
  if (!validatePhoneNumber(phone)) throw new Error("invalid_phone");
  const path = "/v1/accounts/" + telegramUserId;
  const result = await coreRequest(env, "POST", path + "/connect", { phone: phone.trim() });
  if (isPendingAuthorizationConflict(result.status, result.data)) {
    const pending = await coreRequest(env, "GET", path + "/connect/status");
    if (pending.status === 200 && pending.data?.status === "pending") return "code_sent";
  }
  if (result.status < 200 || result.status >= 300) throw new Error(result.data?.error || result.data?.detail || "telegram_code_request_failed");
  if (result.data?.status === "already_authorized") {
    const reconnect = await coreRequest(env, "POST", path + "/reconnect");
    if (reconnect.status >= 200 && reconnect.status < 300) return "connected";
    return "reauthorization_required";
  }
  return result.data?.status || "code_sent";
}

async function getTelegramUser(env, userId) {
  const result = await registryRequest(env, '/user', { telegramUserId: userId });
  return result.user;
}


function activityLabel(action) {
  const labels = {
    start: "شروع بات", panel: "باز کردن پنل", message: "ارسال پیام (بدون ذخیره متن)", command: "اجرای دستور",
    "catch:open": "ورود به کنترل Catch", "bots:open": "مشاهده بات‌های مقصد", "account:connect": "اتصال حساب تلگرام",
    "account:list": "مشاهده حساب متصل", "account:disconnect:confirm": "قطع اتصال کلاینت تلگرام", "stats:open": "مشاهده آمار", "settings:open": "باز کردن تنظیمات",
    "security:open": "مشاهده امنیت حساب", "account:disconnect": "قطع اتصال حساب", "help:open": "مشاهده راهنما",
    "home:admin": "بازگشت به منوی Owner", "owner:monitor": "باز کردن نظارت کاربران",
    "owner:invites": "مدیریت دعوت‌ها", "owner:members": "مدیریت اعضا", "owner:stats": "مشاهده نمای کلی",
  };
  if (labels[action]) return labels[action];
  if (action.startsWith("owner:invite:create:")) return "ساخت لینک دعوت";
  if (action.startsWith("owner:invite:revoke:")) return "لغو لینک دعوت";
  if (action.startsWith("owner:monitor:user:")) return "مشاهده جزئیات عضو";
  if (action.startsWith("owner:block:")) return "مسدودسازی عضو";
  if (action.startsWith("owner:unblock:")) return "رفع مسدودی عضو";
  return action.startsWith("owner:") ? "فعالیت مدیریتی" : action;
}

async function handleOwnerCallback(callback, env) {
  const data = callback.data || '';
  if (env.SELF_USER_MODE === "true") {
    const multiUserOnly = data === "owner:monitor"
      || data.startsWith("owner:monitor:user:")
      || data === "owner:members"
      || data === "owner:invites"
      || data.startsWith("owner:invite:")
      || data === "owner:broadcast"
      || data.startsWith("owner:broadcast:")
      || data.startsWith("owner:block:")
      || data.startsWith("owner:unblock:");
    if (multiUserOnly) {
      return {
        text: "این قابلیت در نسخهٔ Self-User غیرفعال است؛ این نصب فقط برای یک حساب مالک پیکربندی شده.",
        keyboard: BACK_MENU,
      };
    }
  }
  if (data === "owner:safety") {
    try {
      const snapshot = await getTelegramSafetySnapshot(env.KAGECATCH_DB);
      const global = snapshot.global;
      const globalLine = global.paused
        ? global.operator_action_required
          ? "🔴 توقف سراسری فعال است؛ علت: اعتبارنامه نامعتبر (HTTP 401). اقدام Owner لازم است."
          : "🟡 توقف موقت فعال است؛ علت: محدودیت تلگرام (HTTP 429)، زمان باقی‌مانده: " + (global.retry_after_seconds ?? 0) + " ثانیه."
        : global.cooldown_remaining_ms > 0
          ? "🟡 مکث سراسری: " + Math.ceil(global.cooldown_remaining_ms / 1000) + " ثانیه."
          : "🟢 توقف سراسری فعال نیست.";
      const openChats = snapshot.chats.filter((chat) => chat.is_open);
      const chatLines = snapshot.chats
        .filter((chat) => chat.is_open || chat.cooldown_remaining_ms > 0)
        .slice(0, 8)
        .map((chat) => "• " + chat.chat_id + " — " + (chat.is_open
          ? "مدار باز · HTTP " + (chat.last_error_code ?? "نامشخص")
          : "مکث " + Math.ceil(chat.cooldown_remaining_ms / 1000) + " ثانیه"));
      const rows = [];
      const until = String(global.paused_until_ms ?? "");
      const reason = global.pause_reason || global.stored_pause_reason;
      if (global.paused && /^\d{1,20}$/.test(until) && ["telegram_429", "invalid_credentials"].includes(reason)) {
        rows.push([{ text: "♻️ بازیابی توقف سراسری", callback_data: "owner:safety:prepare:g:" + until + ":" + reason }]);
      }
      for (const chat of openChats.slice(0, 5)) {
        const chatId = String(chat.chat_id);
        const updatedAt = chat.circuit_updated_at_ms;
        if (/^-?\d{1,20}$/.test(chatId) && Number.isSafeInteger(updatedAt) && updatedAt >= 0) {
          rows.push([{ text: "♻️ بازیابی مدار " + chatId.slice(-8), callback_data: "owner:safety:prepare:c:" + chatId + ":" + updatedAt }]);
        }
      }
      rows.push([{ text: "🔄 بروزرسانی", callback_data: "owner:safety" }, { text: "⬅️ منوی Owner", callback_data: "home:admin" }]);
      return {
        text: "🛡️ وضعیت ایمنی بات\n\n" + globalLine + "\n\n" +
          (chatLines.join("\n") || "🟢 مدار باز یا مکث گفت‌وگویی ثبت نشده است.") +
          (snapshot.chats_truncated ? "\n\n⚠️ فهرست گفت‌وگوها محدود شده است." : ""),
        keyboard: { inline_keyboard: rows },
      };
    } catch {
      return { text: "⚠️ وضعیت ایمنی در دسترس نیست؛ ذخیره پایدار یا پیکربندی دیتابیس را بررسی کن.", keyboard: BACK_MENU };
    }
  }
  const globalSafetyAction = data.match(/^owner:safety:(prepare|confirm):g:(\d{1,20}):(telegram_429|invalid_credentials)$/);
  if (globalSafetyAction) {
    const [, stage, expectedUntil, expectedReason] = globalSafetyAction;
    if (stage === "prepare") {
      return {
        text: "⚠️ تأیید بازیابی توقف سراسری\n\nبا تأیید، مکث سراسری بات پاک می‌شود. اگر خطای اعتبارنامه 401 باشد، پیش از ادامه باید علت آن را خارج از بات اصلاح کرده باشی.",
        keyboard: { inline_keyboard: [
          [{ text: "✅ تأیید و بازیابی", callback_data: "owner:safety:confirm:g:" + expectedUntil + ":" + expectedReason }],
          [{ text: "لغو", callback_data: "owner:safety" }],
        ] },
      };
    }
    const recovered = await recoverTelegramGlobalPause(env.KAGECATCH_DB, expectedUntil, expectedReason);
    return recovered.recovered
      ? { text: "✅ توقف سراسری رفع شد. وضعیت ارسال بات را دوباره بررسی کن.", keyboard: { inline_keyboard: [[{ text: "🛡️ وضعیت ایمنی", callback_data: "owner:safety" }], ...BACK_MENU.inline_keyboard] } }
      : { text: "⚠️ وضعیت از زمان نمایش تغییر کرده یا توقف قبلاً رفع شده است؛ هیچ تغییری اعمال نشد.", keyboard: { inline_keyboard: [[{ text: "🔄 بررسی دوباره", callback_data: "owner:safety" }], ...BACK_MENU.inline_keyboard] } };
  }
  const chatSafetyAction = data.match(/^owner:safety:(prepare|confirm):c:(-?\d{1,20}):(\d{1,16})$/);
  if (chatSafetyAction) {
    const [, stage, chatId, updatedAtRaw] = chatSafetyAction;
    const expectedUpdatedAt = Number(updatedAtRaw);
    if (!Number.isSafeInteger(expectedUpdatedAt)) return { text: "شناسه یا زمان مدار معتبر نیست.", keyboard: BACK_MENU, alert: true };
    if (stage === "prepare") {
      return {
        text: "⚠️ تأیید بازیابی مدار گفت‌وگو " + chatId + "\n\nفقط مدار همین گفت‌وگو بازنشانی می‌شود؛ توقف سراسری و مدارهای دیگر دست‌نخورده می‌مانند.",
        keyboard: { inline_keyboard: [
          [{ text: "✅ تأیید و بازیابی", callback_data: "owner:safety:confirm:c:" + chatId + ":" + updatedAtRaw }],
          [{ text: "لغو", callback_data: "owner:safety" }],
        ] },
      };
    }
    const recovered = await recoverTelegramChatCircuit(env.KAGECATCH_DB, chatId, expectedUpdatedAt);
    return recovered.recovered
      ? { text: "✅ مدار گفت‌وگوی " + chatId + " رفع شد.", keyboard: { inline_keyboard: [[{ text: "🛡️ وضعیت ایمنی", callback_data: "owner:safety" }], ...BACK_MENU.inline_keyboard] } }
      : { text: "⚠️ وضعیت مدار تغییر کرده یا قبلاً رفع شده است؛ هیچ تغییری اعمال نشد.", keyboard: { inline_keyboard: [[{ text: "🔄 بررسی دوباره", callback_data: "owner:safety" }], ...BACK_MENU.inline_keyboard] } };
  }
  if (data === 'owner:stats') {
    const { users = [] } = await registryRequest(env, '/users', {});
    const active = users.filter((user) => user.status === 'active' && user.role === 'MEMBER').length;
    const blocked = users.filter((user) => user.status === 'blocked').length;
    const { invites = [] } = await registryRequest(env, '/invite/list', {});
    const usable = invites.filter((invite) => !invite.revokedAt && invite.expiresAt > Date.now() && invite.uses < invite.maxUses).length;
    return { text: '👑 نمای کلی KageCatch\n\n👥 اعضای فعال: ' + active + '\n🚫 مسدود: ' + blocked + '\n🎟️ دعوت‌های معتبر: ' + usable + '\n\nوضعیت Catch: خاموش · بدون اجرای زنده', keyboard: { inline_keyboard: [[{ text: '👥 اعضا', callback_data: 'owner:members' }, { text: '🎟️ دعوت‌ها', callback_data: 'owner:invites' }], ...BACK_MENU.inline_keyboard] } };
  }
  if (data === 'owner:monitor') {
    const { users = [] } = await registryRequest(env, '/users', {});
    const members = users.filter((user) => user.role !== 'OWNER').sort((a, b) => (b.lastSeenAt || b.createdAt || 0) - (a.lastSeenAt || a.createdAt || 0)).slice(0, 12);
    const statuses = await Promise.all(members.map(async (user) => {
      const result = await coreRequest(env, 'GET', '/v1/accounts/' + user.telegramUserId);
      return { user, account: result.status >= 200 && result.status < 300 ? result.data : null };
    }));
    const lines = statuses.map(({ user, account }) => {
      const name = user.firstName || (user.username ? '@' + user.username : 'کاربر ' + user.telegramUserId);
      const accountLabel = !account ? '⚪ وضعیت حساب نامشخص (Core در دسترس نیست)' : account.connected ? '🟢 کلاینت تلگرام در Core فعال است' : account.session_saved ? '🟡 نشست مجاز ذخیره است؛ کلاینت اجرا نیست' : '🔴 حساب متصل نیست';
      const seen = user.lastSeenAt ? new Date(user.lastSeenAt).toLocaleString('fa-IR', { timeZone: 'Asia/Tehran' }) : 'هنوز فعالیتی ثبت نشده';
      const action = user.lastAction ? activityLabel(user.lastAction) : '—';
      return '👤 ' + name + '\n' + accountLabel + '\n🕒 آخرین فعالیت: ' + seen + '\n⚡ آخرین بخش: ' + action;
    });
    const rows = members.map((user) => [{ text: 'جزئیات ' + (user.firstName || user.telegramUserId), callback_data: 'owner:monitor:user:' + user.telegramUserId }]);
    rows.push([{ text: '🔄 بروزرسانی', callback_data: 'owner:monitor' }, { text: '⬅️ منوی Owner', callback_data: 'home:admin' }]);
    return { text: '👁️ نظارت کاربران KageCatch\n\n' + (lines.join('\n\n') || 'هنوز عضوی وجود ندارد.') + '\n\nاین وضعیت، فعال‌بودن کلاینت در Core را نشان می‌دهد؛ ذخیره‌بودن نشست به‌تنهایی به معنی اجرای کلاینت نیست.', keyboard: { inline_keyboard: rows } };
  }
  const monitorUser = data.match(/^owner:monitor:user:(\d+)$/);
  if (monitorUser) {
    const telegramUserId = Number(monitorUser[1]);
    const { users = [] } = await registryRequest(env, '/users', {});
    const user = users.find((item) => item.telegramUserId === telegramUserId);
    if (!user) return { text: 'این کاربر پیدا نشد.', keyboard: BACK_MENU, alert: true };
    const status = await coreRequest(env, 'GET', '/v1/accounts/' + telegramUserId);
    const { events = [] } = await registryRequest(env, '/activity/list', { telegramUserId });
    const account = status.status >= 200 && status.status < 300 ? status.data : null;
    const state = !account ? 'نامشخص؛ Core در دسترس نیست' : account.connected ? 'کلاینت تلگرام در Core فعال است' : account.session_saved ? 'نشست مجاز ذخیره شده، اما کلاینت اجرا نیست' : 'متصل نیست';
    const history = events.map((event) => '• ' + new Date(event.at).toLocaleString('fa-IR', { timeZone: 'Asia/Tehran' }) + ' — ' + activityLabel(event.action)).join('\n') || 'رویدادی ثبت نشده است.';
    return { text: '👤 جزئیات کاربر\n\nشناسه: ' + telegramUserId + '\nنام: ' + (user.firstName || 'ثبت نشده') + '\nنام کاربری: ' + (user.username ? '@' + user.username : 'ثبت نشده') + '\nوضعیت دسترسی: ' + user.status + '\nوضعیت حساب: ' + state + '\nنشست ذخیره‌شده: ' + (account ? (account.session_saved ? 'بله' : 'خیر') : 'نامشخص') + '\n\n📜 آخرین فعالیت‌ها\n' + history, keyboard: { inline_keyboard: [[{ text: '⬅️ بازگشت به نظارت', callback_data: 'owner:monitor' }], ...BACK_MENU.inline_keyboard] } };
  }
  if (data === 'owner:invites') {
    const { invites = [] } = await registryRequest(env, '/invite/list', {});
    const usable = invites.filter((invite) => !invite.revokedAt && invite.expiresAt > Date.now() && invite.uses < invite.maxUses);
    const lines = usable.slice(0, 10).map((invite) => '• ' + invite.id.slice(0, 8) + ' — ' + invite.uses + '/' + invite.maxUses + ' استفاده');
    const revokeRows = usable.slice(0, 10).map((invite) => [{ text: 'لغو دعوت ' + invite.id.slice(0, 6), callback_data: 'owner:invite:revoke:' + invite.id }]);
    return { text: '🎟️ مدیریت دعوت‌ها\n\nدعوت جدید بساز و لینک رو برای کاربر بفرست. لینک‌ها تعداد استفاده و تاریخ انقضا دارن.\n\nدعوت‌های فعال:\n' + (lines.join('\n') || 'دعوت فعالی وجود نداره.'), keyboard: { inline_keyboard: [[{ text: '＋ دعوت ۱ نفره · ۲۴ ساعت', callback_data: 'owner:invite:create:1' }, { text: '＋ دعوت ۱۰ نفره · ۷ روز', callback_data: 'owner:invite:create:10' }], ...revokeRows, [{ text: '⬅️ منوی Owner', callback_data: 'home:admin' }]] } };
  }
  const createInviteMatch = data.match(/^owner:invite:create:(1|10)$/);
  if (createInviteMatch) {
    const maxUses = Number(createInviteMatch[1]);
    const ttlSeconds = maxUses === 1 ? 86400 : 604800;
    const invite = await registryRequest(env, '/invite/create', { maxUses, ttlSeconds });
    const link = 'https://t.me/KageCatchBot?start=inv_' + invite.token;
    const duration = maxUses === 1 ? '۲۴ ساعت' : '۷ روز';
    return { text: '✅ لینک دعوت ساخته شد\n\nظرفیت: ' + maxUses + ' نفر\nاعتبار: ' + duration + '\n\n' + link + '\n\nاین لینک رو فقط برای افراد مورداعتماد بفرست.', keyboard: { inline_keyboard: [[{ text: '🔗 باز کردن لینک دعوت', url: link }], [{ text: '🎟️ مدیریت دعوت‌ها', callback_data: 'owner:invites' }], ...BACK_MENU.inline_keyboard] } };
  }
  const revokeInviteMatch = data.match(/^owner:invite:revoke:([a-f0-9]{18})$/);
  if (revokeInviteMatch) {
    await registryRequest(env, '/invite/revoke', { id: revokeInviteMatch[1] });
    return { text: '🗑️ لینک دعوت لغو شد و دیگه قابل استفاده نیست.', keyboard: { inline_keyboard: [[{ text: '🎟️ مدیریت دعوت‌ها', callback_data: 'owner:invites' }], ...BACK_MENU.inline_keyboard] } };
  }
  if (data === 'owner:settings') return { text: '⚙️ تنظیمات سراسری\n\nاین بخش فقط در اختیار Owner است. تغییرات عملیاتی تا اتصال Python Core غیرفعال‌اند.', keyboard: BACK_MENU };
  if (data === 'owner:broadcast') {
    await registryRequest(env, '/broadcast', { ownerTelegramId: callback.from.id, action: 'begin' });
    return { text: '📣 پیام همگانی\n\nمتن پیام را در همین چت بفرست. قبل از ارسال، پیش‌نمایش می‌بینی و باید تأیید کنی.', keyboard: { inline_keyboard: [[{ text: 'لغو', callback_data: 'owner:broadcast:cancel' }]] } };
  }
  if (data === 'owner:broadcast:cancel') {
    await registryRequest(env, '/broadcast', { ownerTelegramId: callback.from.id, action: 'clear' });
    return { text: 'ارسال همگانی لغو شد.', keyboard: BACK_MENU };
  }
  if (data === 'owner:broadcast:confirm') {
    const claimed = await registryRequest(env, '/broadcast', { ownerTelegramId: callback.from.id, action: 'claim' });
    const messageText = claimed.draft?.text;
    if (typeof messageText !== 'string') return { text: 'پیش‌نویس معتبری برای ارسال وجود ندارد.', keyboard: BACK_MENU, alert: true };
    const { users = [] } = await registryRequest(env, '/users', {});
    const recipients = users.filter((user) => user.role === 'MEMBER' && user.status === 'active' && Number.isSafeInteger(user.telegramUserId));
    let delivered = 0; let failed = 0;
    for (const recipient of recipients) {
      try { await telegramApi(env, 'sendMessage', { chat_id: recipient.telegramUserId, text: messageText }); delivered += 1; }
      catch { failed += 1; }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await registryRequest(env, '/broadcast', { ownerTelegramId: callback.from.id, action: 'clear' });
    return { text: '📣 ارسال همگانی تمام شد.\n\nموفق: ' + delivered + '\nناموفق: ' + failed + '\nمخاطبان فعال: ' + recipients.length, keyboard: BACK_MENU };
  }
  if (data === 'owner:emergency') return { text: '🛑 توقف اضطراری\n\nCatch در حال حاضر فعال نیست؛ هیچ عملیات زنده‌ای برای توقف وجود ندارد.', keyboard: BACK_MENU };
  if (data === 'owner:members') {
    const result = await registryRequest(env, '/users', {});
    const users = result.users || [];
    const lines = users.map((u) => '• ' + u.telegramUserId + ' — ' + u.role + ' — ' + u.status);
    const keyboard = users.filter((u) => u.role !== 'OWNER').slice(0, 20).map((u) => [{ text: (u.status === 'blocked' ? '🔓 آزادسازی ' : '🚫 مسدودسازی ') + u.telegramUserId, callback_data: 'owner:' + (u.status === 'blocked' ? 'unblock:' : 'block:') + u.telegramUserId }]);
    keyboard.push([{ text: '⬅️ منوی Owner', callback_data: 'home:admin' }]);
    return { text: '👥 اعضای KageCatch\n\n' + (lines.join('\n') || 'هنوز عضوی ثبت نشده است.'), keyboard: { inline_keyboard: keyboard } };
  }
  const manage = data.match(/^owner:(block|unblock):(\d+)$/);
  if (manage) {
    const telegramUserId = Number(manage[2]);
    if (!Number.isSafeInteger(telegramUserId)) return { text: 'شناسه عضو معتبر نیست.', keyboard: BACK_MENU, alert: true };
    const result = await registryRequest(env, '/manage-user', { telegramUserId, action: manage[1] });
    return { text: 'وضعیت عضو ' + telegramUserId + ' به‌روزرسانی شد: ' + result.status, keyboard: BACK_MENU };
  }
  return { text: 'گزینه مدیریتی نامعتبر است.', keyboard: BACK_MENU, alert: true };
}

async function handleCallback(callback, env) {
  if (await handlePanelCallback(callback, env, telegramApi)) return;
  const chat = callback.message?.chat;
  if (chat?.type !== "private" || !Number.isSafeInteger(chat.id) || !Number.isSafeInteger(callback.from?.id) || chat.id !== callback.from.id) {
    await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "این بخش فقط در گفت‌وگوی خصوصی در دسترس است.", show_alert: true });
    return;
  }
  const actor = await getTelegramUser(env, callback.from.id);
  const role = resolveRole(callback.from.id, env.OWNER_TELEGRAM_ID, actor?.role, actor?.status, env.SELF_USER_MODE === "true");
  if (role === 'BLOCKED' || role === 'DENIED') {
    await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "⛔ Access Denied · دسترسی مجاز نیست.", show_alert: true });
    return;
  }
  if (callback.data?.startsWith('owner:') && role !== 'OWNER') {
    await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "⛔ این بخش فقط برای Owner است.", show_alert: true });
    return;
  }
  if (typeof callback.data === "string" && callback.data.startsWith("auth:")) {
    try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
    const action = parseLoginCodeCallback(callback.data);
    const current = await authStateRequest(env, callback.from.id, "get");
    const state = current.state;
    if (!action) return;
    if (action.action === "cancel") {
      await coreRequest(env, "POST", "/v1/accounts/" + callback.from.id + "/connect/cancel");
      await authStateRequest(env, callback.from.id, "delete");
      await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: "ورود لغو شد.", reply_markup: BACK_MENU });
      return;
    }
    if (!state || state.stage !== "code" || state.expiresAt <= Date.now()) {
      await authStateRequest(env, callback.from.id, "delete");
      await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: "⏳ درخواست ورود منقضی شده. دوباره اتصال حساب را شروع کن.", reply_markup: BACK_MENU });
      return;
    }
    let code = state.code || "";
    if (action.action === "digit") {
      if (code.length < 8) code += action.digit;
      await authStateRequest(env, callback.from.id, "set", { ...state, code });
      await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: "🔐 کد ورود را وارد کن\n\n" + maskLoginCode(code), reply_markup: buildLoginCodeKeyboard() });
      return;
    }
    if (action.action === "delete") {
      code = code.slice(0, -1);
      await authStateRequest(env, callback.from.id, "set", { ...state, code });
      await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: "🔐 کد ورود را وارد کن\n\n" + maskLoginCode(code), reply_markup: buildLoginCodeKeyboard() });
      return;
    }
    if (action.action === "submit") {
      if (!/^[0-9]{4,8}$/.test(code)) {
        await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: "⚠️ کد باید بین ۴ تا ۸ رقم باشد.\n\n" + maskLoginCode(code), reply_markup: buildLoginCodeKeyboard() });
        return;
      }
      const result = await coreRequest(env, "POST", "/v1/accounts/" + callback.from.id + "/connect/code", { code });
      if (result.status >= 200 && result.status < 300 && result.data?.status === "password_required") {
        await authStateRequest(env, callback.from.id, "set", { stage: "password", expiresAt: Date.now() + 300000 });
        await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: "🔐 حساب شما رمز دومرحله‌ای دارد.\n\nرمز را در پیام بعدی بفرست. پیام ورودی بلافاصله برای حذف اقدام می‌شود.", reply_markup: BACK_MENU });
        return;
      }
      if (result.status >= 200 && result.status < 300 && isSavedAccountStatus(result.data?.status)) {
        await authStateRequest(env, callback.from.id, "delete");
        await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: result.data.status === "connected" ? "✅ حساب تلگرام با موفقیت متصل شد." : "✅ نشست تلگرام ذخیره شد؛ اما فعال‌شدن کلاینت نیازمند بررسی Core است.", reply_markup: BACK_MENU });
        return;
      }
      const pendingStatus = await coreRequest(env, "GET", "/v1/accounts/" + callback.from.id + "/connect/status");
      if (pendingStatus.status === 200 && pendingStatus.data?.status !== "pending") {
        await authStateRequest(env, callback.from.id, "delete");
        await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: "⏳ تلاش‌های ورود پایان یافت یا درخواست منقضی شد. دوباره اتصال حساب را شروع کن.", reply_markup: BACK_MENU });
        return;
      }
      const nextCode = result.status === 400 ? "" : code;
      await authStateRequest(env, callback.from.id, "set", { ...state, code: nextCode });
      await telegramApi(env, "editMessageText", { chat_id: chat.id, message_id: callback.message.message_id, text: result.status === 400 ? "❌ کد اشتباه است. دوباره وارد کن.\n\n" + maskLoginCode("") : "⚠️ ارتباط با Core برقرار نشد؛ دوباره تلاش کن.", reply_markup: buildLoginCodeKeyboard() });
      return;
    }
  }

  // Self-User controls are owner-only and never expose multi-user administration.
  if (env.SELF_USER_MODE === "true" && role === "OWNER") {
    let actionResult = null;
    if (callback.data === "catch:on") {
      if (env.SELF_USER_CATCH_ENABLE_APPROVED !== "true") {
        await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "روشن‌کردن موتور تا تأیید ایمنی قفل است.", show_alert: true });
        return;
      }
      actionResult = await coreRequest(env, "PUT", "/v1/accounts/" + callback.from.id + "/catch", { enabled: true });
    } else if (callback.data === "catch:off") {
      actionResult = await coreRequest(env, "PUT", "/v1/accounts/" + callback.from.id + "/catch", { enabled: false });
    } else if (callback.data === "self:restart" || callback.data === "self:recover") {
      actionResult = await coreRequest(env, "POST", "/v1/accounts/" + callback.from.id + "/reconnect");
    } else if (callback.data === "self:stats" || callback.data === "self:refresh") {
      try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
      const dashboard = await buildMainDashboard(env, callback.from, role, true);
      await telegramApi(env, "editMessageText", {
        chat_id: chat.id, message_id: callback.message.message_id,
        text: dashboard.text, reply_markup: dashboard.reply_markup,
      });
      return;
    } else if (callback.data === "menu:main") {
      try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
      const dashboard = await buildMainDashboard(env, callback.from, role, true);
      await telegramApi(env, "editMessageText", {
        chat_id: chat.id, message_id: callback.message.message_id,
        text: dashboard.text,
        reply_markup: dashboard.reply_markup,
      });
      return;
    } else if (callback.data.startsWith("self:category:")) {
      const category = callback.data.slice("self:category:".length);
      const routes = {
        account: "account:open",
        health: null,
        catch: "catch:open",
        targets: "bots:open",
        review: null,
        security: "security:open",
        stats: "stats:open",
        settings: "settings:open",
      };
      if (!(category in routes)) {
        try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "بخش نامعتبر است.", show_alert: true }); } catch {}
        return;
      }
      if (category === "review") {
        try {
          const items = await listSelfUserPendingReviews(env.KAGECATCH_DB, String(callback.from.id));
          await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id });
          if (!items.length) {
            await telegramApi(env, "editMessageText", {
              chat_id: chat.id, message_id: callback.message.message_id,
              text: "◈ KAGECATCH / صف بازبینی\n\nدر حال حاضر موردی برای بررسی وجود ندارد.",
              reply_markup: BACK_MENU,
            });
            return;
          }
          await telegramApi(env, "editMessageText", {
            chat_id: chat.id, message_id: callback.message.message_id,
            text: formatSelfUserReviewItem(items[0], 1, items.length),
            reply_markup: buildSelfUserReviewKeyboard(items[0], 1, items.length),
          });
        } catch {
          try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "دریافت صف بازبینی ممکن نشد؛ وضعیت ذخیره‌سازی را بررسی کن.", show_alert: true }); } catch {}
        }
        return;
      }
      if (category === "health") {
        const health = await coreRequest(env, "GET", "/readyz");
        const coreReady = health.status >= 200 && health.status < 300;
        const coreDegraded = health.data?.status === "degraded";
        const coreLabel = coreReady ? "🟢 آماده" : coreDegraded ? "🟡 پاسخ‌گو، اما آماده نیست" : "🔴 در دسترس نیست";
        const healthText = [
          "◈ KAGECATCH / سلامت هسته",
          "━━━━━━━━━━━━━━━━━━",
          "Cloudflare Worker: 🟢 دریافت و پردازش درخواست فعال",
          "Python Core: " + coreLabel,
          "جزئیات: " + (coreReady ? "بررسی‌های آمادگی موفق بود." : coreDegraded ? "هسته پاسخ می‌دهد، اما حداقل یک بررسی آمادگی ناموفق است." : "اتصال یا احراز هویت Core نیازمند بررسی است."),
          "━━━━━━━━━━━━━━━━━━",
          "سلامت سرویس به معنی آماده‌بودن موتور Catch یا مجازبودن اجرای فرمان نیست.",
        ].join("\n");
        try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
        await telegramApi(env, "editMessageText", {
          chat_id: chat.id, message_id: callback.message.message_id,
          text: healthText, reply_markup: BACK_MENU,
        });
        return;
      }
      try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
      const page = resolveCallback(routes[category]);
      await telegramApi(env, "editMessageText", {
        chat_id: chat.id, message_id: callback.message.message_id,
        text: page.text, reply_markup: page.keyboard,
      });
      return;
    } else if (typeof callback.data === "string" && callback.data.startsWith("self:review:")) {
      const pageRequest = callback.data.match(/^self:review:page:(\d{1,3})$/);
      if (pageRequest) {
        try {
          const items = await listSelfUserPendingReviews(env.KAGECATCH_DB, String(callback.from.id));
          await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id });
          if (!items.length) {
            await telegramApi(env, "editMessageText", {
              chat_id: chat.id, message_id: callback.message.message_id,
              text: "◈ KAGECATCH / صف بازبینی\n\nدر حال حاضر موردی برای بررسی وجود ندارد.",
              reply_markup: BACK_MENU,
            });
          } else {
            const position = Math.max(1, Math.min(Number(pageRequest[1]), items.length));
            await telegramApi(env, "editMessageText", {
              chat_id: chat.id, message_id: callback.message.message_id,
              text: formatSelfUserReviewItem(items[position - 1], position, items.length),
              reply_markup: buildSelfUserReviewKeyboard(items[position - 1], position, items.length),
            });
          }
        } catch {
          try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "بارگذاری صفحهٔ صف بازبینی ناموفق بود.", show_alert: true }); } catch {}
        }
        return;
      }
      const approve = callback.data.match(/^self:review:approve:([a-f0-9]{32}):(\d{1,2})$/);
      const reject = callback.data.match(/^self:review:reject:([a-f0-9]{32})$/);
      if (!approve && !reject) {
        try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "درخواست بازبینی معتبر نیست.", show_alert: true }); } catch {}
        return;
      }
      try {
        const reviewId = approve ? approve[1] : reject[1];
        const beforeItems = await listSelfUserPendingReviews(env.KAGECATCH_DB, String(callback.from.id));
        const currentIndex = beforeItems.findIndex((item) => item.review_id === reviewId);
        const result = await resolveSelfUserReview(
          env.KAGECATCH_DB,
          String(callback.from.id),
          reviewId,
          approve ? "approve" : "reject",
          approve ? Number(approve[2]) : null,
        );
        try {
          await telegramApi(env, "answerCallbackQuery", {
            callback_query_id: callback.id,
            text: result.status === "approved" ? "پیشنهاد تأیید شد؛ فرمانی اجرا نشد." : result.status === "rejected" ? "پیشنهاد رد شد." : "این مورد منقضی شده است.",
            show_alert: false,
          });
        } catch {}
        const items = await listSelfUserPendingReviews(env.KAGECATCH_DB, String(callback.from.id));
        if (!items.length) {
          await telegramApi(env, "editMessageText", {
            chat_id: chat.id, message_id: callback.message.message_id,
            text: "◈ KAGECATCH / صف بازبینی\n\nهمهٔ موارد فعلی بررسی شدند.",
            reply_markup: BACK_MENU,
          });
        } else {
          const position = Math.min(Math.max(currentIndex + 1, 1), items.length);
          await telegramApi(env, "editMessageText", {
            chat_id: chat.id, message_id: callback.message.message_id,
            text: formatSelfUserReviewItem(items[position - 1], position, items.length),
            reply_markup: buildSelfUserReviewKeyboard(items[position - 1], position, items.length),
          });
        }
      } catch {
        try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "این مورد قبلاً بررسی شده، منقضی شده یا در دسترس نیست.", show_alert: true }); } catch {}
      }
      return;
    } else if (callback.data === "self:help") {
      try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
      await telegramApi(env, "editMessageText", {
        chat_id: chat.id, message_id: callback.message.message_id,
        text: "◈ KAGECATCH / راهنما\n\nبرای بازکردن منوی اصلی «پنل» یا /panel را بفرست.\nوضعیت سرویس‌ها از بخش سلامت هسته قابل بررسی است.\nپیشنهادهای AI فقط پس از بازبینی دستی ثبت می‌شوند و اجرای Catch همچنان قفل است.",
        reply_markup: BACK_MENU,
      });
      return;
    } else if (callback.data === "self:language") {
      try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "فعلاً زبان فارسی فعال است.", show_alert: true }); } catch {}
      return;
    } else if (callback.data === "self:close") {
      try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: "منو بسته شد." }); } catch {}
      await telegramApi(env, "editMessageReplyMarkup", {
        chat_id: chat.id, message_id: callback.message.message_id,
        reply_markup: { inline_keyboard: [] },
      });
      return;
    } else if (["self:messenger", "self:channel", "self:group"].includes(callback.data)) {
      const label = callback.data === "self:messenger" ? "پیام‌رسان اختصاصی" : callback.data === "self:channel" ? "کانال" : "گروه";
      try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: label + " هنوز پیکربندی نشده است.", show_alert: true }); } catch {}
      return;
    }
    if (actionResult) {
      const ok = actionResult.status >= 200 && actionResult.status < 300;
      const message = ok ? "درخواست انجام شد." : actionResult.data?.detail || actionResult.data?.error || "درخواست انجام نشد.";
      try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id, text: message, show_alert: !ok }); } catch {}
      const dashboard = await buildMainDashboard(env, callback.from, role, true);
      await telegramApi(env, "editMessageText", {
        chat_id: chat.id, message_id: callback.message.message_id,
        text: dashboard.text, reply_markup: dashboard.reply_markup,
      });
      return;
    }
  }

  // Acknowledge before Core/Durable Object work so Telegram does not time out long monitoring callbacks.
  try { await telegramApi(env, "answerCallbackQuery", { callback_query_id: callback.id }); } catch {}
  try { await registryRequest(env, '/activity/record', { telegramUserId: callback.from.id, action: callback.data || 'message', firstName: callback.from.first_name, username: callback.from.username }); } catch {}
  let result;
  if (callback.data === "home:admin" && role === "OWNER") {
    const dashboard = await buildMainDashboard(env, callback.from, role, env.SELF_USER_MODE === "true");
    result = { text: dashboard.text, keyboard: dashboard.reply_markup };
  } else if (callback.data === "home:status") {
    result = { text: "📊 وضعیت KageCatch\n\nControl Worker: فعال\nPython Core: متصل نیست\nاتصال حساب: هنوز فعال نشده\nاجرای Catch: غیرفعال", keyboard: { inline_keyboard: [[{ text: "⬅️ منوی شروع", callback_data: "menu:main" }]] } };
  } else if (callback.data === "home:help") {
    result = { text: "❓ راهنمای KageCatch\n\nاز منوی همین گفت‌وگو برای کنترل بات استفاده کن. دستورهای /start، /panel و /status هم میانبر هستند.", keyboard: { inline_keyboard: [[{ text: "⬅️ منوی شروع", callback_data: "menu:main" }]] } };
  } else if (callback.data?.startsWith("owner:")) {
    result = await handleOwnerCallback(callback, env);
    result.text = formatOwnerSubmenuText(result.text);
    result.keyboard = buildOwnerSubmenuKeyboard(result.keyboard);
  } else {
    result = resolveCallback(callback.data);
    if (callback.data === "menu:main") {
      const dashboard = await buildMainDashboard(env, callback.from, role, env.SELF_USER_MODE === "true");
      result = { text: dashboard.text, keyboard: dashboard.reply_markup };
    }
  }
  if (callback.data === 'account:connect') {
    await authStateRequest(env, callback.from.id, "set", { stage: "phone", expiresAt: Date.now() + 300000 });
    result = {
      text: "🔗 اتصال حساب تلگرام\n━━━━━━━━━━━━━━━━━━\nشماره تلفن را با پیش‌شماره کشور بفرست. کد ورود از صفحه‌کلید همین بات وارد می‌شود.\n\nاین درخواست پنج دقیقه اعتبار دارد.",
      keyboard: buildSubmenuKeyboard([], { text: "⬅️ بازگشت به حساب و نشست", callback_data: "account:open" }),
    };
  }
  if (callback.data === "account:list") {
    const account = await coreRequest(env, "GET", "/v1/accounts/" + String(callback.from.id));
    const status = account.status >= 200 && account.status < 300
      ? account.data?.connected === true ? "🟢 کلاینت فعال است"
        : account.data?.session_saved === true ? "🟡 نشست ذخیره شده؛ کلاینت متصل نیست"
        : "🔴 حساب متصل نیست"
      : account.status === 404 ? "🔴 حسابی ثبت نشده است"
        : "⚪ وضعیت حساب از Core دریافت نشد";
    result = {
      text: "📋 وضعیت حساب و نشست\n━━━━━━━━━━━━━━━━━━\n" + status + "\n\nمحتوای نشست یا اطلاعات ورود در این صفحه نمایش داده نمی‌شود.",
      keyboard: buildSubmenuKeyboard([
        [{ text: "🔄 بررسی دوباره", callback_data: "account:list" }],
        [{ text: "🔗 اتصال حساب", callback_data: "account:connect" }, { text: "🛡️ امنیت", callback_data: "security:open" }],
      ], { text: "⬅️ بازگشت به حساب و نشست", callback_data: "account:open" }),
    };
  }
  if (callback.data === "account:disconnect:confirm") {
    const disconnected = await coreRequest(env, "POST", "/v1/accounts/" + String(callback.from.id) + "/disconnect");
    const ok = disconnected.status >= 200 && disconnected.status < 300;
    result = {
      text: ok
        ? "⏏️ کلاینت فعال قطع شد. نشست مجاز ذخیره‌شده حذف نشده و ممکن است پس از راه‌اندازی دوباره متصل شود."
        : "⚠️ قطع اتصال انجام نشد: " + String(disconnected.data?.detail || disconnected.data?.error || "وضعیت Core نامشخص است"),
      keyboard: buildSubmenuKeyboard([
        [{ text: "📋 بررسی وضعیت حساب", callback_data: "account:list" }],
      ], { text: "⬅️ بازگشت به حساب و نشست", callback_data: "account:open" }),
    };
  }
  if (callback.data === "catch:engine" || callback.data === "catch:targets") {
    const engine = await coreRequest(env, "GET", "/v1/catch/engine");
    result = engine.status >= 200 && engine.status < 300
      ? buildCatchEngineStatusPage(engine.data, callback.data === "catch:targets")
      : {
          text: "⚠️ وضعیت زنده Catch Engine از Python Core دریافت نشد. هیچ وضعیت آماده یا اجرای موفقی فرض نشده است.",
          keyboard: buildSubmenuKeyboard([
            [{ text: "🔄 تلاش دوباره", callback_data: "catch:engine" }],
          ], { text: "⬅️ بازگشت به مرکز شکار", callback_data: "catch:open" }),
        };
  }
  if (result.alert) {
    // The callback was already acknowledged; the message itself carries the validation notice.
  }
  await telegramApi(env, "editMessageText", {
    chat_id: chat.id,
    message_id: callback.message.message_id,
    text: result.text,
    reply_markup: result.keyboard,
  });
}

function logWebhookFailure(stage, updateId, error) {
  // Never log Telegram payloads, chat/user IDs, tokens, signatures, or raw error messages.
  console.error(JSON.stringify({
    event: "telegram_webhook_processing_failed",
    stage,
    update_id: Number.isSafeInteger(updateId) ? updateId : null,
    error_name: typeof error?.name === "string" ? error.name.slice(0, 64) : "Error",
    upstream_status: Number.isInteger(error?.status) ? error.status : null,
  }));
}

async function buildMainDashboard(env, telegramUser, role, selfUserMode = false) {
  if (selfUserMode) {
    const userId = String(telegramUser?.id || "");
    const [account, health] = await Promise.all([
      coreRequest(env, "GET", "/v1/accounts/" + userId),
      coreRequest(env, "GET", "/readyz"),
    ]);
    const connected = account.status >= 200 && account.status < 300 && account.data?.connected === true;
    let catchState = { enabled: false, execution_ready: false };
    if (connected) {
      const current = await coreRequest(env, "GET", "/v1/accounts/" + userId + "/catch");
      if (current.status >= 200 && current.status < 300) catchState = current.data;
    }
    const coreStatus = health.status >= 200 && health.status < 300
      ? "🟢 آماده"
      : health.data?.status === "degraded"
        ? "🟡 پاسخ‌گو، اما آماده نیست"
        : "🔴 در دسترس نیست";
    const modeStatus = catchState.enabled ? "🟢 روشن" : "🔴 خاموش";
    const execution = catchState.execution_ready ? "آماده" : "قفل ایمنی فعال";
    return {
      text: [
        "◈ KAGECATCH | مرکز عملیات",
        "━━━━━━━━━━━━━━━━━━━━",
        "وضعیت: " + (connected ? "🟢 حساب متصل" : "🔴 حساب متصل نیست"),
        "هستهٔ Python: " + coreStatus,
        "حالت Catch: " + modeStatus,
        "آمادگی اجرا: " + execution,
        "━━━━━━━━━━━━━━━━━━━━",
        "برای مدیریت بخش‌ها، دکمهٔ «پنل» یا /panel را بزن.",
      ].join("\n"),
      reply_markup: buildSelfUserDashboardKeyboard(env),
    };
  }
  const displayName = String(telegramUser?.first_name || telegramUser?.username || "کاربر").trim().slice(0, 64);
  let coreStatus = "نامشخص";
  let sessionStatus = "نامشخص";
  let catchStatus = "نامشخص";
  if (env.CORE_API_URL && env.CORE_API_SECRET) {
    const health = await coreRequest(env, "GET", "/readyz");
    if (health.status >= 200 && health.status < 300) coreStatus = "در دسترس";
    else if (health.data?.status === "degraded") coreStatus = "پاسخ‌گو، اما آماده نیست";
    else if (health.status === 502 || health.status === 503) coreStatus = "در دسترس نیست";
    const account = await coreRequest(env, "GET", "/v1/accounts/" + String(telegramUser?.id || ""));
    if (account.status >= 200 && account.status < 300) {
      const connected = account.data?.connected === true;
      sessionStatus = connected ? "متصل" : "متصل نیست";
      catchStatus = connected ? "خاموش" : "در انتظار اتصال حساب";
      if (connected) {
        const current = await coreRequest(env, "GET", "/v1/accounts/" + String(telegramUser.id) + "/catch");
        if (current.status >= 200 && current.status < 300) {
          catchStatus = current.data?.enabled ? "روشن" : "خاموش";
          if (current.data?.execution_ready === false && current.data?.enabled) catchStatus += " · قفل ایمنی";
        }
      }
    } else if (account.status === 404) {
      sessionStatus = "متصل نیست";
      catchStatus = "در انتظار اتصال حساب";
    }
  }
  return {
    text: [
      "🌸 KAGECATCH | داشبورد",
      "━━━━━━━━━━━━━━━━━━━━",
      `👤 کاربر: ${displayName}`,
      "🟢 هستهٔ کنترل: آنلاین",
      `⚙️ هستهٔ پایتون: ${coreStatus}`,
      `🔐 نشست: ${sessionStatus}`,
      `🎯 وضعیت شکار: ${catchStatus}`,
      "━━━━━━━━━━━━━━━━━━━━",
      "یک گزینه را انتخاب کن:",
    ].join("\n"),
    reply_markup: buildRoleMenu(role, selfUserMode),
  };
}

async function sendSelfUserGuide(env, chatId) {
  const configured = env.SELF_USER_GUIDE_MEDIA_URL || env.KAGECATCH_PANEL_IMAGE_URL || "";
  let mediaUrl = null;
  try {
    const parsed = new URL(configured);
    if (parsed.protocol === "https:") mediaUrl = parsed.href;
  } catch {}
  const caption = "📱 پنل شخصی KageCatch\n\nبرای بازکردن پنل، دکمهٔ «پنل» را بزن یا دستور /panel را بفرست.";
  if (!mediaUrl) {
    await telegramApi(env, "sendMessage", { chat_id: chatId, text: caption });
    return;
  }
  const isGif = new URL(mediaUrl).pathname.toLowerCase().endsWith(".gif");
  try {
    await telegramApi(env, isGif ? "sendAnimation" : "sendPhoto", {
      chat_id: chatId,
      [isGif ? "animation" : "photo"]: mediaUrl,
      caption,
    });
  } catch {
    await telegramApi(env, "sendMessage", { chat_id: chatId, text: caption });
  }
}

async function handleWebhook(request, env) {
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
  if (!env.TELEGRAM_WEBHOOK_SECRET) return new Response("Webhook secret missing", { status: 503 });
  const valid = await verifySecret(request.headers.get("X-Telegram-Bot-Api-Secret-Token"), env.TELEGRAM_WEBHOOK_SECRET);
  if (!valid) return new Response("Unauthorized", { status: 401 });
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return new Response("Unsupported Media Type", { status: 415 });
  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_BODY_BYTES) return new Response("Payload Too Large", { status: 413 });
  const raw = await request.arrayBuffer();
  if (raw.byteLength > MAX_BODY_BYTES) return new Response("Payload Too Large", { status: 413 });
  let update;
  try { update = JSON.parse(new TextDecoder().decode(raw)); } catch { return new Response("Bad Request", { status: 400 }); }
  if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) return new Response("Bad Request", { status: 400 });

  if (update.callback_query) {
    try {
      await handleCallback(update.callback_query, env);
    } catch (error) {
      logWebhookFailure("callback", update.update_id, error);
      return new Response("Telegram delivery failed", { status: 502 });
    }
    return new Response("OK", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  const message = update.message;
  if (message && message.chat?.type === "private" && Number.isSafeInteger(message.chat.id) && typeof message.text === "string" && Number.isSafeInteger(message.from?.id)) {
    const command = message.text.trim().split(/\s+/, 1)[0].split("@", 1)[0].toLowerCase();
    if (command === "/start" || command === "/panel" || message.text.trim() === "پنل") {
      try {
        let actor = await getTelegramUser(env, message.from.id);
        const startPayload = message.text.trim().split(/\s+/, 2)[1] || '';
        if (String(message.from.id) === String(env.OWNER_TELEGRAM_ID || '') && /^\d+$/.test(String(env.OWNER_TELEGRAM_ID || ''))) {
          actor = await registryRequest(env, '/register', { telegramUserId: message.from.id, ownerTelegramId: env.OWNER_TELEGRAM_ID });
        } else if (env.SELF_USER_MODE !== "true" && !actor && command === '/start' && startPayload.startsWith('inv_')) {
          try {
            const redemption = await registryRequest(env, '/invite/consume', { telegramUserId: message.from.id, token: startPayload.slice(4) });
            actor = redemption.user;
          } catch (error) {
            if (error.status !== 410 && error.status !== 403) throw error;
          }
        }
        const role = resolveRole(message.from.id, env.OWNER_TELEGRAM_ID, actor?.role, actor?.status, env.SELF_USER_MODE === "true");
        if (actor && role !== 'DENIED' && role !== 'BLOCKED') { try { await registryRequest(env, '/activity/record', { telegramUserId: message.from.id, action: command === '/panel' ? 'panel' : 'start', firstName: message.from.first_name, username: message.from.username }); } catch {} }
        const denied = role === 'BLOCKED' || role === 'DENIED';
        const panelRequested = command === "/panel" || message.text.trim() === "پنل";
        const reply = denied
          ? { text: env.SELF_USER_MODE === "true" ? "⛔ Access Denied · این پنل فقط برای مالک پیکربندی‌شده است." : actor ? "⛔ دسترسی شما به KageCatch فعال نیست. با Owner تماس بگیر." : "🔐 برای ورود به KageCatch به لینک دعوت نیاز داری. از Owner درخواست دعوت کن." }
          : env.SELF_USER_MODE === "true" && role === "OWNER" && panelRequested
            ? { text: "◈ KAGECATCH | منوی اصلی\n\nبخش موردنظرت را انتخاب کن:", reply_markup: buildSelfUserCategoriesKeyboard() }
            : await buildMainDashboard(env, message.from, role, env.SELF_USER_MODE === "true");
        await telegramApi(env, "sendMessage", { chat_id: message.chat.id, ...reply });
        if (env.SELF_USER_MODE === "true" && role === "OWNER") {
          if (command === "/start") await sendSelfUserGuide(env, message.chat.id);
          await telegramApi(env, "sendMessage", {
            chat_id: message.chat.id,
            text: "برای بازکردن منوی دسته‌بندی، دکمهٔ «پنل» را بزن.",
            reply_markup: buildSelfUserReplyKeyboard(),
          });
        }
      } catch (error) {
        logWebhookFailure("start", update.update_id, error);
        return new Response("User registry unavailable", { status: 503 });
      }
      return new Response("OK", { status: 200 });
    }
    const actor = await getTelegramUser(env, message.from.id);
    const role = resolveRole(message.from.id, env.OWNER_TELEGRAM_ID, actor?.role, actor?.status, env.SELF_USER_MODE === "true");
    if (role === 'BLOCKED' || role === 'DENIED') {
      await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "⛔ ابتدا باید دسترسی شما توسط Owner فعال شود." });
      return new Response("OK", { status: 200 });
    }
    const authSnapshot = await authStateRequest(env, message.from.id, "get");
    const authState = authSnapshot.state;
    if (authState && authState.expiresAt <= Date.now()) await authStateRequest(env, message.from.id, "delete");
    else if (authState?.stage === "phone") {
      if (command === "/cancel") {
        await authStateRequest(env, message.from.id, "delete");
        await telegramApi(env, "deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
        await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "ورود لغو شد.", reply_markup: BACK_MENU });
        return new Response("OK", { status: 200 });
      }
      try {
        await telegramApi(env, "deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
        if (!validatePhoneNumber(message.text)) throw new Error("invalid_phone");
        const status = await beginTelegramLogin(env, message.from.id, message.text);
        if (status === "connected") {
          await authStateRequest(env, message.from.id, "delete");
          await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "✅ حساب تلگرام شما از قبل مجاز بود و اتصال برقرار شد.", reply_markup: BACK_MENU });
        } else if (status === "reauthorization_required") {
          await authStateRequest(env, message.from.id, "delete");
          await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "⚠️ برای این حساب نشست قبلی وجود دارد اما تلگرام ورود مجدد می‌خواهد. ابتدا نشست قبلی را لغو کن و دوباره اتصال را شروع کن.", reply_markup: BACK_MENU });
        } else {
          await authStateRequest(env, message.from.id, "set", { stage: "code", code: "", expiresAt: Date.now() + 300000 });
          await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "🔐 کد ورود را با صفحه‌کلید زیر وارد کن.\n\n" + maskLoginCode(""), reply_markup: buildLoginCodeKeyboard() });
        }
      } catch (error) {
        await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: error.message === "invalid_phone" ? "شماره معتبر نیست. با فرمت بین‌المللی مثل +98912… بفرست." : "❌ درخواست کد انجام نشد. دوباره تلاش کن.", reply_markup: BACK_MENU });
      }
      return new Response("OK", { status: 200 });
    } else if (authState?.stage === "password") {
      if (command === "/cancel") {
        await authStateRequest(env, message.from.id, "delete");
        await coreRequest(env, "POST", "/v1/accounts/" + message.from.id + "/connect/cancel");
        await telegramApi(env, "deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
        await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "ورود لغو شد.", reply_markup: BACK_MENU });
        return new Response("OK", { status: 200 });
      }
      try {
        await telegramApi(env, "deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
        const result = await coreRequest(env, "POST", "/v1/accounts/" + message.from.id + "/connect/password", { password: message.text });
        if (result.status >= 200 && result.status < 300 && isSavedAccountStatus(result.data?.status)) {
          await authStateRequest(env, message.from.id, "delete");
          await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: result.data.status === "connected" ? "✅ حساب تلگرام با موفقیت متصل شد." : "✅ نشست ذخیره شد؛ اتصال کلاینت در تلاش مجدد فعال می‌شود.", reply_markup: BACK_MENU });
        } else {
          const pendingStatus = await coreRequest(env, "GET", "/v1/accounts/" + message.from.id + "/connect/status");
          if (pendingStatus.status === 200 && pendingStatus.data?.status !== "pending") {
            await authStateRequest(env, message.from.id, "delete");
            await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "⏳ تلاش‌های ورود پایان یافت یا درخواست منقضی شد. دوباره اتصال حساب را شروع کن.", reply_markup: BACK_MENU });
          } else {
            await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "❌ رمز دومرحله‌ای تأیید نشد. دوباره تلاش کن یا /cancel را بزن.", reply_markup: BACK_MENU });
          }
        }
      } catch {
        await telegramApi(env, "deleteMessage", { chat_id: message.chat.id, message_id: message.message_id }).catch(() => {});
        await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "⚠️ اتصال به Core ناموفق بود. دوباره تلاش کن." });
      }
      return new Response("OK", { status: 200 });
    }
    try { await registryRequest(env, '/activity/record', { telegramUserId: message.from.id, action: command.startsWith('/') ? 'command' : 'message', firstName: message.from.first_name, username: message.from.username }); } catch {}
    if (role === 'OWNER') {
      const broadcastState = await registryRequest(env, '/broadcast', { ownerTelegramId: message.from.id, action: 'get' });
      if (broadcastState.draft?.status === 'awaiting_text') {
        if (command === '/cancel') {
          await registryRequest(env, '/broadcast', { ownerTelegramId: message.from.id, action: 'clear' });
          await telegramApi(env, 'sendMessage', { chat_id: message.chat.id, text: 'ارسال همگانی لغو شد.', reply_markup: BACK_MENU });
          return new Response("OK", { status: 200 });
        }
        try {
          const draft = await registryRequest(env, '/broadcast', { ownerTelegramId: message.from.id, action: 'save', text: message.text });
          const preview = draft.text.length > 3500 ? draft.text.slice(0, 3500) + '\n… (پیش‌نمایش کوتاه‌شده)' : draft.text;
          await telegramApi(env, 'sendMessage', {
            chat_id: message.chat.id,
            text: '👀 پیش‌نمایش پیام همگانی:\n\n' + preview + '\n\nاین پیام برای اعضای فعال ارسال شود؟',
            reply_markup: { inline_keyboard: [[
              { text: '✅ تأیید و ارسال', callback_data: 'owner:broadcast:confirm' },
              { text: '❌ لغو', callback_data: 'owner:broadcast:cancel' },
            ]] },
          });
        } catch {
          await telegramApi(env, 'sendMessage', { chat_id: message.chat.id, text: 'متن خالی یا بیش از ۴۰۹۶ کاراکتر است. یک متن معتبر بفرست یا /cancel را بزن.' });
        }
        return new Response("OK", { status: 200 });
      }
    }
    if (command === "/admin" && role !== 'OWNER') {
      await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "⛔ این بخش فقط برای Owner است." });
      return new Response("OK", { status: 200 });
    }
    if (command === "/admin") {
      await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "👑 پنل مدیریت KageCatch", reply_markup: buildRoleMenu("OWNER", env.SELF_USER_MODE === "true") });
      return new Response("OK", { status: 200 });
    }
    if (command === "/status" && role === "MEMBER") {
      await telegramApi(env, "sendMessage", { chat_id: message.chat.id, text: "📊 وضعیت حساب شما در KageCatch\n\nنقش: MEMBER\nدسترسی: فعال\nمدیریت حساب‌ها و آمار شخصی از پنل در دسترس است.", reply_markup: buildRoleMenu("MEMBER") });
      return new Response("OK", { status: 200 });
    }
    const reply = commandReply(message.text);
    if (reply) {
      try { await telegramApi(env, "sendMessage", { chat_id: message.chat.id, ...reply, ...(command === "/status" || command === "/help" ? { reply_markup: buildRoleMenu(role, env.SELF_USER_MODE === "true") } : {}) }); }
      catch { return new Response("Telegram delivery failed", { status: 502 }); }
    }
  }
  return new Response("OK", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
}


function reviewRowToItem(row) {
  let candidates;
  try { candidates = JSON.parse(row.candidates_json); } catch { throw new Error("invalid stored candidates"); }
  if (!Array.isArray(candidates)) throw new Error("invalid stored candidates");
  return {
    review_id: row.review_id,
    user_id: row.user_id,
    spawn_id: row.spawn_id,
    anime_name: row.anime_name,
    candidates,
    created_at: row.created_at,
    expires_at: row.expires_at,
    status: row.status,
    selected_character: row.selected_character ?? null,
  };
}

async function internalManualReviewStore(request, env) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return json({ error: "unsupported_media_type" }, 415);
  if (!env.CORE_API_SECRET || String(env.CORE_API_SECRET).length < 32) return json({ error: "storage_auth_not_configured" }, 503);
  if (!env.KAGECATCH_DB) return json({ error: "storage_not_configured" }, 503);

  let rawBody;
  try { rawBody = new Uint8Array(await request.arrayBuffer()); } catch { return json({ error: "invalid_request" }, 400); }
  if (rawBody.byteLength > 64 * 1024) return json({ error: "request_too_large" }, 413);
  const timestampRaw = request.headers.get("X-KageCatch-Timestamp") || "";
  const nonce = request.headers.get("X-KageCatch-Nonce") || "";
  const supplied = request.headers.get("X-KageCatch-Signature") || "";
  if (!/^\d{10,12}$/.test(timestampRaw) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(supplied)) return json({ error: "invalid_auth_headers" }, 401);
  const timestamp = Number(timestampRaw);
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - timestamp) > 60) return json({ error: "request_expired" }, 401);
  const bodyHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", rawBody)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signingText = [timestampRaw, nonce, request.method, new URL(request.url).pathname, bodyHash].join("\n");
  const signingKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.CORE_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expectedBytes = new Uint8Array(await crypto.subtle.sign("HMAC", signingKey, new TextEncoder().encode(signingText)));
  const expected = Array.from(expectedBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  let difference = expected.length ^ supplied.length;
  for (let index = 0; index < expected.length; index += 1) difference |= expected.charCodeAt(index) ^ supplied.charCodeAt(index);
  if (difference !== 0) return json({ error: "invalid_signature" }, 401);

  let nonceClaimed;
  try { nonceClaimed = await claimInternalNonce(env, nonce); }
  catch { return json({ error: "replay_guard_unavailable" }, 503); }
  if (!nonceClaimed) return json({ error: "request_replayed" }, 409);

  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(rawBody)); }
  catch { return json({ error: "invalid_request" }, 400); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return json({ error: "invalid_request" }, 400);
  const now = new Date().toISOString();

  try {
    if (payload.action === "create") {
      const { review_id, user_id, spawn_id, anime_name, candidates, created_at, expires_at } = payload;
      if (typeof review_id !== "string" || !/^[a-f0-9]{32}$/.test(review_id)
        || typeof user_id !== "string" || !user_id || user_id.length > 128
        || !Number.isSafeInteger(spawn_id) || spawn_id < 0
        || typeof anime_name !== "string" || !anime_name.trim() || anime_name.length > 300
        || !Array.isArray(candidates) || candidates.length < 1 || candidates.length > 30
        || candidates.some((name) => typeof name !== "string" || !name.trim() || name.length > 100)
        || typeof created_at !== "string" || typeof expires_at !== "string"
        || !Number.isFinite(Date.parse(created_at)) || !Number.isFinite(Date.parse(expires_at))
        || Date.parse(expires_at) <= Date.parse(created_at)) return json({ error: "invalid_review_item" }, 400);
      const candidatesJson = JSON.stringify(candidates);
      const inserted = await env.KAGECATCH_DB.prepare(
        "INSERT OR IGNORE INTO manual_review_items (review_id, user_id, spawn_id, anime_name, candidates_json, created_at, expires_at, status, selected_character) SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', NULL WHERE (SELECT COUNT(*) FROM manual_review_items WHERE user_id = ? AND status = 'pending' AND expires_at > ?) < 100"
      ).bind(review_id, user_id, spawn_id, anime_name.trim(), candidatesJson, new Date(created_at).toISOString(), new Date(expires_at).toISOString(), user_id, now).run();
      if (Number(inserted?.meta?.changes || 0) !== 1) {
        const existing = await env.KAGECATCH_DB.prepare(
          "SELECT review_id, user_id, spawn_id, anime_name, candidates_json FROM manual_review_items WHERE review_id = ?"
        ).bind(review_id).first();
        if (existing) {
          const sameLogicalReview = existing.user_id === user_id
            && Number(existing.spawn_id) === spawn_id
            && existing.anime_name === anime_name.trim()
            && existing.candidates_json === candidatesJson;
          if (!sameLogicalReview) return json({ error: "review_id_conflict" }, 409);
          return json({ status: "created", idempotent: true }, 200);
        }
        return json({ error: "pending_queue_limit_reached" }, 429);
      }
      return json({ status: "created" }, 201);
    }

    if (payload.action === "expire") {
      const result = await env.KAGECATCH_DB.prepare(
        "UPDATE manual_review_items SET status = 'expired' WHERE status = 'pending' AND expires_at <= ?"
      ).bind(now).run();
      return json({ expired: Number(result?.meta?.changes || 0) });
    }

    if (payload.action === "list") {
      if (typeof payload.user_id !== "string" || !payload.user_id || payload.user_id.length > 128) return json({ error: "invalid_user_id" }, 400);
      await env.KAGECATCH_DB.prepare(
        "UPDATE manual_review_items SET status = 'expired' WHERE user_id = ? AND status = 'pending' AND expires_at <= ?"
      ).bind(payload.user_id, now).run();
      const result = await env.KAGECATCH_DB.prepare(
        "SELECT review_id, user_id, spawn_id, anime_name, candidates_json, created_at, expires_at, status, selected_character FROM manual_review_items WHERE user_id = ? AND status = 'pending' ORDER BY created_at, review_id LIMIT 100"
      ).bind(payload.user_id).all();
      return json({ items: (result?.results || []).map(reviewRowToItem) });
    }

    if (payload.action === "approve" || payload.action === "reject") {
      const { user_id, review_id } = payload;
      if (typeof user_id !== "string" || !user_id || user_id.length > 128
        || typeof review_id !== "string" || !/^[a-f0-9]{32}$/.test(review_id)) return json({ error: "invalid_review_id" }, 400);
      const row = await env.KAGECATCH_DB.prepare(
        "SELECT review_id, user_id, spawn_id, anime_name, candidates_json, created_at, expires_at, status, selected_character FROM manual_review_items WHERE review_id = ? AND user_id = ?"
      ).bind(review_id, user_id).first();
      if (!row) return json({ error: "review_item_not_found" }, 404);
      if (row.status !== "pending") return json({ error: "review_item_already_resolved" }, 409);
      if (Date.parse(row.expires_at) <= Date.parse(now)) {
        await env.KAGECATCH_DB.prepare(
          "UPDATE manual_review_items SET status = 'expired' WHERE review_id = ? AND user_id = ? AND status = 'pending'"
        ).bind(review_id, user_id).run();
        const expiredRow = await env.KAGECATCH_DB.prepare(
          "SELECT review_id, user_id, spawn_id, anime_name, candidates_json, created_at, expires_at, status, selected_character FROM manual_review_items WHERE review_id = ? AND user_id = ?"
        ).bind(review_id, user_id).first();
        return json({ item: reviewRowToItem(expiredRow) });
      }
      const candidates = JSON.parse(row.candidates_json);
      let selected = null;
      if (payload.action === "approve") {
        if (!Number.isSafeInteger(payload.candidate_index) || payload.candidate_index < 0 || payload.candidate_index >= candidates.length) return json({ error: "candidate_index_out_of_range" }, 400);
        selected = candidates[payload.candidate_index];
      }
      const nextStatus = payload.action === "approve" ? "approved" : "rejected";
      const update = await env.KAGECATCH_DB.prepare(
        "UPDATE manual_review_items SET status = ?, selected_character = ? WHERE review_id = ? AND user_id = ? AND status = 'pending' AND expires_at > ?"
      ).bind(nextStatus, selected, review_id, user_id, now).run();
      if (Number(update?.meta?.changes || 0) !== 1) return json({ error: "review_item_already_resolved" }, 409);
      const updatedRow = await env.KAGECATCH_DB.prepare(
        "SELECT review_id, user_id, spawn_id, anime_name, candidates_json, created_at, expires_at, status, selected_character FROM manual_review_items WHERE review_id = ? AND user_id = ?"
      ).bind(review_id, user_id).first();
      return json({ item: reviewRowToItem(updatedRow) });
    }
    return json({ error: "invalid_action" }, 400);
  } catch {
    return json({ error: "manual_review_store_unavailable" }, 503);
  }
}


function jobRowToItem(r) {
  return {job_id:r.job_id,job_type:r.job_type,payload:JSON.parse(r.payload_json),priority:Number(r.priority),status:r.status,attempts:Number(r.attempts),max_attempts:Number(r.max_attempts),worker_id:r.worker_id??null,lease_until:r.lease_until==null?null:Number(r.lease_until),lease_generation:Number(r.lease_generation)};
}
async function internalJobQueue(request,env) {
  if(request.method!=="POST") return json({error:"method_not_allowed"},405);
  if(!(request.headers.get("content-type")||"").toLowerCase().startsWith("application/json")) return json({error:"unsupported_media_type"},415);
  if(!env.CORE_API_SECRET||String(env.CORE_API_SECRET).length<32||!env.KAGECATCH_DB) return json({error:"storage_not_configured"},503);
  const body=new Uint8Array(await request.arrayBuffer()); if(body.byteLength>65536)return json({error:"request_too_large"},413);
  const ts=request.headers.get("X-KageCatch-Timestamp")||"", nonce=request.headers.get("X-KageCatch-Nonce")||"", sig=request.headers.get("X-KageCatch-Signature")||"";
  if(!/^\d{10,12}$/.test(ts)||!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)||!/^[a-f0-9]{64}$/.test(sig)||Math.abs(Date.now()/1000-Number(ts))>60)return json({error:"invalid_auth_headers"},401);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",body)),b=>b.toString(16).padStart(2,"0")).join("");
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(env.CORE_API_SECRET),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const bytes=new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode([ts,nonce,"POST",new URL(request.url).pathname,hash].join("\n"))));
  const expected=Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join(""); let diff=expected.length^sig.length; for(let i=0;i<expected.length;i++)diff|=expected.charCodeAt(i)^sig.charCodeAt(i); if(diff)return json({error:"invalid_signature"},401);
  let nonceClaimed;
  try { nonceClaimed = await claimInternalNonce(env, nonce); }
  catch { return json({ error: "replay_guard_unavailable" }, 503); }
  if (!nonceClaimed) return json({ error: "request_replayed" }, 409);
  let p; try{p=JSON.parse(new TextDecoder().decode(body));}catch{return json({error:"invalid_request"},400);} if(!p||typeof p!=="object"||Array.isArray(p))return json({error:"invalid_request"},400);
  const now=Date.now()/1000, db=env.KAGECATCH_DB;
  try {
    if (p.action === "admit_catch") {
      if (typeof p.user_id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(p.user_id)
        || typeof p.source !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(p.source)
        || typeof p.dedupe_key !== "string" || !p.dedupe_key || p.dedupe_key.length > 256
        || /[\u0000-\u001f\u007f-\u009f]/.test(p.dedupe_key)
        || !Number.isSafeInteger(p.max_attempts) || p.max_attempts < 1 || p.max_attempts > 1000000
        || typeof p.window_seconds !== "number" || !Number.isFinite(p.window_seconds)
        || p.window_seconds <= 0 || p.window_seconds > 31536000) {
        return json({ error: "invalid_catch_admission" }, 400);
      }
      const cutoff = now - p.window_seconds;
      const inserted = await db.prepare(
        "INSERT INTO catch_admission_attempts(dedupe_key,user_id,source,attempted_at) " +
        "SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM catch_admission_attempts WHERE dedupe_key=?) " +
        "AND (SELECT COUNT(*) FROM catch_admission_attempts WHERE user_id=? AND source=? AND attempted_at>?) < ? " +
        "ON CONFLICT(dedupe_key) DO NOTHING"
      ).bind(p.dedupe_key, p.user_id, p.source, now, p.dedupe_key, p.user_id, p.source, cutoff, p.max_attempts).run();
      if (Number(inserted?.meta?.changes || 0) === 1) return json({ status: "admitted" }, 201);
      const duplicate = await db.prepare(
        "SELECT 1 AS found FROM catch_admission_attempts WHERE dedupe_key=?"
      ).bind(p.dedupe_key).first();
      return json({ status: duplicate ? "duplicate" : "quota_blocked" });
    }
    if(p.action==="enqueue") {
      if(typeof p.job_type!=="string"||!p.job_type.trim()||p.job_type.length>128||!p.payload||typeof p.payload!=="object"||Array.isArray(p.payload)||!Number.isSafeInteger(p.priority??0)||!Number.isSafeInteger(p.max_attempts??3)||(p.max_attempts??3)<1||(p.max_attempts??3)>20||(p.run_after!=null&&(typeof p.run_after!=="number"||!Number.isFinite(p.run_after)))||(p.idempotency_key!=null&&(typeof p.idempotency_key!=="string"||!p.idempotency_key.trim()||p.idempotency_key.length>256)))return json({error:"invalid_job"},400);
      const jid=crypto.randomUUID().replace(/-/g,""), pj=JSON.stringify(p.payload), ins=await db.prepare("INSERT OR IGNORE INTO catch_jobs(job_id,job_type,payload_json,priority,status,max_attempts,idempotency_key,run_after,created_at,updated_at) VALUES(?,?,?,?, 'queued',?,?,?,?,?)").bind(jid,p.job_type.trim(),pj,p.priority??0,p.max_attempts??3,p.idempotency_key??null,p.run_after??now,now,now).run();
      let row=Number(ins?.meta?.changes||0)===1?await db.prepare("SELECT * FROM catch_jobs WHERE job_id=?").bind(jid).first():p.idempotency_key?await db.prepare("SELECT * FROM catch_jobs WHERE idempotency_key=?").bind(p.idempotency_key).first():null;
      if(row&&(row.job_type!==p.job_type.trim()||row.payload_json!==pj))return json({error:"idempotency_conflict"},409); if(!row)return json({error:"job_insert_failed"},503); return json({job:jobRowToItem(row)},ins?.meta?.changes?201:200);
    }
    if(p.action==="claim") {
      if(typeof p.worker_id!=="string"||!p.worker_id.trim()||p.worker_id.length>128||typeof (p.lease_seconds??60)!=="number"||(p.lease_seconds??60)<1||(p.lease_seconds??60)>3600||(p.job_types!=null&&(!Array.isArray(p.job_types)||!p.job_types.length||p.job_types.some(t=>typeof t!=="string"))))return json({error:"invalid_claim"},400);
      const types=p.job_types??[], filter=types.length?` AND job_type IN (${types.map(()=>"?").join(",")})`:"";
      const result=await db.prepare(`UPDATE catch_jobs SET status='running',attempts=attempts+1,lease_generation=lease_generation+1,worker_id=?,lease_until=?,updated_at=? WHERE job_id=(SELECT job_id FROM catch_jobs WHERE status='queued' AND run_after<=?${filter} ORDER BY priority DESC,created_at ASC LIMIT 1) AND status='queued' RETURNING *`).bind(p.worker_id,now+(p.lease_seconds??60),now,now,...types).all();
      return json({job:result?.results?.[0]?jobRowToItem(result.results[0]):null});
    }
    if(p.action==="recover_expired"){const r=await db.prepare("UPDATE catch_jobs SET status=CASE WHEN attempts>=max_attempts THEN 'dead' ELSE 'queued' END,worker_id=NULL,lease_until=NULL,run_after=?,updated_at=? WHERE status='running' AND lease_until<=?").bind(now,now,now).run();return json({recovered:Number(r?.meta?.changes||0)});}
    if(p.action==="count"){if(!["pending","dead"].includes(p.kind))return json({error:"invalid_count_kind"},400);const r=await db.prepare(p.kind==="dead"?"SELECT COUNT(*) count FROM catch_jobs WHERE status='dead'":"SELECT COUNT(*) count FROM catch_jobs WHERE status IN ('queued','running')").first();return json({count:Number(r?.count||0)});}
    if(["complete","dead_letter","renew","fail"].includes(p.action)) {
      if(typeof p.job_id!=="string"||! /^[a-f0-9]{32}$/.test(p.job_id)||typeof p.worker_id!=="string"||!Number.isSafeInteger(p.lease_generation)||p.lease_generation<1)return json({error:"invalid_lease"},400);
      const row=await db.prepare("SELECT attempts,max_attempts FROM catch_jobs WHERE job_id=? AND status='running' AND worker_id=? AND lease_generation=? AND lease_until>?").bind(p.job_id,p.worker_id,p.lease_generation,now).first(); if(!row)return json({error:"lease_not_owned"},409);
      if(p.action==="renew"){const until=now+(p.lease_seconds??60);if(until<=now||until>now+3600)return json({error:"invalid_lease"},400);const r=await db.prepare("UPDATE catch_jobs SET lease_until=?,updated_at=? WHERE job_id=? AND status='running' AND worker_id=? AND lease_generation=? AND lease_until>?").bind(until,now,p.job_id,p.worker_id,p.lease_generation,now).run();if(Number(r?.meta?.changes||0)!==1)return json({error:"lease_not_owned"},409);return json({lease_until:until});}
      let status=p.action==="complete"?"completed":p.action==="dead_letter"?"dead":Number(row.attempts)>=Number(row.max_attempts)?"dead":"queued";const delay=p.action==="fail"?(p.retry_delay??0):0;if(typeof delay!=="number"||!Number.isFinite(delay)||delay<0||delay>86400)return json({error:"invalid_retry_delay"},400);
      const r=await db.prepare("UPDATE catch_jobs SET status=?,worker_id=NULL,lease_until=NULL,run_after=?,updated_at=? WHERE job_id=? AND status='running' AND worker_id=? AND lease_generation=? AND lease_until>?").bind(status,now+delay,now,p.job_id,p.worker_id,p.lease_generation,now).run();if(Number(r?.meta?.changes||0)!==1)return json({error:"lease_not_owned"},409);return json({status});
    }
    return json({error:"invalid_action"},400);
  } catch { return json({error:"job_queue_unavailable"},503); }
}


async function internalSessionStore(request, env) {
  const pathname = new URL(request.url).pathname;
  const listUsers = pathname === "/internal/session-store/users";
  const match = pathname.match(/^\/internal\/session-store\/([1-9][0-9]{0,15})$/);
  if (!match && !listUsers) return json({ error: "not_found" }, 404);
  if (listUsers ? request.method !== "GET" : !["GET", "PUT", "DELETE"].includes(request.method)) return json({ error: "method_not_allowed" }, 405);
  if (!env.CORE_API_SECRET || String(env.CORE_API_SECRET).length < 32) return json({ error: "storage_auth_not_configured" }, 503);
  if (!env.KAGECATCH_DB) return json({ error: "storage_not_configured" }, 503);
  const userId = match?.[1];
  if (!listUsers && Number(userId) > (2 ** 52 - 1)) return json({ error: "invalid_user_id" }, 400);
  let rawBody;
  try { rawBody = new Uint8Array(await request.arrayBuffer()); } catch { return json({ error: "invalid_request" }, 400); }
  if (rawBody.byteLength > 16 * 1024) return json({ error: "request_too_large" }, 413);
  if (request.method === "PUT" && !(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return json({ error: "unsupported_media_type" }, 415);
  if (request.method !== "PUT" && rawBody.byteLength !== 0) return json({ error: "unexpected_request_body" }, 400);
  const timestampRaw = request.headers.get("X-KageCatch-Timestamp") || "";
  const nonce = request.headers.get("X-KageCatch-Nonce") || "";
  const supplied = request.headers.get("X-KageCatch-Signature") || "";
  if (!/^\d{10,12}$/.test(timestampRaw) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(supplied)) return json({ error: "invalid_auth_headers" }, 401);
  const timestamp = Number(timestampRaw);
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > 60) return json({ error: "request_expired" }, 401);
  const bodyHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", rawBody)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signingText = [timestampRaw, nonce, request.method, new URL(request.url).pathname, bodyHash].join("\n");
  const signingKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.CORE_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expectedBytes = new Uint8Array(await crypto.subtle.sign("HMAC", signingKey, new TextEncoder().encode(signingText)));
  const expected = Array.from(expectedBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  let difference = expected.length ^ supplied.length;
  for (let index = 0; index < expected.length; index += 1) difference |= expected.charCodeAt(index) ^ supplied.charCodeAt(index);
  if (difference !== 0) return json({ error: "invalid_signature" }, 401);
  let nonceClaimed;
  try { nonceClaimed = await claimInternalNonce(env, nonce); }
  catch { return json({ error: "replay_guard_unavailable" }, 503); }
  if (!nonceClaimed) return json({ error: "request_replayed" }, 409);
  if (listUsers) {
    if (rawBody.byteLength !== 0) return json({ error: "unexpected_request_body" }, 400);
    try {
      const result = await env.KAGECATCH_DB.prepare(
        "SELECT user_id FROM telegram_sessions ORDER BY user_id"
      ).all();
      const users = (result?.results || []).map((row) => String(row.user_id));
      return json({ users });
    } catch {
      return json({ error: "session_store_unavailable" }, 503);
    }
  }
  let payload = null;
  if (rawBody.byteLength) {
    try { payload = JSON.parse(new TextDecoder().decode(rawBody)); }
    catch { return json({ error: "invalid_request" }, 400); }
  }
  try {
    if (request.method === "PUT") {
      const ciphertext = payload?.ciphertext;
      if (typeof ciphertext !== "string" || ciphertext.length < 16 || ciphertext.length > 16384 || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)) return json({ error: "invalid_ciphertext" }, 400);
      await env.KAGECATCH_DB.prepare(
        "INSERT INTO telegram_sessions (user_id, encrypted_session, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET encrypted_session=excluded.encrypted_session, updated_at=CURRENT_TIMESTAMP"
      ).bind(userId, ciphertext).run();
      return json({ status: "stored" });
    }
    if (request.method === "GET") {
      const row = await env.KAGECATCH_DB.prepare("SELECT encrypted_session FROM telegram_sessions WHERE user_id = ?").bind(userId).first();
      if (!row) return json({ error: "session_not_found" }, 404);
      return json({ ciphertext: row.encrypted_session });
    }
    await env.KAGECATCH_DB.prepare("DELETE FROM telegram_sessions WHERE user_id = ?").bind(userId).run();
    return json({ status: "deleted" });
  } catch {
    return json({ error: "session_store_unavailable" }, 503);
  }
}

async function internalAuthChallengeStore(request, env) {
  const match = new URL(request.url).pathname.match(/^\/internal\/auth-challenge\/([1-9][0-9]{0,15})$/);
  if (!match) return json({ error: "not_found" }, 404);
  if (!["GET", "PUT", "DELETE"].includes(request.method)) return json({ error: "method_not_allowed" }, 405);
  if (!env.CORE_API_SECRET || String(env.CORE_API_SECRET).length < 32) return json({ error: "storage_auth_not_configured" }, 503);
  if (!env.KAGECATCH_DB) return json({ error: "storage_not_configured" }, 503);
  const userId = match[1];
  if (Number(userId) > (2 ** 52 - 1)) return json({ error: "invalid_user_id" }, 400);
  let rawBody;
  try { rawBody = new Uint8Array(await request.arrayBuffer()); } catch { return json({ error: "invalid_request" }, 400); }
  if (rawBody.byteLength > 16 * 1024) return json({ error: "request_too_large" }, 413);
  if (request.method === "PUT" && !(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) return json({ error: "unsupported_media_type" }, 415);
  if (request.method !== "PUT" && rawBody.byteLength !== 0) return json({ error: "unexpected_request_body" }, 400);
  const timestampRaw = request.headers.get("X-KageCatch-Timestamp") || "";
  const nonce = request.headers.get("X-KageCatch-Nonce") || "";
  const supplied = request.headers.get("X-KageCatch-Signature") || "";
  if (!/^\d{10,12}$/.test(timestampRaw) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(supplied)) return json({ error: "invalid_auth_headers" }, 401);
  const timestamp = Number(timestampRaw);
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - timestamp) > 60) return json({ error: "request_expired" }, 401);
  const bodyHash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", rawBody)), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const signingText = [timestampRaw, nonce, request.method, new URL(request.url).pathname, bodyHash].join("\n");
  const signingKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.CORE_API_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const expectedBytes = new Uint8Array(await crypto.subtle.sign("HMAC", signingKey, new TextEncoder().encode(signingText)));
  const expected = Array.from(expectedBytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  let difference = expected.length ^ supplied.length;
  for (let index = 0; index < expected.length; index += 1) difference |= expected.charCodeAt(index) ^ supplied.charCodeAt(index);
  if (difference !== 0) return json({ error: "invalid_signature" }, 401);
  let nonceClaimed;
  try { nonceClaimed = await claimInternalNonce(env, nonce); }
  catch { return json({ error: "replay_guard_unavailable" }, 503); }
  if (!nonceClaimed) return json({ error: "request_replayed" }, 409);
  let payload = null;
  if (rawBody.byteLength) {
    try { payload = JSON.parse(new TextDecoder().decode(rawBody)); }
    catch { return json({ error: "invalid_request" }, 400); }
  }
  try {
    if (request.method === "PUT") {
      const ciphertext = payload?.ciphertext;
      if (typeof ciphertext !== "string" || ciphertext.length < 16 || ciphertext.length > 16384 || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)) return json({ error: "invalid_ciphertext" }, 400);
      await env.KAGECATCH_DB.prepare(
        "INSERT INTO telegram_auth_challenges (user_id, encrypted_payload, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET encrypted_payload=excluded.encrypted_payload, updated_at=CURRENT_TIMESTAMP"
      ).bind(userId, ciphertext).run();
      return json({ status: "stored" });
    }
    if (request.method === "GET") {
      const row = await env.KAGECATCH_DB.prepare("SELECT encrypted_payload FROM telegram_auth_challenges WHERE user_id = ?").bind(userId).first();
      if (!row) return json({ error: "challenge_not_found" }, 404);
      return json({ ciphertext: row.encrypted_payload });
    }
    await env.KAGECATCH_DB.prepare("DELETE FROM telegram_auth_challenges WHERE user_id = ?").bind(userId).run();
    return json({ status: "deleted" });
  } catch {
    return json({ error: "auth_challenge_store_unavailable" }, 503);
  }
}


export default {
  async scheduled(controller, env, ctx) {
    if (controller?.cron !== "*/10 * * * *") {
      return { skipped: true, reason: "not_render_keepalive_schedule" };
    }
    if (env?.KAGECATCH_DB) {
      const cleanup = cleanupExpiredReplayNonces(env.KAGECATCH_DB)
        .then((deleted) => {
          if (deleted > 0) console.log(JSON.stringify({ event: "replay_nonce_cleanup", deleted }));
        })
        .catch((error) => {
          console.warn(JSON.stringify({
            event: "replay_nonce_cleanup_failed",
            error_name: typeof error?.name === "string" ? error.name.slice(0, 64) : "Error",
          }));
        });
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(cleanup);
      else await cleanup;
    }
    const webhook = await ensureTelegramWebhook({
      env,
      telegramApi: (method, payload) => telegramApi(env, method, payload),
    });
    console.log(JSON.stringify({ event: "telegram_webhook_reconcile", status: webhook.status, stage: webhook.stage ?? null }));
    return keepRenderCoreWarm(env, controller);
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/admin/setup-webhook") return manualWebhookSetup(request, env);
    if (url.pathname === "/health" && request.method === "GET") return health(env);
    if (url.pathname === "/internal/panel-requests") {
      return enqueuePanelRequestAndDispatch(
        request,
        env,
        ctx,
        (method, payload) => telegramApi(env, method, payload),
      );
    }
    if (url.pathname === "/internal/manual-review") return internalManualReviewStore(request, env);
    if (url.pathname === "/internal/job-queue") return internalJobQueue(request, env);
    if (url.pathname === "/internal/character-recognition") return handleCharacterRecognition(request, env);
    if (url.pathname.startsWith("/internal/session-store/")) return internalSessionStore(request, env);
    if (url.pathname.startsWith("/internal/auth-challenge/")) return internalAuthChallengeStore(request, env);
    if (url.pathname === WEBHOOK_PATH) return handleWebhook(request, env);
    return json({ error: "not_found" }, 404);
  },
};