-- phase: expand
-- A search monitor run's Exchange key hold (server/search/monitors.js): the ref keys.reserve() returns, kept while the
-- run is 'running', so a run cut off by a restart can give its hold back (keys.resume) when the tick closes it. Expand
-- only: older releases ignore the column, and a run they started has none (it held nothing that can be taken up again).
ALTER TABLE search_monitor_runs ADD COLUMN IF NOT EXISTS hold jsonb;
