# Repository Audit — 2026-12-12

**Scope:** repository metadata, all visible branch names, open pull requests, the complete current `main` directory inventory, key Python/Worker modules, migrations, CI configuration, and selected open-PR diffs. This is a source audit, not a production deployment verification.

## Repository snapshot

- Default branch: `main`.
- Main HEAD at inspection: `a012e88201d7e8f6e8136d0b17ad975948baa7e2`.
- Public repository; Python project requires Python 3.11+; CI uses Node.js 22.
- Visible branches: **145** across the two GitHub branch-list pages.
- Open pull requests: **17**; open non-PR issues: **0** at inspection.
- Current Self-User work remains on `feat/self-user-single-account` and PR #97. No changes in this audit were pushed to `main`.

### Branch inventory by prefix

| Prefix | Count |
|---|---:|
| `automation/` | 45 |
| `feat/` | 44 |
| `fix/` | 37 |
| `integration/` | 8 |
| `docs/` | 5 |
| `chore/` | 2 |
| `main`, `refactor/`, `ui/`, `work/` | 1 each |

The branch list contains repeated dated queue follow-ups and multiple generations of feature work. Branch existence is not proof that its changes are merged, tested, or safe to deploy. The open PRs include dependent chains whose base branches are not `main`; do not bulk-merge them or assume they can be merged independently.

## Current architecture observed on main

- **Control plane:** Cloudflare Worker receives Telegram webhooks, authorizes users, renders native Telegram UI, and coordinates state.
- **Execution plane:** FastAPI Python Core owns Telethon sessions, recognition, review, and Catch orchestration.
- **Persistence:** D1 migrations cover sessions, auth challenges, review records, panel requests, Telegram send-safety state, durable jobs, and Catch admission. A global Durable Object still owns connection/user registry, invitations, activity, broadcast drafts, auth state, and nonce coordination.
- **Recognition:** source-specific Spawn detection and anime/scene matching exist. Character-level identification remains incomplete.
- **Review:** manual-review stores and queue/worker components exist, but the owner-facing Self-User decision interface is not yet wired.
- **Catch:** execution is safety-gated and must remain disabled until target-specific character identity, consent, admission, command grammar, and target receipt verification are all proven.

## Findings and priority

### P0 — Environment and shared-state risk

The checked-in Wrangler configuration points to Preview-oriented resources. The architecture baseline documents one global `ConnectionLinkStore` Durable Object as a quota/contention hotspot and identifies Production isolation as incomplete. These deployment facts were recorded in the November 21 baseline and must be rechecked against live Cloudflare/Render state before any release; this repository audit did not query or change live infrastructure.

**Action:** keep Preview and Production separate; inventory the actual D1 migration ledger and backups before migrations; do not switch the active bot webhook or deploy a second Worker against its token without a cutover/rollback plan.

### P1 — Character identity is not ready for automated Catch

The checked-in `kagecatch/data/anime_character_map.json` is an empty JSON array. The current Senpai source adapter produces anime/scene metadata with character confidence set to zero, and its Catch command is explicitly disabled pending target verification. Anime similarity is not character identity.

**Action:** keep execution locked. Build and evaluate a real character catalog/recognizer, calibrate confidence, preserve manual review for uncertain matches, and verify the target response before enabling any command.

### P1 — Queue/Catch integration is not reconciled into main

PR #46 (`work/stages-5-9`) contains the guarded `CatchPipeline`, recognition job producer/worker wiring, lease-fenced panel delivery, and release-readiness documentation. GitHub currently reports that PR as Draft and not mergeable. Its own release-readiness document also warns that branch ancestry is divergent and the new queue/Catch tests have not yet run on the then-current head.

**Action:** use PR #46 as a source of implementation candidates, not as a merge-ready release. Reconcile each file against current main, run the complete suite on the reconciled commit, and preserve fail-closed Catch behavior.

### P1 — Worker concentration

`worker/index.mjs` remains a large entry module combining webhook routing, Telegram UI, authorization, owner controls, health routes, and Durable Object logic.

**Action:** extract modules by stable domain boundaries only after behavior is covered by tests; avoid mixing this refactor with D1 migration or webhook cutover.

### P2 — Product identity and UI honesty

The reference screenshots are useful only for Telegram-native layout and interaction inspiration. KageCatch should use its own operational vocabulary and visual identity. Generic features such as bulk activation, coins, subscription time, or promotional links must not appear unless backed by actual KageCatch services and data.

**Action:** follow [PRODUCT_IDENTITY.md](PRODUCT_IDENTITY.md). The Self-User UI now uses KageCatch domains and hides optional external links until configured. The review destination explicitly reports that its owner-facing controls are not yet connected.

### P2 — Authorization factory error masking

The original authorization flow caught every `TypeError` from `client_factory(session_string)` and retried with no arguments. A TypeError raised inside a valid factory could therefore be mistaken for a legacy zero-argument signature, potentially discarding the resumed session.

**Action taken on PR #97:** inspect the callable signature before choosing the compatibility path, and add a regression test ensuring an internal TypeError is propagated without retrying.

### P2 — Stale architecture wording

The Core module docstring still described Telegram Mini App `initData` as the identity source, although the active product flow is Telegram webhook identity plus HMAC-authenticated Core requests.

**Action taken on PR #97:** update the docstring to describe the current authenticated webhook boundary.

## Open PR map

The most relevant open work at inspection:

- **#97** — single-account Self-User profile; current working branch for the Telegram-native owner-only profile.
- **#46** — durable queue, recognition worker, CatchPipeline, review integration, and panel delivery leases; Draft and not mergeable.
- **#44** — Telegram send pacing/circuit-breaker safety policy.
- **#35 → #33 → #36 → #37 → #39 → #40** — dependent chain for distributed session leases, spawn context/review controls, functional queue, and shared D1 safety API/client. These are not all based directly on main.
- **#30** — webhook self-healing.
- **#75** — older native login PR with overlapping Core/Worker files; reconcile against the already-present mainline login flow and PR #97 before considering it.
- **#4** — original Catch Engine/session runtime foundation; much of this has already been incorporated into main.
- **#1, #3, #6** — early foundations and older web-panel-era work; treat as historical unless a specific unmerged change is proven useful.

The exact current PR state and mergeability must be refreshed before acting; this table is a point-in-time inventory, not an approval to merge.

## Changes made on `feat/self-user-single-account`

- Added [PRODUCT_IDENTITY.md](PRODUCT_IDENTITY.md), defining KageCatch's own lifecycle, vocabulary, UI direction, and acceptance criteria.
- Replaced generic screenshot-derived category labels with KageCatch operational domains: account/session, Core health, Catch engine, targets/sources, review queue, safety/privacy, operations report, and settings.
- Connected the Core-health destination to the authenticated `/v1/health` endpoint.
- Kept the review destination honest about its unconnected owner-facing UI.
- Removed the fictitious “enable 20 sections” control and hid optional messenger/channel/group links until HTTPS destinations are configured.
- Updated README, Self-User guide, package description, and the stale Core identity docstring.
- Fixed the authorization client-factory TypeError fallback and added a regression test.

## Verification boundaries

- The Python and Worker CI suites passed on the immediately preceding Self-User branch head before the latest UI/audit changes. CI must pass again on the exact current PR #97 head before merge.
- No real Telegram login, live target-bot command, production deployment, remote D1 migration, or webhook cutover was performed.
- This report does not claim every historical branch's full commit diff has been individually reviewed. All 145 branch names were inventoried, the main tree and major modules were inspected, and the open PRs most relevant to the current product path were examined. Remaining branch-level reconciliation is tracked as follow-up audit work.
