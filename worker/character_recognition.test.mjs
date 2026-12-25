import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import worker from "./index.mjs";

const SECRET = "worker-character-test-secret-with-32-bytes";

function createReplayDb() {
  const values = new Map();
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...items) { args = items; return this; },
        async first() {
          if (!sql.startsWith("INSERT INTO internal_request_nonces")) {
            throw new Error("unexpected query");
          }
          const [nonce, expiresAt, createdAt, now] = args;
          const current = values.get(nonce);
          if (current && current.expires_at_ms > now) return null;
          values.set(nonce, { nonce, expires_at_ms: expiresAt, created_at_ms: createdAt });
          return { nonce };
        },
      };
    },
  };
}

function signedRequest(payload, nonce = "character-recognition-nonce-01", secret = SECRET) {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const signingText = [
    timestamp, nonce, "POST", "/internal/character-recognition", bodyHash,
  ].join("\n");
  const signature = createHmac("sha256", secret).update(signingText).digest("hex");
  return new Request("https://kagecatch-control.ahora-project.workers.dev/internal/character-recognition", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-KageCatch-Timestamp": timestamp,
      "X-KageCatch-Nonce": nonce,
      "X-KageCatch-Signature": signature,
    },
    body,
  });
}

test("internal character recognition returns a review suggestion without confidence", async () => {
  let modelInput;
  const env = {
    CORE_API_SECRET: SECRET,
    KAGECATCH_DB: createReplayDb(),
    AI: {
      async run(model, input) {
        modelInput = { model, input };
        return { response: JSON.stringify({ character_name: "Sakura Haruno" }) };
      },
    },
  };

  const response = await worker.fetch(
    signedRequest({ image_base64: "aGVsbG8gd29ybGQ=", media_type: "image/jpeg" }),
    env,
    {},
  );
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(data, { character_name: "Sakura Haruno" });
  assert.equal(modelInput.model, "@cf/meta/llama-4-scout-17b-16e-instruct");
  assert.equal(modelInput.input.temperature, 0);
  assert.equal(
    modelInput.input.messages[0].content[1].image_url.url,
    "data:image/jpeg;base64,aGVsbG8gd29ybGQ=",
  );
  assert.equal(Object.hasOwn(data, "confidence"), false);
});

test("internal character recognition rejects replayed signed requests", async () => {
  let inferenceCalls = 0;
  const env = {
    CORE_API_SECRET: SECRET,
    KAGECATCH_DB: createReplayDb(),
    AI: {
      async run() {
        inferenceCalls += 1;
        return { response: JSON.stringify({ character_name: null }) };
      },
    },
  };
  const makeRequest = () => signedRequest(
    { image_base64: "aGVsbG8gd29ybGQ=", media_type: "image/jpeg" },
    "same-character-recognition-nonce-0001",
  );

  assert.equal((await worker.fetch(makeRequest(), env, {})).status, 200);
  const duplicate = await worker.fetch(makeRequest(), env, {});
  assert.equal(duplicate.status, 409);
  assert.deepEqual(await duplicate.json(), { error: "request_replayed" });
  assert.equal(inferenceCalls, 1);
});

test("internal character recognition accepts signatures made with the previous Core key during rotation", async () => {
  const previous = "previous-character-worker-secret-with-32-bytes";
  let inferenceCalls = 0;
  const env = {
    CORE_API_SECRET: SECRET,
    CORE_API_SECRET_PREVIOUS: previous,
    KAGECATCH_DB: createReplayDb(),
    AI: { async run() { inferenceCalls += 1; return { response: JSON.stringify({ character_name: "Sakura Haruno" }) }; } },
  };
  const response = await worker.fetch(
    signedRequest({ image_base64: "aGVsbG8gd29ybGQ=", media_type: "image/jpeg" }, "previous-character-key-nonce-01", previous),
    env,
    {},
  );
  assert.equal(response.status, 200);
  assert.equal(inferenceCalls, 1);
});

test("internal character recognition rejects invalid signatures before inference", async () => {
  let inferenceCalls = 0;
  const env = {
    CORE_API_SECRET: SECRET,
    KAGECATCH_DB: createReplayDb(),
    AI: { async run() { inferenceCalls += 1; return { response: "{}" }; } },
  };
  const request = signedRequest({ image_base64: "aGVsbG8gd29ybGQ=", media_type: "image/jpeg" });
  request.headers.set("X-KageCatch-Signature", "0".repeat(64));

  const response = await worker.fetch(request, env, {});
  assert.equal(response.status, 401);
  assert.equal(inferenceCalls, 0);
});

test("internal character recognition fails closed when AI binding is missing", async () => {
  const response = await worker.fetch(
    signedRequest({ image_base64: "aGVsbG8gd29ybGQ=", media_type: "image/jpeg" }),
    { CORE_API_SECRET: SECRET, KAGECATCH_DB: createReplayDb() },
    {},
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "vision_model_unavailable" });
});

test("internal character recognition rejects unsupported media and malformed base64", async () => {
  const env = {
    CORE_API_SECRET: SECRET,
    KAGECATCH_DB: createReplayDb(),
    AI: { async run() { throw new Error("must not infer invalid input"); } },
  };
  const unsupported = await worker.fetch(
    signedRequest({ image_base64: "aGVsbG8gd29ybGQ=", media_type: "image/gif" }, "unsupported-media-nonce-00000001"),
    env,
    {},
  );
  assert.equal(unsupported.status, 400);

  const malformed = await worker.fetch(
    signedRequest({ image_base64: "not base64", media_type: "image/jpeg" }, "malformed-base64-nonce-000001"),
    env,
    {},
  );
  assert.equal(malformed.status, 400);
});
