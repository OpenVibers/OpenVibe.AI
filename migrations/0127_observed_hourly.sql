-- phase: expand
-- A clean hour is a complete immutable snapshot of the source rows for that hour.
-- The aggregates store only provider/model counts and timing histograms, never owner/run ids or content.
CREATE TABLE exchange_observed_hourly (
    hour text COLLATE "C" PRIMARY KEY,
    ready boolean NOT NULL DEFAULT false,
    computed_at text COLLATE "C",
    sums jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX exchange_observed_pending ON exchange_observed_hourly (hour DESC) WHERE NOT ready;
CREATE INDEX runs_cached_source_observed ON runs(cached_from) WHERE status = 'cached' AND cached_from IS NOT NULL;

-- Invalidate in the same transaction as a relevant source write. An invalidated or absent hour
-- is read from source until the worker replaces it. Locking this row also serializes rebuilds
-- with commits of late attempts/receipts. Midnight and all range keys are ISO UTC text.
CREATE FUNCTION exchange_observed_dirty(at_text text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    IF at_text IS NULL OR length(at_text) < 13 THEN RETURN; END IF;
    INSERT INTO exchange_observed_hourly(hour, ready)
    VALUES (left(at_text, 13) || ':00:00.000Z', false)
    ON CONFLICT (hour) DO UPDATE SET ready = false;
END;
$$;

CREATE FUNCTION exchange_observed_run_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE dependent record;
BEGIN
    IF TG_OP <> 'INSERT' THEN PERFORM exchange_observed_dirty(OLD.created_at); END IF;
    IF TG_OP <> 'DELETE' THEN PERFORM exchange_observed_dirty(NEW.created_at); END IF;
    -- Cached answers inherit their source model when their own model/provider is missing.
    IF TG_OP <> 'UPDATE' OR (OLD.provider_key, OLD.model_key) IS DISTINCT FROM (NEW.provider_key, NEW.model_key) THEN
        FOR dependent IN SELECT DISTINCT created_at FROM runs
            WHERE status = 'cached' AND cached_from = CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END
            AND (provider_key IS NULL OR model_key IS NULL) ORDER BY created_at
        LOOP PERFORM exchange_observed_dirty(dependent.created_at); END LOOP;
    END IF;
    RETURN NULL;
END;
$$;
CREATE TRIGGER exchange_observed_run_dirty AFTER INSERT OR DELETE OR UPDATE OF
    created_at, status, synthetic, service_tier, error_code, provider_key, model_key, cached_from
    ON runs FOR EACH ROW EXECUTE FUNCTION exchange_observed_run_dirty();

CREATE FUNCTION exchange_observed_child_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected record;
BEGIN
    FOR affected IN SELECT DISTINCT created_at FROM runs
        WHERE id IN (CASE WHEN TG_OP <> 'INSERT' THEN OLD.run_id END, CASE WHEN TG_OP <> 'DELETE' THEN NEW.run_id END)
        ORDER BY created_at
    LOOP PERFORM exchange_observed_dirty(affected.created_at); END LOOP;
    RETURN NULL;
END;
$$;
CREATE TRIGGER exchange_observed_request_dirty AFTER INSERT OR DELETE OR UPDATE OF
    run_id, status, operation, provider_key, model_key, tokens_in, tokens_out, tokens_cached, output_hash, latency_ms, error, error_class
    ON requests FOR EACH ROW EXECUTE FUNCTION exchange_observed_child_dirty();
CREATE TRIGGER exchange_observed_receipt_dirty AFTER INSERT OR DELETE OR UPDATE OF run_id, body
    ON ai_receipts FOR EACH ROW EXECUTE FUNCTION exchange_observed_child_dirty();

CREATE FUNCTION exchange_observed_truncated() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE exchange_observed_hourly SET ready = false WHERE ready;
    RETURN NULL;
END;
$$;
CREATE TRIGGER exchange_observed_runs_truncated AFTER TRUNCATE ON runs FOR EACH STATEMENT EXECUTE FUNCTION exchange_observed_truncated();
CREATE TRIGGER exchange_observed_requests_truncated AFTER TRUNCATE ON requests FOR EACH STATEMENT EXECUTE FUNCTION exchange_observed_truncated();
CREATE TRIGGER exchange_observed_receipts_truncated AFTER TRUNCATE ON ai_receipts FOR EACH STATEMENT EXECUTE FUNCTION exchange_observed_truncated();
