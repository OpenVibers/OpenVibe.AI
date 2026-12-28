'use strict';
/**
 * GET /v1/models and GET /v1/models/{id} in both wire protocols (AI Exchange P4, CHECKPOINT D3/D4).
 *
 * With AI_MODEL_CATALOG on, the list is the registry's real models as ai.model@1 catalog entries plus the dynamic
 * policy aliases (openvibe/auto, economy, balanced, fast, private; legacy openvibe), each alias carrying dynamic:true.
 * With the flag off, both protocols answer exactly the legacy single virtual `openvibe` model.
 *
 * The same path serves OpenAI and Anthropic clients. Anthropic's SDK identifies itself with `anthropic-version`;
 * this module reads that header (or ?format=anthropic) so the response and the error shape match the protocol.
 * A client that sends neither gets OpenAI's shape. The OpenAI and Anthropic routers each register the routes; the
 * OpenAI router steps aside for an Anthropic request before its auth guard, so that router's error shape applies.
 */
const modelCatalog = require('../providers/model-catalog');

const LEGACY_MODEL = 'openvibe';
const LEGACY_CREATED = 1760486400;
const LEGACY_CREATED_AT = '2026-10-30T00:00:00Z';

/** Does the caller speak Anthropic's models protocol? */
function wantsAnthropic(req) {
    return Boolean(String((req.headers && req.headers['anthropic-version']) || '').trim()) || Boolean(req.query && req.query.format === 'anthropic');
}

const epochOf = (iso) => {
    const ms = Date.parse(iso || '');
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : LEGACY_CREATED;
};
// A dynamic alias is a routing policy, not one artifact: which of these it can do depends on the model
// the router picks, so every feature is unknown (null) until the answer says which model ran.
const emptyFeatures = () => Object.fromEntries(modelCatalog.FEATURE_KEYS.map((k) => [k, null]));
const aliasEntry = (alias) => ({
    ...alias,
    object: 'model',
    type: 'chat',
    owned_by: 'openvibe',
    created: LEGACY_CREATED,
    created_at: LEGACY_CREATED_AT,
    display_name: alias.name,
    features: emptyFeatures(),
});
const catalogOpenAi = (x) => ({
    ...x.entry,
    id: x.entry.id || `${x.entry.provider_key}/${x.entry.model_key}`,
    object: 'model',
    created: epochOf(x.entry.created_at),
    owned_by: x.entry.provider_key,
    dynamic: false,
    name: x.entry.display_name || x.entry.model_key,
    context_length: x.entry.context_window,
    pricing: { prompt: x.entry.cost.in_per_mtok == null ? null : String(x.entry.cost.in_per_mtok / 1e6),
        completion: x.entry.cost.out_per_mtok == null ? null : String(x.entry.cost.out_per_mtok / 1e6) },
    architecture: { input_modalities: x.entry.modalities || ['text'], output_modalities: [x.entry.type === 'image' ? 'image' : 'text'] },
    top_provider: { context_length: x.entry.context_window, max_completion_tokens: x.entry.max_output },
});
const catalogAnthropic = (x) => ({
    ...x.entry,
    type: 'model',
    id: x.entry.id || `${x.entry.provider_key}/${x.entry.model_key}`,
    display_name: x.entry.display_name || x.entry.model_key,
    created_at: x.entry.created_at || LEGACY_CREATED_AT,
    dynamic: false,
});
const anthropicAlias = (alias) => ({
    ...alias,
    type: 'model',
    display_name: alias.name,
    created_at: LEGACY_CREATED_AT,
    object: undefined,
    owned_by: undefined,
    created: undefined,
    features: emptyFeatures(),
});

/**
 * The catalog list in one protocol. Flag off: today's single virtual model. What can answer comes first (the aliases, then
 * every model whose availability is `available`, as model-catalog offerSkip and the run read it), then the rest; with
 * `onlyAvailable` (GET /v1/models?available=1) the rest is left out.
 */
async function list({ registry, config, protocol, env = process.env, onlyAvailable = false }) {
    const enabled = Boolean(config.modelCatalog && config.modelCatalog.enabled);
    if (!enabled) {
        if (protocol === 'anthropic') return { data: [{ type: 'model', id: LEGACY_MODEL, display_name: 'OpenVibe AI', created_at: LEGACY_CREATED_AT, features: emptyFeatures() }], has_more: false, first_id: LEGACY_MODEL, last_id: LEGACY_MODEL };
        return { object: 'list', data: [{ id: LEGACY_MODEL, object: 'model', created: LEGACY_CREATED, owned_by: 'openvibe', features: emptyFeatures() }] };
    }
    const aliases = modelCatalog.ALIASES.map((a) => (protocol === 'anthropic' ? anthropicAlias(a) : aliasEntry(a)));
    const models = (await modelCatalog.entries({ registry, env })).map((x) => (protocol === 'anthropic' ? catalogAnthropic(x) : catalogOpenAi(x)));
    const all = [...aliases, ...models];
    const answers = all.filter((m) => m.availability === 'available');
    const data = onlyAvailable ? answers : [...answers, ...all.filter((m) => m.availability !== 'available')];
    if (protocol === 'anthropic') return { data, has_more: false, first_id: data.length ? data[0].id : null, last_id: data.length ? data[data.length - 1].id : null };
    return { object: 'list', data };
}

/** One model (or dynamic alias) in one protocol; null when it does not exist. */
async function find({ registry, config, protocol, id, env = process.env }) {
    const enabled = Boolean(config.modelCatalog && config.modelCatalog.enabled);
    if (!enabled) return null;
    const alias = modelCatalog.ALIASES.find((a) => a.id === id);
    if (alias) return protocol === 'anthropic' ? anthropicAlias(alias) : aliasEntry(alias);
    const found = await modelCatalog.entries({ registry, env });
    const x = found.find((m) => m.entry.id === id) || found.find((m) => `${m.entry.provider_key}/${m.entry.model_key}` === id);
    if (x) return protocol === 'anthropic' ? catalogAnthropic(x) : catalogOpenAi(x);
    // A model by its provider's own name ("deepseek-chat", "claude-sonnet-5-5"): the name the requests themselves accept
    // (model-catalog select, 12-11), answered under the name asked.
    const named = id && !id.includes('@') ? found.find((m) => m.row && m.provider && m.row.status === 'active' && m.provider.status === 'active' && m.row.model_key === id) : null;
    if (named) return { ...(protocol === 'anthropic' ? catalogAnthropic(named) : catalogOpenAi(named)), id };
    // An Anthropic client's own model name that no provider serves runs on the router's pick (server/api/messages.js,
    // AI #826). Its lookup says so, under the name asked: Claude Code looks its model up first, and Codes' hosted review
    // stopped at this 404 after the requests themselves were fixed (12-11).
    if (protocol === 'anthropic' && id && !id.includes('@') && !id.includes('/') && id.length <= 256) {
        const auto = modelCatalog.ALIASES.find((a) => a.id === 'openvibe/auto');
        if (auto) return { ...anthropicAlias(auto), id, display_name: `${auto.name} (asked as ${id})`, runs_as: auto.id };
    }
    return null;
}

/** Write a list response in the handler's protocol. */
async function sendList(req, res, { registry, config, protocol, env }) {
    const onlyAvailable = /^(1|true)$/i.test(String((req.query && req.query.available) || ''));
    const body = await list({ registry, config, env, onlyAvailable, protocol: protocol || (wantsAnthropic(req) ? 'anthropic' : 'openai') });
    res.json(body);
}

/**
 * GET /v1/models with no key (12-28), as openrouter.ai answers it: the public list in OpenAI's shape, the same order and
 * `?available=1` as with a key, each model with only its public fields (price, context, availability, features) and
 * `free: true` on the chat models our own nodes serve at price 0, which a key calls with no Balance (free-chat.js). No
 * row metadata, no provider record. Built at most once a minute per form and limited per address; a caller that sends
 * a key (Authorization or x-api-key) never reaches it and gets today's answer.
 */
const PUBLIC_FIELDS = ['id', 'object', 'created', 'owned_by', 'name', 'description', 'type', 'dynamic', 'context_length', 'pricing',
    'architecture', 'top_provider', 'availability', 'features'];
const PUBLIC_TTL_MS = 60_000;
const sendsKey = (req) => Boolean(req.exchangePrincipal || String((req.headers && (req.headers.authorization || req.headers['x-api-key'])) || '').trim());

function createPublicList({ registry, config, env = process.env, clock = { now: () => Date.now() }, perMinute = 60 }) {
    const { ownFree } = require('../providers/free-chat');
    const { createActorLimiter } = require('openvibe-sdk/limits');
    const limit = createActorLimiter({ limits: { minute: perMinute }, actor: (req) => `ip:${req.ip || 'unknown'}`, standing: false })('ai.models.public');
    const built = new Map();
    async function build(onlyAvailable) {
        const body = await list({ registry, config, env, onlyAvailable, protocol: 'openai' });
        const enabled = Boolean(config.modelCatalog && config.modelCatalog.enabled);
        const free = new Set(enabled ? (await modelCatalog.entries({ registry, env }))
            .filter((x) => ownFree(x.provider) && modelCatalog.kindOf(x.row) === 'chat').map((x) => catalogOpenAi(x).id) : []);
        const data = body.data.map((m) => ({ ...Object.fromEntries(PUBLIC_FIELDS.filter((k) => m[k] !== undefined).map((k) => [k, m[k]])), free: free.has(m.id) }));
        return { object: 'list', data };
    }
    function cached(onlyAvailable) {
        const hit = built.get(onlyAvailable);
        if (hit && clock.now() - hit.at < PUBLIC_TTL_MS) return hit.body;
        const body = build(onlyAvailable);
        built.set(onlyAvailable, { at: clock.now(), body });
        body.catch(() => built.delete(onlyAvailable));
        return body;
    }
    /** Middleware: with a key, next(); without one, the public list (or 429 past the address's limit). */
    return function publicList(req, res, next) {
        if (sendsKey(req)) return next();
        return limit(req, res, () => {
            const onlyAvailable = /^(1|true)$/i.test(String((req.query && req.query.available) || ''));
            cached(onlyAvailable).then((body) => {
                res.set('Cache-Control', `public, max-age=${PUBLIC_TTL_MS / 1000}`);
                res.set('Vary', 'Authorization, x-api-key');
                res.json(body);
            }, () => { if (!res.headersSent) sendError(res, 'openai', 500, 'internal error'); });
        });
    };
}

/** Write a single-model response, or the protocol's 404. */
async function sendOne(req, res, { registry, config, protocol, env }) {
    const proto = protocol || (wantsAnthropic(req) ? 'anthropic' : 'openai');
    let id = req.params && req.params[0] != null ? String(req.params[0]) : '';
    try { id = decodeURIComponent(id); } catch { /* keep the raw id */ }
    const body = await find({ registry, config, protocol: proto, id, env });
    if (!body) {
        if (proto === 'anthropic') return res.status(404).json({ type: 'error', error: { type: 'not_found_error', message: `no model ${id}`, code: 'ai.model_not_found' } });
        return res.status(404).json({ error: { message: `no model ${id}`, type: 'invalid_request_error', code: 'ai.model_not_found', param: null } });
    }
    return res.json(body);
}

/** The protocol's error object (a registry failure inside a models route, which Express 4 does not catch by itself). */
function sendError(res, protocol, status, message, code) {
    if (protocol === 'anthropic') return res.status(status).json({ type: 'error', error: { type: status >= 500 ? 'api_error' : 'invalid_request_error', message: String(message || 'error').slice(0, 1000), code: code || null } });
    return res.status(status).json({ error: { message: String(message || 'error').slice(0, 1000), type: status >= 500 ? 'api_error' : 'invalid_request_error', code: code || null, param: null } });
}

/** The codes a pin or a run answers when the model asked for cannot answer here. */
const isModelRefusal = (code) => code === 'ai.model_not_found' || code === 'ai.model_unavailable';

/**
 * Before a run: can the model asked for answer here? null when it can (or an alias: the router decides), else
 * { code, explain }. The same reading as the list and the run: model-catalog select, then offerSkip on every offer, so
 * a stream is refused with its 404 before it opens. The resale gate and live health stay with the run.
 */
async function refusalOf({ registry, model, env = process.env }) {
    const asked = String(model || '').trim();
    if (!asked || modelCatalog.ALIASES.some((a) => a.id === asked)) return null;
    let selection;
    try { selection = await modelCatalog.select({ registry, model: asked, route: null }); } catch (err) {
        if (err && isModelRefusal(err.code)) return { code: err.code, explain: null };
        throw err;
    }
    if (!selection || selection.kind !== 'exact') return null;
    const candidates = selection.offers.map((o) => ({ provider: o.provider, model: o.model, excluded_reason: modelCatalog.offerSkip(o.providerRecord, o.row, env) }));
    return candidates.every((c) => c.excluded_reason) ? { code: 'ai.model_unavailable', explain: { objective: 'exact', candidates } } : null;
}

/**
 * Does the run try a person's own saved keys first (L36 Y1)? Then the run decides, as before, and no 404 is given
 * ahead of it. The person is the run's (server/runs.js runPerson): a person's own token, a run token's on_behalf_of claim
 * (Codes C3: the run puts it in the body), or the body's on_behalf_of; an app's run is its project's and never uses one.
 * An unreadable answer counts as yes: the run's own refusal is still the 404 below.
 */
async function ownKeysMayAnswer({ credentials, req, body }) {
    const p = (req && req.principal) || {};
    if (p.kind === 'app') return false;
    const named = body && body.on_behalf_of && body.on_behalf_of.type === 'user' ? body.on_behalf_of.id : null;
    const people = [p.kind === 'user' && p.subject ? p.subject.id : null, named, typeof p.onBehalfOf === 'string' ? p.onBehalfOf : null].filter(Boolean);
    if (!people.length || !credentials || typeof credentials.hasSelf !== 'function') return false;
    for (const id of new Set(people)) {
        try { if (await credentials.hasSelf(id)) return true; } catch { return true; }
    }
    return false;
}

/**
 * Is this the same request again (its idempotency key already names a run of this requester, server/runs.js)? Then the
 * run's stored answer is the answer, whatever changed since: a retry after a timeout gets the answer it paid for, never
 * a 404 because a key was withdrawn in between. An unreadable answer counts as yes: the run decides.
 */
async function replaysRun({ db, req, body }) {
    const idem = body && body.idempotency_key != null ? String(body.idempotency_key) : null;
    const requester = req && req.principal && req.principal.subject;
    if (!idem || !db || !requester) return false;
    try {
        return Boolean(await db.prepare('SELECT 1 AS x FROM runs WHERE requester_type = ? AND requester_id = ? AND idempotency_key = ?').get(String(requester.type), String(requester.id), idem));
    } catch { return true; }
}

/** Does the run decide for itself, so no 404 is given ahead of it? A person's own keys, or a replay. */
async function runDecides({ credentials, db, req, body }) {
    return (await replaysRun({ db, req, body })) || (await ownKeysMayAnswer({ credentials, req, body }));
}

/**
 * 404 model_not_found in the protocol's own shape, for a model nobody has (ai.model_not_found) or one that cannot answer
 * here (ai.model_unavailable): one plain sentence, the OpenVibe code in `reason` and the router's explain in `explain`,
 * never inside the sentence. Until 12-28 chat and messages answered 400 with the explain's JSON in the message, and
 * embeddings 503.
 */
function modelRefusalSentence(model, code) {
    const name = String(model || '').trim().slice(0, 200);
    const what = name ? `The model ${name}` : 'That model';
    return `${code === 'ai.model_not_found' ? `${what} does not exist here` : `${what} cannot answer here right now`}; GET /v1/models?available=1 lists the models that answer.`;
}
function sendModelNotFound(res, protocol, { model, code, explain = null }) {
    const message = modelRefusalSentence(model, code);
    const fields = { reason: code || 'ai.model_not_found', ...(explain && typeof explain === 'object' ? { explain } : {}) };
    if (protocol === 'anthropic') return res.status(404).json({ type: 'error', error: { type: 'not_found_error', message, code: 'model_not_found', ...fields } });
    return res.status(404).json({ error: { message, type: 'invalid_request_error', code: 'model_not_found', param: 'model', ...fields } });
}

/**
 * The `openvibe` disclosure of a finished run (D3), only while the catalog flag is on. Null with the flag off: no
 * field or SSE comment is added, exactly as before.
 */
async function disclosureOf({ registry, config, run }) {
    if (!(config.modelCatalog && config.modelCatalog.enabled)) return null;
    return modelCatalog.disclosureOf({ registry, run });
}

module.exports = { wantsAnthropic, list, find, createPublicList, sendList, sendOne, sendError, isModelRefusal, refusalOf, ownKeysMayAnswer, replaysRun, runDecides, modelRefusalSentence, sendModelNotFound, disclosureOf, LEGACY_MODEL };
