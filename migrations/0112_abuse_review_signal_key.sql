-- phase: expand
-- One OPEN case per null-safe signal. Fold duplicates into the lowest id, with facts
-- ordered by event time (including the keeper); a folded row is not an operator dismissal.
ALTER TABLE abuse_review_cases ADD COLUMN IF NOT EXISTS signal_key text GENERATED ALWAYS AS
    (reason || '|' || COALESCE(kind, '') || '|' || COALESCE(asn, -1)::text || '|' || COALESCE(tier, '')) STORED;
ALTER TABLE abuse_review_cases ADD COLUMN IF NOT EXISTS folded_into bigint;
ALTER TABLE abuse_review_cases ADD COLUMN IF NOT EXISTS trace_at text COLLATE "C";
ALTER TABLE abuse_review_cases ADD COLUMN IF NOT EXISTS accounts_at text COLLATE "C";

UPDATE abuse_review_cases SET trace_at = last_at WHERE trace IS NOT NULL AND trace_at IS NULL;
UPDATE abuse_review_cases SET accounts_at = last_at WHERE accounts IS NOT NULL AND accounts_at IS NULL;

WITH merged AS (
    SELECT MIN(id) AS keeper_id, SUM(events) AS total_events, MIN(first_at) AS first_at, MAX(last_at) AS last_at,
        (array_agg(hosting ORDER BY last_at DESC, id DESC))[1] AS hosting,
        (array_agg(shared ORDER BY last_at DESC, id DESC))[1] AS shared,
        (array_agg(trace ORDER BY trace_at DESC NULLS LAST, id DESC) FILTER (WHERE trace IS NOT NULL))[1] AS trace,
        (array_agg(accounts ORDER BY accounts_at DESC NULLS LAST, id DESC) FILTER (WHERE accounts IS NOT NULL))[1] AS accounts,
        MAX(trace_at) FILTER (WHERE trace IS NOT NULL) AS trace_at,
        MAX(accounts_at) FILTER (WHERE accounts IS NOT NULL) AS accounts_at
    FROM abuse_review_cases WHERE status = 'open'
    GROUP BY signal_key HAVING COUNT(*) > 1
)
UPDATE abuse_review_cases keep SET events = m.total_events, first_at = m.first_at, last_at = m.last_at,
    hosting = m.hosting, shared = m.shared, trace = m.trace, trace_at = m.trace_at,
    accounts = m.accounts, accounts_at = m.accounts_at
FROM merged m WHERE keep.id = m.keeper_id;
UPDATE abuse_review_cases dup SET status = 'folded', folded_into = keep.id
FROM (
    SELECT signal_key, MIN(id) AS id FROM abuse_review_cases WHERE status = 'open' GROUP BY signal_key
) keep
WHERE dup.status = 'open' AND dup.signal_key = keep.signal_key AND dup.id > keep.id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_abuse_review_open_signal ON abuse_review_cases (signal_key) WHERE status = 'open';
