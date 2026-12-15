# KageCatch Infrastructure Stabilization Runbook

**Snapshot date:** 2026-12-15  
**Scope:** Preview stabilization and a safe path to Production. This runbook does not authorize a live Telegram webhook cutover or enable automated Catch.

## Current verified baseline

- Render Core Preview: kagecatch-core-preview is Live on the Free plan in Frankfurt. The service has no configured HTTP health-check path.
- Core /healthz is a liveness endpoint only. /readyz reports whether authentication, the session manager, and execution runtime are configured; it returns no secret values.
- Cloudflare Worker: kagecatch-control is bound to the Preview D1 database. The current Wrangler deployment config is Preview-oriented.
- Preview D1 already contains operational session, auth-challenge, review, panel, queue and Catch-admission tables. Migration 0010 is currently the latest applied migration in the live Preview database.
- The global ConnectionLinkStore remains for registry and temporary authorization state. Internal Core and panel Replay claims use D1 only and fail closed if the D1 ledger is unavailable.

## Bundled Preview rollout

1. **Back up and record the current Preview D1 migration ledger.** Do this before applying migration 0011. Never print or store encrypted session payloads in the backup notes.
2. **Apply migrations/0011_worker_replay_nonces.sql to the Preview D1 database.** Verify that the table and expiry index exist and that 0011_worker_replay_nonces.sql appears in the migration ledger.
3. **Deploy the Worker code from the reviewed commit.** Internal Core and panel requests use the indexed D1 nonce ledger exclusively. If D1 is unavailable, the endpoint returns a closed 503 response; it does not fall back to an independent nonce store.
4. **Verify the Worker /health response.** d1_storage must be ready and internal_request_nonces must appear among the D1 tables.
5. **Observe logs and traces.** The Wrangler config enables Worker Logs and sampled traces. Check for replay_guard_d1_fallback events; any recurring fallback means the migration or binding is not ready.
6. **Configure Render's HTTP health-check path as /readyz.** /healthz remains liveness-only. The existing Render service settings were not changed by the repository update, so the path must be set on the service settings page after confirming /readyz returns 200.
7. **Verify signed internal calls, duplicate nonce rejection, panel queue idempotency, job-queue claims, session store operations, and manual-review operations.** Do not treat an HTTP 200 from /healthz as evidence that the full runtime is ready.

## Observability and secret handling

- Keep Worker Console logs and sampled traces, but set `observability.logs.invocation_logs = false`. Invocation logs contain request-header values, including the internal HMAC signature and replay nonce headers; these are not required for application-level troubleshooting.
- Keep `redact_query_string = true` and use bounded sampling. Never add authorization headers, signatures, OTPs, 2FA values, session strings, or bot tokens to application log messages.
- The Cloudflare live setting is managed separately from Wrangler deployment metadata. Keep `wrangler.toml` aligned so the next code deployment does not re-enable invocation logs.

## Production prerequisites

Production must be isolated, not relabeled Preview:

- A separate Production D1 database and its own migration ledger.
- A separate Production Durable Object namespace for ConnectionLinkStore; do not share the Preview namespace.
- A dedicated Worker Production environment with its own D1/DO bindings, route, and secret bindings.
- A separate Render Core Production service with explicit environment values, a readiness health check, and a durable external session/queue store. Do not rely on the Free service's local filesystem for durable state.
- A test bot/token and a rehearsed rollback plan before changing the real bot webhook.

## Cost and authorization boundary

The current Render pricing page lists the smallest paid web-service compute tier at **$7/month**; persistent SSD storage is listed at **$0.25/GB/month**. A separate Production Core service would therefore create an ongoing compute charge. This runbook does not provision paid Render resources or change the current service plan.

Cloudflare D1 has a Free allowance, but usage beyond the free read/write/storage limits can fail until the account is upgraded; Production must be monitored against the account's actual usage limits. The Production D1 database and its Worker/DO bindings are not created by this code change.

## Safety invariants

- Catch remains disabled until character-level identity, target command grammar, target receipts, explicit opt-in, quotas, deduplication, and controlled-account tests pass.
- Do not deploy a new Worker with the real bot token before a webhook cutover plan exists.
- Do not run remote migrations against Production before verifying the target database identity and backup.
- Never put secret values, session strings, OTPs, 2FA passwords, bot tokens, or API credentials in logs, docs, or commits.

## Relevant live dashboards

- Render Core Preview: https://dashboard.render.com/web/srv-dbmsmd0m7kps73c84ce0
- Cloudflare Worker: https://dash.cloudflare.com/
- Repository release gate: https://github.com/ahora8019/KageCatch/blob/main/docs/RELEASE_READINESS.md
