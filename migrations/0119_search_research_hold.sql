-- phase: expand
-- A research run's hold on its Exchange key, kept with the run (server/search/research.js): { id, key_id, free } of the
-- key's 'reserved' usage row. A restart takes the same hold up again and settles it once at what the run cost, instead of
-- leaving it reserved on the key's month and taking a second one. A run saved before this has none (null) and takes a new
-- hold for what is left, as before. Expand only.
ALTER TABLE search_research ADD COLUMN IF NOT EXISTS hold jsonb;
CREATE INDEX IF NOT EXISTS search_research_held ON search_research (updated_at) WHERE hold IS NOT NULL;
