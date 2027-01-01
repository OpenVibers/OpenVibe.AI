'use strict';
/**
 * The guided AI setup API (OpenVibe.Network /admin/ai/setup).
 *
 *   GET    /api/v1/setup                              every step, its state, price, key page and spend
 *   PUT    /api/v1/setup/providers/:provider/key      write a provider key (ai.provider_keys) and turn it on
 *   POST   /api/v1/setup/providers/:provider/test     one tiny request with that provider; it names the saved
 *                                                      revision it tested (tested, authorization, availability,
 *                                                      setup, as the Setup tab's Test), 409 setup.key_locked
 *                                                      for a saved key that does not open, 409 setup.key_changed
 *                                                      for a key saved while it ran, 503 setup.key_unknown when whether a
 *                                                      key is saved in Setup cannot be read; only that provider's answer
 *                                                      passes (a search binds that provider row's key)
 *   POST   /api/v1/setup/test/:step                   one tiny request through the step's own route; for a provider
 *                                                      that takes a key, the same saved-revision fields and the same
 *                                                      409 setup.key_locked / setup.key_changed and 503 setup.key_unknown
 *                                                      as the provider test; it passes only on that provider's own
 *                                                      answer (another one routing answered from is setup.test_failed)
 *   PUT    /api/v1/setup/routes/:step                 pin the model the route uses
 *   PUT    /api/v1/setup/caps/:step                   the monthly spend cap for the step
 *   POST   /api/v1/setup/recommended                  fill every route whose recommended model works
 *
 * A provider key is written through the same sealed store the owner settings use and is never
 * returned, logged or put in an error: the answer carries only the last four characters. A test
 * goes through the route's placement (pool.execute) or, for web search, the engine adapter, and
 * returns the answer and what it cost. Everything here needs ai.provider.manage; Network's service
 * token holds it.
 */
const trust = require('../abuse/trust');
const { FREE_RANKS } = require('../settings');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const express = require('express');
const { CAPS } = require('../auth');
const { AiError, sendError, providerSecret, sha256 } = require('../util');
const { STEPS, stepById, offersOf, keyPageOf } = require('../setup/catalog');
const { KINDS } = require('../decisions/config');
const { perThousand } = require('../search/rate-cards');
const { accountLimit } = require('../providers/failure');
const { KEY_REFUSED, adapters: searchAdapters } = require('../search');
const { providerKeyState, providerKeyReport } = require('../owner-inputs');
const { kindOfRoute, kindRunsWhere, kindSpend, monthOf, COUNTED_STATUSES } = require('../setup/caps');

const MONTH_MS = 30 * 24 * 3600 * 1000;
/** The voice each speech provider's own test speaks with: one of that provider's own voices. */
const TEST_VOICE = Object.freeze({ polly: 'pl_joanna_neural', 'google-tts': 'gc_neural_chad', elevenlabs: 'eleven_voice', 'gemini-tts': 'gm_kore' });
const MAX_KEY = 400;
const money = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;
/** A provider that only searches: its guided test is a web search on the engine named after it, not a chat. */
const searchOnlyOf = (provider) => Array.isArray(provider.capabilities) && provider.capabilities.includes('web-search') && !provider.capabilities.some((c) => ['chat', 'speak', 'transcribe', 'embed', 'image'].includes(c));

/** Split a route's choice into the provider and model it pins, if any. */
function currentOf(route) {
    if (!route) return { provider: null, model: null };
    const constraints = route.constraints || {};
    const authority = typeof constraints.authority === 'string' ? constraints.authority : '';
    const [authorityProvider, ...authorityRest] = authority.split(':');
    return {
        provider: (authorityProvider || (route.primary && route.primary.provider) || null),
        model: constraints.model || (authorityRest.length ? authorityRest.join(':') : null) || (route.primary && route.primary.model) || null,
    };
}

function priceOfModel(model, step) {
    if (!model) return null;
    const meta = model.metadata || {};
    if (step.modelType === 'image' && meta.price_per_image_usd != null) {
        return { kind: 'image', per_image_usd: Number(meta.price_per_image_usd), unit: 'picture', text: `$${Number(meta.price_per_image_usd)} per picture` };
    }
    if (step.modelType === 'speech' && model.cost && model.cost.in_per_mtok != null) {
        return { kind: 'characters', per_million_chars_usd: Number(model.cost.in_per_mtok), unit: '1M characters', text: `$${Number(model.cost.in_per_mtok)} per 1M characters` };
    }
    if (step.modelType === 'stt' && meta.price_per_minute_usd != null) {
        return { kind: 'minute', per_minute_usd: Number(meta.price_per_minute_usd), unit: 'minute', text: `$${Number(meta.price_per_minute_usd)} per minute` };
    }
    if (model.cost && model.cost.in_per_mtok != null) {
        const out = model.cost.out_per_mtok == null ? null : Number(model.cost.out_per_mtok);
        const cached = model.cost.cached_per_mtok == null ? null : Number(model.cost.cached_per_mtok);
        return { kind: 'tokens', in_per_mtok: Number(model.cost.in_per_mtok), out_per_mtok: out, cached_per_mtok: cached, unit: '1M tokens',
            text: out == null ? `$${model.cost.in_per_mtok} per 1M tokens` : `$${model.cost.in_per_mtok} in · $${out} out per 1M tokens` };
    }
    return null;
}

/** Whether an offer's provider has an open circuit (its own model, or the provider as a whole). */
function failingOffer(offer, health) {
    return Boolean(health && (health.failing.has(`${offer.provider}/${offer.model || ''}`) || health.failing.has(`${offer.provider}/`)));
}

/**
 * Whether an offer can answer now: `ready` (on, with its key or address) and `working` (ready and its circuit is not
 * open, 12-05: DeepSeek's empty account answered 402 while it stayed the recommended chat provider). When the circuits
 * could not be read (`health` null), `failing` is null and the offer is not called working: unknown is not healthy.
 */
function readinessOf(offer, { providers, configured, health }) {
    const provider = providers.get(offer.provider) || null;
    const keyless = Boolean(offer.keyless);
    const needsAddress = keyless && Boolean(offer.needs_address);
    // A keyless offer (OpenVibe Search, a local model) is ready as it is only without a provider row; one that names
    // a provider still needs that provider active. Only an offer that needs an address of yours (SearXNG) waits for it;
    // a local facility such as whisper.cpp runs on the machine itself and has none to give.
    const ready = keyless
        ? (!provider || (provider.key !== 'stub' && provider.status === 'active' && (!needsAddress || Boolean(provider.base_url))))
        : Boolean(configured);
    let unavailable = null;
    if (!ready) {
        if (!provider) unavailable = 'provider_missing';
        else if (provider.key === 'stub' || provider.status !== 'active') unavailable = 'provider_disabled';
        else if (needsAddress && !provider.base_url) unavailable = 'missing_address';
        else unavailable = 'missing_credentials';
    }
    const failing = !ready ? false : health ? failingOffer(offer, health) : null;
    return { provider, keyless, ready, unavailable, failing, working: ready && failing === false };
}

// No inherited provider timestamp, sibling model's answer, or synthetic stub.
function lastSuccessOf(offer, health) {
    return health?.success.get(offer.provider)?.get(offer.model) ?? null;
}

/** Plain words for why the recommended set left a step's route as it was. */
const KEPT_BECAUSE = Object.freeze({
    provider_missing: 'the recommended provider is not set up here',
    provider_disabled: 'the recommended provider is switched off',
    missing_credentials: 'the recommended provider has no key yet',
    missing_address: 'the recommended provider needs its address',
    provider_failing: 'the recommended provider is failing right now',
    health_unknown: 'the providers\' health could not be read just now; nothing was changed, try again',
});

/** An offer with the registry's price and display name when it has them. */
function viewOffer(step, offer, { providers, models, configured, health = null, recommended = false }) {
    const model = models.get(`${offer.provider}/${offer.model}`) || null;
    const price = priceOfModel(model, step) || offer.price;
    const { provider, keyless, ready, unavailable, failing, working } = readinessOf(offer, { providers, configured, health });
    return {
        provider: offer.provider,
        provider_name: (provider && provider.display_name) || offer.provider,
        model: offer.model,
        label: offer.label || (model && model.display_name) || offer.model,
        why: offer.why || null,
        note: offer.note || null,
        price,
        price_text: price ? price.text : 'price not published',
        source: offer.source || null,
        checked: offer.checked || null,
        recommended,
        keyless,
        configured: ready,
        last_success_at: lastSuccessOf(offer, health),
        unavailable_reason: unavailable,
        // Ready and its circuit closed: only a working offer is a recommendation the owner can rely on.
        failing,
        working,
        key_page: offer.key_page || keyPageOf(provider),
        // What else this provider can do: SVG and icons for the icon studio, reranking for a search
        // that has too many candidates. A flag is a fact about the provider, never a promise the
        // network cannot keep today.
        svg: Boolean(offer.svg),
        icons: Boolean(offer.icons),
        rerank: Boolean(offer.rerank),
    };
}

function wavClip() {
    // A real two-second spoken clip for the speech-to-text test: ffmpeg's flite voice when the
    // host has it (the deploy host does), else a quiet tone. Written to a temp file for the adapter.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-setup-'));
    const file = path.join(dir, 'ready.wav');
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'flite=text=OpenVibe is ready:voice=slt', '-t', '2', '-ar', '16000', '-ac', '1', '-y', file];
    try {
        childProcess.execFileSync('ffmpeg', args, { timeout: 15000, stdio: 'ignore' });
    } catch {
        // A tone still proves the route; only the transcript is less interesting.
        childProcess.execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-ar', '16000', '-ac', '1', '-y', file], { timeout: 15000, stdio: 'ignore' });
    }
    return { file, dir };
}

function tinyPng() {
    return { mediaType: 'image/png', base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' };
}

async function shrinkImage(b64) {
    if (!b64) return null;
    try {
        const sharp = require('sharp');
        const buf = await sharp(Buffer.from(b64, 'base64')).resize(256, 256, { fit: 'cover' }).png().toBuffer();
        return `data:image/png;base64,${buf.toString('base64')}`;
    } catch {
        // sharp is optional; a provider that answered with a URL is shown as it is, and an inline
        // picture is shown only when it is small enough to travel.
        return b64.length <= 350000 ? `data:image/png;base64,${b64}` : null;
    }
}

function scrub(text, secret) {
    let s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (secret) s = s.split(String(secret)).join('[hidden]');
    s = s.replace(/\b(sk|key|token)[-_][A-Za-z0-9_-]{8,}\b/gi, '[hidden]');
    return s.length > 400 ? `${s.slice(0, 399)}…` : s;
}

/** Google's Decisions API model: answered directly by POST /api/v1/decisions, never a route's chat model. */
const isDecisionModel = (m) => String(m || '') === 'gemini-decision-1';

function setupRouter({ config = {}, db, registry, pool = null, runs = null, auth, settings = null, search = null, env = process.env, clock = { now: () => Date.now() }, log = console, fetchImpl = globalThis.fetch, decisionModels = null, choices = null }) {
    const r = express.Router();
    const read = auth.requireCap(CAPS.providerManage, CAPS.usageRead);
    const write = auth.requireCap(CAPS.providerManage);
    const wrap = (fn) => async (req, res) => {
        try { const out = await fn(req); if (out !== undefined) res.json(out); }
        catch (err) { sendError(res, err, req.ov, log); }
    };
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});
    const actorOf = (req) => ({ type: 'service', id: String((req.principal && req.principal.sub) || 'network').replace(/^svc:/, '') });
    const actorId = (req) => `service:${(req.principal && req.principal.sub) || 'network'}`;

    const providersOf = async () => new Map((await registry.listProviders()).map((p) => [p.key, p]));
    const modelsOf = async () => new Map((await registry.listModels()).map((m) => [`${m.provider_key}/${m.model_key}`, m]));
    const routesOf = async () => new Map((await registry.listRoutes()).map((x) => [x.key, x]));
    const configured = (provider) => Boolean(provider && provider.key !== 'stub' && provider.status === 'active' && (provider.auth_mode === 'none' || Boolean(providerSecret(provider, env))));

    async function hintOf(providerKey) {
        if (!settings || !settings.providerKeys) return null;
        try {
            const marker = await settings.providerKeys.store.secretMarker(`${providerKey}.key`);
            return marker && marker.hint ? { last4: marker.hint, set_at: marker.set_at || null, bound_to: marker.bound_to || null } : null;
        } catch { return null; }
    }

    /**
     * The open circuits, read the way the router reads them (server/providers/index.js health): a provider whose
     * circuits were opened under another key than the one it has now has them reset, so none of them counts; once a
     * provider has per-model circuits, its provider-level roll-up (provider_health) is not a failure of a model
     * without one of its own, except a usage limit or an empty account, which pauses every model of the provider
     * (failure.js accountLimit, as skipReason reads it). Only a provider with no per-model rows still answers to its legacy
     * provider_health row.
     * A read that fails answers null, never an empty set: a failed read is not "nothing is failing" (both tables are
     * made by the migrations at boot, so there is no older database without them).
     */
    async function healthOf(providers) {
        const out = new Set();
        const success = new Map();
        const now = clock.now();
        const withRows = new Set();
        try {
            const byProvider = new Map();
            for (const row of await db.prepare('SELECT provider_key, model_key, state, key_stamp, failure_class, last_error, last_success_at FROM provider_circuits').all()) {
                if (!byProvider.has(row.provider_key)) byProvider.set(row.provider_key, []);
                byProvider.get(row.provider_key).push(row);
            }
            for (const [key, rows] of byProvider) {
                withRows.add(key);
                const p = providers.get(key) || null;
                const secret = p && p.auth_mode !== 'none' ? providerSecret(p, env) : null;
                const stamp = secret ? sha256(secret) : null;
                if (!rows.every((row) => (row.key_stamp || null) === stamp)) continue;
                // The pool records the successful candidate, including a fallback, against its exact model.
                // Keep the historical date when it later fails; failing/working still describe current readiness.
                if (p && p.kind !== 'stub' && key !== 'stub') {
                    const dates = new Map();
                    for (const row of rows) {
                        const ms = Number(row.last_success_at);
                        if (row.model_key && Number.isSafeInteger(ms) && ms > 0 && ms <= now)
                            dates.set(row.model_key, new Date(ms).toISOString());
                    }
                    success.set(key, dates);
                }
                for (const row of rows) if (row.state === 'open') out.add(`${key}/${row.model_key || ''}`);
                // A usage limit or an empty account stops the key, not one model: the router skips every model of the
                // provider while one of its circuits holds such a pause, so the whole provider is failing.
                if (rows.some((row) => accountLimit(row))) out.add(`${key}/`);
            }
            for (const row of await db.prepare("SELECT provider_key FROM provider_health WHERE state = 'open'").all()) {
                if (!withRows.has(row.provider_key)) out.add(`${row.provider_key}/`);
            }
        } catch (err) {
            log.warn && log.warn('[setup] provider health unreadable:', scrub(err && err.message));
            return null;
        }
        return { failing: out, success };
    }

    async function spendOf(routeKey) {
        const now = clock.now();
        const since = new Date(now - MONTH_MS).toISOString();
        const monthStart = new Date(now);
        monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
        // A task kind's route shows the whole kind's spend, the same runs its monthly cap counts
        // (server/setup/caps.js); any other route shows its own runs and its aliases'.
        const kind = kindOfRoute(routeKey);
        let where;
        if (kind) where = kindRunsWhere(kind);
        else {
            const aliases = (await registry.listRoutes()).filter((x) => x.alias_of === routeKey).map((x) => x.key);
            const keys = [routeKey, ...aliases];
            where = { sql: `route_key IN (${keys.map(() => '?').join(', ')})`, args: keys };
        }
        // A failed read of the calendar aggregate is not a known zero: let Setup's GET error handling say so.
        const monthCost = kind ? await kindSpend({ db, kind, now }) : (await db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS cost
            FROM run_route_month_spend WHERE month = ? AND ${where.sql}`).get(monthOf(now), ...where.args)).cost;
        try {
            const statuses = COUNTED_STATUSES.map(() => '?').join(', ');
            const last30 = await db.prepare(`SELECT COUNT(*)::int AS calls, COALESCE(SUM(cost_usd), 0) AS cost FROM runs
                WHERE created_at >= ? AND ${where.sql} AND status IN (${statuses})`).get(since, ...where.args, ...COUNTED_STATUSES);
            // The calendar aggregate holds cost, not call counts. Keep the calendar count and the rolling
            // 30-day reading separate (the first hours of a 31-day month can be outside the rolling window).
            const month = await db.prepare(`SELECT COUNT(*)::int AS calls FROM runs
                WHERE created_at >= ? AND ${where.sql} AND status IN (${statuses})`).get(monthStart.toISOString(), ...where.args, ...COUNTED_STATUSES);
            if (!last30 || !month) throw new Error('spend unavailable');
            // Decisions: Google's Decisions API answers with no run, and its cap counts those calls too (setup/caps
            // NO_RUN_KEYS): its requests rows with no run, the ones migration 0135 totals.
            let api30 = null, apiMonth = null;
            if (kind === 'decide') {
                const calls = `SELECT COUNT(*)::int AS calls, COALESCE(SUM(cost_usd), 0) AS cost FROM requests
                    WHERE provider_key = 'gemini' AND created_at >= ? AND model_key = 'gemini-decision-1' AND run_id IS NULL`;
                api30 = await db.prepare(calls).get(since);
                // kindSpend already includes the no-run Decisions cost from the same monthly aggregate.
                apiMonth = await db.prepare(`SELECT COUNT(*)::int AS calls FROM requests
                    WHERE provider_key = 'gemini' AND created_at >= ? AND model_key = 'gemini-decision-1' AND run_id IS NULL`).get(monthStart.toISOString());
                if (!api30 || !apiMonth) throw new Error('Decisions spend unavailable');
            }
            const sum = (a, b, f) => (Number(a && a[f]) || 0) + (Number(b && b[f]) || 0);
            return { calls_30d: sum(last30, api30, 'calls'), cost_30d: money(sum(last30, api30, 'cost')), calls_month: sum(month, apiMonth, 'calls'), cost_month: money(monthCost) };
        } catch { return { calls_30d: null, cost_30d: null, calls_month: null, cost_month: null }; }
    }

    async function capOf(kind) {
        const row = await db.prepare('SELECT monthly_cap_usd FROM task_kind_caps WHERE task_kind = ?').get(kind).catch(() => null);
        return row ? Number(row.monthly_cap_usd) : 0;
    }

    async function routeFor(step) {
        if (!step.route) return null;
        let route = await registry.getRoute(step.route);
        if (!route && step.id === 'image') {
            // The image route exists only once a model is chosen (AI_IMAGE_MODEL seeds it in production).
            route = await registry.createRouteVersion(step.route, {
                'capability': 'image', constraints: { objective: 'correctness', provider_scope: 'paid' },
                max_output_tokens: null, response_format: 'text', timeout_ms: 120000,
            }, { actor: 'service:network' });
        }
        return route;
    }

    async function ensureModel(step, providerKey, modelKey, { allowUnknown = false } = {}) {
        if (!step.modelType) return null;
        const existing = await registry.getModel(providerKey, modelKey);
        if (existing) {
            if (existing.status !== 'active') await registry.upsertModel({ provider_key: providerKey, model_key: modelKey, status: 'active' }, { actor: 'setup' });
            return await registry.getModel(providerKey, modelKey);
        }
        const offer = offersOf(step).find((o) => o.provider === providerKey && o.model === modelKey);
        if (!offer && !allowUnknown) throw new AiError(422, 'setup.model_unknown', `choose ${modelKey} from the list for ${step.name}`);
        if (!offer && allowUnknown) return await registry.upsertModel({ provider_key: providerKey, model_key: modelKey, display_name: modelKey, type: step.modelType, status: 'active' }, { actor: 'setup' });
        const price = offer.price || {};
        const cost = price.kind === 'tokens'
            ? { in_per_mtok: price.in_per_mtok, out_per_mtok: price.out_per_mtok, cached_per_mtok: price.cached_per_mtok == null ? null : price.cached_per_mtok, source: offer.source || null, verified_at: offer.checked || null, effective_from: offer.checked || null }
            : price.kind === 'characters'
                ? { in_per_mtok: price.per_million_chars_usd, out_per_mtok: 0, source: offer.source || null, verified_at: offer.checked || null }
                : { in_per_mtok: price.kind === 'minute' ? 0 : null, out_per_mtok: 0, source: offer.source || null, verified_at: offer.checked || null };
        const metadata = { setup_seeded: true, ...(price.kind === 'image' ? { price_per_image_usd: price.per_image_usd } : {}),
            ...(price.kind === 'minute' ? { price_per_minute_usd: price.per_minute_usd } : {}),
            ...(price.kind === 'characters' ? { unit: 'characters', price_per_million_chars_usd: price.per_million_chars_usd } : {}) };
        return await registry.upsertModel({
            provider_key: providerKey, model_key: modelKey, display_name: offer.label || modelKey, type: step.modelType, status: 'active',
            cost, supports: { json: step.id === 'vision', tools: step.id === 'code', streaming: step.modelType === 'chat', vision: step.id === 'vision' },
            metadata,
        }, { actor: 'setup' });
    }

    /**
     * Every model the setup catalog lists for a provider, in the models table with its price (12-13: Cloudflare was
     * connected and made pictures, yet AI held 1 of its 12 catalog models, so Exchange said "No models yet"; the owner,
     * 12-11: "implement all the image models we can, and interconnected with OpenVibe.exchange"). Runs after a test of
     * that provider passed; a model already there is left as it is (its status, price and enrichment are kept).
     */
    async function seedProviderOffers(providerKey) {
        const added = [];
        for (const step of STEPS) {
            if (!step.modelType || step.id === 'search') continue;
            for (const offer of offersOf(step)) {
                if (offer.provider !== providerKey || isDecisionModel(offer.model)) continue;
                if (await registry.getModel(providerKey, offer.model)) continue;
                try { await ensureModel(step, providerKey, offer.model); added.push(offer.model); } catch { /* one odd offer never stops the rest */ }
            }
        }
        return added;
    }

    async function stepView(step, { providers, models, routes, health, searchEngines }) {
        const route = routes.get(step.route) || null;
        const current = currentOf(route);
        const offers = offersOf(step);
        const recommended = viewOffer(step, step.recommended, { providers, models, health, configured: configured(providers.get(step.recommended.provider)), recommended: true });
        const alternatives = step.alternatives.map((o) => viewOffer(step, o, { providers, models, health, configured: configured(providers.get(o.provider)) }));
        recommended.key_hint = await hintOf(recommended.provider);
        for (const o of alternatives) o.key_hint = await hintOf(o.provider);

        let routedOffers = [];
        if (route && pool) {
            try { routedOffers = await pool.offers(route, step.operation, {}); } catch { routedOffers = []; }
        }
        const offered = new Set(routedOffers.map((o) => `${o.provider}/${o.model || ''}`));
        const readyOffer = routedOffers.find((o) => configured(providers.get(o.provider)));
        // A step fails only when every provider on its route is failing (12-05: Chat and Vision showed "failing" while
        // DeepSeek answered thousands of calls, because Gemini, one offer among several, had a few minutes of 503 "high
        // demand"). One failing offer among working ones is a warning on that offer, not a failed step.
        const failingOffers = routedOffers.filter((o) => failingOffer(o, health));
        const failing = Boolean(route && !route.disabled && routedOffers.length && failingOffers.length === routedOffers.length)
            || Boolean(route && route.disabled);
        // The router leaves an offer with an open circuit out of the route's offers, so a route pinned to a provider
        // that is failing has no offer left that answers: that step is failing, not "not set" (the step's dot reads
        // `state`; 12-05: DeepSeek's empty account).
        const pinnedFailing = Boolean(route && !route.disabled && current.provider && !readyOffer
            && readinessOf({ provider: current.provider, model: current.model }, { providers, configured: configured(providers.get(current.provider)), health }).failing);

        let searchState = null;
        if (step.id === 'search') {
            const available = (searchEngines || []).filter((e) => e.available && e.healthy !== false);
            // The price is the engine's active rate card (plan §W.2 step 3): what a unit costs, and what
            // a thousand of them cost for the surfaces that still show that number.
            searchState = { engines: available.map((e) => {
                const card = (e.rate_cards || [])[0] || null;
                return { id: e.id, price: card ? card.price : null, unit: card ? card.unit : null, price_per_1000: perThousand(card), byok: e.byok };
            }), ready: available.length > 0 };
        }

        let state = 'not_set';
        // Decisions are ready with a Gemini key (the Decisions API) or with a working fallback offer on decide.fallback.
        if (step.id === 'decide' && configured(providers.get('gemini'))) state = 'ready';
        else if (step.id === 'search') state = searchState.ready ? 'ready' : failing ? 'failing' : 'not_set';
        else if (failing) state = 'failing';
        else if (route && !route.disabled && readyOffer) state = 'ready';
        else if (pinnedFailing) state = 'failing';
        else if (route && !route.disabled && routedOffers.length) state = 'not_set';

        const spend = step.route ? await spendOf(step.route) : { calls_30d: 0, cost_30d: 0, calls_month: 0, cost_month: 0 };
        // A step no cap can hold (no route) shows none, also when an older release saved one for it.
        const cap = step.route && kindOfRoute(step.route) === step.id ? await capOf(step.id) : 0;
        const hint = await hintOf(step.recommended.provider);

        // The options the defaults table offers: the curated ones first, then the registry's own
        // active models of this kind, so a model the owner synced is never hidden.
        const options = offers.map((o) => viewOffer(step, o, { providers, models, health, configured: configured(providers.get(o.provider)) }));
        for (const model of models.values()) {
            if (step.modelType && model.type !== step.modelType && !(step.modelType === 'chat' && model.type === 'vision')) continue;
            if (!providers.has(model.provider_key)) continue;
            const key = `${model.provider_key}/${model.model_key}`;
            if (options.some((o) => `${o.provider}/${o.model}` === key)) continue;
            options.push(viewOffer(step, { provider: model.provider_key, model: model.model_key, label: model.display_name, price: null, source: model.cost && model.cost.source }, {
                providers, models, health, configured: configured(providers.get(model.provider_key)),
            }));
        }
        return {
            id: step.id, name: step.name, short: step.short, what: step.what, uses: step.uses,
            route: step.route, state, ready: state === 'ready',
            // Offers on the route whose provider is failing right now while others still answer (12-05).
            failing_offers: failing ? [] : failingOffers.map((o) => ({ provider: o.provider, model: o.model || null })),
            recommended, alternatives, options,
            current, route_version: route ? route.version : null,
            offers: routedOffers.map(o => ({ ...o, last_success_at: lastSuccessOf(o, health) })),
            configured_offer: readyOffer ? { provider: readyOffer.provider, model: readyOffer.model } : null,
            key_hint: hint,
            key_page: recommended.key_page,
            price: recommended.price,
            spend, cap_usd: cap,
            estimated_month_usd: spend.cost_30d,
            month_usd: spend.cost_month,
            search: searchState,
        };
    }

    // Pictures each person may make a day (plan §AD.9 step 4, "free usage for people"): the picture task's daily cap
    // (image.picture daily_cap, per person per UTC day, server/workflows/pictures.js), or the server's default when the
    // owner never set one. The same setting Exchange's console shows under Pictures.
    const PICTURE_TASK = 'image.picture';
    const pictureDefault = () => { const n = Number(config.pictures && config.pictures.defaultDailyCap); return Number.isFinite(n) ? n : null; };
    async function freeOf() {
        if (!choices) return null;
        const d = (await choices.defaults().catch(() => ({})))[PICTURE_TASK] || null;
        const set = d && d.daily_cap != null ? Number(d.daily_cap) : null;
        return { pictures_per_day: set != null ? set : pictureDefault(), pictures_set: set != null, pictures_default: pictureDefault() };
    }

    async function state() {
        const [providers, models, routes, searchEngines] = await Promise.all([
            providersOf(), modelsOf(), routesOf(),
            search ? search.engines().catch(() => []) : Promise.resolve([]),
        ]);
        const health = await healthOf(providers);
        const steps = [];
        for (const step of STEPS) steps.push(await stepView(step, { providers, models, routes, health, searchEngines }));
        return {
            ok: true, generated_at: new Date(clock.now()).toISOString(),
            steps,
            summary: { ready: steps.filter((s) => s.ready).length, total: steps.length },
            // The owner's decisions settings (2026-11-14): the model, the ladder and the threshold of every kind.
            decisions: settings && settings.decisions ? settings.decisions.values() : null,
            decision_kinds: KINDS,
            free: await freeOf(),
            allowances: allowancesOf(),
            defaults: steps.map((s) => ({
                id: s.id, name: s.name, route: s.route, current: s.current, options: s.options,
                estimated_month_usd: s.estimated_month_usd, month_usd: s.month_usd, calls_30d: s.spend.calls_30d,
                cap_usd: s.cap_usd,
            })),
        };
    }

    /**
     * The free AI each rank gets a day (2026-11-16): the verified allowance in tokens, and each rank's factor in force
     * (code default, AI_FREE_RANK_FACTORS, then the owner's own), with whether the owner set it here.
     */
    function allowancesOf() {
        const abuse = (config && config.abuse) || {};
        const set = abuse.rankFactorsSet || {};
        let fromEnv = abuse.rankFactors;
        if (typeof fromEnv === 'string') { try { fromEnv = fromEnv.trim() ? JSON.parse(fromEnv) : {}; } catch { fromEnv = {}; } }
        const inForce = trust.rankFactors({ ...(fromEnv || {}), ...set });
        const base = Math.max(0, Math.floor(Number(abuse.dailyTokens) || 0));
        return {
            daily_tokens: base,
            ranks: FREE_RANKS.map(([rank, label]) => {
                const f = inForce[rank];
                return { rank, label, factor: f, set: Object.prototype.hasOwnProperty.call(set, rank), tokens_per_day: f === 'unlimited' ? null : Math.floor(base * Number(f)) };
            }),
        };
    }

    r.get('/api/v1/setup', read, wrap(async () => await state()));

    // The free AI by rank (ai.free): { owner: 'unlimited', admin: 50, streamer: 3, user: 1 }; null clears a rank back
    // to its default.
    r.put('/api/v1/setup/allowances', write, wrap(async (req) => {
        if (!settings || !settings.free) throw new AiError(503, 'config.unavailable', 'the free AI settings are not ready');
        const b = body(req);
        const current = settings.free.values();
        const next = { ...current };
        for (const [rank] of FREE_RANKS) {
            if (!Object.prototype.hasOwnProperty.call(b, rank)) continue;
            const v = b[rank];
            if (v === null) { delete next[`rank_${rank}`]; continue; }
            if (v === 'unlimited') { next[`rank_${rank}`] = 'unlimited'; continue; }
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0 || n > 9999) throw new AiError(422, 'setup.invalid', `${rank}: unlimited, or a factor from 0 to 9999`);
            next[`rank_${rank}`] = String(Math.round(n * 100) / 100);
        }
        await settings.free.store.apply(next, { actor: { type: 'service', id: 'network' }, reason: 'free AI by rank (the guided setup)' });
        return { ok: true, allowances: allowancesOf() };
    }));

    // The pictures each person may make a day: the picture task's daily cap, everything else in its setting kept.
    r.put('/api/v1/setup/free/pictures', write, wrap(async (req) => {
        if (!choices) throw new AiError(503, 'config.unavailable', 'the task settings are not ready');
        const raw = body(req).per_day;
        const n = raw === null ? null : Number(raw);
        if (n !== null && (!Number.isInteger(n) || n < 0 || n > 1000)) throw new AiError(422, 'setup.invalid', 'per_day is a whole number of pictures from 0 to 1000, or null for the default');
        const current = (await choices.defaults())[PICTURE_TASK];
        if (!current) throw new AiError(404, 'task.not_found', 'the picture task has no setting yet');
        await choices.putDefaults({ defaults: [{ task: PICTURE_TASK, value: { ...current, daily_cap: n } }] }, actorId(req));
        return { ok: true, free: await freeOf() };
    }));

    r.put('/api/v1/setup/providers/:provider/key', write, wrap(async (req) => {
        const key = String((body(req).key) || '').trim();
        if (key.length < 8 || key.length > MAX_KEY) throw new AiError(422, 'setup.key_invalid', 'a key is 8 to 400 characters');
        if (/\s/.test(key)) throw new AiError(422, 'setup.key_invalid', 'a key has no spaces or line breaks');
        const provider = await registry.getProvider(req.params.provider);
        if (!provider) throw new AiError(404, 'ai.not_found', 'no such provider');
        if (provider.auth_mode === 'none') throw new AiError(422, 'setup.key_unneeded', `${provider.display_name || provider.key} needs no key`);
        if (!settings || !settings.providerKeys) throw new AiError(503, 'config.unavailable', 'the provider key store is not ready');
        try { await settings.providerKeys.setKey(provider.key, key, { actor: actorOf(req), reason: 'provider setup page' }); }
        catch (err) { throw new AiError(err.status && Number.isInteger(err.status) ? err.status : 422, 'setup.key_rejected', scrub((err && err.message) || 'the key was not accepted', key)); }
        if (provider.status !== 'active') await registry.upsertProvider({ key: provider.key, status: 'active' }, { actor: actorId(req), origin: 'admin' });
        const hint = await hintOf(provider.key);
        return { ok: true, provider: provider.key, hint, configured: true };
    }));

    /** One tiny request through the step's route, pinned to the offer being tested. */
    async function runTest(step, { providerKey, modelKey, req, exact = false }) {
        // The key is the one thing that must never appear in an answer, a log line or an error.
        const provider = step.id === 'search' ? null : await registry.getProvider(providerKey);
        if (step.id !== 'search' && !provider) throw new AiError(404, 'ai.not_found', 'no such provider');
        const secret = provider ? providerSecret(provider, env) : '';

        if (step.id === 'search') {
            if (!search) throw new AiError(503, 'search.unavailable', 'search is not configured on this service');
            // A provider test binds the engine to that provider row: another row advertising the same engine never sends
            // its key in its place. The answer must come from that row's own call.
            const out = await search.search('web', { q: 'OpenVibe network', limit: 3, engine: providerKey }, exact ? { provider: providerKey } : {}).catch((err) => {
                // The engine's own refusal (401, 403 or its refused-key code) is the provider refusing the key, kept apart
                // from an engine that did not answer.
                const refusedBy = err && err[KEY_REFUSED];
                throw Object.assign(new AiError(err.status || 502, 'setup.test_failed', scrub(err.message, secret)),
                    { keyRefused: Boolean(refusedBy && typeof refusedBy.has === 'function' && refusedBy.has(providerKey)) });
            });
            const answered = out && out.receipt && Array.isArray(out.receipt.attempts) ? out.receipt.attempts.find((a) => a && a.status === 'ok') : null;
            if (exact && (!answered || answered.provider !== providerKey)) {
                throw Object.assign(new AiError(502, 'setup.test_failed', `no ${providerKey} answer reached the search; nothing proves its key. Test again.`), { keyRefused: false });
            }
            return answeredBy({
                ok: true, step: step.id, route: null, provider: providerKey, model: providerKey,
                answer: { title: (out.results[0] && out.results[0].title) || 'No results', url: (out.results[0] && out.results[0].url) || null, count: out.results.length },
                cost_usd: money(out.receipt && out.receipt.cost_usd), latency_ms: out.receipt && out.receipt.time_ms,
            }, answered && answered.provider, false);
        }

        // Gemini Decision 1 is Google's Decisions API, not a chat model: one tiny yes/no question to it directly.
        if (step.id === 'decide' && providerKey === 'gemini') {
            if (!secret) throw new AiError(409, 'setup.no_key', 'save the Gemini key first');
            const started = clock.now();
            const res = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/decisions', {
                method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
                headers: { 'x-goog-api-key': secret, 'content-type': 'application/json', accept: 'application/json' },
                body: JSON.stringify({ model: 'gemini-decision-1', input: 'The OpenVibe AI setup sends this sentence to check that decisions work.', questions: { is_check: { type: 'noul', instructions: 'Is this a setup check?' } } }),
            }).catch((err) => { throw new AiError(502, 'setup.test_failed', scrub(String(err && err.message || err), secret)); });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.answers) {
                throw Object.assign(new AiError(502, 'setup.test_failed', scrub(`Google answered ${res.status}: ${(data.error && data.error.message) || 'no answers'}`, secret)),
                    { keyRefused: res.status === 401 || res.status === 403 });
            }
            const tokens = Number(data.usage && data.usage.total_input_tokens) || 0;
            return answeredBy({ ok: true, step: step.id, route: null, provider: 'gemini', model: 'gemini-decision-1',
                answer: { text: `P(yes) = ${data.answers.is_check && data.answers.is_check.noul}` }, cost_usd: money(tokens / 1e6 * 0.1), latency_ms: clock.now() - started }, 'gemini', false);
        }
        const route = await routeFor(step);
        if (!route) throw new AiError(503, 'route.unavailable', `there is no route for ${step.name} yet`);
        if (!pool) throw new AiError(503, 'route.unavailable', 'routing is not available on this service');
        // Whether routing recorded this provider refusing the key (failure class auth) on the way to a fallback.
        const refusedIn = (x) => {
            const tried = x && x.explain && Array.isArray(x.explain.attempts) ? x.explain.attempts : [];
            return tried.some((a) => a && a.provider === providerKey && a.error_class === 'auth');
        };
        const testRoute = { ...route, constraints: { ...(route.constraints || {}), ...(modelKey ? { model: modelKey, authority: `${providerKey}:${modelKey}` } : { authority: providerKey }) } };
        const started = clock.now();
        let out;
        try {
            if (step.operation === 'chat') {
                out = await pool.execute(testRoute, 'chat', {
                    model: modelKey, maxTokens: 32, temperature: 0,
                    system: [{ text: 'Answer with one short sentence. Never repeat the prompt.' }],
                    messages: [{ role: 'user', content: step.id === 'vision' ? 'What is in this picture? Answer in one sentence.' : 'Say that the AI setup is ready, in one short sentence.' }],
                    ...(step.id === 'vision' ? { image: tinyPng() } : {}),
                }, { contentPolicy: 'standard' });
            } else if (step.operation === 'image') {
                const model = await registry.getModel(providerKey, modelKey);
                const perImage = model && model.metadata && Number(model.metadata.price_per_image_usd);
                out = await pool.execute(testRoute, 'image', {
                    model: modelKey, prompt: 'A small blue square on a plain white background, flat icon.', n: 1, size: '1024x1024',
                }, { contentPolicy: 'standard', ...(Number.isFinite(perImage) && perImage >= 0 ? { imagePriceUsd: perImage } : {}) });
            } else if (step.operation === 'embed') {
                out = await pool.execute(testRoute, 'embed', { model: modelKey, input: ['OpenVibe answers by meaning.'] }, { contentPolicy: 'standard' });
            } else if (step.operation === 'speak') {
                // The voice tested is the one chosen when it is a voice of that provider (12-05: the Gemini voices were
                // tested with Google's gc_neural_chad and refused), else that provider's own test voice.
                const { VOICES } = require('../providers/speech');
                const chosen = VOICES[modelKey] && VOICES[modelKey].provider === providerKey ? modelKey : null;
                out = await pool.execute(testRoute, 'speak', { model: modelKey, voice: chosen || TEST_VOICE[providerKey] || 'gc_neural_chad', text: 'OpenVibe is ready.', format: 'mp3' }, { contentPolicy: 'standard' });
            } else if (step.operation === 'transcribe') {
                const clip = wavClip();
                try {
                    out = await pool.execute(testRoute, 'transcribe', { model: modelKey, filePath: clip.file, language: 'en', live: false, timeoutMs: 120000 }, { contentPolicy: 'standard' });
                } finally { try { fs.rmSync(clip.dir, { recursive: true, force: true }); } catch { /* */ } }
            } else {
                throw new AiError(422, 'setup.test_unavailable', `there is no test for ${step.name}`);
            }
        } catch (err) {
            const status = err && err.status && Number.isInteger(err.status) ? err.status : 502;
            throw Object.assign(new AiError(status >= 400 && status < 600 ? status : 502, 'setup.test_failed', scrub((err && err.message) || 'the test did not answer', secret)),
                { keyRefused: status === 401 || status === 403 || refusedIn(err && err.extra) });
        }
        // The stub is the network's safety net, never proof that a key works: a test that fell back
        // to it says so instead of showing synthetic text as the provider's answer.
        if (out.provider === 'stub' || (out.synthetic && providerKey !== 'stub')) {
            throw Object.assign(new AiError(502, 'setup.test_failed', `no real ${providerKey} answer reached the route; it fell back to the stub. Check the key, the provider status and the model.`),
                { keyRefused: refusedIn(out) });
        }
        // A provider test proves that provider's key only: a route pin is tried first, not alone, so when the provider
        // refused and routing answered from another one that lists the same model, its answer proves nothing here.
        if (exact && out.provider !== providerKey) {
            throw Object.assign(new AiError(502, 'setup.test_failed', `no ${providerKey} answer reached the route; another provider answered in its place. Check the key, the provider status and the model.`),
                { keyRefused: refusedIn(out) });
        }
        const latency = clock.now() - started;
        const result = out.result || {};
        let answer = null;
        if (step.operation === 'chat') answer = { text: String(result.text || '').slice(0, 800) };
        else if (step.operation === 'image') {
            const first = (result.images && result.images[0]) || {};
            answer = { image: first.url || await shrinkImage(first.b64), count: (result.images || []).length };
        } else if (step.operation === 'embed') answer = { dimensions: (result.vectors && result.vectors[0] && result.vectors[0].length) || 0, sample: (result.vectors && result.vectors[0] || []).slice(0, 8) };
        else if (step.operation === 'speak') answer = { characters: (out.usage && out.usage.characters) || String('OpenVibe is ready.').length, mime_type: result.mimeType || 'audio/mpeg' };
        else if (step.operation === 'transcribe') answer = { text: String(result.text || '(no words heard)').slice(0, 800), segments: (result.segments || []).length };
        return answeredBy({
            ok: true, step: step.id, route: step.route, provider: out.provider, model: out.model,
            answer, cost_usd: money(out.cost), latency_ms: latency, synthetic: Boolean(out.synthetic),
        }, out.provider, refusedIn(out));
    }

    /**
     * Which provider's call answered a test, and whether the tested provider refused its key on the way to another one:
     * kept off the answer (not enumerable), read only to say what the tested key's provider said.
     */
    function answeredBy(tested, provider, keyRefused) {
        return Object.defineProperties(tested, { answeredBy: { value: provider || null }, keyRefused: { value: Boolean(keyRefused) } });
    }

    r.post('/api/v1/setup/test/:step', write, wrap(async (req) => {
        const step = stepById(req.params.step);
        if (!step) throw new AiError(404, 'setup.step_unknown', 'no such setup step');
        const b = body(req);
        const providerKey = String(b.provider || step.recommended.provider);
        // The step's route sends whatever key routing reads for the provider (plan 35): its saved revision is named as
        // the provider test names it. A search engine with no provider row of its own has no saved key to name.
        const provider = await registry.getProvider(providerKey);
        if (step.id !== 'search' && !provider) throw new AiError(404, 'ai.not_found', `no provider ${providerKey}`);
        const keyTest = provider ? await keyTestOf(provider) : null;
        refuseUnsent(provider, keyTest);
        if (step.id !== 'search' && provider.auth_mode !== 'none' && !providerSecret(provider, env)) throw new AiError(409, 'setup.key_missing', `paste the ${provider.display_name || provider.key} key first`);
        const modelKey = step.id === 'search' ? null : String(b.model || step.recommended.model);
        // The Decisions API is tested directly; it never becomes a chat model row the router could pick.
        if (step.id !== 'search' && !isDecisionModel(modelKey)) await ensureModel(step, providerKey, modelKey);
        // A provider that takes a key passes only on its own answer: Network's guided setup reads the status alone (any
        // 2xx is "It works" and a passed job), so an answer routing took from another provider in its place is a failed
        // test, its key refused when the provider refused it, else unknown.
        const tested = await withKeyFields(provider, keyTest, () => runTest(step, { providerKey, modelKey, req, exact: Boolean(keyTest) }));
        if (tested && tested.ok && step.id !== 'search') tested.models_added = await seedProviderOffers(providerKey);
        return tested;
    }));

    /**
     * Which saved value a provider test sends (plan 35), read before it runs: the key saved in Setup when it opens
     * (tested.revision is the ai.provider_keys revision that saved it, as the Setup tab's own Test names it), else the
     * settings file's key (revision null). Null for a provider that takes no key.
     */
    async function keyTestOf(provider) {
        if (provider.auth_mode === 'none' || !settings || !settings.providerKeys) return null;
        const vault = require('../vault');
        const own = vault.get(provider.key);
        // A search-only provider's test is a search, and search sends the provider's key or else its engine's own
        // settings-file key (search/index.js binding: SEARCH_EXA_KEY for Exa): that one is the settings file's key too.
        const engine = searchOnlyOf(provider) ? searchAdapters.find((a) => a.id === provider.key) : null;
        const fileKey = () => (engine && engine.key_env ? String(env[engine.key_env] || '') : '');
        // The value the test would send now, kept in this closure only (never in an answer) to tell whether it changed.
        const sendable = (p) => providerSecret(p, env) || fileKey();
        const value = sendable(provider);
        const stateOf = (p, mine) => providerKeyState({ store: settings.providerKeys.store, key: `${p.key}.key`, provider: p, own: mine, pool, registry, search });
        const state = await stateOf(provider, own);
        const ref = /^env:[A-Z][A-Z0-9_]{0,63}$/.test(String(provider.secret_ref || ''));
        const source = own ? 'vault' : providerSecret(provider, env) ? (ref ? 'env' : 'vault') : value ? 'env' : null;
        // st: the state read after the test, when there is one: its availability is what the test left (a failed search
        // pauses its engine for a minute), and its revision is the one read before (checked by recheck).
        const fields = (out, st = state) => providerKeyReport(provider.display_name || provider.key, { ...out, source, state: st }).fields;
        // Routing reads the key when it sends, after this read: a key saved meanwhile (another tab, a second owner) is
        // the one sent. Whether the value and the revision that saved it are still the ones named, read after the send;
        // the state read then (null when it could not be read or changed).
        const recheck = async () => {
            const now = await registry.getProvider(provider.key).catch(() => null);
            if (!now) return null;
            const mine = vault.get(provider.key);
            if (Boolean(mine) !== Boolean(own) || sendable(now) !== value) return null;
            const after = await stateOf(now, mine).catch(() => null);
            return after && after.saved === state.saved && after.revision === state.revision ? after : null;
        };
        return { state, source, fields, recheck };
    }

    /** A provider test whose saved key changed while it ran names no revision: which one was sent is not known. */
    async function keyChanged(provider) {
        const current = (await registry.getProvider(provider.key).catch(() => null)) || provider;
        const now = await keyTestOf(current).catch(() => null);
        const rev = now && now.state.revision != null ? ` (now revision ${now.state.revision})` : '';
        return new AiError(409, 'setup.key_changed', `the ${provider.display_name || provider.key} key changed while it was tested${rev}, so this test proves neither value; test again`,
            now ? { ...now.fields({ ok: false, authorization: 'unknown' }), tested: { source: null, revision: null } } : { tested: { source: null, revision: null }, authorization: 'unknown' });
    }

    /**
     * The owner audit of 12-08: a key saved in Setup that does not open (its provider moved) made the route send the
     * settings file's key instead, and the test said the provider works. That key never stands in here. When whether a
     * key is saved in Setup could not be read, it may be a locked one, so nothing is sent rather than the settings
     * file's key behind it. Both refusals come before anything is written or sent.
     */
    function refuseUnsent(provider, keyTest) {
        if (!keyTest || (keyTest.state.saved !== 'unknown' && keyTest.state.saved !== 'locked')) return;
        const name = provider.display_name || provider.key;
        const instead = keyTest.source ? ' and the server\'s settings file key was not tried in its place' : '';
        const extra = { ...keyTest.fields({ ok: false, authorization: 'unknown' }), tested: { source: null, revision: null } };
        if (keyTest.state.saved === 'unknown') {
            throw new AiError(503, 'setup.key_unknown', `whether a ${name} key is saved in Setup could not be read, so nothing was tested${instead}; test again`, extra);
        }
        const rev = keyTest.state.revision != null ? ` (revision ${keyTest.state.revision})` : '';
        throw new AiError(409, 'setup.key_locked', `the ${name} key saved in Setup${rev} does not open, so nothing was tested${instead}; enter the key again`, extra);
    }

    /**
     * Runs a test and returns its answer with the saved revision it sent (keyTest.fields). A failed test names the same
     * revision, refused only when the provider refused the key; a key saved while it ran names none (setup.key_changed).
     * accepted only when that provider's own call answered: a route's fallback to another provider proves nothing here.
     */
    async function withKeyFields(provider, keyTest, run) {
        if (!keyTest) return await run();
        let tested;
        try { tested = await run(); }
        catch (err) {
            if (!(err instanceof AiError) || err.code !== 'setup.test_failed') throw err;
            const after = await keyTest.recheck();
            if (!after) throw await keyChanged(provider);
            err.extra = { ...(err.extra || {}), ...keyTest.fields({ ok: false, authorization: err.keyRefused ? 'refused' : 'unknown' }, after) };
            throw err;
        }
        const after = await keyTest.recheck();
        if (!after) throw await keyChanged(provider);
        const authorization = tested.answeredBy === provider.key ? 'accepted' : tested.keyRefused ? 'refused' : 'unknown';
        return Object.assign(tested, keyTest.fields({ ok: true, authorization }, after));
    }

    r.post('/api/v1/setup/providers/:provider/test', write, wrap(async (req) => {
        const provider = await registry.getProvider(req.params.provider);
        if (!provider) throw new AiError(404, 'ai.not_found', 'no such provider');
        const keyTest = await keyTestOf(provider);
        refuseUnsent(provider, keyTest);
        const searchOnly = searchOnlyOf(provider);
        const step = stepById(searchOnly ? 'search' : 'chat');
        const modelKey = searchOnly ? null : String(body(req).model || provider.default_model || step.recommended.model);
        if (!searchOnly) await ensureModel(step, provider.key, modelKey, { allowUnknown: true });
        const tested = await withKeyFields(provider, keyTest, () => runTest(step, { providerKey: provider.key, modelKey, exact: true }));
        if (tested && tested.ok && !searchOnly) tested.models_added = await seedProviderOffers(provider.key);
        return tested;
    }));

    r.put('/api/v1/setup/routes/:step', write, wrap(async (req) => {
        const step = stepById(req.params.step);
        if (!step) throw new AiError(404, 'setup.step_unknown', 'no such setup step');
        if (!step.route) throw new AiError(422, 'setup.route_absent', `${step.name} has no route to change`);
        const b = body(req);
        const providerKey = b.provider == null ? null : String(b.provider);
        const modelKey = b.model == null ? null : String(b.model);
        if (isDecisionModel(modelKey)) throw new AiError(422, 'setup.not_a_route_model', 'Gemini Decision 1 is the Decisions API: it needs only the Gemini key, and the route keeps a chat model for text without it');
        let route = await routeFor(step);
        if (!route) throw new AiError(503, 'route.unavailable', `there is no route for ${step.name} yet`);
        if (providerKey) {
            const provider = await registry.getProvider(providerKey);
            if (!provider) throw new AiError(404, 'ai.not_found', `no provider ${providerKey}`);
            if (provider.status !== 'active' && !providerSecret(provider, env)) throw new AiError(409, 'setup.key_missing', `paste the ${provider.display_name || provider.key} key first`);
            await ensureModel(step, providerKey, modelKey);
        }
        const constraints = { ...(route.constraints || {}) };
        if (providerKey && modelKey) { constraints.model = modelKey; constraints.authority = `${providerKey}:${modelKey}`; }
        else { delete constraints.model; delete constraints.authority; }
        route = await registry.createRouteVersion(step.route, {
            'capability': step.capability, constraints,
            options: route.options, max_output_tokens: route.max_output_tokens,
            response_format: route.response_format, timeout_ms: route.timeout_ms, alias_of: route.alias_of,
        }, { actor: actorId(req), trace: req.ov && req.ov.traceId });
        return { ok: true, step: step.id, route: route.key, version: route.version, current: currentOf(route) };
    }));

    r.put('/api/v1/setup/caps/:step', write, wrap(async (req) => {
        const step = stepById(req.params.step);
        if (!step) throw new AiError(404, 'setup.step_unknown', 'no such setup step');
        // A cap is checked on the route a run uses, under that route's task kind (server/setup/caps.js): a step with no
        // route (Web search), or one whose route is not of its own kind, has nothing the cap could hold, so it is
        // refused rather than saved and shown as if it applied.
        if (!step.route || kindOfRoute(step.route) !== step.id) throw new AiError(422, 'setup.cap_unsupported', `${step.name} has no monthly cap: its spend is not made through one route`);
        const cap = Number(body(req).cap_usd);
        if (!Number.isFinite(cap) || cap < 0 || cap > 100000) throw new AiError(422, 'setup.cap_invalid', 'the cap is a monthly amount from 0 to 100,000');
        const at = new Date(clock.now()).toISOString();
        await db.prepare(`INSERT INTO task_kind_caps (task_kind, monthly_cap_usd, updated_at, updated_by) VALUES (?, ?, ?, ?)
            ON CONFLICT (task_kind) DO UPDATE SET monthly_cap_usd = excluded.monthly_cap_usd, updated_at = excluded.updated_at, updated_by = excluded.updated_by`)
            .run(step.id, money(cap), at, actorOf(req).id);
        return { ok: true, step: step.id, cap_usd: money(cap), updated_at: at };
    }));

    /**
     * The owner's decisions settings (2026-11-14): per kind, the model that answers, the ladder to escalate along
     * and the confidence below which an answer is escalated. The guided setup's Decisions step writes here.
     */
    r.get('/api/v1/setup/decisions', read, wrap(async () => ({
        kinds: KINDS,
        values: settings && settings.decisions ? settings.decisions.values() : {},
    })));

    r.put('/api/v1/setup/decisions/:kind', write, wrap(async (req) => {
        if (!settings || !settings.decisions) throw new AiError(503, 'config.unavailable', 'the decisions settings are not ready');
        const kind = String(req.params.kind);
        const b = body(req);
        const patch = {};
        if (b.default_model !== undefined) patch.default_model = b.default_model;
        if (b.ladder !== undefined) patch.ladder = b.ladder;
        if (b.threshold !== undefined) patch.threshold = b.threshold;
        if (!Object.keys(patch).length) throw new AiError(422, 'input.invalid', 'send default_model, ladder or threshold');
        // A model id the list does not know is refused in plain words, before anything is written.
        const wanted = patch.default_model ? String(patch.default_model).trim() : '';
        if (wanted && decisionModels) {
            const entry = await decisionModels.find(wanted);
            if (!entry) throw new AiError(422, 'decisions.model_unknown', `no decision model called ${wanted}. GET /api/v1/decisions/models lists the ones that can answer.`);
        }
        const saved = await settings.decisions.set(kind, patch, { actor: actorOf(req), reason: 'the Decisions step of the AI setup' });
        return { ok: true, kind, decisions: saved };
    }));

    // Only a working recommendation moves a route: one whose provider is off, has no key or is failing leaves the
    // route as it was (12-05: an empty DeepSeek account left Chat and Vision failing), and the answer says why.
    r.post('/api/v1/setup/recommended', write, wrap(async (req) => {
        const [providers, routes] = await Promise.all([providersOf(), routesOf()]);
        const health = await healthOf(providers);
        const applied = [];
        for (const step of STEPS) {
            if (!step.route) continue;
            const offer = step.routeOffer || step.recommended;
            const readiness = readinessOf(offer, { providers, configured: configured(providers.get(offer.provider)), health });
            if (!readiness.working) {
                const reason = readiness.unavailable || (readiness.failing === null ? 'health_unknown' : 'provider_failing');
                applied.push({ step: step.id, ok: false, kept: true, reason, error: KEPT_BECAUSE[reason], provider: offer.provider, model: offer.model, current: currentOf(routes.get(step.route) || null) });
                continue;
            }
            try {
                await ensureModel(step, offer.provider, offer.model);
                const route = await routeFor(step);
                if (!route) { applied.push({ step: step.id, ok: false, error: 'no route' }); continue; }
                const constraints = { ...(route.constraints || {}), model: offer.model, authority: `${offer.provider}:${offer.model}` };
                const next = await registry.createRouteVersion(step.route, {
                    'capability': step.capability, constraints, options: route.options, max_output_tokens: route.max_output_tokens,
                    response_format: route.response_format, timeout_ms: route.timeout_ms, alias_of: route.alias_of,
                }, { actor: actorId(req), trace: req.ov && req.ov.traceId });
                applied.push({ step: step.id, ok: true, route: next.key, version: next.version, provider: offer.provider, model: offer.model });
            } catch (err) {
                applied.push({ step: step.id, ok: false, error: scrub(err.message) });
            }
        }
        return { ok: true, applied };
    }));

    return r;
}

module.exports = { setupRouter, currentOf, priceOfModel, scrub };
