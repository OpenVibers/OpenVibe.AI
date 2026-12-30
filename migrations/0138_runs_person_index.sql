-- phase: expand
-- no-transaction
-- A person's runs by their id (on_behalf_of's 'id', newest by created_at): the Action Center list, the usage summary
-- and a person's data export read only these rows instead of the whole runs table. Built without locking runs.
CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_person_created ON runs ((on_behalf_of::jsonb ->> 'id'), created_at) WHERE on_behalf_of IS NOT NULL;
