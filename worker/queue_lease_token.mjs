/**
 * Create an opaque per-claim fencing token.
 *
 * This helper deliberately does not persist or reuse tokens. The caller must
 * generate a new value for every successful claim and include it in every
 * owner-conditional D1 mutation. Claim wiring remains gated on the shared
 * Job/Safety contract.
 */
export function createQueueLeaseToken(cryptoApi = globalThis.crypto) {
  if (!cryptoApi || typeof cryptoApi.randomUUID !== "function") {
    throw new Error("queue_lease_token_crypto_unavailable");
  }

  const token = cryptoApi.randomUUID().replaceAll("-", "");
  if (!/^[a-f0-9]{32}$/i.test(token)) {
    throw new Error("queue_lease_token_invalid");
  }
  return token.toLowerCase();
}
