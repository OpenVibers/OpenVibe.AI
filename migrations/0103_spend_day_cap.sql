-- phase: expand
-- A daily cap beside the per-task cap (12-13, server/spend-consents.js): a person's yes to a service may also bound what it
-- spends of their Vibes in one UTC day (the owner turned Codes on at $5 a day; Exchange's spending page could only bound
-- one task). NULL = no daily cap, as before. The day's spend is summed from spend_task_spend by person and service.
ALTER TABLE spend_consents ADD COLUMN IF NOT EXISTS day_cap_nano bigint;
CREATE INDEX IF NOT EXISTS spend_task_spend_day ON spend_task_spend (subject, service, updated_at);
