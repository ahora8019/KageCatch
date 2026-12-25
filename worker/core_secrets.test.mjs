import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  getCoreSecrets,
  signCoreHmac,
  verifyCoreHmac,
  verifyCoreSecretValue,
  encryptAuthState,
  decryptAuthState,
} from "./core_secrets.mjs";

const CURRENT = "current-core-worker-secret-with-32-bytes";
const PREVIOUS = "previous-core-worker-secret-with-32-bytes";
const SIGNING_TEXT = "1700000000\n0123456789abcdef0123456789abcdef\nPOST\n/internal/session-store/1001\n" + "a".repeat(64);

function signature(secret, text = SIGNING_TEXT) {
  return createHmac("sha256", secret).update(text).digest("hex");
}

test("Core secret configuration requires a strong current key and rejects a malformed previous key", () => {
  assert.deepEqual(getCoreSecrets({ CORE_API_SECRET: CURRENT }), [CURRENT]);
  assert.deepEqual(getCoreSecrets({ CORE_API_SECRET: CURRENT, CORE_API_SECRET_PREVIOUS: PREVIOUS }), [CURRENT, PREVIOUS]);
  assert.deepEqual(getCoreSecrets({ CORE_API_SECRET: CURRENT, CORE_API_SECRET_PREVIOUS: CURRENT }), [CURRENT]);
  assert.equal(getCoreSecrets({ CORE_API_SECRET: "too-short" }), null);
  assert.equal(getCoreSecrets({ CORE_API_SECRET: CURRENT, CORE_API_SECRET_PREVIOUS: "short" }), null);
  assert.equal(getCoreSecrets({ CORE_API_SECRET_PREVIOUS: PREVIOUS }), null);
});

test("inbound HMAC verification accepts current and previous keys and rejects unknown keys", async () => {
  const env = { CORE_API_SECRET: CURRENT, CORE_API_SECRET_PREVIOUS: PREVIOUS };
  assert.equal(await verifyCoreHmac(SIGNING_TEXT, signature(CURRENT), env), true);
  assert.equal(await verifyCoreHmac(SIGNING_TEXT, signature(PREVIOUS), env), true);
  assert.equal(await verifyCoreHmac(SIGNING_TEXT, signature("unrecognized-secret-value-with-32-bytes"), env), false);
  assert.equal(await verifyCoreHmac(SIGNING_TEXT, "not-a-signature", env), false);
});

test("outbound Worker signatures always use the current key", async () => {
  const env = { CORE_API_SECRET: CURRENT, CORE_API_SECRET_PREVIOUS: PREVIOUS };
  const actual = await signCoreHmac(SIGNING_TEXT, env);
  assert.equal(actual, signature(CURRENT));
  assert.notEqual(actual, signature(PREVIOUS));
});

test("Core bearer verification accepts the current or previous key without changing Telegram webhook verification", async () => {
  const env = { CORE_API_SECRET: CURRENT, CORE_API_SECRET_PREVIOUS: PREVIOUS };
  assert.equal(await verifyCoreSecretValue(CURRENT, env), true);
  assert.equal(await verifyCoreSecretValue(PREVIOUS, env), true);
  assert.equal(await verifyCoreSecretValue("unknown-core-secret-with-32-bytes", env), false);
  assert.equal(await verifyCoreSecretValue(PREVIOUS, { CORE_API_SECRET: CURRENT }), false);
  assert.equal(await verifyCoreSecretValue(PREVIOUS, { CORE_API_SECRET: CURRENT, CORE_API_SECRET_PREVIOUS: "weak" }), false);
});

test("AES-GCM preserves legacy pending OTP/2FA state across the key overlap", async () => {
  const telegramUserId = 7135051954;
  const state = { stage: "code", code: "48291", expiresAt: Date.now() + 120000 };
  const legacyEnvelope = await encryptAuthState(telegramUserId, state, { CORE_API_SECRET: PREVIOUS });
  assert.deepEqual(Object.keys(legacyEnvelope).sort(), ["ciphertext", "expiresAt", "iv"]);

  const overlapEnv = { CORE_API_SECRET: CURRENT, CORE_API_SECRET_PREVIOUS: PREVIOUS };
  assert.deepEqual(await decryptAuthState(telegramUserId, legacyEnvelope, overlapEnv), state);

  const rotatedEnvelope = await encryptAuthState(telegramUserId, state, overlapEnv);
  assert.deepEqual(await decryptAuthState(telegramUserId, rotatedEnvelope, overlapEnv), state);
  await assert.rejects(decryptAuthState(telegramUserId + 1, legacyEnvelope, overlapEnv));
  await assert.rejects(decryptAuthState(telegramUserId, legacyEnvelope, { CORE_API_SECRET: CURRENT }));
});

test("AES-GCM state writes fail closed when the overlap configuration is malformed", async () => {
  const state = { stage: "code", code: "12345", expiresAt: Date.now() + 120000 };
  await assert.rejects(encryptAuthState(12345, state, {
    CORE_API_SECRET: CURRENT,
    CORE_API_SECRET_PREVIOUS: "weak",
  }));
});
