'use strict';
/**
 * The deep dive's model calls: one JSON answer per call, validated against a schema before it is used.
 *
 * Everything goes through the provider pool (server/providers/) with the run's own context, so the call is on the
 * run's receipt, its provider quota and its cancellation signal. A route is resolved like a workflow's: the JSON
 * route (`default.json`) for text, the same route with an image for a vision call, and `background.vision` for
 * Expert reads that may wait. A call that answers invalid JSON is asked once more; a second bad answer fails the
 * run (output.invalid), because nothing is ever filled in.
 */
const { AiError, parseJsonLoose, sha256 } = require('../util');
const schemas = require('../schemas');

function createLlm({ registry, pool, config = {}, log = console, clock = { now: () => Date.now() } }) {
    async function routeFor(key) {
        const r = await registry.resolveRoute(key);
        if (!r) throw new AiError(503, 'route.unavailable', `no route ${key}`);
        if (r.disabled) throw new AiError(503, 'route.unavailable', `route ${key} is disabled`);
        return r;
    }

    /**
     * call({ routeKey, system, user, image, schema, schemaName, maxTokens, temperature, signal, ctx, retry, prefer, exclude, maxCostUsd })
     * -> { json, provider, model, tokens_in, tokens_out, cost_usd, ms, route, synthetic, offers }
     *
     * cost_usd and the token counts cover every attempt of the call, the unusable first answer included, and so does a
     * thrown error: err.cost_usd is what the call is known to have spent before it failed (the pool's failed attempts
     * included), err.spend_unresolved that an attempt may have been billed with no known cost, and err.offers the
     * offers that wrote for it, as the pool's stable 'provider:model' (never the name a provider answered with). A
     * caller that owns its own retry passes retry: false, which is then one provider call (no pool retry or fallback
     * behind its back), and names those offers in exclude (ctx.excludeOffers): the pool never asks them again, or fails
     * provider.no_other_offer before spending anything. maxCostUsd is what the call may charge in all: each attempt is
     * capped by what is left of it (on an estimate of the input), after an unresolved attempt nothing more is asked, and
     * cost_usd (err.cost_usd too) is never more than it: an input billed above the estimate is not passed on.
     */
    async function call({ routeKey = 'default.json', system, user, image = null, schema = null, schemaName = 'result', maxTokens = 3000, temperature = 0.3, signal = null, ctx = {}, retry = true, prefer = null, exclude = null, maxCostUsd = null }) {
        const ceiling = maxCostUsd != null && Number.isFinite(Number(maxCostUsd)) ? Math.max(0, Number(maxCostUsd)) : null;
        const spent = { cost: 0, tokensIn: 0, tokensOut: 0, offers: [], unresolved: false, ceiling };
        const route = await routeFor(routeKey).catch((err) => { throw withSpend(err, spent, []); });   // nothing spent yet
        const excludeOffers = [...(Array.isArray(ctx.excludeOffers) ? ctx.excludeOffers : []), ...(Array.isArray(exclude) ? exclude : [])].map(String);
        const t0 = clock.now();
        let ask = user, temp = temperature, avoidOffers = Array.isArray(ctx.avoidOffers) ? ctx.avoidOffers : [];
        for (let attempt = 1; ; attempt++) {
            const req = {
                system: system ? [{ text: system, cache: true }] : [],
                messages: [{ role: 'user', content: ask }],
                image,
                json: schema ? { name: schemaName, schema, strict: false } : null,
                maxTokens: Math.max(64, Math.min(8000, maxTokens)),
                temperature: temp,
                // A soft preference for one offer (provider/model): the pool honours it when it is healthy, within the
                // price ceiling and able to do the job, and says so; otherwise it picks as usual (providers/task.js).
                ...(prefer ? { prefer } : {}),
                timeoutMs: route.timeout_ms || 90000,
                cacheKey: null,
            };
            let exec;
            const sink = { failed_usd: 0, unresolved: false };
            try {
                exec = await pool.execute(route, 'chat', req, {
                    ...ctx, ...(avoidOffers.length ? { avoidOffers } : {}), ...(excludeOffers.length ? { excludeOffers } : {}),
                    ...(retry === false ? { singleAttempt: true } : {}),
                    ...(ceiling != null ? { attemptCeilingUsd: Math.max(0, ceiling - spent.cost) } : {}),
                    spendSink: sink,
                    routeKey: route.key, routeVersion: route.version, promptHash: sha256({ s: system, u: ask, i: image ? 1 : 0 }),
                    ...(signal ? { signal } : {}),
                });
            } catch (err) {
                spent.cost += Number(sink.failed_usd) || 0;
                if (sink.unresolved || timedOut(err)) spent.unresolved = true;
                throw withSpend(err, spent, offersTried(err));
            }
            // The pool's attempts that failed before this answer spent too.
            spent.cost += Number(sink.failed_usd) || 0;
            if (sink.unresolved) spent.unresolved = true;
            const offer = exec.offer || (exec.provider ? `${exec.provider}:${exec.model || ''}` : null);
            spent.cost += Number(exec.cost) || 0;
            spent.tokensIn += (exec.usage && exec.usage.input) || 0;
            spent.tokensOut += (exec.usage && exec.usage.output) || 0;
            if (offer && !spent.offers.includes(offer)) spent.offers.push(offer);
            const text = exec.result.text || '';
            let json = exec.result.json || null;
            if (!json) json = parseJsonLoose(text);
            const valid = json && (!schema || schemas.validate(schema, json).valid);
            if (valid) {
                return {
                    json, provider: exec.provider || null, model: exec.model || null,
                    tokens_in: spent.tokensIn, tokens_out: spent.tokensOut,
                    cost_usd: charged(spent), ms: clock.now() - t0, route, synthetic: Boolean(exec.synthetic), offers: [...spent.offers],
                };
            }
            // A retry needs room under the ceiling and no attempt of unknown cost.
            if (attempt === 1 && retry && !spent.unresolved && (ceiling == null || spent.cost < ceiling)) {
                const problem = json ? schemas.validate(schema, json).errors.map((e) => `${e.path} ${e.message}`).join('; ') : 'the answer was not JSON';
                // Asked again with what was wrong, and by another model first: the same model tended to repeat the same
                // mistake (12-05: 3 of 11 deep dives failed output.invalid after its own retry). The first answer's cost
                // stays on this call.
                ask = `${user}\n\nYour previous answer was not valid (${problem.slice(0, 400)}). Answer again with only the JSON object the instructions name, nothing before or after it.`;
                temp = 0.1;
                if (offer) avoidOffers = [...avoidOffers, offer];
                continue;
            }
            const errors = json ? schemas.validate(schema, json).errors : [{ path: '/', message: 'not JSON' }];
            throw withSpend(new AiError(502, 'output.invalid', `the model answered a shape the deep dive cannot use: ${errors.map((e) => `${e.path} ${e.message}`).slice(0, 4).join('; ')}`), spent, []);
        }
    }

    /**
     * embed(texts) -> { vectors, model, provider, cost_usd, ms }: the platform's embedding route (default.embedding),
     * for ranking (search v2's rerank). Short timeout: a ranking that is late is skipped, never waited for.
     */
    async function embed(texts, { signal = null, ctx = {}, timeoutMs = 8000 } = {}) {
        const route = await routeFor('default.embedding');
        const t0 = clock.now();
        const exec = await pool.execute(route, 'embed', { input: texts.map((t) => String(t == null ? '' : t)), timeoutMs: Math.min(route.timeout_ms || 30000, timeoutMs) }, {
            ...ctx, routeKey: route.key, routeVersion: route.version, promptHash: null, ...(signal ? { signal } : {}),
        });
        const vectors = (exec.result && exec.result.vectors) || [];
        return { vectors, model: exec.model || null, provider: exec.provider || null, cost_usd: Number(exec.cost) || 0, ms: clock.now() - t0 };
    }

    return { call, embed, routeFor };
}

/** What a call charges: what it spent, never more than its ceiling (maxCostUsd) when it has one. */
function charged(spent) {
    return spent.ceiling != null && spent.cost > spent.ceiling ? spent.ceiling : spent.cost;
}

function attemptsOf(err) {
    return err && err.extra && err.extra.explain && Array.isArray(err.extra.explain.attempts) ? err.extra.explain.attempts : [];
}

/** The offers that wrote for a failed pool request (not the ones it skipped), as the pool's stable 'provider:model'. */
function offersTried(err) {
    return attemptsOf(err).filter((a) => a && a.provider && a.status && a.status !== 'skipped').map((a) => a.offer || `${a.provider}:${a.model || ''}`);
}

/** A pool request with an attempt that timed out: it may have been billed with no known cost. */
function timedOut(err) {
    return attemptsOf(err).some((a) => a && a.status === 'timeout');
}

/**
 * The error, carrying what the call is known to have spent before it (err.cost_usd), whether some of it is unknown
 * (err.spend_unresolved) and the offers that wrote for it (err.offers).
 */
function withSpend(err, spent, more) {
    const e = err instanceof Error ? err : new Error(String(err));
    const offers = [...new Set([...spent.offers, ...more])];
    try {
        e.cost_usd = charged(spent);
        e.spend_unresolved = Boolean(spent.unresolved);
        e.offers = offers;
    } catch { /* a frozen error keeps its own fields */ }
    return e;
}

module.exports = { createLlm };
