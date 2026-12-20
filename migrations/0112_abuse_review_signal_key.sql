-- phase: expand
-- One open case per signal is now DB-enforced, not just SELECT-then-INSERT discipline: signal_key
-- folds the nullable dimensions (kind/asn/tier) into one text key (null kind -> '', null ASN -> -1,
-- null tier -> ''), and the partial unique index admits at most one OPEN row per key. Repeat events
-- upsert into that row; after a disposition the next event inserts a fresh case. Pre-existing
-- duplicate open rows (from concurrent first events) merge into the lowest id, the rest dismissed.
ALTER TABLE abuse_review_cases ADD COLUMN IF NOT EXISTS signal_key text GENERATED ALWAYS AS
    (reason || '|' || COALESCE(kind, '') || '|' || COALESCE(asn, -1)::text || '|' || COALESCE(tier, '')) STORED;
UPDATE abuse_review_cases dup SET status = 'dismissed', note = COALESCE(dup.note, 'duplicate merged by 0112'),
    reviewed_at = COALESCE(dup.reviewed_at, dup.last_at)
FROM abuse_review_cases keep
WHERE dup.status = 'open' AND keep.status = 'open' AND dup.signal_key = keep.signal_key AND dup.id > keep.id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_abuse_review_open_signal ON abuse_review_cases (signal_key) WHERE status = 'open';
