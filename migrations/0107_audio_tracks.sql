-- phase: expand
-- The stored speech tracks (M26 steps 4-7): the last completed descriptions and translated
-- captions per Media object and language, written by POST /v1/audio/descriptions and
-- POST /v1/audio/translate as they answer, read back by POST /v1/audio/captions. Keyed by the
-- Media object id exactly as the runs are cached; a missing row is an honest "no track yet",
-- never an invented one. The payload is the track itself (cues or caption segments).
CREATE TABLE IF NOT EXISTS audio_tracks (
    object_id text COLLATE "C" NOT NULL,
    lang text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    payload jsonb NOT NULL,
    updated_at text NOT NULL,
    PRIMARY KEY (object_id, lang, kind)
);
