/**
 * Create an opaque per-claim fencing token.
 *
 * This helper deliberately does not persist or reuse tokens. The caller must
 * generate a new value for every successful claim and include it in every
 * owner-conditional D1 mutation. Claim wiring remains gated on the shared
 * Job/Safety contract.
 */
/** Validate the normalized token shape before it is accepted at a persistence boundary. */
export function isQueueLeaseToken(value) {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

export function createQueueLeaseToken(cryptoApi = globalThis.crypto) {
  if (!cryptoApi || typeof cryptoApi.randomUUID !== "function") {
    throw new Error("queue_lease_token_crypto_unavailable");
  }

  const uuid = cryptoApi.randomUUID();
  // Web Crypto randomUUID() must return a canonical RFC 4122 version-4 UUID.
  // Validate before normalization so malformed separators or UUID variants
  // cannot be silently converted into apparently valid fencing tokens.
  if (typeof uuid !== "string"
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(uuid)) {
    throw new Error("queue_lease_token_invalid");
  }
  return uuid.replaceAll("-", "").toLowerCase();
}
