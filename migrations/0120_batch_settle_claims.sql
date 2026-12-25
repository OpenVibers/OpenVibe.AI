-- phase: expand
-- A native batch item's settle claim and its receipt (server/batch/batcher.js). The claim names the worker
-- that settles the item and until when; only an expired claim is taken over. The receipt is the provider's
-- measured answer, written once before the run is completed, so a replay settles that same answer.
ALTER TABLE batch_queue ADD COLUMN IF NOT EXISTS claimed_by text COLLATE "C";
ALTER TABLE batch_queue ADD COLUMN IF NOT EXISTS claimed_until timestamptz;
ALTER TABLE batch_queue ADD COLUMN IF NOT EXISTS receipt text COLLATE "C";
