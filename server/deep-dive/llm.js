'use strict';
/**
 * The deep dive's model calls: one JSON answer per call, validated against a schema before it is used.
 *
 * Everything goes through the provider pool (server/providers/) with the run's own context, so the call is on the
 * run's receipt, its provider quota and its cancellation signal. A route is resolved like a workflow's: the JSON
 * route (`default.json`) for text, the same route with an image for a vision call, and `background.vision` for
 * Expert reads that may wait. A call that answers invalid JSON is asked once more; a second bad answer fails the
 * run (output.invalid), because nothing is ever filled in. A search's write step may ask the route's other models
 * once when the model the route pins does not answer (call's pinFallback, behind AI_SEARCH_PIN_FALLBACK).
 */
const { AiError, parseJsonLoose, sha256 } = require('../util');
const schemas = require('../schemas');
const latency = require('../latency');
const { createSpendCap, bothRoutes, tokensAtMost } = require('../providers/spend-cap');
const { schemaInstruction } = require('../providers/common');

/** The part of a call's cost that is a bound, not a bill. */
const openPart = (money) => (money.unresolved() > 0 ? { unresolved_usd: money.unresolved() } : {});
/** An error with what its call cost on it. */
const withCost = (err, money) => (err && typeof err === 'object' ? Object.assign(err, { cost_usd: money.spent() }, openPart(money)) : err);
/** The offers that wrote for a failed pool request (not the ones it skipped), as the pool's stable 'provider:model'. */
function offersTried(err) {
    const attempts = err && err.extra && err.extra.explain && Array.isArray(err.extra.explain.attempts) ? err.extra.explain.attempts : [];
    return attempts.filter((a) => a && a.provider && a.status && a.status !== 'skipped').map((a) => a.offer || `${a.provider}:${a.model || ''}`);
}
/** withCost, and the offers that wrote for the call (err.offers): the ones before it and the ones that failed in it. */
function withSpend(err, money, so, more) {
    const e = withCost(err, money);
    if (e && typeof e === 'object') { try { e.offers = [...new Set([...so.offers, ...more])]; } catch { /* a frozen error keeps its own fields */ } }
    return e;
}
/** An answer's cost, spent; one that came without any count of its tokens stays booked at the most it could cost. */
function settle(money, exec) {
    const u = exec.usage || {};
    money.failed({ cost_usd: exec.cost, unresolved: !(Number(exec.cost) > 0) && !(u.input || u.output || u.reasoning) });
}

/** Whether a failed step may try the route's other models: the pool or the model failed, not the request. */
function pinFallbackFits(err) {
    const code = String((err && err.code) || '');
    if (code.startsWith('policy.') || code === 'route.unavailable') return false;
    if (err && err.name === 'AbortError') return false;
    return !err || !err.status || err.status >= 500;
}

function createLlm({ registry, pool, config = {}, log = console, clock = { now: () => Date.now() } }) {
    async function routeFor(key) {
        const r = await registry.resolveRoute(key);
        if (!r) throw new AiError(503, 'route.unavailable', `no route ${key}`);
        if (r.disabled) throw new AiError(503, 'route.unavailable', `route ${key} is disabled`);
        return r;
    }

    /**
     * call({ routeKey, system, user, image, schema, schemaName, maxTokens, temperature, signal, ctx, retry, prefer, exclude, maxCostUsd, options })
     * pinFallback (plan 210, behind AI_SEARCH_PIN_FALLBACK): a write step on a route that pins a model which failed for a
     * pool or model reason asks the route's other models once (ctx.pinFallback), while stillWanted() says yes. With
     * retry: false the caller owns that retry instead: its own second write passes pinFallbackAfter (the first's error).
     * -> { json, provider, model, tokens_in, tokens_out, cost_usd, ms, route, synthetic, offers }
     * maxCostUsd is a hard limit over every attempt of the call (providers/spend-cap.js): 402 ai.over_budget when no offer
     * fits it. cost_usd is everything the call cost, its failed attempts included, and every error carries it too (0 when
     * nothing was asked). unresolved_usd is the part of it no provider confirmed: an attempt that ended with no count is
     * booked at the most it could cost. The token counts cover both asks too.
     *
     * offers (err.offers too) are the offers that wrote for the call, as the pool's stable 'provider:model' (never the name
     * a provider answered with). A caller that owns its own retry passes retry: false, which is then one provider call (no
     * pool retry or fallback behind its back), and names the offers that already wrote in exclude (ctx.excludeOffers): the
     * pool never asks them again, or fails provider.no_other_offer before spending anything.
     */
    async function call(opts = {}) {
        // One limit over every attempt, the fallback's included (providers/spend-cap.js): a step holds what it may cost
        // once, so a second ask on another model spends what the first left, never a new limit of its own.
        const money = opts.money || createSpendCap(opts.maxCostUsd, { images: opts.image ? 1 : 0 });
        const ctx = opts.ctx || {};
        // A caller that owns its retry (retry: false, Standard Search's answer) asks the route's other models on its own
        // second write (pinFallbackAfter: the first write's error): this is then that one ask, never a second behind it.
        if (opts.retry === false) {
            const after = opts.pinFallbackAfter;
            const fallback = after !== undefined && !ctx.pinFallback && await pinFallbackRoute(opts, after);
            return callOnce({ ...opts, money, ...(fallback ? { ctx: { ...ctx, pinFallback: true } } : {}) });
        }
        try {
            return await callOnce({ ...opts, money });
        } catch (err) {
            // Plan 210: a search's write step (opts.pinFallback) on a route that pins a model the pool serves but that
            // could not answer (an error, or an unusable shape twice) asks the route's other models once, the pin last
            // and within its price, as the pool already does when nothing serves the pin. Off unless the operator
            // turns it on (AI_SEARCH_PIN_FALLBACK); never after a cancel, a policy refusal, the money running out
            // (402 ai.over_budget) or a caller's mistake.
            if (!opts.pinFallback || ctx.pinFallback || !(await pinFallbackRoute(opts, err))) throw err;
            // The fallback's offers and cost are the call's: the pin's attempts stay on it (main's err.offers).
            return callOnce({ ...opts, money, ctx: { ...ctx, pinFallback: true }, before: { offers: Array.isArray(err.offers) ? err.offers : [], tokensIn: 0, tokensOut: 0 } });
        }
    }

    /** Whether a call that failed with err may ask its route's other models: the switch, the failure, the pin, the caller. */
    async function pinFallbackRoute(opts, err) {
        if (!config.searchPinFallback || !pinFallbackFits(err) || (opts.signal && opts.signal.aborted)) return false;
        const route = await routeFor(opts.routeKey || 'default.json').catch(() => null);
        if (!route || !route.constraints || !route.constraints.model) return false;
        // Asked again right before the second call: a run cancelled while the pin was asked (a research run has no
        // signal; its cancel is a row) gets no other model's call. A check that fails counts as no.
        if (opts.signal && opts.signal.aborted) return false;
        if (typeof opts.stillWanted === 'function' && !(await Promise.resolve().then(opts.stillWanted).catch(() => false))) return false;
        log.warn(`[llm] ${route.key} pins ${route.constraints.model}, which did not answer ${opts.schemaName || 'a step'} (${(err && err.code) || 'error'}): asking the route's other models`);
        return true;
    }

    async function callOnce({ routeKey = 'default.json', system, user, image = null, schema = null, schemaName = 'result', maxTokens = 3000, temperature = 0.3, signal = null, ctx = {}, retry = true, prefer = null, exclude = null, maxCostUsd = null, options = {}, money = null, before = null }) {
        money = money || createSpendCap(maxCostUsd, { images: image ? 1 : 0 });
        // before: what the first ask of this call left (the second ask is this function again, with retry false).
        const so = before || { offers: [], tokensIn: 0, tokensOut: 0 };
        const excludeOffers = [...(Array.isArray(ctx.excludeOffers) ? ctx.excludeOffers : []), ...(Array.isArray(exclude) ? exclude : [])].map(String);
        let route;
        try { route = await routeFor(routeKey); } catch (err) { throw withSpend(err, money, so, []); }
        // Queued callers can give this same route the background wait without changing its key, pin or accounting.
        // Do not shorten a caller that already asked for a slower class.
        const background = options && options.latency === 'background';
        if (background) {
            const baseClass = latency.resolve(latency.ofRoute(route), latency.isClass(ctx.latencyClass) ? ctx.latencyClass : null).class;
            ctx = { ...ctx, latencyClass: latency.resolve(baseClass, 'background').class };
        }
        const req = {
            system: system ? [{ text: system, cache: true }] : [],
            messages: [{ role: 'user', content: user }],
            image,
            json: schema ? { name: schemaName, schema, strict: false } : null,
            maxTokens: Math.max(64, Math.min(8000, maxTokens)),
            temperature,
            // A soft preference for one offer (provider/model): the pool honours it when it is healthy, within the
            // price ceiling and able to do the job, and says so; otherwise it picks as usual (providers/task.js).
            ...(prefer ? { prefer } : {}),
            timeoutMs: background ? Math.max(Number(route.timeout_ms) || 0, latency.timeoutMs(ctx.latencyClass)) : (route.timeout_ms || 90000),
            cacheKey: null,
        };
        // The most this ask can read. The schema is counted as it is sent beside the words (a strict one is written out up to
        // twice as long) and as words (a provider without schemas gets it that way); 200 are the message's own marks.
        money.reads(tokensAtMost(system) + tokensAtMost(user) + (schema ? 2 * tokensAtMost(JSON.stringify(schema)) + tokensAtMost(schemaInstruction(req.json)) : 0) + 200);
        const t0 = clock.now();
        let exec;
        try {
            exec = await pool.execute(route, 'chat', req, {
                ...ctx, routeKey: route.key, routeVersion: route.version, promptHash: sha256({ s: system, u: user, i: image ? 1 : 0 }),
                ...(excludeOffers.length ? { excludeOffers } : {}),
                // The caller's own retry: one provider call. The second ask below is not one (before is set).
                ...(retry === false && !before ? { singleAttempt: true } : {}),
                ...(signal ? { signal } : {}),
                ...(money.capped ? { onRoute: bothRoutes(ctx.onRoute, money.onRoute) } : {}),
                onFailedSpend: (x) => { money.failed(x); if (typeof ctx.onFailedSpend === 'function') ctx.onFailedSpend(x); },
            });
        } catch (err) {
            if (money.refused() && !(signal && signal.aborted)) throw withSpend(new AiError(402, 'ai.over_budget', 'no model can do this step for the money left'), money, so, offersTried(err));
            throw withSpend(err, money, so, offersTried(err));
        }
        settle(money, exec);   // spent, whether or not the answer can be used
        const offer = exec.offer || (exec.provider ? `${exec.provider}:${exec.model || ''}` : null);
        const wrote = { offers: offer && !so.offers.includes(offer) ? [...so.offers, offer] : [...so.offers],
            tokensIn: so.tokensIn + ((exec.usage && exec.usage.input) || 0), tokensOut: so.tokensOut + ((exec.usage && exec.usage.output) || 0) };
        const text = exec.result.text || '';
        let json = exec.result.json || null;
        if (!json) json = parseJsonLoose(text);
        let valid = json && (!schema || schemas.validate(schema, json).valid);
        if (!valid && retry) {
            const problem = json ? schemas.validate(schema, json).errors.map((e) => `${e.path} ${e.message}`).join('; ') : 'the answer was not JSON';
            // Asked again with what was wrong, and by another model first: the same model tended to repeat the same
            // mistake (12-05: 3 of 11 deep dives failed output.invalid after its own retry).
            const avoidOffers = [...(ctx.avoidOffers || []), ...(offer ? [offer] : [])];
            const again = await callOnce({
                routeKey, system, user: `${user}\n\nYour previous answer was not valid (${problem.slice(0, 400)}). Answer again with only the JSON object the instructions name, nothing before or after it.`,
                image, schema, schemaName, maxTokens, temperature: 0.1, signal, ctx: { ...ctx, avoidOffers }, retry: false, prefer, exclude, options, money, before: wrote,
            });
            return again;
        }
        if (!valid) {
            const errors = json ? schemas.validate(schema, json).errors : [{ path: '/', message: 'not JSON' }];
            throw withSpend(new AiError(502, 'output.invalid', `the model answered a shape the deep dive cannot use: ${errors.map((e) => `${e.path} ${e.message}`).slice(0, 4).join('; ')}`), money, wrote, []);
        }
        return {
            json, provider: exec.provider || null, model: exec.model || null,
            tokens_in: wrote.tokensIn, tokens_out: wrote.tokensOut,
            cost_usd: money.spent(), ...openPart(money), ms: clock.now() - t0, route, synthetic: Boolean(exec.synthetic), offers: wrote.offers,
        };
    }

    /**
     * embed(texts) -> { vectors, model, provider, cost_usd, ms }: the platform's embedding route (default.embedding),
     * for ranking (search v2's rerank). Short timeout: a ranking that is late is skipped, never waited for.
     */
    /* maxCostUsd, as call's: a hard limit over every attempt (an embedding writes nothing: its input is what it costs), 402
     * ai.over_budget when no offer fits; cost_usd counts the failed attempts too, also on an error. */
    async function embed(texts, { signal = null, ctx = {}, timeoutMs = 8000, maxCostUsd = null } = {}) {
        const input = texts.map((t) => String(t == null ? '' : t));
        const money = createSpendCap(maxCostUsd, { inputTokens: input.reduce((n, t) => n + tokensAtMost(t), 0), writes: false });
        let route;
        try { route = await routeFor('default.embedding'); } catch (err) { throw withCost(err, money); }
        const t0 = clock.now();
        let exec;
        try {
            exec = await pool.execute(route, 'embed', { input, timeoutMs: Math.min(route.timeout_ms || 30000, timeoutMs) }, {
                ...ctx, routeKey: route.key, routeVersion: route.version, promptHash: null, ...(signal ? { signal } : {}),
                ...(money.capped ? { onRoute: bothRoutes(ctx.onRoute, money.onRoute) } : {}),
                onFailedSpend: (x) => { money.failed(x); if (typeof ctx.onFailedSpend === 'function') ctx.onFailedSpend(x); },
            });
        } catch (err) {
            if (money.refused() && !(signal && signal.aborted)) throw withCost(new AiError(402, 'ai.over_budget', 'no embedding model fits the money left'), money);
            throw withCost(err, money);
        }
        settle(money, exec);
        const vectors = (exec.result && exec.result.vectors) || [];
        return { vectors, model: exec.model || null, provider: exec.provider || null, cost_usd: money.spent(), ...openPart(money), ms: clock.now() - t0 };
    }

    return { call, embed, routeFor };
}

module.exports = { createLlm };
