-- phase: expand
-- What AI finished for the sites, by hour, workflow and calling site, kept for each day that is over (server/work-day.js).
-- Counts only: no run id, no requester, no text. A row in work_day_days says the day was read whole.
CREATE TABLE work_day_cells (
    hour text COLLATE "C" NOT NULL,
    workflow_key text COLLATE "C" NOT NULL,
    source_service text COLLATE "C" NOT NULL DEFAULT '',
    n bigint NOT NULL,
    timed bigint NOT NULL,
    elapsed double precision NOT NULL,
    own bigint NOT NULL,
    lent bigint NOT NULL,
    PRIMARY KEY (hour, workflow_key, source_service)
);
CREATE TABLE work_day_days (
    day text COLLATE "C" PRIMARY KEY,
    read_at text COLLATE "C" NOT NULL
);
