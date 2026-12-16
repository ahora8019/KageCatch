import test from "node:test";
import assert from "node:assert/strict";
import { handlePanelCallback } from "./panel_queue.mjs";

function setup(aggregates) {
  const requestId = "a".repeat(32);
  const db = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          if (sql.startsWith("SELECT request_id")) return {
            request_id: requestId,
            owner_id: "12345",
            chat_id: "-100123456",
            panel_message_id: 444,
            status: "completed",
            expires_at: "2999-01-01 00:00:00",
          };
          return null;
        },
        async all() { return { results: aggregates }; },
      };
    },
  };
  const env = { KAGECATCH_DB: db };
  const calls = [];
  const telegram = async (_env, method, payload) => calls.push({ method, payload });
  const callback = {
    id: "cb-stats-invalid",
    from: { id: 12345 },
    message: { chat: { id: -100123456 }, message_id: 444 },
    data: "kp:" + requestId + ":stats",
  };
  return { env, calls, telegram, callback };
}

for (const [name, aggregates] of [
  ["negative counts", [{ status: "pending", total: -1 }]],
  ["fractional counts", [{ status: "pending", total: 1.5 }]],
  ["unsafe integer counts", [{ status: "pending", total: Number.MAX_SAFE_INTEGER + 1 }]],
  ["unknown statuses", [{ status: "mystery", total: 1 }]],
  ["non-numeric counts", [{ status: "pending", total: "not-a-number" }]],
]) {
  test("stats callback fails closed for " + name, async () => {
    const { env, calls, telegram, callback } = setup(aggregates);
    await handlePanelCallback(callback, env, telegram);
    const edit = calls.find((call) => call.method === "editMessageText");
    assert.ok(edit);
    assert.match(edit.payload.text, /دریافت آمار از پایگاه داده ممکن نشد/);
    assert.doesNotMatch(edit.payload.text, /ثبت‌شده:|تکمیل:/);
  });
}
