-- phase: expand
-- The owner's margin on GPU rentals (ai.gpus markup_percent; 12-08: a small margin, shown beside the cost). Each endpoint
-- keeps the percent in force when its hold was taken, so a change of the setting never re-prices a running rent.
-- Expand only: the default 0 is the cost itself, so rows and releases before this migration keep working.
ALTER TABLE own_endpoints ADD COLUMN IF NOT EXISTS markup_percent integer NOT NULL DEFAULT 0;
