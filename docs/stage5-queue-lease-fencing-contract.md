# Stage 5: Queue lease-fencing contract

Status: proposal only; implementation requires agreement with the Job/Safety contract owners (stages 1–4).

## Observed schema and race

The current `panel_requests` schema has no lease/claim identity. The worker claims with
`status = 'pending'`, then writes delivery intent, completion, and failure using only
`request_id` and `status = 'processing'`.

That is not an ownership fence. If claim A becomes stale, recovery changes the row back
to `pending`, and claim B moves it to `processing`, delayed worker A can still match
the same request ID and status and overwrite worker B's state.

The current `delivery_in_flight` quarantine policy reduces duplicate delivery after
uncertain sends, but does not solve stale-worker ownership.

## Required shared contract

Before implementation, stages 1–4 must agree on:

- A nullable `lease_token TEXT` (or equivalent opaque generation) on each job.
- A fresh, unpredictable token for every successful claim; never reuse it across claims.
- Claim returns the token with the job payload.
- Every owner mutation is compare-and-set on both `request_id` and `lease_token`.
- Recovery invalidates the old token before a new claim can occur.
- Terminal transitions clear the token, unless a separate audit policy is agreed.

## Queue SQL invariants

Claim:
`UPDATE panel_requests SET status='processing', lease_token=?, attempts=attempts+1, updated_at=CURRENT_TIMESTAMP WHERE request_id=? AND status='pending' AND expires_at>CURRENT_TIMESTAMP RETURNING ..., lease_token`

Delivery intent:
`UPDATE panel_requests SET last_error_code='delivery_in_flight', updated_at=CURRENT_TIMESTAMP WHERE request_id=? AND status='processing' AND lease_token=?`

Completion:
`UPDATE panel_requests SET status='completed', panel_message_id=?, lease_token=NULL, updated_at=CURRENT_TIMESTAMP WHERE request_id=? AND status='processing' AND lease_token=?`

Failure/quarantine must use the same token predicate. A zero-row mutation means ownership
was lost; it must not be retried as an un-fenced write.

Recovery must atomically invalidate the stale token while moving an eligible row to
`pending`. Rows marked `delivery_in_flight` or `completion_persist_uncertain` remain
quarantined and must never be automatically redelivered.

## Required regression cases

1. Claim A obtains token A; recovery invalidates A; claim B obtains token B.
2. Delayed intent from A changes zero rows.
3. Delayed completion from A changes zero rows and cannot overwrite B.
4. Completion from B changes exactly one row.
5. A stale failure handler from A cannot move B's row to pending/failed.
6. A delivery-intent row remains quarantined across restart.
7. Concurrent claims still produce one winner.

## Rollout boundary

Do not add this column or change Job/Safety payloads independently. First reconcile the
column name, token lifetime, recovery semantics, and migration ownership with stages 1–4.
Then implement the migration, queue mutations, and executable D1 tests together on a
non-main branch. No production migration or deployment is authorized by this document.
