import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("delivery is considered accepted only after Telegram returns a valid message id", async () => {
  const source = await readFile(new URL("./panel_queue.mjs", import.meta.url), "utf8");
  const acceptedAt = source.indexOf("deliveryAccepted = true;");
  const messageIdCheckAt = source.indexOf('throw new Error("invalid_telegram_message")');
  const completionAt = source.indexOf("const completion = await");

  assert.notEqual(acceptedAt, -1);
  assert.notEqual(messageIdCheckAt, -1);
  assert.notEqual(completionAt, -1);
  assert.ok(messageIdCheckAt < acceptedAt, "invalid Telegram responses must not be classified as accepted");
  assert.ok(acceptedAt < completionAt, "acceptance must be recorded before completion persistence");
});

test("accepted delivery failures are quarantined and never requeued by the delivery catch path", async () => {
  const source = await readFile(new URL("./panel_queue.mjs", import.meta.url), "utf8");
  const catchStart = source.indexOf("} catch (error) {", source.indexOf("export async function processPanelQueue"));
  const catchEnd = source.indexOf("\n    }\n  }", catchStart);
  assert.ok(catchStart >= 0 && catchEnd > catchStart, "queue delivery catch block must exist");
  const block = source.slice(catchStart, catchEnd);

  assert.match(block, /deliveryAccepted \? "failed"/);
  assert.match(block, /deliveryAccepted \? "completion_persist_uncertain"/);
  assert.match(block, /WHERE request_id = \? AND status = 'processing'/);
  assert.doesNotMatch(block, /deliveryAccepted\s*\?\s*"pending"/);
});
