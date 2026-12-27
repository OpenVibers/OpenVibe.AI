-- phase: expand
-- One cumulative fresh-input recovery budget per original no-retention run (AI#974):
-- a failed/cancelled passthrough run keeps no input, so its owner may recover it only with
-- fresh input matching the original input binding, at most three times across retries and
-- concurrent callers. The row is the atomic counter; it does not store the input itself.
CREATE TABLE IF NOT EXISTS run_recovery_budgets (
    root_id text COLLATE "C" PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    input_binding text NOT NULL,
    used integer NOT NULL DEFAULT 0 CHECK (used >= 0)
);
