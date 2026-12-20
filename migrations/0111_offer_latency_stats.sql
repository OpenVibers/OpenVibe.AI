-- phase: expand
-- The latency factor stored atomically with the reputation it was subtracted from: the seller
-- dashboard shows the penalty that THIS stored score contains (with its own average, cohort
-- median and sample count), never a freshly recomputed penalty beside a different score.
-- NULL means the stored reputation carries no latency factor (not measured, too few samples,
-- or written before this migration).
ALTER TABLE community_offers ADD COLUMN IF NOT EXISTS latency_penalty int;
ALTER TABLE community_offers ADD COLUMN IF NOT EXISTS latency_avg_ms int;
ALTER TABLE community_offers ADD COLUMN IF NOT EXISTS latency_median_ms int;
ALTER TABLE community_offers ADD COLUMN IF NOT EXISTS latency_samples int;
