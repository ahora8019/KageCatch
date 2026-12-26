import test from "node:test";
import assert from "node:assert/strict";
import { handleHumanTestRequest } from "./human_test_lab.mjs";

const TOKEN = "test-token-with-enough-entropy-1234567890";

class FakeD1 {
  constructor() {
    this.rows = [];
  }

  prepare(sql) {
    const db = this;
    let params = [];
    return {
      bind(...values) {
        params = values;
        return this;
      },
      async first() {
        if (sql.includes("COUNT(*)")) return { count: db.rows.length };
        return db.rows.find((row) => row.test_id === params[0]) ?? null;
      },
      async all() {
        return { results: [...db.rows].sort((a, b) => b.created_at.localeCompare(a.created_at)) };
      },
      async run() {
        if (sql.includes("INSERT INTO recognition_test_runs")) {
          const [testId, digest, mediaType, imageSize, suggestion] = params;
          db.rows.push({
            test_id: testId,
            image_sha256: digest,
            media_type: mediaType,
            image_size_bytes: imageSize,
            suggested_name: suggestion,
            human_decision: null,
            human_name: null,
            created_at: "2026-12-26T00:00:00.000Z",
            reviewed_at: null,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("UPDATE recognition_test_runs")) {
          const [decision, humanName, reviewedAt, testId] = params;
          const row = db.rows.find((item) => item.test_id === testId && item.human_decision === null);
          if (!row) return { meta: { changes: 0 } };
          row.human_decision = decision;
          row.human_name = humanName;
          row.reviewed_at = reviewedAt;
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      },
    };
  }
}

function environment(aiResponse = { character_name: "Sakura Haruno" }) {
  const db = new FakeD1();
  let aiCalls = 0;
  let observedModel = null;
  let observedImageContent = false;
  let observedImageInput = null;
  let observedGuidedJson = null;
  return {
    db,
    env: {
      HUMAN_TEST_TOKEN: TOKEN,
      KAGECATCH_DB: db,
      AI: {
        async run(model, input) {
          aiCalls += 1;
          observedModel = model;
          observedImageContent = typeof input?.image === "string"
            && input.image.startsWith("data:image/png;base64,")
            && typeof input?.messages?.[0]?.content === "string"
            && !Array.isArray(input.messages[0].content);
          observedImageInput = input?.image ?? null;
          observedGuidedJson = input?.guided_json ?? null;
          return { response: JSON.stringify(aiResponse) };
        },
      },
    },
    getAiCalls: () => aiCalls,
    getObservedModel: () => observedModel,
    getObservedImageContent: () => observedImageContent,
    getObservedImageInput: () => observedImageInput,
    getObservedGuidedJson: () => observedGuidedJson,
  };
}

function pngForm() {
  const form = new FormData();
  form.set("image", new Blob([
    Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]),
  ], { type: "image/png" }), "sample.png");
  return form;
}

test("serves a Persian RTL test page without embedding its access token", async () => {
  const { env } = environment();
  const response = await handleHumanTestRequest(
    new Request("https://lab.example/"),
    env,
  );
  const html = await response.text();

  assert.equal(response.status, 200);
  assert.match(html, /dir="rtl"/);
  assert.match(html, /بازبینی انسانی/);
  assert.doesNotMatch(html, new RegExp(TOKEN));
  assert.equal(response.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"), true);
});

test("rejects recognition without the private token before calling Workers AI", async () => {
  const { env, getAiCalls } = environment();
  const response = await handleHumanTestRequest(
    new Request("https://lab.example/api/recognize", {
      method: "POST",
      body: pngForm(),
    }),
    env,
  );

  assert.equal(response.status, 401);
  assert.equal(getAiCalls(), 0);
});

test("runs image recognition and persists only a digest plus a pending human decision", async () => {
  const { env, db, getAiCalls, getObservedModel, getObservedImageContent, getObservedGuidedJson } = environment();
  const response = await handleHumanTestRequest(
    new Request("https://lab.example/api/recognize", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: pngForm(),
    }),
    env,
  );
  const result = await response.json();

  assert.equal(response.status, 201, JSON.stringify({ result, aiCalls: getAiCalls(), model: getObservedModel(), hasImage: getObservedImageContent() }));
  assert.equal(result.suggestion, "Sakura Haruno");
  assert.equal(result.decision, "pending");
  assert.equal(result.confidence, undefined);
  assert.equal(getAiCalls(), 1);
  assert.equal(getObservedModel(), "@cf/meta/llama-4-scout-17b-16e-instruct");
  assert.equal(getObservedImageContent(), true);
  assert.deepEqual(getObservedGuidedJson(), {
    type: "object",
    properties: { character_name: { type: ["string", "null"] } },
    required: ["character_name"],
    additionalProperties: false,
  });
  assert.equal(db.rows.length, 1);
  assert.match(db.rows[0].image_sha256, /^[a-f0-9]{64}$/);
  assert.equal(db.rows[0].suggested_name, "Sakura Haruno");
  assert.equal(JSON.stringify(db.rows[0]).includes("iVBOR"), false);
});

test("accepts the documented multimodal Workers AI result.description envelope", async () => {
  const { env, db } = environment();
  env.AI.run = async () => ({
    description: JSON.stringify({ character_name: "Makima" }),
  });
  const response = await handleHumanTestRequest(
    new Request("https://lab.example/api/recognize", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: pngForm(),
    }),
    env,
  );
  const result = await response.json();

  assert.equal(response.status, 201);
  assert.equal(result.suggestion, "Makima");
  assert.equal(db.rows.length, 1);
});

test("accepts the documented nested Workers AI result.response envelope", async () => {
  const { env, db } = environment();
  env.AI.run = async () => ({
    result: { response: JSON.stringify({ character_name: "Makima" }) },
  });
  const response = await handleHumanTestRequest(
    new Request("https://lab.example/api/recognize", {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}` },
      body: pngForm(),
    }),
    env,
  );
  const result = await response.json();

  assert.equal(response.status, 201);
  assert.equal(result.suggestion, "Makima");
  assert.equal(db.rows.length, 1);
});

test("logs only the Workers AI response shape when its payload is rejected", async () => {
  const { env } = environment();
  env.AI.run = async () => ({
    description: { character_name: "PRIVATE-CANDIDATE-NAME" },
    extra: "PRIVATE-RAW-OUTPUT",
  });
  const captured = [];
  const originalInfo = console.info;
  console.info = (...args) => captured.push(args.join(" "));
  try {
    const response = await handleHumanTestRequest(
      new Request("https://lab.example/api/recognize", {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: pngForm(),
      }),
      env,
    );
    assert.equal(response.status, 503);
  } finally {
    console.info = originalInfo;
  }

  const diagnostic = captured.join("\n");
  assert.match(diagnostic, /human_test_lab_ai_response_shape/);
  assert.match(diagnostic, /description/);
  assert.match(diagnostic, /object/);
  assert.doesNotMatch(diagnostic, /PRIVATE-CANDIDATE-NAME|PRIVATE-RAW-OUTPUT/);
});

test("stores a human correction once and refuses a second resolution", async () => {
  const { env, db } = environment();
  const testId = "0123456789abcdef0123456789abcdef";
  db.rows.push({
    test_id: testId,
    image_sha256: "a".repeat(64),
    media_type: "image/png",
    image_size_bytes: 12,
    suggested_name: "Sakura Haruno",
    human_decision: null,
    human_name: null,
    created_at: "2026-12-26T00:00:00.000Z",
    reviewed_at: null,
  });
  const request = () => new Request("https://lab.example/api/review", {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      test_id: testId,
      decision: "corrected",
      human_name: "Sakura Uchiha",
    }),
  });

  const first = await handleHumanTestRequest(request(), env);
  assert.equal(first.status, 200);
  assert.equal(db.rows[0].human_decision, "corrected");
  assert.equal(db.rows[0].human_name, "Sakura Uchiha");

  const second = await handleHumanTestRequest(request(), env);
  assert.equal(second.status, 409);
});

test("rejects oversized multipart bodies before parsing or calling Workers AI", async () => {
  const { env, getAiCalls } = environment();
  const response = await handleHumanTestRequest(
    new Request("https://lab.example/api/recognize", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "multipart/form-data; boundary=test-boundary",
        "content-length": String(6 * 1024 * 1024),
      },
      body: "--test-boundary--",
    }),
    env,
  );

  assert.equal(response.status, 413);
  assert.equal(getAiCalls(), 0);
});

test("rejects oversized review JSON even when Content-Length is absent", async () => {
  const { env } = environment();
  const response = await handleHumanTestRequest(
    new Request("https://lab.example/api/review", {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        test_id: "0123456789abcdef0123456789abcdef",
        decision: "unknown",
        padding: "x".repeat(8192),
      }),
    }),
    env,
  );

  assert.equal(response.status, 413);
});
