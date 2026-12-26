-- phase: expand
-- Immutable run binding for queued Billing settles: a settle retry promotes the community earnings of
-- exactly one run, so the queue row must name that run (its immutable id), not only the client request
-- id, which many runs can share. Legacy rows without step proof cannot promote a seller.
ALTER TABLE credit_settle_queue ADD COLUMN IF NOT EXISTS run_id text;
CREATE INDEX IF NOT EXISTS credit_settle_queue_run ON credit_settle_queue (run_id) WHERE run_id IS NOT NULL;

-- Persist the immutable payer proof and paid-community share before any remote settle can commit.
ALTER TABLE credit_settle_queue ADD COLUMN IF NOT EXISTS receipt_binding jsonb;
ALTER TABLE credit_settle_queue ADD COLUMN IF NOT EXISTS receipt_charge_nano numeric(19,0);
ALTER TABLE credit_settle_queue ADD COLUMN IF NOT EXISTS reconciled_at timestamptz;
ALTER TABLE credit_settle_queue ADD COLUMN IF NOT EXISTS reconcile_after timestamptz;
CREATE INDEX IF NOT EXISTS credit_settle_queue_reconcile ON credit_settle_queue
    ((COALESCE(reconcile_after, created_at)), id) WHERE status = 'sent' AND reconciled_at IS NULL;

-- This claim survives concurrent transactions, repeated hooks, and late rows. No payer subject is stored here.
CREATE TABLE IF NOT EXISTS community_paid_allocations (
    charge_id text PRIMARY KEY,
    hold_id text NOT NULL UNIQUE,
    run_id text NOT NULL UNIQUE,
    budget_micro bigint NOT NULL CHECK (budget_micro > 0),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS community_usage_run_pending ON community_usage (request_id, created_at, id)
    WHERE earning_status = 'pending' AND verified AND NOT self_served;

-- Expand only: keep the original offer/request unique key for existing binaries. New billed steps
-- each get a private step request key and retain their actual run identifier in a separate column.
ALTER TABLE community_usage ADD COLUMN IF NOT EXISTS settle_run_id text;
ALTER TABLE community_usage ADD COLUMN IF NOT EXISTS settle_step text NOT NULL DEFAULT '';
ALTER TABLE community_usage ADD COLUMN IF NOT EXISTS settle_payer text;
CREATE UNIQUE INDEX IF NOT EXISTS community_usage_offer_run_step ON community_usage (offer_key, settle_run_id, settle_step)
    WHERE settle_run_id IS NOT NULL;
