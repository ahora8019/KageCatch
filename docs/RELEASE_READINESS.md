# KageCatch 1.0.0 — Release Readiness

**Decision as of 2026-12-15: NO-GO.**  
**Current main commit:** `0908457cce658c8a653088ed5c7c7f9a077eff67` (Self-User PR #97 merged).  
**Pre-merge main baseline:** `a012e88201d7e8f6e8136d0b17ad975948baa7e2`.  
**Purpose:** release gate for a real KageCatch 1.0.0 deployment. This checklist must be evaluated against the exact release commit, not a feature branch or an earlier CI run.

A passing unit-test workflow is necessary but does not prove that the real Telegram account, Worker, D1 database, Core host, or webhook are production-ready. No Production deployment or live Telegram cutover is implied by this document.

## Release blockers

### P0 — No isolated Production environment

- [ ] Provision and verify a Production D1 database separate from `kagecatch-sessions-preview`.
- [ ] Add an explicit Production Wrangler environment with its own bindings and secrets. The checked-in `wrangler.toml` currently points to the Preview D1 database.
- [ ] Provision a persistent Production Core runtime. The architecture baseline records the existing Core as the Preview Render service; its Free/ephemeral filesystem must not be used for durable SQLite session or queue state.
- [ ] Record the Production Worker URL, Core URL, D1 database identity, region/jurisdiction, and secret-binding inventory without recording any secret values.
- [ ] Define a backup/export, migration-ledger verification, rollback, and webhook cutover procedure before applying Production migrations.
- [ ] Validate the complete path with a separate test bot/token before switching the real bot webhook.

### P0 — Character-level recognition is not ready for automated Catch

- [ ] Populate and review a versioned character catalog. The current checked-in anime-to-character mapping is empty.
- [ ] Implement and evaluate character-in-frame recognition with calibrated character-level confidence. Anime-title or scene similarity must never be treated as proof of character identity.
- [ ] Keep review-only model suggestions separate from trusted identities.
- [ ] Verify the exact command grammar and response/receipt contract for each enabled target.
- [ ] Test explicit owner consent, per-user opt-in, atomic admission, deduplication, quotas, retry policy, and target receipt verification.
- [ ] Keep every live Catch target disabled until all the above checks pass on a controlled account.

### P1 — Queue, Catch, and review integration must be reconciled

- [ ] Reconcile PR #46 (`work/stages-5-9`) file-by-file against current `main`. GitHub reported that PR as Draft and not mergeable at the time of this audit; its branch ancestry is divergent.
- [ ] Preserve the current mainline ingress, review pipeline, media-download limits, receipt-verification bounds, and queue invariants during reconciliation.
- [ ] Resolve migration-number collisions before taking any migration from an older branch. Main already uses migrations `0009_durable_job_queue.sql` and `0010_d1_catch_admission.sql`.
- [ ] Run queue tests for idempotency, claim fencing, lease renewal, crash recovery, cancellation, retry/backoff, dead-lettering, and lost acknowledgements on the exact candidate commit.
- [ ] Verify the configured durable queue is actually enabled for the intended environment. The D1 queue is optional/configuration-driven; local SQLite is only suitable for a single host with a persistent disk.
- [ ] Verify manual-review creation, expiry, user isolation, idempotency, and atomic resolution against the target D1 environment.

### P1 — Account lifecycle has not had a controlled real-account acceptance test

- [ ] Use a designated test Telegram account to validate phone → OTP → optional 2FA, including invalid codes, expiry, cancellation, and retry limits.
- [ ] Verify encrypted temporary authorization state and encrypted persisted session material; verify the resumed MTProto identity equals the configured Self-User Telegram identity.
- [ ] Verify Core restart, reconnect, disconnect, revoke, and recovery after storage or network failure.
- [ ] Confirm secret-bearing chat messages are deleted on a best-effort basis, while documenting that Telegram bot chats are not end-to-end encrypted and deletion is not guaranteed.
- [ ] Confirm logs, traces, callback data, and status messages never contain OTPs, 2FA passwords, full phone numbers, bot tokens, API credentials, or session strings.

### P1 — Current candidate has not completed final release CI

- [x] Python unit suite passes on the merged Main commit `0908457cce658c8a653088ed5c7c7f9a077eff67`.
- [x] Cloudflare Worker unit suite passes on the merged Main commit `0908457cce658c8a653088ed5c7c7f9a077eff67`.
- [ ] Packaging/install and migration tests pass.
- [ ] The CI workflow is expanded or supplemented with static checks and integration tests for D1/Worker/Core contracts.
- [ ] A Preview smoke test validates webhook authentication, owner-only access, health, account connection lifecycle, queue recovery, and review resolution.
- [ ] Record the exact SHA and run URLs in the release notes.

## Current repository evidence

- The default branch is `main`; the Self-User increment was merged by squash as commit `0908457cce658c8a653088ed5c7c7f9a077eff67` on 2026-12-15.
- The package metadata still reports version `0.1.0`; no GitHub release or version tag was present at inspection.
- PR #97 (`feat: add safe single-account Self-User mode`) is merged. Its CI passed on head `ef9ad7f196d4538f84652a6317390f78070d807d`, and the post-merge Main CI passed on `0908457cce658c8a653088ed5c7c7f9a077eff67` (Python tests and Cloudflare Worker tests). See [merge PR #97](https://github.com/ahora8019/KageCatch/pull/97) and [post-merge CI](https://github.com/ahora8019/KageCatch/actions/runs/49435269383).
- The Self-User review approve action records an owner decision in D1 only. It deliberately does not dispatch a Catch command.
- The mainline Core accepts an injected `catch_pipeline`; the normal startup path continues with the review pipeline unless a CatchPipeline is explicitly supplied. This is an intentional safety boundary, not evidence that automated Catch is operational.
- The mainline Senpai recognition path identifies anime/scene metadata, not a verified character in the frame. The current adapter sets character confidence to zero and the target command remains disabled.
- The current CI workflow runs the Python unit suite and Node Worker unit suite. It does not provision infrastructure, apply remote migrations, run a live Telegram acceptance test, or prove Production health.
- `docs/ARCHITECTURE.md` records Preview-oriented Cloudflare/Render infrastructure, the global Durable Object hot spot, and the need for Production isolation. Revalidate live infrastructure before changing this record.

## What the current Self-User increment provides

- Telegram-native private-chat controls; no Mini App or Web App.
- Single-owner enforcement in the Worker and a separate Core identity boundary.
- Encrypted session storage and a phone → OTP → optional 2FA flow in code.
- KageCatch-specific menu vocabulary rather than a copied third-party feature taxonomy.
- An owner-scoped review list with explicit approve/reject decisions. Decisions are persisted but do not initiate Catch execution.
- A fail-closed Catch control that remains disabled without explicit approval and readiness.

These are implementation capabilities. They are not a claim that the live account flow, Preview environment, Production environment, or automated Catch path has passed operational acceptance.

## Final release authorization

A version tag `v1.0.0` may be created only after all P0 and P1 items above have evidence on one exact commit, the relevant pull requests are merged through review, and the owner approves the Production deployment and webhook cutover.

Until then, the correct release decision remains **NO-GO**. A `1.0.0` tag must not be used as a substitute for missing recognition, infrastructure, migration, account-lifecycle, or end-to-end evidence.
