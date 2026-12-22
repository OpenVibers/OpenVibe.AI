-- phase: expand
-- Look up the signal's committed disposition boundary without scanning its audit history.
CREATE INDEX IF NOT EXISTS idx_abuse_review_disposition_boundary
    ON abuse_review_cases (signal_key, reviewed_at)
    WHERE folded_into IS NULL AND reviewed_at IS NOT NULL;
