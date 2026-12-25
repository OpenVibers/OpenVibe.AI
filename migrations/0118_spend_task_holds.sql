-- phase: expand
-- A run's limit is spent from the person's caps as soon as the run is admitted (12-24, server/spend-consents.js): a run a
-- person's yes pays holds its whole limit here, in the transaction that stores the run, while the task (and the person and
-- service, for the daily cap) is locked. The task and day sums count a hold while its run is queued or running; when the
-- run ends, its hold is replaced by what it really spent. Runs stored before this have no hold and count as before.
CREATE TABLE IF NOT EXISTS spend_task_holds (
    run_id      text COLLATE "C" PRIMARY KEY,
    jti         text COLLATE "C" NOT NULL,
    task_ref    text COLLATE "C",
    subject     text COLLATE "C" NOT NULL,
    service     text COLLATE "C" NOT NULL,
    hold_nano   bigint NOT NULL,
    created_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS spend_task_holds_jti ON spend_task_holds (jti);
CREATE INDEX IF NOT EXISTS spend_task_holds_task ON spend_task_holds (task_ref, subject) WHERE task_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS spend_task_holds_day ON spend_task_holds (subject, service);
