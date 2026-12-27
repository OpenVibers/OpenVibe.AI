'use strict';
const { AiError } = require('../util');
const { checkEffort } = require('./providers');
const round = v => v == null ? null : Math.round(Number(v) * 1e8) / 1e8;
function createAnalytics({ db, catalog, registry = null, pool = null, clock = { now: () => Date.now() }, fidelity = null }) {
    const cache = new Map();
    /** `exact` (internal, curves only): {provider, model} lowercased; prices only that one catalog offer, never
     *  the slug's other providers, so a score and a cost are one endpoint's measurements. */
    async function estimate(query, catalogData = null, exact = null) {
        const model = query.model;
        if (typeof model !== 'string' || !model || model.length > 256) throw new AiError(422, 'input.invalid', 'model is required');
        const effort = checkEffort(query.effort || 'medium');
        if (effort === 'auto') throw new AiError(422, 'input.invalid', 'estimate requires a resolved effort');
        const kind = query.kind === undefined ? null : query.kind;
        if (kind !== null && (typeof kind !== 'string' || !/^[a-z][a-z0-9_.-]{0,99}$/.test(kind))) throw new AiError(422, 'input.invalid', 'invalid kind');
        const input = query.input_tokens === undefined ? null : Number(query.input_tokens);
        if (input !== null && (!Number.isSafeInteger(input) || input < 1 || input > 10000000)) throw new AiError(422, 'input.invalid', 'input_tokens must be an integer from 1 to 10000000');
        const key = JSON.stringify([model, effort, kind, input, exact ? [exact.provider, exact.model] : null]);
        const hit = cache.get(key);
        if (hit && hit.until > clock.now()) return hit.value;
        const data = catalogData || await catalog.models({ days: 7 });
        const prices = [];
        for (const m of data.models || []) for (const o of m.offers || []) {
            const matches = exact
                ? String(o.provider || '').toLowerCase() === exact.provider && String(o.model || '').toLowerCase() === exact.model
                : [m.slug, m.canonical, o.model, `${o.provider}/${o.model}`].includes(model);
            if (!matches || !o.price) continue;
            prices.push({ provider: o.provider, model: o.model, pin: o.price.in, pout: o.price.out, pcached: o.price.cached == null ? o.price.in : o.price.cached });
        }
        // Catalog provider names are public upstream names (the internal shared route
        // may display as openai). Receipts keep route keys; price those exact routes.
        if (registry && pool && prices.length) {
            const publicPrices = prices.splice(0);
            const providers = new Map((await registry.listProviders()).map(p => [p.key, p]));
            for (const row of await registry.listModels()) {
                const provider = providers.get(row.provider_key);
                if (!provider) continue;
                const shown = require('../providers/upstream').upstreamOf(provider).key;
                if (!publicPrices.some(p => p.provider === shown && p.model === row.model_key)) continue;
                const cards = await pool.rateCardsFor(row.provider_key, row.model_key);
                if (!cards) continue;
                const p = require('../providers/rate-cards').pricesOf(cards);
                prices.push({ provider: row.provider_key, model: row.model_key, pin: p.in, pout: p.out, pcached: p.cached == null ? p.in : p.cached });
            }
        }
        const basis = { window_days: 30, percentile: [25, 75], model, effort, kind, input_tokens: input, pricing: 'current offer prices; output/input and cache/input ratios when input_tokens supplied' };
        const row = prices.length ? await db.prepare(`WITH samples AS (
            SELECT a.body::jsonb AS b FROM ai_receipts a JOIN runs r ON r.id = a.run_id
            WHERE a.created_at >= ? AND r.status = 'succeeded' AND r.synthetic = 0
              AND COALESCE(NULLIF(a.body::jsonb->>'effort_requested', 'auto'), a.body::jsonb->>'effort_applied') = ?
              AND (?::text IS NULL OR a.body::jsonb->>'kind' = ?)
        ), tokens AS (
            SELECT b, (b->'usage'->>'tokens_in')::numeric ti,
                ((b->'usage'->>'tokens_out')::numeric + COALESCE((b->'usage'->>'tokens_reasoning')::numeric, 0)) tout,
                COALESCE((b->'usage'->>'tokens_cached')::numeric, 0) tc
            FROM samples
        ), costs AS (
            SELECT ((GREATEST(ti - LEAST(tc, ti), 0) * p.pin + LEAST(tc, ti) * p.pcached + tout * p.pout)
                * CASE WHEN ?::numeric IS NULL THEN 1 ELSE ?::numeric / NULLIF(ti, 0) END) / 1000000 AS cost
            FROM tokens JOIN jsonb_to_recordset(?::jsonb) AS p(provider text, model text, pin numeric, pout numeric, pcached numeric)
                ON b->'offer'->>'provider' = p.provider AND b->'offer'->>'model' = p.model
            WHERE ti > 0 AND tout >= 0
        ) SELECT COUNT(cost)::int n, percentile_cont(0.25) WITHIN GROUP (ORDER BY cost) low,
            percentile_cont(0.75) WITHIN GROUP (ORDER BY cost) high FROM costs`).get(new Date(clock.now() - 30 * 86400000).toISOString(), effort, kind, kind, input, input, JSON.stringify(prices)) : { n: 0 };
        const n = Number(row.n);
        const value = { low_usd: n < 20 ? null : round(row.low), high_usd: n < 20 ? null : round(row.high), n, basis: { ...basis, status: n < 20 ? 'no_data' : 'receipts' } };
        if (cache.size >= 128) cache.delete(cache.keys().next().value);
        cache.set(key, { until: clock.now() + 30000, value });
        return value;
    }
    async function ladder(id, principal) {
        if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) throw new AiError(422, 'input.invalid', 'invalid ladder id');
        const subject = principal.subject || {};
        const ob = principal.onBehalfOf || principal.claims && principal.claims.on_behalf_of;
        const owner = typeof ob === 'object' ? ob && ob.id : ob;
        const rows = await db.prepare(`SELECT (body::jsonb->>'effort_rung')::int rung,
            COUNT(*)::int n, SUM(COALESCE((body::jsonb->>'cost_usd')::numeric, 0)) cost_usd
            FROM ai_receipts WHERE body::jsonb->>'ladder_id' = ?
            AND ((requester_type = ? AND requester_id = ?) OR (owner_type = 'user' AND owner_id = ?))
            GROUP BY (body::jsonb->>'effort_rung')::int ORDER BY rung`).all(id, subject.type || '', subject.id || '', owner || (subject.type === 'user' ? subject.id : ''));
        if (!rows.length) throw new AiError(404, 'ladder.not_found', 'no such ladder');
        const rungs = rows.map(r => ({ rung: Number(r.rung), n: Number(r.n), cost_usd: round(r.cost_usd) }));
        return { ladder_id: id, cost_usd: round(rungs.reduce((n, r) => n + r.cost_usd, 0)), rungs };
    }
    /** Matched quality-effort curves (item 124): Bench fidelity scores joined to 30-day receipt-backed
     *  effort cost bands, per model and effort level. A point exists only where BOTH sides measured it —
     *  unmatched models/levels are counted, never filled in. */
    async function curves() {
        let fidelityMap = new Map();
        if (fidelity && typeof fidelity.read === 'function') {
            try { fidelityMap = await fidelity.read() || new Map(); } catch { fidelityMap = new Map(); }
        }
        const byOffer = new Map();
        for (const [key, v] of fidelityMap) {
            const raw = String(key);
            const sep = raw.indexOf('\0');
            const provider = sep >= 0 ? raw.slice(0, sep).trim().toLowerCase() : '';
            const model = sep >= 0 ? raw.slice(sep + 1).trim().toLowerCase() : raw.trim().toLowerCase();
            if (!provider || !model || !v || v.score == null) continue;
            const pairKey = `${provider}\0${model}`;
            const cur = byOffer.get(pairKey);
            if (!cur || (v.n || 0) > cur.n) byOffer.set(pairKey, { provider, model, score: v.score, n: v.n || 0 });
        }
        const offers = [...byOffer.values()].sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)).slice(0, 25);
        const catalogData = await catalog.models({ days: 7 });
        const points = [];
        let unmatched = 0;
        for (const pair of offers) {
            for (const effort of ['low', 'medium', 'high', 'max']) {
                // Constrain both the provider and endpoint through the cost join: a score and a cost from
                // different providers for the same bare model are not one measurement. The pair is matched to
                // the catalog offer itself (case-insensitively, as the fidelity keys are lowercased), never
                // through the slug matcher, where "provider/model" can be another offer's catalog slug.
                const est = await estimate({ model: `${pair.provider}/${pair.model}`, effort }, catalogData, { provider: pair.provider, model: pair.model }).catch(() => null);
                if (!est || est.low_usd == null) { unmatched++; continue; }
                points.push({ provider: pair.provider, model: pair.model, effort,
                    quality_score: pair.score, fidelity_n: pair.n,
                    cost_low_usd: est.low_usd, cost_high_usd: est.high_usd, receipts_n: est.n });
            }
        }
        return { points, basis: { window_days: 30, fidelity_models: byOffer.size, models_considered: offers.length,
            unmatched_points: unmatched, note: 'a point needs both a Bench fidelity score and >=20 receipts for the same provider and model in 30 days' } };
    }

    return { estimate, ladder, curves };
}
async function cacheShares(db, clock) {
    const rows = await db.prepare(`SELECT q.provider_key, q.model_key, SUM(q.tokens_in)::numeric input,
        SUM(q.tokens_cached)::numeric cached FROM requests q JOIN runs r ON r.id = q.run_id
        WHERE q.created_at >= ? AND q.status = 'ok' AND r.synthetic = 0
        GROUP BY q.provider_key, q.model_key`).all(new Date(clock.now() - 7 * 86400000).toISOString());
    return new Map(rows.map(r => [`${r.provider_key}/${r.model_key}`, Number(r.input) > 0 ? Math.min(1, Math.max(0, Number(r.cached) / Number(r.input))) : null]));
}
module.exports = { createAnalytics, cacheShares };
