const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const NONCE_TTL_MS = 120_000;

export async function claimReplayNonce(
  db,
  nonce,
  { nowMs = Date.now(), ttlMs = NONCE_TTL_MS } = {},
) {
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("replay_nonce_database_unavailable");
  }
  if (typeof nonce !== "string" || !NONCE_PATTERN.test(nonce)) {
    throw new TypeError("invalid_replay_nonce");
  }
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0
    || !Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 180_000) {
    throw new TypeError("invalid_replay_nonce_expiry");
  }

  const expiresAt = nowMs + ttlMs;
  const row = await db.prepare(
    "INSERT INTO internal_request_nonces (nonce, expires_at_ms, created_at_ms) " +
    "VALUES (?, ?, ?) " +
    "ON CONFLICT(nonce) DO UPDATE SET " +
    "expires_at_ms = excluded.expires_at_ms, created_at_ms = excluded.created_at_ms " +
    "WHERE internal_request_nonces.expires_at_ms <= ? " +
    "RETURNING nonce"
  ).bind(nonce, expiresAt, nowMs, nowMs).first();

  return Boolean(row?.nonce);
}

export async function cleanupExpiredReplayNonces(
  db,
  { nowMs = Date.now(), limit = 500 } = {},
) {
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("replay_nonce_database_unavailable");
  }
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 2_000) {
    throw new TypeError("invalid_replay_nonce_cleanup_options");
  }
  const result = await db.prepare(
    "DELETE FROM internal_request_nonces WHERE rowid IN (" +
    "SELECT rowid FROM internal_request_nonces " +
    "WHERE expires_at_ms <= ? ORDER BY expires_at_ms LIMIT ?)"
  ).bind(nowMs, limit).run();
  return Number(result?.meta?.changes || 0);
}

/**
 * Prefer the indexed D1 ledger. The Durable Object path remains only as a
 * rollback bridge while the D1 migration is being applied and the Worker rolls out.
 * Once the migration is present, normal requests never touch the global DO nonce path.
 */
export async function claimInternalNonce(env, nonce) {
  try {
    return await claimReplayNonce(env?.KAGECATCH_DB, nonce);
  } catch (error) {
    if (!env?.CONNECT_LINKS) throw error;
    console.warn(JSON.stringify({
      event: "replay_guard_d1_fallback",
      error_name: typeof error?.name === "string" ? error.name.slice(0, 64) : "Error",
    }));
    const stub = env.CONNECT_LINKS.get(env.CONNECT_LINKS.idFromName("connection-links-v1"));
    const response = await stub.fetch("https://connect-links.internal/claim-nonce", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce, expiresAt: Date.now() + NONCE_TTL_MS }),
    });
    if (response.status === 409) return false;
    if (!response.ok) throw new Error("replay_guard_unavailable");
    return true;
  }
}
