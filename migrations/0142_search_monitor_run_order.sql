-- phase: expand
-- Which came first, a search monitor run's answer or the tick that closed the run as cut off (server/search/monitors.js):
-- both draw a number from this one sequence (the answer when it comes, the close when it takes the run's row), and the
-- close keeps its number on the run. An answer whose number is below the close's came before it and is charged; any
-- other is a late answer, never charged. A clock is never asked: two in the same millisecond, or two hosts' clocks, do
-- not say which came first. Expand only: older releases ignore both, and a run they closed has no number (never charged).
CREATE SEQUENCE IF NOT EXISTS search_monitor_run_order;
ALTER TABLE search_monitor_runs ADD COLUMN IF NOT EXISTS closed_order bigint;
