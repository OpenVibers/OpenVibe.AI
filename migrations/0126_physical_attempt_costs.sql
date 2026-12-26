-- phase: expand
-- Strict spend envelopes are per run. A reservation remains live after an ambiguous reply or crash.
CREATE TABLE ai_physical_attempts (
    -- A run can lose its prompt/output on retention or erasure; these attempt-only accounting rows survive.
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    provider_key TEXT NOT NULL,
    model_key TEXT NOT NULL,
    tariff JSONB NOT NULL,
    requested_tier TEXT NOT NULL,
    actual_tier TEXT,
    state TEXT NOT NULL CHECK (state IN ('reserved', 'dispatched', 'settled', 'released', 'unknown')),
    reserved_nano NUMERIC(30,0) NOT NULL CHECK (reserved_nano >= 0),
    actual_nano NUMERIC(30,0) CHECK (actual_nano >= 0),
    supply_nano NUMERIC(30,0) CHECK (supply_nano >= 0),
    usage JSONB,
    status_code INTEGER,
    billing_hold_id TEXT,
    created_at TEXT NOT NULL,
    finished_at TEXT,
    PRIMARY KEY (run_id, seq)
);
