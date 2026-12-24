export const EXPECTED_WEBHOOK_URL = "https://kagecatch-control.ahora-project.workers.dev/webhook";

function isValidSecretToken(value) {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= 256
    && /^[A-Za-z0-9_-]+$/.test(value);
}

/** Reconcile the webhook through the caller-supplied Telegram safety boundary. */
export async function ensureTelegramWebhook({ env, telegramApi, expectedUrl = EXPECTED_WEBHOOK_URL }) {
  if (typeof env?.TELEGRAM_BOT_TOKEN !== "string" || !env.TELEGRAM_BOT_TOKEN
    || !isValidSecretToken(env.TELEGRAM_WEBHOOK_SECRET)
    || typeof telegramApi !== "function"
    || typeof expectedUrl !== "string"
    || !expectedUrl.startsWith("https://")) {
    return { status: "not_configured" };
  }

  let current;
  try { current = await telegramApi("getWebhookInfo"); }
  catch { return { status: "failed", stage: "get_webhook_info" }; }
  if (!current || typeof current.url !== "string") return { status: "failed", stage: "get_webhook_info" };
  if (current.url === expectedUrl) return { status: "already_configured" };

  try {
    const configured = await telegramApi("setWebhook", {
      url: expectedUrl,
      secret_token: env.TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: false,
    });
    if (configured !== true) return { status: "failed", stage: "set_webhook" };
  } catch {
    return { status: "failed", stage: "set_webhook" };
  }

  try {
    const verified = await telegramApi("getWebhookInfo");
    if (verified?.url !== expectedUrl) return { status: "failed", stage: "verify_webhook" };
    return { status: "configured", verified: true };
  } catch {
    return { status: "failed", stage: "verify_webhook" };
  }
}
