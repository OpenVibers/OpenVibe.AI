-- phase: expand
-- Images, adjustable (12-13, the owner: "make the image model options and configuration completely and vastly adjustable
-- via the admin panel … budget … paid models over free preference for some … I don't wanna pay more than like $1 per day
-- for now"). Two pieces:
--   runs.task_key   the AI task a run was started for (live.rundown.cover, blog.devblog.art …), so an image task's day
--                   budget can be summed from its own runs. NULL for a run that names no task, as before.
--   kind_spend_caps what OpenVibe's own money may spend on one kind of work a day / a month, beside the per-provider
--                   caps (provider_spend_caps). Images start at $1.00 a day: over it, only free image models serve
--                   OpenVibe's own pictures; a person paying with their own Vibes is never counted or stopped by it.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS task_key text COLLATE "C";
CREATE INDEX IF NOT EXISTS runs_task_key_day ON runs (task_key, created_at) WHERE task_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS kind_spend_caps (
    kind text COLLATE "C" PRIMARY KEY,
    daily_usd double precision,
    monthly_usd double precision,
    updated_by text,
    updated_at text NOT NULL
);
INSERT INTO kind_spend_caps (kind, daily_usd, monthly_usd, updated_by, updated_at)
VALUES ('image', 1.00, NULL, 'seed:owner-2026-12-13', '2026-12-13T00:00:00.000Z')
ON CONFLICT (kind) DO NOTHING;
CREATE INDEX IF NOT EXISTS requests_image_day ON requests (created_at) WHERE operation = 'image';
