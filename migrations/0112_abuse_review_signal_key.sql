-- phase: expand
-- One open case per signal is now DB-enforced, not just SELECT-then-INSERT discipline: signal_key
-- folds the nullable dimensions (kind/asn/tier) into one text key (null kind -> '', null ASN -> -1,
-- null tier -> ''), and the partial unique index admits at most one OPEN row per key. Repeat events
-- upsert into that row; after a disposition the next event inserts a fresh case. Pre-existing
-- duplicate open rows (from concurrent first events) merge into the lowest id: the keeper absorbs
-- every duplicate's event count and the latest facts (newest duplicate wins per field), then the
-- duplicates are dismissed — no event count and no fact is lost in the merge.
ALTER TABLE abuse_review_cases ADD COLUMN IF NOT EXISTS signal_key text GENERATED ALWAYS AS
    (reason || '|' || COALESCE(kind, '') || '|' || COALESCE(asn, -1)::text || '|' || COALESCE(tier, '')) STORED;
UPDATE abuse_review_cases keep SET
    events = keep.events + agg.extra_events,
    hosting = agg.latest_hosting,
    shared = agg.latest_shared,
    trace = COALESCE(agg.latest_trace, keep.trace),
    accounts = COALESCE(agg.latest_accounts, keep.accounts),
    last_at = GREATEST(keep.last_at, agg.latest_last_at)
FROM (
    SELECT dup.signal_key,
        SUM(dup.events) AS extra_events,
        (array_agg(dup.hosting ORDER BY dup.id DESC))[1] AS latest_hosting,
        (array_agg(dup.shared ORDER BY dup.id DESC))[1] AS latest_shared,
        (array_agg(dup.trace ORDER BY dup.id DESC) FILTER (WHERE dup.trace IS NOT NULL))[1] AS latest_trace,
        (array_agg(dup.accounts ORDER BY dup.id DESC) FILTER (WHERE dup.accounts IS NOT NULL))[1] AS latest_accounts,
        MAX(dup.last_at) AS latest_last_at,
        (SELECT MIN(k.id) FROM abuse_review_cases k WHERE k.signal_key = dup.signal_key AND k.status = 'open') AS keeper_id
    FROM abuse_review_cases dup
    WHERE dup.status = 'open'
      AND EXISTS (SELECT 1 FROM abuse_review_cases k WHERE k.signal_key = dup.signal_key AND k.status = 'open' AND k.id < dup.id)
    GROUP BY dup.signal_key
) agg
WHERE keep.id = agg.keeper_id AND keep.status = 'open';
UPDATE abuse_review_cases dup SET status = 'dismissed', note = COALESCE(dup.note, 'duplicate merged by 0112'),
    reviewed_at = COALESCE(dup.reviewed_at, dup.last_at)
FROM abuse_review_cases keep
WHERE dup.status = 'open' AND keep.status = 'open' AND dup.signal_key = keep.signal_key AND dup.id > keep.id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_abuse_review_open_signal ON abuse_review_cases (signal_key) WHERE status = 'open';
