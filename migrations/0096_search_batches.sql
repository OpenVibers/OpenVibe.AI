-- phase: expand
-- Search batches (12-04, Exa's Batch API; server/search/batches.js): many /v1/search and /v1/contents requests in one
-- call, run in the background, their answers read later (JSON Lines). A batch made with an Exchange key bills that key
-- item by item, never past the batch's max_cost_usd; one made with a person's own sign-in runs on free engines only.
-- Batches go after 7 days. Expand only: older releases ignore the tables.
CREATE TABLE IF NOT EXISTS search_batches (
    id             text COLLATE "C" PRIMARY KEY,        -- sbat_<ULID>
    owner_subject  text COLLATE "C" NOT NULL,
    key_id         text COLLATE "C",
    status         text COLLATE "C" NOT NULL CHECK (status IN ('queued', 'running', 'done', 'cancelled')),
    total          integer NOT NULL,
    done_count     integer NOT NULL DEFAULT 0,
    failed_count   integer NOT NULL DEFAULT 0,
    cost_usd       double precision NOT NULL DEFAULT 0,
    max_cost_usd   double precision NOT NULL DEFAULT 0,
    created_at     timestamptz NOT NULL,
    updated_at     timestamptz NOT NULL,
    finished_at    timestamptz
);
CREATE INDEX IF NOT EXISTS search_batches_owner ON search_batches (owner_subject, created_at DESC);
CREATE INDEX IF NOT EXISTS search_batches_open ON search_batches (created_at) WHERE status IN ('queued', 'running');

CREATE TABLE IF NOT EXISTS search_batch_items (
    batch_id       text COLLATE "C" NOT NULL REFERENCES search_batches (id) ON DELETE CASCADE,
    idx            integer NOT NULL,
    custom_id      text COLLATE "C" NOT NULL,
    path           text COLLATE "C" NOT NULL CHECK (path IN ('/v1/search', '/v1/contents')),
    body           jsonb NOT NULL,
    status         text COLLATE "C" NOT NULL CHECK (status IN ('queued', 'running', 'ok', 'error', 'skipped')),
    result         jsonb,
    error          text COLLATE "C",
    cost_usd       double precision NOT NULL DEFAULT 0,
    started_at     timestamptz,
    finished_at    timestamptz,
    PRIMARY KEY (batch_id, idx)
);
CREATE INDEX IF NOT EXISTS search_batch_items_queued ON search_batch_items (batch_id, idx) WHERE status = 'queued';
