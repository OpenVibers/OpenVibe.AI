-- phase: expand
-- Find feeds (plan new 91; server/search/find-feeds.js): a search monitor that keeps one record per thing it finds
-- (a release, a product, a deal), not one per page. Each run reads the feed's typed facts from the pages; a thing seen
-- again with different facts is updated in place and the change is kept; new, changed and ending things are separate
-- events. Expand only: a nullable column on search_monitors and two new tables; older releases never read them.
ALTER TABLE search_monitors ADD COLUMN IF NOT EXISTS feed jsonb;    -- { fields, key, ends } or null (a plain monitor)

CREATE TABLE IF NOT EXISTS find_feed_things (
    id             text COLLATE "C" PRIMARY KEY,        -- fthg_<ULID>
    monitor_id     text COLLATE "C" NOT NULL REFERENCES search_monitors (id) ON DELETE CASCADE,
    thing_key      text COLLATE "C" NOT NULL,           -- the feed's key facts, normalised
    facts          jsonb NOT NULL,                      -- only the feed's own fields
    sources        jsonb NOT NULL,                      -- [{ url, title }] at most 10, newest first
    version        integer NOT NULL DEFAULT 1,
    ends_at        timestamptz,                         -- the feed's ends fact, when it has one
    ending_sent    boolean NOT NULL DEFAULT false,
    first_seen     timestamptz NOT NULL,
    last_seen      timestamptz NOT NULL,
    changed_at     timestamptz NOT NULL,
    UNIQUE (monitor_id, thing_key)
);

CREATE TABLE IF NOT EXISTS find_feed_events (
    id             text COLLATE "C" PRIMARY KEY,        -- fevt_<ULID>, in order
    monitor_id     text COLLATE "C" NOT NULL REFERENCES search_monitors (id) ON DELETE CASCADE,
    thing_id       text COLLATE "C" NOT NULL REFERENCES find_feed_things (id) ON DELETE CASCADE,
    run_id         text COLLATE "C",
    type           text COLLATE "C" NOT NULL CHECK (type IN ('new', 'changed', 'ending')),
    at             timestamptz NOT NULL,
    changes        jsonb,                               -- changed: { field: { from, to } }
    source         text COLLATE "C"                     -- the page that said so
);
CREATE INDEX IF NOT EXISTS find_feed_events_feed ON find_feed_events (monitor_id, id);
CREATE INDEX IF NOT EXISTS find_feed_events_thing ON find_feed_events (thing_id, id);
