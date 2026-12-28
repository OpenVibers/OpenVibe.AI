'use strict';
const { AiError } = require('../util');
const { isGateway } = require('./privacy');
const sorts = ['price', 'throughput', 'latency', 'quality', 'value'];
const fields = [
    'order',
    'only',
    'ignore',
    'allow_fallbacks',
    'sort',
    'max_price',
    'data_collection',
    'zdr',
];
const bad = (message) => {
    throw new AiError(400, 'input.invalid', message);
};
function normalize(provider = {}) {
    if (!provider || typeof provider !== 'object' || Array.isArray(provider))
        bad('provider must be an object');
    for (const key of Object.keys(provider))
        if (!fields.includes(key))
            bad('Unsupported provider parameter');
    const out = {};
    for (const key of ['order', 'only', 'ignore'])
        if (provider[key] !== undefined) {
            if (
                !Array.isArray(provider[key]) ||
                provider[key].length > 64 ||
                provider[key].some(
                    (x) =>
                        typeof x !== 'string' ||
                        !/^[a-zA-Z0-9._-]{1,100}$/.test(x),
                )
            )
                bad(`provider.${key} must be a list of provider ids`);
            out[key] = [...new Set(provider[key])];
        }
    for (const key of ['allow_fallbacks', 'zdr'])
        if (provider[key] !== undefined) {
            if (typeof provider[key] !== 'boolean')
                bad(`provider.${key} must be boolean`);
            out[key] = provider[key];
        }
    if (provider.sort !== undefined) {
        if (!sorts.includes(provider.sort)) bad('Unknown provider.sort');
        out.sort = provider.sort;
    }
    if (provider.data_collection !== undefined) {
        if (!['allow', 'deny'].includes(provider.data_collection))
            bad('Unknown data_collection policy');
        out.data_collection = provider.data_collection;
    }
    if (provider.max_price !== undefined) {
        const p = provider.max_price;
        if (
            !p ||
            typeof p !== 'object' ||
            Array.isArray(p) ||
            Object.keys(p).some((k) => !['prompt', 'completion'].includes(k))
        )
            bad(
                'max_price accepts prompt and completion in USD per million tokens',
            );
        out.max_price = {};
        for (const [k, v] of Object.entries(p)) {
            if (typeof v !== 'number' || !Number.isFinite(v) || v < 0)
                bad('Prices must be finite nonnegative numbers');
            out.max_price[k] = v;
        }
    }
    return out;
}
function modelName(value) {
    if (typeof value !== 'string' || !value || value.length > 256)
        bad('model must be a model id');
    const m = /:(free|floor|nitro|online)$/.exec(value);
    return {
        model: m ? value.slice(0, -m[0].length) : value,
        variant: m?.[1] || null,
    };
}
function policyFor(body) {
    const { model, variant } = modelName(body.model || 'openvibe/auto');
    const policy = normalize(body.provider);
    if (variant === 'free') policy.max_price = { prompt: 0, completion: 0 };
    if (variant === 'floor') policy.sort = 'price';
    if (variant === 'nitro') policy.sort = 'throughput';
    return { model, variant, policy };
}
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
async function select(list, policy, facts) {
    const ranked = [],
        excluded = [];
    for (const [index, candidate] of list.entries()) {
        const f = await facts(candidate),
            id = candidate.provider;
        let reason = null;
        if (policy.only && !policy.only.includes(id)) reason = 'provider.only';
        if (policy.ignore?.includes(id)) reason = 'provider.ignore';
        if (policy.data_collection === 'deny' && f.training !== false)
            reason = 'provider.data_collection';
        if (policy.zdr && f.retention !== 'none') reason = 'provider.zdr';
        for (const [key, fact] of [
            ['prompt', 'priceIn'],
            ['completion', 'priceOut'],
        ])
            if (
                policy.max_price?.[key] !== undefined &&
                (!finite(f[fact]) || f[fact] > policy.max_price[key])
            )
                reason = 'provider.max_price';
        const cost =
            finite(f.priceIn) && finite(f.priceOut)
                ? f.priceIn + f.priceOut
                : null;
        let score = 0;
        // A dynamic alias's own policy when the caller set no sort (model-catalog ALIASES, evidence.js policyOrder):
        // Fast leads with the quickest measured offer, Economy with the cheapest billed one. Unlike an explicit sort it
        // excludes nothing: an offer without the measurement follows, in the router's order.
        if (!policy.sort && policy.rank === 'fastest') score = finite(f.latency) ? f.latency : Infinity;
        if (!policy.sort && policy.rank === 'cheapest') score = cost ?? Infinity;
        if (policy.sort === 'price') score = cost ?? Infinity;
        if (policy.sort === 'latency') {
            if (!finite(f.latency)) reason = 'provider.latency_unavailable';
            score = finite(f.latency) ? f.latency : Infinity;
        }
        if (policy.sort === 'throughput') {
            if (!finite(f.throughput))
                reason = 'provider.throughput_unavailable';
            score = finite(f.throughput) ? -f.throughput : Infinity;
        }
        if (policy.sort === 'quality' || policy.sort === 'value') {
            if (!finite(f.quality)) reason = 'provider.rating_unavailable';
            if (policy.sort === 'value' && cost === null) reason = 'provider.price_unavailable';
            score =
                policy.sort === 'quality'
                    ? -f.quality
                    : cost === null
                      ? Infinity
                      : -(f.quality / Math.max(cost, 0.000001));
        }
        if (reason)
            excluded.push({ provider: id, model: candidate.model, reason });
        else
            ranked.push({
                candidate,
                score,
                index,
                order: policy.order?.includes(id)
                    ? policy.order.indexOf(id)
                    : Infinity,
            });
    }
    ranked.sort(
        (a, b) => a.order - b.order || a.score - b.score || a.index - b.index,
    );
    const allowed = ranked.map((x) => x.candidate);
    return {
        allowed:
            policy.allow_fallbacks === false ? allowed.slice(0, 1) : allowed,
        excluded,
    };
}
/**
 * The dynamic aliases (server/providers/model-catalog.js ALIASES): every one of them routes, never only Auto (12-22: the
 * preview called openvibe/fast a pin and "model_not_found", and a run naming it beside a provider object answered 404).
 * openvibe/private keeps its promise here too: only OpenVibe-run or local capacity, never an external provider.
 */
const DYNAMIC = require('../providers/model-catalog').ALIASES.map((a) => a.id);
const isPrivateAlias = (model) => model === 'openvibe/private';
/**
 * The pool's isLocalProvider: the host's own models (metadata.local) and its local speech-to-text. A gateway passes the
 * prompt on to providers it picks whatever its record's local mark says (server/exchange/privacy.js), so it never is one:
 * openvibe/private through these routes (a provider object, a models list) never reaches it.
 */
const isLocalProvider = (p) => p.kind === 'whisper' || Boolean(p.metadata && p.metadata.local && !isGateway(p));
/**
 * The registry rows one requested model may run on through the compatible routes. The run and its preview share this
 * rule, so a preview never lists an offer the run would refuse (12-21: under Auto the preview listed image models and
 * unverified providers that a chat run never dispatches to).
 */
function eligibleOffers({ rows, providers, model, wantedType = 'chat', firstParty = false, named = false }) {
    const { managedOfferAllowed, artifactOf } = require('../providers/model-catalog');
    const { canonicalOf } = require('./catalog');
    const dynamic = DYNAMIC.includes(model);
    const out = [];
    for (const row of rows) {
        const provider = providers.get(row.provider_key);
        if (!provider || row.status !== 'active' || provider.status !== 'active') continue;
        if (row.type !== wantedType && !(wantedType === 'chat' && row.type === 'vision')) continue;
        // OpenVibe's own services (Blog's covers, Live's pictures) use a provider inside our products: first-party use,
        // not resale, as accessOffered says for the native routes (12-11: Blog's covers through this compatible route
        // were refused every image offer, "No requested model is available"; Codex's terms review of the image hosts
        // found them RESTRICTED: first-party use only). An outside caller still gets only what the network may resell.
        // A gateway's agreement is not every model's (plan 37): its model is resold only with its own access evidence.
        if ((!firstParty && !managedOfferAllowed(provider, row)) || provider.metadata?.hidden || provider.metadata?.synthetic) continue;
        if (isPrivateAlias(model) && !isLocalProvider(provider)) continue;
        // A listed id routes in every form the lists show it (12-07: /v1/models listed gemini/gemma-4-26b-a4b-it, the
        // provider's own key and model, and asking for it answered 404 because only the canonical id matched).
        // `named`: a model by its provider's own name, as the catalog's select takes it on the Chat route (model-catalog.js).
        // The exact id is the catalog's own (artifactOf), as select pins it: a row whose metadata names only a revision has
        // the exact id org/model@revision and no metadata.id (12-23: the preview of such a pin answered model_not_found
        // while Chat ran it, and a models list naming it answered 404).
        if (!dynamic && ![canonicalOf(row, provider), row.metadata?.id, artifactOf(row, provider)?.id, `${row.provider_key}/${row.model_key}`, ...(named ? [row.model_key] : [])].includes(model)) continue;
        if (row.metadata?.hidden || row.metadata?.synthetic || row.metadata?.restricted || row.metadata?.byok) continue;
        // An own node's small chat model the registry has no row for (model-catalog catalogRows) answers when named, never an
        // alias: openvibe/auto and the rest keep leaving it out (#787).
        if (dynamic && row.metadata?.own_free) continue;
        const access = row.provider_access || row.metadata?.provider_access;
        if (access === 'CUSTOMER_BYOK' || (access === 'RESTRICTED' && !firstParty)) continue;
        out.push({ provider: row.provider_key, model: row.model_key, row });
    }
    return out;
}
/**
 * The fallback order of a compatible run: each requested model (a group, in the order the request named them) under its
 * own variant's policy, its allowed offers after the group before it. The pool's dispatch and the preview both use it.
 * `list` is the offers in the router's order; `offers` carry { provider, model, group, variant }.
 */
const offerKey = (c) => c.provider + '\u0000' + c.model;
/** The policy an alias routes by (model-catalog ALIASES: cheapest, fastest, balanced, private, auto), or null. */
const aliasRank = (model) => {
    const alias = require('../providers/model-catalog').ALIASES.find((a) => a.id === model);
    return alias && ['fastest', 'cheapest'].includes(alias.policy) ? alias.policy : null;
};
/**
 * Groups overlap (openvibe/auto holds every offer a named model holds, and one model may be named under two variants):
 * an offer is tried once, at the first place a group allows it, and is excluded only when no group allows it (12-22:
 * models [m, m:free, m:floor, n] listed m nine times, and three failed attempts on it used up the run's fallback
 * chain before n was ever tried). Offers carry `model`, the requested id of their group, for its alias's policy.
 */
async function selectGroups(list, offers, policy, facts) {
    const allowed = [],
        excluded = [];
    const seen = new Set();
    const unique = list.filter((c) => !seen.has(offerKey(c)) && seen.add(offerKey(c)));
    const taken = new Set();
    for (const group of [...new Set(offers.map((o) => o.group))]) {
        const own = offers.filter((o) => o.group === group);
        const variant = own[0]?.variant;
        const { policy: groupPolicy } = policyFor({ model: 'openvibe/auto' + (variant ? ':' + variant : ''), provider: policy });
        const rank = aliasRank(own[0]?.requested);
        if (rank) groupPolicy.rank = rank;
        const groupList = unique.filter((c) => !taken.has(offerKey(c)) && own.some((o) => o.provider === c.provider && o.model === c.model));
        const result = await select(groupList, groupPolicy, facts);
        for (const c of result.allowed) taken.add(offerKey(c));
        allowed.push(...result.allowed);
        excluded.push(...result.excluded);
    }
    const reported = new Set();
    return {
        allowed,
        excluded: excluded.filter((x) => !taken.has(offerKey(x)) && !reported.has(offerKey(x)) && reported.add(offerKey(x))),
    };
}
/**
 * Whether Chat Completions and Messages route this body compatibly (input.compat_routing) rather than by the model
 * catalog's route: a provider object, a models list, a variant, or a provider/model id that is neither an openvibe
 * alias, a preset nor an exact id. The endpoints and the routing preview share it, so a preview never describes a
 * route the run does not take (12-23: { model: "gpt-4o" } with the catalog off previewed model_not_found while the run
 * ignored the name and answered from the router's pick).
 */
function takesCompatRouting(b) {
    const { EXACT_ID } = require('../providers/model-catalog');
    return b.provider !== undefined || b.models !== undefined
        || (typeof b.model === 'string' && /:(free|floor|nitro)$/.test(b.model))
        || (typeof b.model === 'string' && b.model.includes('/') && !b.model.startsWith('@preset/') && !b.model.startsWith('openvibe') && !EXACT_ID.test(b.model));
}
// Validated once at admission, retained in the run input and never forwarded upstream.
function request(body) {
    if (body.models !== undefined && (!Array.isArray(body.models) || !body.models.length || body.models.length > 8))
        bad('models must contain one to eight model ids');
    // A model that is present is the run's to validate (openai.js: a non-string or empty model is its 400), never a
    // silent Auto (12-22: { model: "" } previewed Auto). An absent or null model is Auto, as at the endpoints.
    const names = [...new Set([...(body.model !== undefined && body.model !== null ? [body.model] : []), ...(body.models || [])])];
    if (names.length > 8) bad('At most eight distinct models are supported');
    const entries = (names.length ? names : ['openvibe/auto']).map(modelName);
    const policy = normalize(body.provider);
    return { entries, policy };
}
module.exports = { normalize, policyFor, modelName, select, selectGroups, request, eligibleOffers, takesCompatRouting, DYNAMIC };
