-- phase: expand
-- A batch prompt whose run is slower than one wait keeps that run: the item stays 'running' with its run_id,
-- and the batch worker checks the run on its next pass instead of starting another one. This flag says the
-- worker (not the provider batch API's own path) owns that check. A row saved before this has none (false).
ALTER TABLE batch_items ADD COLUMN IF NOT EXISTS run_check boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS batch_items_run_check_idx ON batch_items (created_at) WHERE run_check;
