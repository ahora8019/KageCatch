import test from "node:test";
import assert from "node:assert/strict";
import { createQueueLeaseToken, isQueueLeaseToken } from "./queue_lease_token.mjs";

test("queue lease token is a normalized 128-bit opaque UUID value", () => {
  const token = createQueueLeaseToken({
    randomUUID: () => "A1B2C3D4-E5F6-4789-ABCD-0123456789EF",
  });
  assert.equal(token, "a1b2c3d4e5f64789abcd0123456789ef");
  assert.match(token, /^[a-f0-9]{32}$/);
});

test("each claim-token request obtains a fresh UUID from the provider", () => {
  const values = [
    "11111111-1111-4111-8111-111111111111",
    "22222222-2222-4222-8222-222222222222",
  ];
  let calls = 0;
  const provider = { randomUUID: () => values[calls++] };
  const first = createQueueLeaseToken(provider);
  const second = createQueueLeaseToken(provider);
  assert.notEqual(first, second);
  assert.equal(calls, 2);
});

test("queue lease token generation fails closed without a secure UUID provider", () => {
  assert.throws(
    () => createQueueLeaseToken({}),
    /queue_lease_token_crypto_unavailable/,
  );
});

test("queue lease token generation rejects malformed provider output", () => {
  assert.throws(
    () => createQueueLeaseToken({ randomUUID: () => "not-a-uuid" }),
    /queue_lease_token_invalid/,
  );
});

test("queue lease token rejects non-canonical UUIDs before normalization", () => {
  const invalidValues = [
    "A1B2C3D4E5F6-4789-ABCD-0123456789EF",
    "A1B2C3D4-E5F6-3789-ABCD-0123456789EF",
    "A1B2C3D4-E5F6-4789-7BCD-0123456789EF",
    null,
    42,
  ];
  for (const value of invalidValues) {
    assert.throws(
      () => createQueueLeaseToken({ randomUUID: () => value }),
      /queue_lease_token_invalid/,
    );
  }
});

test("persisted lease token shape guard accepts only normalized lowercase tokens", () => {
  assert.equal(isQueueLeaseToken("a1b2c3d4e5f64789abcd0123456789ef"), true);
  for (const value of [null, 42, "A1B2C3D4E5F64789ABCD0123456789EF", "a1b2", "a1b2c3d4-e5f6-4789-abcd-0123456789ef", "g".repeat(32)]) {
    assert.equal(isQueueLeaseToken(value), false);
  }
});
