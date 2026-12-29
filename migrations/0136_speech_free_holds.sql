-- phase: expand
-- Free speech (12-28, server/speech-free.js): a line read aloud for a person without their own key may use the voices'
-- own providers on the network's accounts, held before each call. Two pieces:
--   speech_free_holds  one row per provider call of a free speech line: its estimate in nano-USD and its characters,
--                      'held' until the run ends, then 'spent' (it answered) or 'released'. The ledger of the speech
--                      day/month cap and of a person's characters a day; subject is NULL once the account is deleted.
--   kind_spend_caps    the speech cap, seeded at $1.00 a day (the owner: AI at most $2 a day, pictures $1).
CREATE TABLE IF NOT EXISTS speech_free_holds (
    id text COLLATE "C" PRIMARY KEY,
    run_id text COLLATE "C" NOT NULL,
    subject text COLLATE "C",
    provider_key text COLLATE "C" NOT NULL,
    voice text COLLATE "C" NOT NULL,
    day text COLLATE "C" NOT NULL,
    chars integer NOT NULL,
    usd_nano bigint NOT NULL,
    state text COLLATE "C" NOT NULL DEFAULT 'held',
    created_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS speech_free_holds_day ON speech_free_holds (day, provider_key);
CREATE INDEX IF NOT EXISTS speech_free_holds_subject_day ON speech_free_holds (subject, day);
CREATE INDEX IF NOT EXISTS speech_free_holds_run ON speech_free_holds (run_id);
CREATE INDEX IF NOT EXISTS requests_speak_day ON requests (created_at) WHERE operation = 'speak';
INSERT INTO kind_spend_caps (kind, daily_usd, monthly_usd, updated_by, updated_at)
VALUES ('speech', 1.00, NULL, 'seed:owner-2026-12-28', '2026-12-28T00:00:00.000Z')
ON CONFLICT (kind) DO NOTHING;
