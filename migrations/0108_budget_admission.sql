-- phase: expand
-- D28 credit admission. An immutable provider account/grant pair identifies one expiry window.
-- Keep attempts across refreshes and UTC boundaries; ambiguous charges remain held.
CREATE TABLE IF NOT EXISTS budget_admission_guard (
    id integer PRIMARY KEY CHECK (id = 1)
);
INSERT INTO budget_admission_guard (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS budget_credit_balances (
    account_id text COLLATE "C" NOT NULL,
    grant_id text COLLATE "C" NOT NULL,
    observed_ms bigint NOT NULL CHECK (observed_ms >= 0),
    -- Explicit operator confirmation: the observed balance includes all settlements
    -- strictly before this instant. Omit it to credit no settlements to the snapshot.
    included_before_ms bigint NOT NULL CHECK (included_before_ms >= 0 AND included_before_ms <= observed_ms),
    expiry_ms bigint NOT NULL CHECK (expiry_ms > observed_ms),
    remaining_micros bigint NOT NULL CHECK (remaining_micros >= 0),
    PRIMARY KEY (account_id, grant_id)
);

CREATE TABLE IF NOT EXISTS budget_credit_attempts (
    attempt_id text COLLATE "C" PRIMARY KEY,
    account_id text COLLATE "C" NOT NULL,
    grant_id text COLLATE "C" NOT NULL,
    reserved_ms bigint NOT NULL CHECK (reserved_ms >= 0),
    reserved_micros bigint NOT NULL CHECK (reserved_micros > 0),
    state text NOT NULL CHECK (state IN ('held', 'settled', 'released')),
    terminal_ms bigint,
    actual_micros bigint,
    FOREIGN KEY (account_id, grant_id) REFERENCES budget_credit_balances (account_id, grant_id),
    CHECK (terminal_ms IS NULL OR terminal_ms >= reserved_ms),
    CHECK (
        (state = 'held' AND terminal_ms IS NULL AND actual_micros IS NULL)
        OR (state = 'released' AND terminal_ms IS NOT NULL AND actual_micros IS NULL)
        OR (state = 'settled' AND terminal_ms IS NOT NULL AND actual_micros IS NOT NULL AND actual_micros >= 0)
    )
);
CREATE INDEX IF NOT EXISTS budget_credit_attempts_grant ON budget_credit_attempts (account_id, grant_id, state, terminal_ms);
