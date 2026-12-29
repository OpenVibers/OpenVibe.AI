-- phase: expand
-- What the month's runs on each recorded route have cost: the total a Setup monthly cap (server/setup/caps.js) reads
-- before every run of its task kind, instead of summing every run of the month again. A run counts as the cap always
-- counted it: status succeeded or cached, under its route_key, in the UTC month of its created_at (YYYY-MM).
-- The database keeps it in step with runs: every insert, delete, and change of a counted column moves the totals in
-- the same transaction, whichever path or release wrote the run. numeric, so adding and taking back a cost is exact.
CREATE TABLE run_route_month_spend (
    route_key text COLLATE "C" NOT NULL,
    month text COLLATE "C" NOT NULL,
    cost_usd numeric NOT NULL DEFAULT 0,
    PRIMARY KEY (month, route_key)
);

CREATE FUNCTION run_route_month_spend_add(rk text, at_text text, amount numeric) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF rk IS NULL OR at_text IS NULL THEN RETURN; END IF;
    INSERT INTO run_route_month_spend (route_key, month, cost_usd) VALUES (rk, left(at_text, 7), amount)
    ON CONFLICT (month, route_key) DO UPDATE SET cost_usd = run_route_month_spend.cost_usd + excluded.cost_usd;
END;
$$;

CREATE FUNCTION run_route_month_spend_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP <> 'INSERT' AND OLD.status IN ('succeeded', 'cached') THEN
        PERFORM run_route_month_spend_add(OLD.route_key, OLD.created_at, -(COALESCE(OLD.cost_usd, 0)::numeric));
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.status IN ('succeeded', 'cached') THEN
        PERFORM run_route_month_spend_add(NEW.route_key, NEW.created_at, COALESCE(NEW.cost_usd, 0)::numeric);
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER run_route_month_spend_apply AFTER INSERT OR DELETE OR UPDATE OF route_key, status, cost_usd, created_at
    ON runs FOR EACH ROW EXECUTE FUNCTION run_route_month_spend_apply();

CREATE FUNCTION run_route_month_spend_truncated() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM run_route_month_spend;
    RETURN NULL;
END;
$$;
CREATE TRIGGER run_route_month_spend_truncated AFTER TRUNCATE ON runs FOR EACH STATEMENT EXECUTE FUNCTION run_route_month_spend_truncated();

-- Runs made before this migration: this month's and last month's (a release that starts on the last evening of a
-- month still reads the right one). CREATE TRIGGER above locks runs against writes until this transaction ends, so no
-- run is counted twice or missed. Older months are never read by a cap.
INSERT INTO run_route_month_spend (route_key, month, cost_usd)
SELECT route_key, left(created_at, 7), SUM(cost_usd::numeric)
FROM runs
WHERE status IN ('succeeded', 'cached') AND route_key IS NOT NULL
    AND created_at >= to_char(date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month', 'YYYY-MM')
GROUP BY route_key, left(created_at, 7)
ON CONFLICT (month, route_key) DO UPDATE SET cost_usd = run_route_month_spend.cost_usd + excluded.cost_usd;
