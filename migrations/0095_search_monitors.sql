-- phase: expand
-- Search monitors (12-04, Exa's Monitors; server/search/monitors.js): a search run on a schedule as its owner, each run
-- keeping only the results no earlier run returned, and a `search.monitor` event to the owner's Exchange webhooks when
-- something new turns up. A monitor made with an Exchange key bills that key's cap, run by run (at most max_cost_usd);
-- one made with a person's own sign-in runs on free engines only. Expand only: the webhooks' event lists widen to take
-- the new event; older releases never send it.
CREATE TABLE IF NOT EXISTS search_monitors (
    id             text COLLATE "C" PRIMARY KEY,        -- mon_<ULID>
    owner_subject  text COLLATE "C" NOT NULL,
    key_id         text COLLATE "C",                    -- the Exchange key that pays, or null (free engines only)
    name           text COLLATE "C" NOT NULL,
    search         jsonb NOT NULL,                      -- the POST /v1/search body, checked when saved
    interval_s     integer NOT NULL CHECK (interval_s BETWEEN 3600 AND 2592000),
    max_cost_usd   double precision NOT NULL DEFAULT 0 CHECK (max_cost_usd >= 0 AND max_cost_usd <= 5),
    status         text COLLATE "C" NOT NULL CHECK (status IN ('active', 'paused')),
    next_run_at    timestamptz NOT NULL,
    last_run_at    timestamptz,
    last_error     text COLLATE "C",
    runs           integer NOT NULL DEFAULT 0,
    created_at     timestamptz NOT NULL,
    updated_at     timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS search_monitors_owner ON search_monitors (owner_subject, created_at DESC);
CREATE INDEX IF NOT EXISTS search_monitors_due ON search_monitors (next_run_at) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS search_monitor_seen (
    monitor_id     text COLLATE "C" NOT NULL REFERENCES search_monitors (id) ON DELETE CASCADE,
    url_key        text COLLATE "C" NOT NULL,           -- the result's canonical address (fusion.canonicalUrl)
    first_seen     timestamptz NOT NULL,
    PRIMARY KEY (monitor_id, url_key)
);

CREATE TABLE IF NOT EXISTS search_monitor_runs (
    id             text COLLATE "C" PRIMARY KEY,        -- monr_<ULID>
    monitor_id     text COLLATE "C" NOT NULL REFERENCES search_monitors (id) ON DELETE CASCADE,
    started_at     timestamptz NOT NULL,
    finished_at    timestamptz,
    status         text COLLATE "C" NOT NULL CHECK (status IN ('running', 'ok', 'error')),
    found          integer NOT NULL DEFAULT 0,
    new_count      integer NOT NULL DEFAULT 0,
    cost_usd       double precision NOT NULL DEFAULT 0,
    results        jsonb,                               -- the new results (at most 50)
    error          text COLLATE "C"
);
CREATE INDEX IF NOT EXISTS search_monitor_runs_monitor ON search_monitor_runs (monitor_id, started_at DESC);

ALTER TABLE exchange_webhook_endpoints DROP CONSTRAINT IF EXISTS exchange_webhook_endpoints_events_check;
ALTER TABLE exchange_webhook_endpoints ADD CONSTRAINT exchange_webhook_endpoints_events_check CHECK (events <@ ARRAY['usage', 'earnings', 'offer.down', 'search.monitor']::text[]);
ALTER TABLE exchange_webhook_deliveries DROP CONSTRAINT IF EXISTS exchange_webhook_deliveries_event_type_check;
ALTER TABLE exchange_webhook_deliveries ADD CONSTRAINT exchange_webhook_deliveries_event_type_check CHECK (event_type IN ('usage', 'earnings', 'offer.down', 'search.monitor'));
