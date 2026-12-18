-- phase: expand
-- The generation-time source stamp (MediaHub #692 contract): descriptions and translated
-- captions record the Live source_revision captured from the snapshot their segments came
-- from, so the serving hop can prove the stored bytes still belong to the current source
-- before it forwards them. NULL on legacy rows is unstamped, never a match.
ALTER TABLE audio_tracks ADD COLUMN IF NOT EXISTS source_revision text;
