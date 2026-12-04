-- phase: expand
-- Research runs (12-04, Exa's Agent; server/search/research.js): instructions in, a cited report (or a JSON object
-- shaped by the asker's schema, each field with its sources) out. A run plans questions, searches each one with sources,
-- looks for gaps (more effort: another round), then writes. It runs in the background a step at a time, so a restart
-- resumes it; its events are kept for the page and the SSE stream. Made with an Exchange key it bills that key, never
-- past max_cost_usd; one made with a person's own sign-in searches free engines only. Kept 30 days. Expand only.
CREATE TABLE IF NOT EXISTS search_research (
    id             text COLLATE "C" PRIMARY KEY,        -- sres_<ULID>
    owner_subject  text COLLATE "C" NOT NULL,
    key_id         text COLLATE "C",
    status         text COLLATE "C" NOT NULL CHECK (status IN ('queued', 'planning', 'searching', 'reflecting', 'writing', 'done', 'cancelled', 'error')),
    spec           jsonb NOT NULL,                      -- instructions, effort, output_schema
    pending        jsonb NOT NULL DEFAULT '[]',         -- questions not yet searched
    findings       jsonb NOT NULL DEFAULT '[]',         -- { question, answer, citations }
    events         jsonb NOT NULL DEFAULT '[]',         -- { at, type, … } in order
    output         jsonb,                               -- { content, citations } or { structured, grounding, citations }
    rounds         integer NOT NULL DEFAULT 0,
    cost_usd       double precision NOT NULL DEFAULT 0,
    max_cost_usd   double precision NOT NULL DEFAULT 0,
    error          text COLLATE "C",
    created_at     timestamptz NOT NULL,
    updated_at     timestamptz NOT NULL,
    finished_at    timestamptz
);
CREATE INDEX IF NOT EXISTS search_research_owner ON search_research (owner_subject, created_at DESC);
CREATE INDEX IF NOT EXISTS search_research_open ON search_research (updated_at) WHERE status IN ('queued', 'planning', 'searching', 'reflecting', 'writing');
