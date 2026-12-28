-- phase: expand
-- What Google's Decisions API (gemini-decision-1) has cost this month, beside the route totals of 0133: the Setup page's
-- Decisions cap (server/setup/caps.js) counts it with the runs on decide.fallback. A call to it is no run: it is metered
-- only as a requests row with no run_id (server/api/decisions.js createGeminiDecider, POST /api/v1/decisions and Auto's
-- routing step). A request of a run is already in its run's cost, so it is left out here.
-- The total is kept under the key 'gemini/gemini-decision-1', which no route can have (route keys never hold a '/'), in
-- the same transaction as each insert, delete and change of such a row, whichever release wrote it.
CREATE FUNCTION decisions_api_month_spend_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' AND OLD.run_id IS NULL AND OLD.provider_key = 'gemini' AND OLD.model_key = 'gemini-decision-1' THEN
        PERFORM run_route_month_spend_add('gemini/gemini-decision-1', OLD.created_at, -(COALESCE(OLD.cost_usd, 0)::numeric));
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.run_id IS NULL AND NEW.provider_key = 'gemini' AND NEW.model_key = 'gemini-decision-1' THEN
        PERFORM run_route_month_spend_add('gemini/gemini-decision-1', NEW.created_at, COALESCE(NEW.cost_usd, 0)::numeric);
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER decisions_api_month_spend_insert AFTER INSERT ON requests FOR EACH ROW
    WHEN (NEW.run_id IS NULL AND NEW.model_key = 'gemini-decision-1') EXECUTE FUNCTION decisions_api_month_spend_apply();
CREATE TRIGGER decisions_api_month_spend_delete AFTER DELETE ON requests FOR EACH ROW
    WHEN (OLD.run_id IS NULL AND OLD.model_key = 'gemini-decision-1') EXECUTE FUNCTION decisions_api_month_spend_apply();
CREATE TRIGGER decisions_api_month_spend_update AFTER UPDATE OF run_id, provider_key, model_key, cost_usd, created_at ON requests FOR EACH ROW
    WHEN (OLD.model_key = 'gemini-decision-1' OR NEW.model_key = 'gemini-decision-1') EXECUTE FUNCTION decisions_api_month_spend_apply();

CREATE FUNCTION decisions_api_month_spend_truncated() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM run_route_month_spend WHERE route_key = 'gemini/gemini-decision-1';
    RETURN NULL;
END;
$$;
CREATE TRIGGER decisions_api_month_spend_truncated AFTER TRUNCATE ON requests FOR EACH STATEMENT EXECUTE FUNCTION decisions_api_month_spend_truncated();

-- Calls made before this migration: this month's and last month's, as 0133 does for runs. CREATE TRIGGER above locks
-- requests against writes until this transaction ends, so no call is counted twice or missed.
INSERT INTO run_route_month_spend (route_key, month, cost_usd)
SELECT 'gemini/gemini-decision-1', left(created_at, 7), SUM(cost_usd::numeric)
FROM requests
WHERE run_id IS NULL AND provider_key = 'gemini' AND model_key = 'gemini-decision-1'
    AND created_at >= to_char(date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month', 'YYYY-MM')
GROUP BY left(created_at, 7)
ON CONFLICT (month, route_key) DO UPDATE SET cost_usd = run_route_month_spend.cost_usd + excluded.cost_usd;
