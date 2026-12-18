-- phase: expand
-- Optional D28 metadata only. Each observed run owns its own link; pruning a
-- parent does not remove the inherited opaque identity from surviving retries.
CREATE TABLE budget_shadow_run_lineage (
    run_id text COLLATE "C" PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    operation_id uuid NOT NULL
);
