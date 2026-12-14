-- phase: expand
-- Plan credits (12-13, the owner: "we do have the free API credits that are included with our Codex and Claude plans … keep
-- track of how many of those we've used each month, and also how much are free, and also preference those when we can,
-- because those are free kind of anyway … make the most use of those … intelligently choose"). A provider whose account
-- receives a monthly API credit with a plan (Claude Max: $100 / $200 to the linked Console organization since 2026-10-07;
-- ChatGPT Pro: $100 / $200 to the linked API organization) gets a row: the amount, the day of the month it arrives (UTC)
-- and where it comes from. Its spend this cycle is summed from usage_daily. While some is left the router prefers that
-- provider at a pace that spends the credit evenly to the next grant, and what the credit covers is not counted toward
-- the money limits (the owner's day cap). No row = no credit, as before.
CREATE TABLE IF NOT EXISTS provider_credits (
    provider_key text COLLATE "C" PRIMARY KEY,
    monthly_usd double precision NOT NULL,
    resets_day integer NOT NULL DEFAULT 1,
    label text,
    source_url text,
    status text NOT NULL DEFAULT 'active',
    updated_by text,
    updated_at text NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_daily_provider_day ON usage_daily (provider_key, day);
