-- Reconcile the manual-review index observed in the live Preview D1 schema.
-- IF NOT EXISTS keeps this safe for Preview while ensuring fresh databases get the same index.
CREATE INDEX IF NOT EXISTS idx_manual_review_spawn_context
  ON manual_review_items (user_id, review_id, status);
