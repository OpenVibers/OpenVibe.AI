-- phase: expand
-- A search batch item's Exchange key hold (server/search/batches.js): the ref keys.reserve() returns, kept while the
-- item runs, so an item cut off by a restart can give its hold back (keys.resume) when it is closed. Expand only:
-- older releases ignore the column, and an item they claimed has none (it held nothing that can be taken up again).
ALTER TABLE search_batch_items ADD COLUMN IF NOT EXISTS hold jsonb;
