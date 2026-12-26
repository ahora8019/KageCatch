# Recognition Human Test Lab Implementation Plan

> REQUIRED SUB-SKILL: use superpowers:executing-plans or superpowers:subagent-driven-development to implement task by task. Steps use checkbox syntax.

**Goal:** Build and deploy a private Persian browser lab that runs real image recognition and records human review decisions.

**Architecture:** A dedicated Cloudflare Worker serves an embedded RTL page and same-origin JSON APIs. It calls Workers AI in memory and persists only digest, suggestion, and review metadata to an isolated EU Production D1 database.

**Tech Stack:** Cloudflare Workers, Workers AI, D1, Wrangler TOML, Node.js built-in test runner.

**Spec:** docs/superpowers/specs/2026-12-26-recognition-human-test-lab-design.md

## Global Constraints
- Worker name: kagecatch-human-test.
- Production D1 ID: 7155864d-fc65-4de6-b8b3-fcd3685006f5.
- Image size limit: 5 MiB.
- Accepted media: JPEG, PNG, WebP with matching magic bytes.
- Model: @cf/meta/llama-4-scout-17b-16-instruct.
- No confidence score, automatic identity acceptance, Telegram operation, or Catch dispatch.
- Human test token is a Worker secret named HUMAN_TEST_TOKEN.

## Review Focus
- Invalid/mismatched image signature: reject before AI.
- Oversized image: return 413 before AI.
- Missing or incorrect bearer token: return 401 before AI or D1 writes.
- Missing AI or D1 binding: fail closed with 503.
- Double review: one update succeeds, second receives 409.

---

### Task 1: Implement the protected human-test Worker

**Files:**
- Create: worker/human_test_lab.mjs
- Test: worker/human_test_lab.test.mjs (created first in RED)

**Interfaces:**
- Export handleHumanTestRequest(request, env).
- Route GET /, GET /health, POST /api/recognize, GET /api/runs, and POST /api/review.

- [x] Confirm RED run #1121 failed because the module is absent.
- [ ] Implement authentication, secure headers, in-memory image validation/inference, D1 insert/list, atomic single review, and RTL UI.
- [ ] Run node --test worker/human_test_lab.test.mjs; expect the four product behaviors to pass.
- [ ] Run node --test worker/*.test.mjs; expect the entire Worker suite to pass.

### Task 2: Provision schema and deployment configuration

**Files:**
- Create: migrations/0013_recognition_test_runs.sql
- Create: wrangler.human-test.toml

- [ ] Create the constrained recognition_test_runs table and indexes.
- [ ] Bind only the isolated Production D1 and Workers AI to the new Worker.
- [ ] Enable Worker logs and traces without invocation-log noise.
- [ ] Validate configuration in CI and confirm the D1 ID matches the live resource.

### Task 3: Verify and deploy

- [ ] Run the complete Python and Worker CI suites.
- [ ] Apply migration 0013 only to the isolated Production D1; verify its migration ledger and table.
- [ ] Upload the Worker module/config using the Cloudflare API.
- [ ] Set HUMAN_TEST_TOKEN as a Worker secret, never in source or logs.
- [ ] Verify deployment metadata, health endpoint, UI response, and unauthorized API behavior.
- [ ] Merge the PR only after current-head CI is green; retain the dedicated Worker deployment.
- [ ] Report exact PR SHA, merge SHA, Worker deployment/version, URL, and human test steps.

## Operational stop conditions
- Do not change kagecatch-control, its Telegram webhook, Preview D1, secrets, or Durable Objects.
- Do not deploy the existing Control Worker as Production: its Core endpoint still points to Preview and the release-readiness checklist remains NO-GO.
- Do not test a real Telegram account or Catch command as part of this lab.