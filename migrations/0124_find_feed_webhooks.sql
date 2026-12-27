-- phase: expand
-- Plan new 91: a Find feed's new, changed and ending events go to the owner's Exchange webhooks as their own types
-- (server/exchange/webhooks.js findFeed). Only widens the two checks 0095 set; every row they allowed stays allowed.
ALTER TABLE exchange_webhook_endpoints DROP CONSTRAINT IF EXISTS exchange_webhook_endpoints_events_check;
ALTER TABLE exchange_webhook_endpoints ADD CONSTRAINT exchange_webhook_endpoints_events_check CHECK (events <@ ARRAY['usage', 'earnings', 'offer.down', 'search.monitor', 'find.feed.new', 'find.feed.changed', 'find.feed.ending']::text[]);
ALTER TABLE exchange_webhook_deliveries DROP CONSTRAINT IF EXISTS exchange_webhook_deliveries_event_type_check;
ALTER TABLE exchange_webhook_deliveries ADD CONSTRAINT exchange_webhook_deliveries_event_type_check CHECK (event_type IN ('usage', 'earnings', 'offer.down', 'search.monitor', 'find.feed.new', 'find.feed.changed', 'find.feed.ending'));
