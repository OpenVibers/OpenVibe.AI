-- phase: expand
-- Immutable run binding for queued Billing settles: a settle retry promotes the community earnings of
-- exactly one run, so the queue row must name that run (its immutable id), not only the client request
-- id, which many runs can share. NULL on legacy rows: those resolve by request id only when unique.
ALTER TABLE credit_settle_queue ADD COLUMN IF NOT EXISTS run_id text;
CREATE INDEX IF NOT EXISTS credit_settle_queue_run ON credit_settle_queue (run_id) WHERE run_id IS NOT NULL;
