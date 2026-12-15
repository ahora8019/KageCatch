import { claimInternalNonce } from "./replay_nonce.mjs";

const MODEL_ID = "@cf/meta/llama-4-scout-17b-16e-instruct";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_REQUEST_BYTES = Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 32 * 1024;
const MEDIA_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

const PROMPT = [
  "Identify the single most clearly visible named anime character in this image.",
  "Use visual evidence from the character itself, not the anime title, scene, watermark, subtitles, or surrounding text.",
  "If the image is ambiguous, contains multiple equally plausible characters, or no character can be named reliably, return null.",
  "Return only the required JSON object.",
].join(" ");

const RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    character_name: { type: ["string", "null"] },
  },
  required: ["character_name"],
  additionalProperties: false,
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function validCharacterName(value) {
  return typeof value === "string"
    && value.trim().length > 0
    && value.trim().length <= 100
    && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

async function verifyInternalRequest(request, env, rawBody) {
  if (!env.CORE_API_SECRET || String(env.CORE_API_SECRET).length < 32) {
    return { ok: false, response: json({ error: "storage_auth_not_configured" }, 503) };
  }

  const timestampRaw = request.headers.get("X-KageCatch-Timestamp") || "";
  const nonce = request.headers.get("X-KageCatch-Nonce") || "";
  const supplied = request.headers.get("X-KageCatch-Signature") || "";
  if (!/^\d{10,12}$/.test(timestampRaw)
    || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)
    || !/^[a-f0-9]{64}$/.test(supplied)) {
    return { ok: false, response: json({ error: "invalid_auth_headers" }, 401) };
  }

  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestampRaw)) > 60) {
    return { ok: false, response: json({ error: "request_expired" }, 401) };
  }

  const bodyHash = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", rawBody)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  const signingText = [
    timestampRaw,
    nonce,
    request.method.toUpperCase(),
    new URL(request.url).pathname,
    bodyHash,
  ].join("\n");
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(env.CORE_API_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signatureBytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingText)),
  );
  const expected = Array.from(
    signatureBytes,
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
  let difference = expected.length ^ supplied.length;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= expected.charCodeAt(index) ^ supplied.charCodeAt(index);
  }
  if (difference !== 0) {
    return { ok: false, response: json({ error: "invalid_signature" }, 401) };
  }

  try {
    if (!await claimInternalNonce(env, nonce)) {
      return { ok: false, response: json({ error: "request_replayed" }, 409) };
    }
  } catch {
    return { ok: false, response: json({ error: "replay_guard_unavailable" }, 503) };
  }

  return { ok: true };
}

export async function handleCharacterRecognition(request, env) {
  if (request.method !== "POST") {
    return json({ error: "method_not_allowed" }, 405);
  }
  if (!(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json")) {
    return json({ error: "unsupported_media_type" }, 415);
  }
  if (!env.KAGECATCH_DB) {
    return json({ error: "storage_not_configured" }, 503);
  }
  if (!env.AI || typeof env.AI.run !== "function") {
    return json({ error: "vision_model_unavailable" }, 503);
  }

  const declaredLength = Number(request.headers.get("content-length") || 0);
  if (declaredLength > MAX_REQUEST_BYTES) {
    return json({ error: "request_too_large" }, 413);
  }

  let rawBody;
  try {
    rawBody = new Uint8Array(await request.arrayBuffer());
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (rawBody.byteLength > MAX_REQUEST_BYTES) {
    return json({ error: "request_too_large" }, 413);
  }

  const auth = await verifyInternalRequest(request, env, rawBody);
  if (!auth.ok) return auth.response;

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(rawBody));
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
    || Object.keys(payload).some((key) => !["image_base64", "media_type"].includes(key))) {
    return json({ error: "invalid_request" }, 400);
  }

  const imageBase64 = payload.image_base64;
  const mediaType = payload.media_type;
  if (typeof imageBase64 !== "string"
    || imageBase64.length === 0
    || imageBase64.length % 4 !== 0
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(imageBase64)
    || !MEDIA_TYPES.has(mediaType)) {
    return json({ error: "invalid_image" }, 400);
  }

  const padding = imageBase64.endsWith("==") ? 2 : imageBase64.endsWith("=") ? 1 : 0;
  const imageBytes = (imageBase64.length / 4) * 3 - padding;
  if (imageBytes < 8) return json({ error: "invalid_image" }, 400);
  if (imageBytes > MAX_IMAGE_BYTES) return json({ error: "image_too_large" }, 413);

  let inference;
  try {
    inference = await env.AI.run(MODEL_ID, {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: PROMPT },
          {
            type: "image_url",
            image_url: { url: "data:" + mediaType + ";base64," + imageBase64 },
          },
        ],
      }],
      guided_json: RESPONSE_SCHEMA,
      temperature: 0,
      max_tokens: 64,
    });
  } catch {
    return json({ error: "vision_inference_unavailable" }, 503);
  }

  const rawOutput = inference && typeof inference.response === "string"
    ? inference.response
    : null;
  if (rawOutput === null) {
    return json({ error: "vision_response_invalid" }, 503);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawOutput);
  } catch {
    return json({ error: "vision_response_invalid" }, 503);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, "character_name")) {
    return json({ error: "vision_response_invalid" }, 503);
  }

  const name = parsed.character_name;
  if (name === null) return json({ character_name: null });
  if (!validCharacterName(name)) {
    return json({ error: "vision_response_invalid" }, 503);
  }

  // This endpoint returns an untrusted suggestion only. It never grants identity
  // status, confidence, consent, or permission to issue a Catch command.
  return json({ character_name: name.trim() });
}
