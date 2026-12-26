-- phase: expand
-- A list's hold on its Exchange key, kept with the list (server/search/lists.js): { id, key_id, free } of the key's
-- 'reserved' usage row. A restart takes the same hold up again and settles it once at what the list cost, instead of
-- losing it. A list saved before this has none (null) and takes a new hold for what is left. Expand only.
ALTER TABLE search_lists ADD COLUMN IF NOT EXISTS hold jsonb;
