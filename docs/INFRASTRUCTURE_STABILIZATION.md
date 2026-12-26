# KageCatch Infrastructure Stabilization Runbook

**Snapshot date:** 2026-12-26  
**Scope:** Verified Preview baseline and a safe path to Production. This runbook does not authorize a live Telegram webhook cutover or enable automated Catch.

## Current verified baseline

- Render Core Preview: `kagecatch-core-preview` is Live on the Free plan in Frankfurt. Its service configuration has no HTTP health-check path configured.
- Core `/healthz` is a liveness endpoint only. `/readyz` reports whether authentication, the session manager, and execution runtime are configured; it returns no secret values.
- Cloudflare Worker: `kagecatch-control` is bound to the Preview D1 database. The current Wrangler top-level configuration is Preview-oriented. The deployed Worker version predates the latest GitHub mainline changes.
- Read-only Cloudflare API inspection on 2026-12-26 confirmed the live `ConnectionLinkStore` Durable Object namespace reports `use_sqlite = true`. Wrangler now declares this class explicitly under `[exports.ConnectionLinkStore]` with `type = "durable-object"` and `storage = "sqlite"`.
- The Wrangler Preview dry-run previously reported an unsupported `id` property on the Durable Object binding and missing explicit class export metadata. The unsupported property has been removed; CI treats Wrangler configuration warnings as failures.
- Preview D1 migration ledger was queried read-only on 2026-12-26: migrations `0001` through `0011` are all recorded. The latest applied migration is `0011_worker_replay_nonces.sql`.
- Preview D1 contains the operational session, auth-challenge, review, panel, queue, Catch-admission, and replay-nonce tables.
- Preview D1 has the index `idx_manual_review_spawn_context` on `manual_review_items(user_id, review_id, status)`. This index was present in the live schema but missing from the checked-in migration history. PR #115 adds migration `0012_manual_review_spawn_context_index.sql` using `CREATE INDEX IF NOT EXISTS`; it is not applied to the live database by this PR.
- The global ConnectionLinkStore remains for registry and temporary authorization state. Internal Core and panel Replay claims use D1 only and fail closed if the D1 ledger is unavailable.

## Preview rollout and verification

1. Preserve a backup and the migration ledger before any future remote migration. Never print or store encrypted session payloads in backup notes.
2. Migration `0011_worker_replay_nonces.sql` is already recorded as applied in the inspected Preview database. Do not reapply it.
3. Before any future Worker rollout, review the exact code commit and verify that the Worker remains bound to the intended Preview D1 database.
4. Verify the Worker `/health` response: `d1_storage` must be ready and `internal_request_nonces` must appear among the D1 tables.
5. Observe logs and traces. Keep `observability.logs.invocation_logs = false`; request headers contain HMAC signatures and replay nonce values.
6. Configure Render's HTTP health-check path as `/readyz` only after confirming that endpoint returns 200 with the intended Preview environment.
7. Verify signed internal calls, duplicate nonce rejection, panel queue idempotency, job-queue claims, session-store operations, and manual-review operations. A 200 from `/healthz` alone does not prove full runtime readiness.

## Production prerequisites

Production must be isolated, not relabeled Preview:

- A separate Production D1 database and its own migration ledger.
- An explicit `[env.production]` Wrangler environment. Since Wrangler bindings are not inherited across environments, this environment must declare its own D1 and Durable Object bindings.
- The Production D1 binding must use a database ID different from every top-level Preview D1 binding and a database name without `preview` or `local`.
- The Production Durable Object bindings must preserve the code-facing binding names/classes but must not point to an external Worker via `script_name` or `environment`. Deploying with `--env production` creates the distinct Worker environment and keeps its Durable Object namespace separate from the top-level Preview Worker.
- The controlled deployment workflow validates these requirements, deploys only with `wrangler deploy --env production`, and smoke-tests the environment-specific Worker URL. With the current top-level Worker name, Wrangler's environment name is `kagecatch-control-production`.
- Production Worker secrets and variables must be configured for that environment before a successful health smoke test. Never copy secret values into the repository.
- A separate Render Core Production service with explicit environment values, a readiness health check, and a durable external session/queue store. Do not rely on the Free service's local filesystem for durable state.
- A test bot/token and a rehearsed rollback plan before changing the real bot webhook.
- A migration parity check against the complete checked-in migration chain, including migration 0012 after it is merged and applied to the intended target.

## Cost and authorization boundary

The smallest paid Render web-service compute tier was previously recorded at **$7/month**, with persistent SSD storage at **$0.25/GB/month**. Verify current pricing before provisioning; a separate Production Core service creates ongoing cost. This runbook does not provision paid Render resources or change the current service plan.

Cloudflare D1 has a Free allowance, but usage beyond the account's free read/write/storage limits can fail until the account is upgraded. Monitor actual account usage. The Production D1 database and its Worker/DO bindings are not created by this code change.

## Safety invariants

- Catch remains disabled until character-level identity, target command grammar, target receipts, explicit opt-in, quotas, deduplication, and controlled-account tests pass.
- Do not deploy a new Worker with the real bot token before a webhook cutover plan exists.
- Do not run remote migrations against Production before verifying the target database identity and backup.
- Never put secret values, session strings, OTPs, 2FA passwords, bot tokens, or API credentials in logs, docs, or commits.

## Relevant live dashboards

- Render Core Preview: https://dashboard.render.com/web/srv-dbmsmd0m7kps73c84ce0
- Cloudflare Worker: https://dash.cloudflare.com/
- Repository release gate: https://github.com/ahora8019/KageCatch/blob/main/docs/RELEASE_READINESS.md
