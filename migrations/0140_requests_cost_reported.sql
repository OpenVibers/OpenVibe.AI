-- phase: expand
-- 1 when a request-log row's cost_usd is what the provider's answer said it cost (OpenRouter's usage.cost on a
-- person's own key), so a 0 there is a free model (an OpenRouter ':free' model) and not "no price known". A person's
-- daily limit on the key counts such a 0 as 0; a 0 without it still counts at the standard rates. Rows written before
-- this column, and by a release that does not name it, are 0: never taken for free.
ALTER TABLE requests ADD COLUMN IF NOT EXISTS cost_reported smallint NOT NULL DEFAULT 0;
