-- phase: expand
-- The shared local model's budget ledger (plan new 243, server/budget/local-share.js): seconds each budgeted caller
-- held the local model per fixed window, so AI_LOCAL_LLM_CALLER_BUDGETS survives a restart. A caller is a service
-- id, `app`, `person` or `other`, never a person's id. Written only while budgets are set.
CREATE TABLE ai_local_model_usage (
    caller text NOT NULL,
    window_ms bigint NOT NULL,
    window_start bigint NOT NULL,
    held_ms bigint NOT NULL DEFAULT 0,
    updated_at text NOT NULL,
    PRIMARY KEY (caller, window_ms, window_start)
);
