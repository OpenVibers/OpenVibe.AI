-- phase: expand
-- Plan item 120: abuse events were only audit rows; an operator could see throttles but no case ever
-- carried a disposition. abuse_review_cases is that distinct queue: one open case per (kind, reason,
-- asn, tier) signal, refreshed by repeat events, closed only by an operator disposition
-- (acknowledged | dismissed | escalated) with who/when/note recorded.
CREATE TABLE IF NOT EXISTS abuse_review_cases (
    id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind        text COLLATE "C" NOT NULL,                  -- velocity bucket kind (asn|device|input) or rate scope
    reason      text COLLATE "C" NOT NULL,                  -- abuse.throttled | abuse.rate_limited | hosting | network
    asn         bigint,                                     -- null-safe: most signals carry no ASN
    tier        text COLLATE "C",
    hosting     bigint NOT NULL DEFAULT 0,
    shared      bigint NOT NULL DEFAULT 0,
    accounts    bigint,
    trace       text COLLATE "C",
    status      text COLLATE "C" NOT NULL DEFAULT 'open',  -- open | acknowledged | dismissed | escalated
    events      bigint NOT NULL DEFAULT 1,                  -- audit events folded into this case while open
    note        text COLLATE "C",
    reviewed_by text COLLATE "C",
    reviewed_at text COLLATE "C",
    first_at    text COLLATE "C" NOT NULL,
    last_at     text COLLATE "C" NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_abuse_review_open ON abuse_review_cases (status, last_at DESC);
