-- phase: expand
-- A charge a search monitor run still owes its Exchange key after the run's row is gone (server/search/monitors.js): the
-- run's answer was confirmed before the tick cut it off, the monitor was then deleted (its runs go with it), and the charge
-- on that cut-off could not be written. What the key owes is kept here, outside the deleted rows (no reference to them),
-- and the tick charges it on the usage row by its id, once (keys.cutOffCharge), then drops it. Expand only: older
-- releases never read it.
CREATE TABLE IF NOT EXISTS search_monitor_owed (
    usage_id       text COLLATE "C" PRIMARY KEY,        -- exchange_key_usage.id the charge goes on
    key_id         text COLLATE "C" NOT NULL,
    cost_usd       double precision NOT NULL,
    monitor_id     text COLLATE "C" NOT NULL,           -- the deleted monitor's id, for the log
    run_id         text COLLATE "C" NOT NULL,
    created_at     timestamptz NOT NULL
);
