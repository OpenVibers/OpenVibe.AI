'use strict';
/**
 * The order an alias would try, and why, without trying it: GET /api/v1/admin/console/aliases/:alias/route
 * (server/api/console-data.js, ai.usage.read). The owner's config agent asks "for openvibe/economy with N input
 * and M output tokens, which offers, in what order?" before routing_evidence is switched on, with no money spent.
 *
 * The request is built the way POST /v1/chat/completions builds one (server/api/openai.js → workflow ai.complete →
 * engine completeStep): route default.chat, the alias applied by the model catalog when AI_MODEL_CATALOG is on
 * (off, only openvibe/private changes the route, as there), operation `complete`, a standard interactive run with
 * no own keys, no preset and no warm prompt cache. `caller` says who asks: `outside` (the default: an Exchange key, a
 * person or an app, so the catalog's resale gate applies) or `service` (a first-party OpenVibe service, which the
 * gate lets use every offer). Then the pool's own execute() runs with ctx.planOnly and
 * stops before its candidate loop (server/providers/index.js): no provider request, no request-log row, no hold,
 * no incumbent or other write, no exploration pick and no Auto decision. Runs are never created.
 *
 * The answer carries ids, prices, counts and reasons only: never a key, a secret reference or an endpoint URL.
 */
const modelCatalog = require('../providers/model-catalog');
const { AiError } = require('../util');

const DEFAULT_INPUT_TOKENS = 1000;
const DEFAULT_OUTPUT_TOKENS = 500;
const MAX_INPUT_TOKENS = 1000000;
// What /v1/chat/completions lets max_tokens be (server/api/openai.js clamps it to 1..16000).
const MAX_OUTPUT_TOKENS = 16000;
// ai.complete's longest message content (server/workflows/core.js), so a long prompt is split as a client's would be.
const MESSAGE_CHARS = 400000;
// The router's own estimate: four characters a token (server/providers/task.js tokensOf).
const CHARS_PER_TOKEN = 4;

/** openvibe/economy, or its short name economy; the legacy openvibe too. → the catalog's alias entry, or null. */
function aliasOf(raw) {
    const id = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!id) return null;
    return modelCatalog.ALIASES.find((a) => a.id === id) || modelCatalog.ALIASES.find((a) => a.id === `openvibe/${id}`) || null;
}

/** A token count from the query string: digits only, 0..max; absent or empty is the default. */
function tokensParam(value, { name, fallback, max }) {
    if (value === undefined || value === '') return fallback;
    const text = Array.isArray(value) ? '' : String(value).trim();
    if (!/^\d{1,9}$/.test(text) || Number(text) > max) throw new AiError(400, 'input.invalid', `${name} must be a whole number from 0 to ${max}`);
    return Number(text);
}

/** ?evidence=on|off plans as if routing_evidence were on or off; absent is the live setting. */
function evidenceParam(value) {
    if (value === undefined || value === '' || value === 'live') return null;
    if (value === 'on') return true;
    if (value === 'off') return false;
    throw new AiError(400, 'input.invalid', 'evidence must be on, off or live');
}

/** ?caller=outside|service: who the plan is for (the resale gate in the pool's accessOffered). */
function callerParam(value) {
    if (value === undefined || value === '' || value === 'outside') return 'outside';
    if (value === 'service') return 'service';
    throw new AiError(400, 'input.invalid', 'caller must be outside or service');
}

/** A prompt of about `tokens` tokens in the OpenAI messages shape the router reads, split at ai.complete's limit. */
function promptOf(tokens) {
    const chars = tokens * CHARS_PER_TOKEN;
    if (!chars) return [{ role: 'user', content: '' }];
    const messages = [];
    for (let left = chars; left > 0; left -= MESSAGE_CHARS) {
        const n = Math.min(left, MESSAGE_CHARS);
        messages.push({ role: 'user', content: 'plan '.repeat(Math.ceil(n / 5)).slice(0, n) });
    }
    return messages;
}

/**
 * Parse the request. → { alias, inputTokens, outputTokens, planEvidence, caller } or throws a 400/404 AiError.
 */
function parse({ alias, query = {} }) {
    const entry = aliasOf(alias);
    if (!entry) throw new AiError(404, 'ai.model_not_found', `no alias ${String(alias || '(none)').slice(0, 80)}: name one of ${modelCatalog.ALIASES.map((a) => a.id).join(', ')}`);
    return {
        alias: entry,
        inputTokens: tokensParam(query.input_tokens, { name: 'input_tokens', fallback: DEFAULT_INPUT_TOKENS, max: MAX_INPUT_TOKENS }),
        outputTokens: tokensParam(query.output_tokens, { name: 'output_tokens', fallback: DEFAULT_OUTPUT_TOKENS, max: MAX_OUTPUT_TOKENS }),
        planEvidence: evidenceParam(query.evidence),
        caller: callerParam(query.caller),
    };
}

/**
 * The plan. `pool` is the provider pool (createProviderPool), `registry` the AI registry, `config` the service config.
 */
async function plan({ registry, pool, config = {}, alias, query = {} }) {
    const asked = parse({ alias, query });
    if (!pool || typeof pool.execute !== 'function') throw new AiError(503, 'ai.unavailable', 'the provider pool is not available');
    // The engine's routeFor('default.chat') (server/workflows/engine.js): the route ai.complete's step names.
    const base = await registry.resolveRoute('default.chat');
    if (!base) throw new AiError(503, 'route.unavailable', 'no route default.chat');
    if (base.disabled) throw new AiError(503, 'route.unavailable', 'route default.chat is disabled');
    // The engine's selectedRoute(): with the catalog off the model is ignored, except openvibe/private (11-29).
    const catalogOn = Boolean(config.modelCatalog && config.modelCatalog.enabled);
    let route = base;
    let selection = {};
    if (catalogOn) {
        const picked = await modelCatalog.select({ registry, model: asked.alias.id, route: base });
        route = picked.route;
        selection = { policy: picked.policy, aliasPolicy: picked.policy };
    } else if (modelCatalog.isPrivateAlias(asked.alias.id)) {
        route = { ...base, constraints: { ...(base.constraints || {}), provider_scope: 'local', objective: 'private' } };
    }
    // openai.js sends max_tokens as 1..16000 (0 becomes 1), and completeStep passes it on as the request's maxTokens.
    const maxTokens = Math.max(1, Math.min(asked.outputTokens, MAX_OUTPUT_TOKENS));
    const req = {
        openai: { messages: promptOf(asked.inputTokens) },
        maxTokens,
        temperature: null,
        timeoutMs: Math.max(route.timeout_ms || 0, 120000),
        prefer: null,
    };
    // The run's ctx as server/runs.js builds it for this caller, without own keys, a preset or a payer check, and the
    // selection the engine adds (selectionCtx). The requester is a name no warm prompt cache was ever stored under.
    const ctx = {
        planOnly: true,
        requesterType: asked.caller === 'service' ? 'service' : 'user', requesterId: 'alias-plan',
        ...(asked.planEvidence === null ? {} : { planEvidence: asked.planEvidence }),
        appRun: false, freeOnly: false, creditsRequired: false, freeUse: false, communityOptIn: false,
        taskChoice: null, prefer: null, presetPolicy: null, presetName: null,
        contentPolicy: 'standard', latencyClass: 'interactive',
        ...selection,
        routeKey: route.key, routeVersion: route.version,
    };
    const out = await pool.execute(route, 'complete', req, ctx);
    if (!out || out.planOnly !== true) throw new AiError(500, 'ai.internal', 'the router did not answer a plan');
    const evidence = pool.routingEvidence || null;
    return {
        alias: asked.alias.id,
        policy: selection.policy || null,
        caller: asked.caller,
        input_tokens: asked.inputTokens,
        output_tokens: maxTokens,
        evidence_on: Boolean(evidence && evidence.enabled()),
        evidence_planned: Boolean(out.explain && out.explain.evidence),
        model_catalog_on: catalogOn,
        route: { key: route.key, version: route.version },
        max_attempts: out.maxAttempts,
        // The loop skips an offer the pool marked ineligible (no key, health down, …): this is the first it would call,
        // unless a per-attempt check (a rate limit, a concurrency cap, a busy local model) skips it too.
        first_eligible: out.order.find((o) => o.eligible) || null,
        order: out.order,
        explain: out.explain,
    };
}

module.exports = { plan, parse, aliasOf, promptOf, DEFAULT_INPUT_TOKENS, DEFAULT_OUTPUT_TOKENS, MAX_INPUT_TOKENS, MAX_OUTPUT_TOKENS };
