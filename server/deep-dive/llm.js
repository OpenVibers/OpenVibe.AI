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
const { createSpendCap, bothRoutes, tokensAtMost, IMAGE_TOKENS } = require('../providers/spend-cap');

function createLlm({ registry, pool, config = {}, log = console, clock = { now: () => Date.now() } }) {
    async function routeFor(key) {
        const r = await registry.resolveRoute(key);
        if (!r) throw new AiError(503, 'route.unavailable', `no route ${key}`);
        if (r.disabled) throw new AiError(503, 'route.unavailable', `route ${key} is disabled`);
        return r;
    }

    /**
     * call({ routeKey, system, user, image, schema, schemaName, maxTokens, temperature, signal, ctx, maxCostUsd })
     * -> { json, provider, model, tokens_in, tokens_out, cost_usd, ms, route, synthetic }
     * maxCostUsd is a hard limit over every attempt of the call (providers/spend-cap.js): 402 ai.over_budget when no offer
     * fits it. cost_usd is everything the call cost, its failed attempts included; an error carries it too.
     */
    async function call({ routeKey = 'default.json', system, user, image = null, schema = null, schemaName = 'result', maxTokens = 3000, temperature = 0.3, signal = null, ctx = {}, retry = true, prefer = null, maxCostUsd = null, money = null }) {
        money = money || createSpendCap(maxCostUsd, { inputTokens: tokensAtMost(`${system || ''}${user || ''}`) + (schema ? tokensAtMost(JSON.stringify(schema)) : 0) + (image ? IMAGE_TOKENS : 0) + 300 });   // and the words that ask again
        const withCost = (err) => { if (err && typeof err === 'object' && money.spent() > 0) err.cost_usd = money.spent(); return err; };
        const route = await routeFor(routeKey);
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
            timeoutMs: route.timeout_ms || 90000,
            cacheKey: null,
        };
        const t0 = clock.now();
        let exec;
        try {
            exec = await pool.execute(route, 'chat', req, {
                ...ctx, routeKey: route.key, routeVersion: route.version, promptHash: sha256({ s: system, u: user, i: image ? 1 : 0 }),
                ...(signal ? { signal } : {}),
                ...(money.capped ? { onRoute: bothRoutes(ctx.onRoute, money.onRoute) } : {}),
                onFailedSpend: (x) => { money.failed(x); if (typeof ctx.onFailedSpend === 'function') ctx.onFailedSpend(x); },
            });
        } catch (err) {
            if (money.refused() && !(signal && signal.aborted)) throw withCost(new AiError(402, 'ai.over_budget', 'no model can do this step for the money left'));
            throw withCost(err);
        }
        money.failed({ cost_usd: exec.cost });   // spent, whether or not the answer can be used
        const text = exec.result.text || '';
        let json = exec.result.json || null;
        if (!json) json = parseJsonLoose(text);
        let valid = json && (!schema || schemas.validate(schema, json).valid);
        if (!valid && retry) {
            const problem = json ? schemas.validate(schema, json).errors.map((e) => `${e.path} ${e.message}`).join('; ') : 'the answer was not JSON';
            // Asked again with what was wrong, and by another model first: the same model tended to repeat the same
            // mistake (12-05: 3 of 11 deep dives failed output.invalid after its own retry).
            const avoidOffers = [...(ctx.avoidOffers || []), ...(exec.provider ? [`${exec.provider}:${exec.model || ''}`] : [])];
            const again = await call({
                routeKey, system, user: `${user}\n\nYour previous answer was not valid (${problem.slice(0, 400)}). Answer again with only the JSON object the instructions name, nothing before or after it.`,
                image, schema, schemaName, maxTokens, temperature: 0.1, signal, ctx: { ...ctx, avoidOffers }, retry: false, prefer, money,
            });
            return again;
        }
        if (!valid) {
            const errors = json ? schemas.validate(schema, json).errors : [{ path: '/', message: 'not JSON' }];
            throw withCost(new AiError(502, 'output.invalid', `the model answered a shape the deep dive cannot use: ${errors.map((e) => `${e.path} ${e.message}`).slice(0, 4).join('; ')}`));
        }
        return {
            json, provider: exec.provider || null, model: exec.model || null,
            tokens_in: (exec.usage && exec.usage.input) || 0, tokens_out: (exec.usage && exec.usage.output) || 0,
            cost_usd: money.spent(), ms: clock.now() - t0, route, synthetic: Boolean(exec.synthetic),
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
        const withCost = (err) => { if (err && typeof err === 'object' && money.spent() > 0) err.cost_usd = money.spent(); return err; };
        const route = await routeFor('default.embedding');
        const t0 = clock.now();
        let exec;
        try {
            exec = await pool.execute(route, 'embed', { input, timeoutMs: Math.min(route.timeout_ms || 30000, timeoutMs) }, {
                ...ctx, routeKey: route.key, routeVersion: route.version, promptHash: null, ...(signal ? { signal } : {}),
                ...(money.capped ? { onRoute: bothRoutes(ctx.onRoute, money.onRoute) } : {}),
                onFailedSpend: (x) => { money.failed(x); if (typeof ctx.onFailedSpend === 'function') ctx.onFailedSpend(x); },
            });
        } catch (err) {
            if (money.refused() && !(signal && signal.aborted)) throw withCost(new AiError(402, 'ai.over_budget', 'no embedding model fits the money left'));
            throw withCost(err);
        }
        money.failed({ cost_usd: exec.cost });
        const vectors = (exec.result && exec.result.vectors) || [];
        return { vectors, model: exec.model || null, provider: exec.provider || null, cost_usd: money.spent(), ms: clock.now() - t0 };
    }

    return { call, embed, routeFor };
}

module.exports = { createLlm };
