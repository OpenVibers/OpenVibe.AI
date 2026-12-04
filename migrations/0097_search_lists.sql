-- phase: expand
-- Search lists (12-04, Exa's Websets; server/search/lists.js): a list of things on the web (companies, people, papers,
-- places …) found by searching, each candidate checked against the asker's criteria with its sources, and the columns
-- they asked for filled in. A list runs in the background, step by step (discover, then verify a few candidates a
-- tick), so a restart resumes it. Made with an Exchange key it bills that key, never past max_cost_usd; one made with a
-- person's own sign-in searches free engines only. Lists go after 30 days. Expand only: older releases ignore them.
CREATE TABLE IF NOT EXISTS search_lists (
    id             text COLLATE "C" PRIMARY KEY,        -- slst_<ULID>
    owner_subject  text COLLATE "C" NOT NULL,
    key_id         text COLLATE "C",
    status         text COLLATE "C" NOT NULL CHECK (status IN ('queued', 'discovering', 'verifying', 'done', 'cancelled', 'error')),
    spec           jsonb NOT NULL,                      -- query, entity, criteria, enrichments, count
    pending        jsonb NOT NULL DEFAULT '[]',         -- candidates not yet verified
    candidates     integer NOT NULL DEFAULT 0,
    verified       integer NOT NULL DEFAULT 0,
    matched        integer NOT NULL DEFAULT 0,
    cost_usd       double precision NOT NULL DEFAULT 0,
    max_cost_usd   double precision NOT NULL DEFAULT 0,
    error          text COLLATE "C",
    created_at     timestamptz NOT NULL,
    updated_at     timestamptz NOT NULL,
    finished_at    timestamptz
);
CREATE INDEX IF NOT EXISTS search_lists_owner ON search_lists (owner_subject, created_at DESC);
CREATE INDEX IF NOT EXISTS search_lists_open ON search_lists (updated_at) WHERE status IN ('queued', 'discovering', 'verifying');

CREATE TABLE IF NOT EXISTS search_list_items (
    list_id        text COLLATE "C" NOT NULL REFERENCES search_lists (id) ON DELETE CASCADE,
    idx            integer NOT NULL,
    name           text COLLATE "C" NOT NULL,
    url            text COLLATE "C",
    status         text COLLATE "C" NOT NULL CHECK (status IN ('match', 'partial', 'rejected')),
    data           jsonb NOT NULL,                      -- criteria answers, enrichments, sources
    created_at     timestamptz NOT NULL,
    PRIMARY KEY (list_id, idx)
);
