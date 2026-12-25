const encoder = new TextEncoder();
const HMAC_ALGORITHM = { name: "HMAC", hash: "SHA-256" };

export function getCoreSecrets(env) {
  const current = typeof env?.CORE_API_SECRET === "string" ? env.CORE_API_SECRET : "";
  const previous = typeof env?.CORE_API_SECRET_PREVIOUS === "string" ? env.CORE_API_SECRET_PREVIOUS : "";
  if (encoder.encode(current).byteLength < 32) return null;
  if (previous && encoder.encode(previous).byteLength < 32) return null;
  return [...new Set(previous ? [current, previous] : [current])];
}

function constantTimeStringEqual(left, right) {
  const a = typeof left === "string" ? left : "";
  const b = typeof right === "string" ? right : "";
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}

async function hmacHex(secret, signingText) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), HMAC_ALGORITHM, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signingText)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function signCoreHmac(signingText, env) {
  const secrets = getCoreSecrets(env);
  if (!secrets) throw new Error("core_auth_not_configured");
  return hmacHex(env.CORE_API_SECRET, signingText);
}

export async function verifyCoreHmac(signingText, supplied, env) {
  const secrets = getCoreSecrets(env);
  if (!secrets) return false;
  let matched = 0;
  for (const secret of secrets) {
    const expected = await hmacHex(secret, signingText);
    matched |= Number(constantTimeStringEqual(expected, supplied));
  }
  return matched === 1;
}

export async function verifyCoreSecretValue(provided, env) {
  const secrets = getCoreSecrets(env);
  if (!secrets || typeof provided !== "string" || !provided) return false;
  const suppliedDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(provided)));
  let matched = 0;
  for (const secret of secrets) {
    const expectedDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(secret)));
    let difference = suppliedDigest.length ^ expectedDigest.length;
    for (let index = 0; index < suppliedDigest.length; index += 1) {
      difference |= suppliedDigest[index] ^ expectedDigest[index];
    }
    matched |= Number(difference === 0);
  }
  return matched === 1;
}

async function deriveAuthStateKey(secret, usages) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, usages);
}

export async function encryptAuthState(telegramUserId, state, env) {
  const secrets = getCoreSecrets(env);
  if (!secrets || !state || !Number.isSafeInteger(state.expiresAt)) {
    throw new Error("auth_state_encryption_not_configured");
  }
  const key = await deriveAuthStateKey(env.CORE_API_SECRET, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = encoder.encode(String(telegramUserId));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    key,
    encoder.encode(JSON.stringify(state)),
  );
  return {
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(ciphertext)),
    expiresAt: state.expiresAt,
  };
}

export async function decryptAuthState(telegramUserId, encrypted, env) {
  const secrets = getCoreSecrets(env);
  if (!secrets || !encrypted || !Array.isArray(encrypted.iv) || !Array.isArray(encrypted.ciphertext)) {
    throw new Error("auth_state_decryption_not_configured");
  }
  const iv = new Uint8Array(encrypted.iv);
  const ciphertext = new Uint8Array(encrypted.ciphertext);
  const additionalData = encoder.encode(String(telegramUserId));
  let plaintext = null;
  for (const secret of secrets) {
    try {
      const key = await deriveAuthStateKey(secret, ["decrypt"]);
      plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, ciphertext);
      break;
    } catch {
      // Existing records may still be encrypted with the previous key.
    }
  }
  if (!plaintext) throw new Error("auth_state_decryption_failed");
  try {
    return JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    throw new Error("auth_state_payload_invalid");
  }
}
