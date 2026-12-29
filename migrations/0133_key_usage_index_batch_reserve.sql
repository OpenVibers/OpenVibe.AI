-- phase: expand
-- A person's Exchange-key calls are read by key, not by reading every call anyone made: the key-usage page
-- (server/platform/keys.js usage), the account export and the erase (server/account-data.js) find the person's keys
-- by owner and then those keys' rows through these two indexes.
CREATE INDEX IF NOT EXISTS exchange_key_usage_key_day ON exchange_key_usage (key_id, day);
CREATE INDEX IF NOT EXISTS exchange_api_keys_owner ON exchange_api_keys (owner);

-- Search batches (server/search/batches.js): each paid item takes its share of the batch's max_cost_usd before it
-- runs, in one statement, only while cost_usd + reserved_usd + the share stays within the cap. The item keeps its
-- share (search_batch_items.reserved_usd), and whoever ends it (its own last write, or the close of an item cut off by
-- a restart) gives it back. Rows from before this release start at 0, which is what they hold.
ALTER TABLE search_batches ADD COLUMN IF NOT EXISTS reserved_usd double precision NOT NULL DEFAULT 0;
ALTER TABLE search_batch_items ADD COLUMN IF NOT EXISTS reserved_usd double precision NOT NULL DEFAULT 0;
-- Items left running by a process that stopped mid-item are found here and closed (closeCutOff), never run again.
CREATE INDEX IF NOT EXISTS search_batch_items_running ON search_batch_items (started_at) WHERE status = 'running';
