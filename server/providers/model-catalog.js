'use strict';
/**
 * The truthful model catalog (AI Exchange P4, CHECKPOINT D3/D4), behind AI_MODEL_CATALOG.
 *
 * A registry model row becomes an `ai.model@1` catalog entry: its legacy provider/model fields, plus an exact id
 * `<org>/<model>[:<quant>]@<revision>` and the artifact facts (family, variant, quant, revision, sha256, license,
 * capabilities, modalities, retail rate, availability) when the row's metadata names them. Nothing is invented: a
 * row without an artifact revision has no exact id and can only be reached through an alias or the legacy model.
 *
 *   aliases                   the dynamic policies (openvibe/auto, economy, balanced, fast, private; legacy openvibe)
 *   entries({ registry })     the registry's real (non-synthetic) models in the ai.model@1 shape
 *   exactOffers({ registry, id })  the provider offers of one exact artifact (never another model)
 *   select({ registry, model, route })
 *                             a request's `model`: an alias turns into the same route with the alias policy's
 *                             placement constraints; an exact id returns only its own deployments (never a substitute)
 *   facts({ registry, providerRecord, model, policy, policyReason, fallbackReason })
 *                             one `openvibe` disclosure: resolved_model, revision, deployment, provider_access,
 *                             rate_version, policy, policy_reason, fallback_reason
 *
 * Commercial access is the provider offer's `provider_access` (migrations/0024), defaulting to UNVERIFIED. Paid
 * managed routing (the network's providers, never a person's own key) accepts only OWN_DEPLOYMENT and
 * AUTHORIZED_WHOLESALE; RESTRICTED, CUSTOMER_BYOK and UNVERIFIED offers are never resold as managed capacity.
 *
 * The ai.model@1 catalog shape is CHECKPOINT D4 (Contracts 0.284.0); apps call with ai.app.run (D8'), and the
 * route disclosure joins x_openvibe (D3').
 */
const { createHash } = require('node:crypto');
const { AiError, providerSecret } = require('../util');

const ACCESS = ['OWN_DEPLOYMENT', 'AUTHORIZED_WHOLESALE', 'CUSTOMER_BYOK', 'RESTRICTED', 'UNVERIFIED'];
const MANAGED_ACCESS = ['OWN_DEPLOYMENT', 'AUTHORIZED_WHOLESALE'];
const EXACT_ID = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+(:[a-zA-Z0-9._-]+)?@[a-zA-Z0-9._-]+$/;

/** The dynamic policy aliases (D3). Legacy `openvibe` is `openvibe/auto` under its old name. */
const ALIASES = [
    { id: 'openvibe', legacy: 'openvibe', policy: 'auto', name: 'OpenVibe AI', description: 'The legacy name of openvibe/auto: the balanced router picks the model per request and says which one answered.' },
    { id: 'openvibe/auto', policy: 'auto', name: 'Auto', description: 'Picks among the eligible models per request; the response says which model answered and why.' },
    { id: 'openvibe/economy', policy: 'cheapest', name: 'Economy', description: 'The lowest cost per successful answer among the eligible models.' },
    { id: 'openvibe/balanced', policy: 'balanced', name: 'Balanced', description: 'Cost, health and measured latency weighed together.' },
    { id: 'openvibe/fast', policy: 'fastest', name: 'Fast', description: 'The quickest measured offer among the eligible models.' },
    { id: 'openvibe/private', policy: 'private', name: 'Private', description: 'Only OpenVibe-run or local capacity; never an external provider.' },
].map((a) => ({
    ...a,
    object: 'model',
    type: 'chat',
    kind: 'chat',
    dynamic: true,
    capabilities: ['chat', 'json', 'stream'],
    modalities: ['text'],
    availability: 'available',
}));

/** The kind a registry row is offered as: vision is chat with image input, and stt/embedding/image stand apart. */
const kindOf = (row) => {
    const type = (row && row.type) || 'chat';
    return type === 'vision' ? 'chat' : type;
};

const accessOf = (provider) => (provider && ACCESS.includes(provider.provider_access) ? provider.provider_access : 'UNVERIFIED');
const managedAccessAllowed = (provider) => MANAGED_ACCESS.includes(accessOf(provider));
// The Exchange catalog projects access from the exact registry offer before relabeling
// pooled providers. A display label cannot re-establish that deployment's entitlement.
const managedCatalogOfferAllowed = (offer) => MANAGED_ACCESS.includes(offer?.access);

/**
 * A gateway's access is not catalog-wide (plan 37, provider-access-terms-1213.md:12): OpenRouter resells other
 * companies' models, each under its own upstream terms, and Cloudflare serves Workers AI and third-party models
 * under per-model terms. A provider record with metadata.access_per_model on (any value but an explicit off) is read the same way. An agreement
 * with the gateway lets the network resell only the models that carry their own evidence.
 */
const GATEWAYS = new Set(['openrouter', 'cloudflare']);
// The gateway is who the record calls, not what the record is named: the seeded `shared` record with
// AI_PROVIDER=openrouter, or a record under another key whose base URL is OpenRouter's or Cloudflare's, is that gateway.
const GATEWAY_HOSTS = /(^|\.)(openrouter\.ai|cloudflare\.com)$/i;
// The host the adapter reaches, in one spelling: DNS reads `openrouter.ai.` (the fully qualified name, also
// `openrouter.ai%2E`) as openrouter.ai, and the adapter fetches the stored base_url verbatim (12-26 review: a trailing
// dot resold OpenRouter's whole list with no evidence). A base_url nobody can read says nothing about who it calls, so
// it is no proof the record is not a gateway (null: treated as one).
function gatewayHost(url) {
    if (url == null || String(url).trim() === '') return false;
    let host;
    try { host = new URL(String(url)).hostname.toLowerCase().replace(/\.+$/, ''); } catch { return null; }
    return host ? GATEWAY_HOSTS.test(host) : null;
}
// metadata.access_per_model is on unless it plainly says off: a JSON string "true" (or 1, "yes") written by a form or a
// seed is the same assertion as true, and reading it as off would resell every model of the record (12-26 review).
const OFF = new Set(['', 'false', '0', 'no', 'off']);
function perModelFlag(value) {
    if (value === undefined || value === null || value === false || value === 0) return false;
    if (typeof value === 'string') return !OFF.has(value.trim().toLowerCase());
    return true;
}
const perModelAccess = (provider) => Boolean(provider) && (GATEWAYS.has(provider.key) || GATEWAYS.has(provider.kind)
    || perModelFlag(provider.metadata && provider.metadata.access_per_model)
    || gatewayHost(provider.base_url) !== false
    || GATEWAYS.has((require('./upstream').upstreamOf(provider) || {}).key));
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/**
 * The evidence one model row carries for its own access (metadata.access_evidence: { source, checked }): an https page
 * that says this model may be resold through this route, and the day it was read. Anything else is no evidence.
 */
function accessEvidenceOf(row, now = Date.now()) {
    const e = row && row.metadata && row.metadata.access_evidence;
    if (!e || typeof e !== 'object') return null;
    let url;
    try { url = new URL(String(e.source || '')); } catch { return null; }
    if (url.protocol !== 'https:' || !DAY.test(String(e.checked || ''))) return null;
    const at = Date.parse(`${e.checked}T00:00:00Z`);
    // A day that does not exist (2026-02-30) is not a day anybody read the page.
    if (!Number.isFinite(at) || new Date(at).toISOString().slice(0, 10) !== String(e.checked) || at > now) return null;
    return { source: url.href, checked: String(e.checked) };
}
/** The access of one offer: the provider's, except a gateway model without its own evidence stays UNVERIFIED. */
function offerAccessOf(provider, row, now = Date.now()) {
    const access = accessOf(provider);
    if (!MANAGED_ACCESS.includes(access) || !perModelAccess(provider)) return access;
    return accessEvidenceOf(row, now) ? access : 'UNVERIFIED';
}
const managedOfferAllowed = (provider, row, now = Date.now()) => MANAGED_ACCESS.includes(offerAccessOf(provider, row, now));
/** Why an offer is out of managed routing, in the explain's words. */
function accessReason(provider, row, now = Date.now()) {
    const access = offerAccessOf(provider, row, now);
    return access !== accessOf(provider) ? `provider_access ${access} (a ${provider.key} model needs its own access evidence)` : `provider_access ${access}`;
}

/** The artifact an exact id names, from a model row's metadata (or its own metadata.id). Null when unknown. */
function artifactOf(row, provider) {
    const meta = (row && row.metadata) || {};
    if (typeof meta.id === 'string' && EXACT_ID.test(meta.id)) {
        const m = /^([^/]+)\/([^:@]+)(?::([^@]+))?@(.+)$/.exec(meta.id);
        return { id: meta.id, org: m[1], model: m[2], quant: m[3] || null, revision: m[4] };
    }
    if (!meta.revision) return null;
    const key = String((row && row.model_key) || '');
    const at = key.lastIndexOf('@');
    const base = at > 0 ? key.slice(0, at) : key;
    const slash = base.indexOf('/');
    const org = meta.org || (slash > 0 ? base.slice(0, slash) : (provider && provider.key));
    const model = meta.model || (slash > 0 ? base.slice(slash + 1) : base);
    if (!org || !model) return null;
    const quant = meta.quant || null;
    const id = `${org}/${model}${quant ? `:${quant}` : ''}@${meta.revision}`;
    return EXACT_ID.test(id) ? { id, org, model, quant, revision: String(meta.revision) } : null;
}

/** Integer nano-USD per million tokens from a USD-per-million price (D1); null when unpriced. */
function nanoPerMtok(usd) {
    if (usd == null || usd === '' || !Number.isFinite(Number(usd)) || Number(usd) < 0) return null;
    const n = Math.round(Number(usd) * 1e9);
    return Number.isSafeInteger(n) ? String(n) : null;
}

/** The provider's margin on top of what a model costs (metadata.markup_percent; 3 % on paid providers since 12-08). */
function markupOf(provider) {
    const n = Number(provider && provider.metadata && provider.metadata.markup_percent);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/** The price a row states, with the owner's override. */
function costOf(row) {
    const override = row && row.metadata && row.metadata.owner_override && row.metadata.owner_override.cost;
    return { ...((row && row.cost) || {}), ...(override || {}) };
}

/**
 * A price's own fingerprint: the same prices give the same one, any other price another. A payer's session names its card by it when the row
 * names no rate_version (credits.js retailOf): until 12-28 only metadata.rate_version counted there and nothing ever wrote it, so every paid
 * route answered 503 billing.rate_unavailable to every Exchange key. It is not `version`: a run nobody pays for (our own services) is refused
 * a paid offer with a named version, and goes on running on one without. A price that is only half known (a chat model with no input price: the
 * meter counts those tokens on flat rates) names no card: nobody is billed on it.
 */
function fingerprintOf(row) {
    const cost = costOf(row), prices = ['in_per_mtok', 'cached_per_mtok', 'cache_write_per_mtok', 'out_per_mtok'].map((k) => nanoPerMtok(cost[k]));
    const whole = prices[0] != null && (prices[3] != null || /embed|rerank/.test(String((row && row.type) || '')));
    return whole ? `card-${createHash('sha256').update(JSON.stringify(prices)).digest('hex').slice(0, 16)}` : null;
}

/**
 * The card a Balance charge is settled on: the model's price with the owner's override, plus the provider's margin
 * when the provider is given, never more than maxMarkup (a person's locked margin, Billing's price book).
 * Until 12-08 this was the bare row cost while the catalog and the receipt showed the marked-up price, and the supply
 * cost Billing booked was the marked-up one: charge and cost were swapped. The version names the override and the
 * margin, so a card at another margin is another card.
 */
function retailRate(row, provider = null, { maxMarkup = null } = {}) {
    const override = row && row.metadata && row.metadata.owner_override && row.metadata.owner_override.cost;
    const cost = costOf(row);
    let markup = provider ? markupOf(provider) : 0;
    if (maxMarkup != null && Number.isFinite(Number(maxMarkup))) markup = Math.max(0, Math.min(markup, Number(maxMarkup)));
    const scale = (usd) => (usd == null || usd === '' ? usd : Number(usd) * (1 + markup / 100));
    const rate = {};
    const put = (key, value) => { if (value != null) rate[key] = value; };
    put('input_nano_usd_per_m', nanoPerMtok(scale(cost.in_per_mtok)));
    put('cached_read_nano_usd_per_m', nanoPerMtok(scale(cost.cached_per_mtok)));
    put('cache_write_nano_usd_per_m', nanoPerMtok(scale(cost.cache_write_per_mtok)));
    put('output_nano_usd_per_m', nanoPerMtok(scale(cost.out_per_mtok)));
    if (!Object.keys(rate).length) return null;
    rate.per_request_nano_usd = '0';
    const version = row.metadata && row.metadata.rate_version, of = (v) => v + (override ? '+o' : '') + (markup > 0 ? `+m${markup}` : '');
    if (typeof version === 'string' && version) rate.version = of(version);
    else { const own = fingerprintOf(row); if (own) rate.fingerprint = of(own); }
    return rate;
}

function modalitiesOf(row) {
    const type = (row && row.type) || 'chat';
    const vision = Boolean(row && row.supports && row.supports.vision) || type === 'vision';
    const seen = new Set(['text']);
    if (vision || type === 'image') seen.add('image');
    if (type === 'stt' || type === 'speech') { seen.add('audio'); }
    return [...seen];
}

/**
 * Prepaid capacity that runs with no authority credential in secret_ref: a free server, or a pooled subscription whose
 * credential is held outside the provider record. A byok key is the caller's own, so a pool record for it still needs one.
 */
function credentialNotRequired(p) {
    const profile = (p && p.billing_profile) || 'metered';
    return profile === 'free' || (profile === 'subscription' && (p.secret_ref == null || p.secret_ref === ''));
}
/** Does the network hold a key this provider answers with (or need none)? */
const hasCredential = (p, env = process.env) => Boolean(p) && (p.auth_mode === 'none' || credentialNotRequired(p) || Boolean(providerSecret(p, env)));
/**
 * Why an offer cannot answer, read off its records alone; null when it can. The one place both the model list
 * (availabilityOf) and the run (the pool's recordSkipReason) decide it: until 12-28 the list called every active
 * anthropic/* model available while the run skipped each one for want of a key and answered ai.model_unavailable.
 */
function offerSkip(provider, row, env = process.env) {
    if (!provider || provider.status !== 'active') return 'disabled';
    if (row && row.metadata && row.metadata.missing_since) return 'model_gone';
    if (row && row.status !== 'active') return 'model_disabled';
    if (!hasCredential(provider, env)) return 'no_credentials';
    return null;
}

function availabilityOf(row, provider, env = process.env) {
    if (row && row.metadata && row.metadata.missing_since) return 'deprecated';
    if (!row || offerSkip(provider, row, env)) return 'unavailable';
    // Managed routing (every API caller: an Exchange key, an app, a person paying from their allowance) runs only on
    // offers the network may resell (OWN_DEPLOYMENT, AUTHORIZED_WHOLESALE). A model listed as available from an
    // UNVERIFIED provider answered 404 ai.model_not_found when asked for (12-07: 867 listed, 2 answered).
    if (!managedOfferAllowed(provider, row)) return 'unavailable';
    return 'available';
}

/**
 * The feature matrix of one model, from what the registry and its provider declare. A feature is true or
 * false only when a registry field says so; an absent field is null (unknown), never a guess from the
 * model's name or another model on the same provider. The twelve keys are the OpenAI-compatible
 * `features` object of GET /v1/models (server/api/models.js).
 */
const FEATURE_KEYS = ['tools', 'structured_output', 'vision', 'audio_in', 'audio_out', 'reasoning_effort',
    'prompt_caching', 'logprobs', 'streaming', 'batch', 'realtime', 'files'];
function featuresOf(row, provider) {
    const support = (row && row.supports) || {};
    const meta = (row && row.metadata) || {};
    const caps = new Set((provider && provider.capabilities) || []);
    const bool = (v) => (typeof v === 'boolean' ? v : null);
    const type = (row && row.type) || 'chat';
    const cost = (row && row.cost) || {};
    return {
        tools: bool(support.tools),
        structured_output: bool(support.json),
        vision: type === 'vision' ? true : bool(support.vision),
        // The registry's type is the only fact about audio: an stt model takes audio in, a speech model
        // gives it out. A chat model's audio is unknown unless its row says so.
        audio_in: type === 'stt' ? true : bool(meta.audio_in),
        audio_out: type === 'speech' ? true : bool(meta.audio_out),
        reasoning_effort: bool(meta.reasoning_effort) ?? (meta.reasoning === true ? true : null),
        prompt_caching: bool(meta.prompt_caching) ?? (cost.cached_per_mtok == null ? null : true),
        logprobs: bool(meta.logprobs) ?? (caps.has('logprobs') ? true : null),
        streaming: bool(support.streaming),
        batch: bool(meta.batch) ?? (caps.has('batch') || (provider && provider.metadata && provider.metadata.tier_rates && provider.metadata.tier_rates.batch != null) ? true : null),
        realtime: bool(meta.realtime) ?? (caps.has('realtime') ? true : null),
        files: bool(meta.files) ?? (caps.has('files') ? true : null),
    };
}

/** Owner price override and provider markup are the final retail rate, while the stored row remains the accepted base price. */
function effectiveCost(row, provider) {
    const override = row && row.metadata && row.metadata.owner_override && row.metadata.owner_override.cost;
    const cost = { ...((row && row.cost) || {}), ...(override || {}) };
    const markup = Number(provider && provider.metadata && provider.metadata.markup_percent) || 0;
    if (markup > 0) for (const key of ['in_per_mtok', 'out_per_mtok', 'cached_per_mtok', 'cache_write_per_mtok'])
        if (cost[key] != null) cost[key] = Number(cost[key]) * (1 + markup / 100);
    return cost;
}

/** One registry model as an ai.model@1 catalog entry. Legacy fields stay for readers of the old shape. */
function entryOf(row, provider, env = process.env) {
    const meta = (row && row.metadata) || {};
    const artifact = artifactOf(row, provider);
    const cost = effectiveCost(row, provider);
    const out = {
        provider_key: row.provider_key,
        model_key: row.model_key,
        display_name: row.display_name || row.model_key,
        type: row.type,
        kind: kindOf(row),
        status: row.status,
        context_window: row.context_window == null ? null : Number(row.context_window),
        max_output: row.max_output == null ? null : Number(row.max_output),
        cost: {
            in_per_mtok: cost.in_per_mtok == null ? null : Number(cost.in_per_mtok),
            out_per_mtok: cost.out_per_mtok == null ? null : Number(cost.out_per_mtok),
            cached_per_mtok: cost.cached_per_mtok == null ? null : Number(cost.cached_per_mtok),
            ...(cost.cache_write_per_mtok == null ? {} : { cache_write_per_mtok: Number(cost.cache_write_per_mtok) }),
        },
        supports: { ...row.supports },
        metadata: meta,
        features: featuresOf(row, provider),
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
        availability: availabilityOf(row, provider, env),
        capabilities: { tools: Boolean(row.supports.tools), json: Boolean(row.supports.json), vision: Boolean(row.supports.vision), stream: Boolean(row.supports.streaming) },
        modalities: modalitiesOf(row),
    };
    if (artifact) {
        out.id = artifact.id;
        out.revision = artifact.revision;
        if (artifact.quant) out.quant = artifact.quant;
        if (meta.family) out.family = meta.family;
        if (meta.variant) out.variant = meta.variant;
        if (typeof meta.sha256 === 'string' && /^[a-f0-9]{64}$/.test(meta.sha256)) out.sha256 = meta.sha256;
        if (meta.license) out.license = meta.license;
    }
    if (Number(row.context_window) > 0) out.context = Number(row.context_window);
    // The same card the router charges (override and margin in one place, retailRate).
    const retail = retailRate(row, provider);
    if (retail) out.retail_rate = retail;
    return out;
}

/**
 * The chat model our own node serves for everyone at price 0 (free-chat.js ownFree: `local`, `local2`) when the registry
 * has no row for it: the seed writes none, so until 12-28 the list had only `local`'s embedding model and an Exchange key
 * asking for the chat model by its id got a 404. Its price is 0, written down whole; nothing else is claimed for it.
 */
const ownFreeRow = (p) => ({ provider_key: p.key, model_key: p.default_model, display_name: p.default_model, type: 'chat', status: 'active',
    context_window: null, max_output: null, cost: { in_per_mtok: 0, out_per_mtok: 0 }, supports: {}, metadata: { own_free: true },
    created_at: p.created_at || null, updated_at: p.updated_at || null });

/**
 * The registry's model rows as the catalog and the run read them, with its providers: plus each own node's chat model that has
 * no row (ownFreeRow), and an own node's chat price as 0 where its row left it out.
 */
async function catalogRows(registry) {
    const { ownFree } = require('./free-chat');
    const providers = new Map((await registry.listProviders()).map((p) => [p.key, p]));
    const listed = await registry.listModels();
    const rows = listed.map((row) => (ownFree(providers.get(row.provider_key)) && kindOf(row) === 'chat'
        ? { ...row, cost: { ...row.cost, in_per_mtok: row.cost?.in_per_mtok ?? 0, out_per_mtok: row.cost?.out_per_mtok ?? 0 } } : row));
    for (const p of providers.values())
        if (ownFree(p) && p.default_model && !listed.some((r) => r.provider_key === p.key && r.model_key === p.default_model)) rows.push(ownFreeRow(p));
    return { providers, rows };
}

/** Every non-synthetic registry model as a catalog entry, with its provider record. env is where its keys resolve. */
async function entries({ registry, env = process.env }) {
    const { providers, rows } = await catalogRows(registry);
    const out = [];
    for (const row of rows) {
        const provider = providers.get(row.provider_key);
        if (!provider || provider.kind === 'stub' || (provider.metadata && provider.metadata.synthetic)) continue;
        out.push({ row, provider, entry: entryOf(row, provider, env) });
    }
    return out;
}

/** Model ids an exact-id request may run: one entry per provider offer of that artifact. */
async function exactOffers({ registry, id }) {
    return (await entries({ registry })).filter((x) => x.entry.id === id);
}

/**
 * Resolve a request's model:
 *   an alias  → { kind:'alias', alias, policy, route } with the route's placement constraints adjusted in a copy
 *   an exact  → { kind:'exact', id, offers:[{provider, model, row, providerRecord}] } (active deployments only)
 *   anything else → ai.model_not_found; an id that exists but has no usable deployment → ai.model_unavailable.
 */
async function select({ registry, model, route }) {
    const requested = String(model == null ? '' : model).trim();
    const alias = ALIASES.find((a) => a.id === requested);
    if (alias) {
        const constraints = { ...((route && route.constraints) || {}) };
        if (alias.policy === 'cheapest') { constraints.objective = 'cheapest'; delete constraints.authority; }
        else if (alias.policy === 'fastest') { constraints.objective = 'lowest-latency'; delete constraints.authority; }
        else if (alias.policy === 'balanced') { constraints.objective = 'balanced'; delete constraints.authority; }
        else if (alias.policy === 'private') {
            constraints.objective = 'private';
            constraints.provider_scope = 'local';
            // placement's `private` objective defaults to first-party trust, while the providers file classes every
            // local offer `community` (server/providers/index.js). Name both local trust classes explicitly; the local
            // scope above still keeps every external offer out, which is the alias's promise.
            if (!Array.isArray(constraints.trust) || !constraints.trust.length) constraints.trust = ['first-party', 'community'];
            delete constraints.authority;
        }
        return { kind: 'alias', requested, alias, policy: alias.policy, route: { ...route, constraints } };
    }
    if (!EXACT_ID.test(requested)) {
        // A model by its provider's own name (12-11): Codes' goal check sends "deepseek-chat", hosted Claude Code always
        // sends its own "claude-sonnet-5-5", and Actor names its free model; with the catalog on, all of them answered
        // ai.model_not_found. A name that active providers serve as their model (or "provider/model") runs on those
        // offers, as it did before the catalog; a name nobody serves is still refused.
        const named = requested ? (await entries({ registry })).filter((x) => x.row.status === 'active' && x.provider.status === 'active'
            && (x.row.model_key === requested || `${x.provider.key}/${x.row.model_key}` === requested)) : [];
        if (named.length) {
            return {
                kind: 'exact', requested, id: requested, policy: 'exact', route,
                offers: named.map((x) => ({ provider: x.provider.key, model: x.row.model_key, row: x.row, providerRecord: x.provider })),
            };
        }
        throw new AiError(404, 'ai.model_not_found', `no model ${requested || '(none)'}: send an exact id <org>/<model>[:<quant>]@<revision> or one of ${ALIASES.map((a) => a.id).join(', ')}`);
    }
    const found = await exactOffers({ registry, id: requested });
    if (!found.length) throw new AiError(404, 'ai.model_not_found', `no artifact ${requested}`);
    const usable = found.filter((x) => x.row.status === 'active' && x.provider.status === 'active');
    if (!usable.length) throw new AiError(400, 'ai.model_unavailable', `the artifact ${requested} has no active deployment`);
    return {
        kind: 'exact', requested, id: requested, policy: 'exact', route,
        offers: usable.map((x) => ({ provider: x.provider.key, model: x.row.model_key, row: x.row, providerRecord: x.provider })),
    };
}

/** One `openvibe` disclosure object (D3). Unknown facts stay null, never invented. */
async function facts({ registry, providerRecord, model, policy = null, policyReason = null, fallbackReason = null }) {
    const provider = providerRecord || null;
    const row = provider && model ? await registry.getModel(provider.key, model) : null;
    const artifact = row ? artifactOf(row, provider) : null;
    const meta = (row && row.metadata) || {};
    return {
        resolved_model: artifact ? artifact.id : (provider && model ? `${provider.key}/${model}` : (model || null)),
        revision: artifact ? artifact.revision : (meta.revision ? String(meta.revision) : null),
        deployment: provider ? provider.key : null,
        provider_access: accessOf(provider),
        rate_version: meta.rate_version ? String(meta.rate_version) : null,
        policy: policy || null,
        ...(policyReason ? { policy_reason: String(policyReason).slice(0, 160) } : {}),
        fallback_reason: fallbackReason || null,
    };
}

/** The `openvibe` object of a finished run (a run's own facts when the pool recorded them; otherwise from provenance). */
async function disclosureOf({ registry, run }) {
    const explain = (run && run.explain) || null;
    if (explain && explain.openvibe && typeof explain.openvibe === 'object') return explain.openvibe;
    const provenance = (run && run.provenance) || {};
    const provider = provenance.provider && !String(provenance.provider).startsWith('byo:') && !String(provenance.provider).startsWith('project:')
        ? await registry.getProvider(provenance.provider) : null;
    const base = await facts({ registry, providerRecord: provider, model: provenance.model || null, policy: explain && (explain.policy || explain.objective) || null });
    if (!base.deployment && provenance.provider) base.deployment = provenance.provider;
    if (provenance.cached_from) base.fallback_reason = `the answer was reused from run ${provenance.cached_from}; no provider was called`;
    else if (provenance.fallback_used) base.fallback_reason = 'the first eligible offer did not answer; a later offer on the same route answered';
    return base;
}

/**
 * openvibe/private, named in any case (11-29). With the catalog off the router ran the default upstream whatever the
 * name, so private ran on the shared gpt-5-nano while its description says "never an external provider" (Mail's inbox
 * triage asks for it). It is held to OpenVibe's own providers instead (workflows/engine.js selectedRoute).
 */
const isPrivateAlias = (model) => typeof model === 'string' && model.trim().toLowerCase() === 'openvibe/private';

module.exports = { markupOf,
    ACCESS, MANAGED_ACCESS, ALIASES, EXACT_ID, FEATURE_KEYS, isPrivateAlias,
    credentialNotRequired, hasCredential, offerSkip, availabilityOf, catalogRows,
    accessOf, managedAccessAllowed, managedCatalogOfferAllowed, perModelAccess, accessEvidenceOf, offerAccessOf, managedOfferAllowed, accessReason, artifactOf, entryOf, entries, exactOffers, select, facts, disclosureOf, retailRate, kindOf, featuresOf,
};
