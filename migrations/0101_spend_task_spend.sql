-- phase: expand
-- "You start it, your Vibes pay", the cap per task (12-11, server/spend-consents.js): what a person's yes has paid on one
-- task so far, keyed by the task's run token (its jti, one per attempt in Codes), so a task of many calls stops at the
-- person's cap instead of each call having its own. Rows are only kept a couple of days. Expand only.
CREATE TABLE IF NOT EXISTS spend_task_spend (
    jti         text COLLATE "C" PRIMARY KEY,
    subject     text COLLATE "C" NOT NULL,           -- usr_<ULID>
    service     text COLLATE "C" NOT NULL,
    spent_nano  bigint NOT NULL DEFAULT 0,
    updated_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS spend_task_spend_subject ON spend_task_spend (subject);
