'use strict';
/**
 * Seeding the providers OpenVibe buys capacity from (server/providers/pool-providers.js) into the registry.
 *
 * A provider is off until the owner puts its key in the owner settings (D11: `ai.provider_keys`): its `secret_ref` is
 * `vault:<key>`, and the pool skips a provider whose key does not resolve (`no_credentials`), so a provider without a
 * key is never offered, never called and never costs anything. The key slot itself appears in the owner's settings
 * because the store's schema is built from the registry's providers (server/settings.js).
 *
 * The models carry the price the provider's own page gave, with that page and the day it was read. A price nobody
 * publishes is null, never a guess. A row the owner has since edited keeps its price: the catalogue only fills a
 * price that is missing or that the catalogue itself wrote (its own source).
 *
 * The provider's own model list is the authority for the exact id (the catalogue sync, server/providers/catalog.js):
 * when the owner syncs a provider, `applyCatalogPrices` gives the provider's own id the price the catalogue recorded
 * for that model (matched by name) and retires the row the catalogue seeded under a name the provider does not use.
 */

const pool = require('./pool-providers');
const { providerSecret } = require('../util');
const { provenance } = require('./rate-cards');

/** Stable JSON for comparing a stored row with what the seed would write (key order is not meaningful). */
function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value === undefined ? null : value);
}

/** Would upsertProvider write the same provider row? */
function sameProvider(prev, input) {
    if (!prev) return false;
    const timeout = Number.isFinite(Number(input.timeout_ms)) ? Math.max(1000, Math.min(600000, Number(input.timeout_ms))) : prev.timeout_ms;
    const priority = Number.isFinite(Number(input.priority)) ? Number(input.priority) : prev.priority;
    return prev.display_name === (input.display_name || prev.display_name || input.key)
        && prev.kind === (input.kind || prev.kind)
        && prev.status === (input.status || prev.status || 'active')
        && prev.base_url === (input.base_url !== undefined ? (input.base_url || null) : prev.base_url)
        && prev.auth_mode === (input.auth_mode || prev.auth_mode || 'none')
        && prev.secret_ref === (input.secret_ref !== undefined ? (input.secret_ref || null) : prev.secret_ref)
        && prev.default_model === (input.default_model !== undefined ? (input.default_model || null) : prev.default_model)
        && canonical(prev.capabilities) === canonical(input.capabilities || prev.capabilities || [])
        && prev.timeout_ms === timeout
        && prev.priority === priority
        && prev.billing_profile === (input.billing_profile || prev.billing_profile || (input.metadata && input.metadata.billing_profile) || 'metered')
        && prev.pool_key === (input.pool_key !== undefined ? (input.pool_key || null) : (prev.pool_key == null ? null : prev.pool_key))
        && prev.provider_access === (input.provider_access || prev.provider_access || 'UNVERIFIED')
        && canonical(prev.metadata) === canonical(input.metadata || prev.metadata || {});
}

/** Would upsertModel write the same model row? */
function sameModel(prev, input) {
    if (!prev) return false;
    const type = input.type || prev.type || 'chat';
    const status = input.status || prev.status || 'active';
    const cost = input.cost || prev.cost || {};
    const terms = provenance(cost);
    const sup = input.supports || prev.supports || {};
    const expected = {
        display_name: input.display_name || prev.display_name || input.model_key,
        type, status,
        context_window: input.context_window ?? prev.context_window ?? null,
        max_output: input.max_output ?? prev.max_output ?? null,
        cost: {
            in_per_mtok: cost.in_per_mtok ?? null,
            out_per_mtok: cost.out_per_mtok ?? null,
            cached_per_mtok: cost.cached_per_mtok ?? null,
            ...(cost.cache_write_per_mtok == null ? {} : { cache_write_per_mtok: cost.cache_write_per_mtok }),
            free_allowance: terms.free_allowance ?? 0,
            reset_period: terms.reset_period || 'month',
            effective_from: terms.effective_from || null,
            source: terms.source || null,
            verified_at: terms.verified_at || null,
        },
        supports: {
            json: sup.json === false ? false : true,
            tools: Boolean(sup.tools),
            streaming: Boolean(sup.streaming),
            vision: Boolean(sup.vision),
        },
        metadata: input.metadata || prev.metadata || {},
    };
    return prev.display_name === expected.display_name
        && prev.type === expected.type
        && prev.status === expected.status
        && (prev.context_window ?? null) === expected.context_window
        && (prev.max_output ?? null) === expected.max_output
        && canonical(prev.cost || {}) === canonical(expected.cost)
        && canonical(prev.supports || {}) === canonical(expected.supports)
        && canonical(prev.metadata || {}) === canonical(expected.metadata);
}

/** The catalogue's facts that carry the day they were read; seedPoolProviders keeps the newest reading. */
const DATED_FACTS = Object.freeze(['free_tier', 'privacy', 'data_policy', 'account_training']);

/** A data policy that says nothing: no fact a reader or the router could act on (the catalogue's old placeholder). */
const statesNothing = (p) => !p || typeof p !== 'object' || (['trains', 'training', 'retention', 'retention_days', 'region', 'anonymized', 'trust']
    .every((k) => p[k] == null) && !(Array.isArray(p.scoped) && p.scoped.length));
const newer = (next, kept) => String((next && next.checked) || '') > String((kept && kept.checked) || '');

/** The registry row of one catalogued provider. */
function recordOf(p) {
    return {
        key: p.key, display_name: p.display_name, kind: p.kind, status: 'disabled',
        base_url: p.base_url, auth_mode: p.auth_mode, secret_ref: p.auth_mode === 'none' ? null : `vault:${p.key}`,
        default_model: p.default_model || null, capabilities: p.capabilities, timeout_ms: p.timeout_ms,
        priority: p.priority, billing_profile: 'metered', provider_access: p.provider_access,
        metadata: {
            catalog: 'pool-providers',
            api_family: p.api_family, models_endpoint: p.models_endpoint,
            model_sync_interval_minutes: p.models_endpoint ? 1440 : 0,
            check_endpoint: p.check_endpoint || null,
            key_check: p.key_check || null,
            models_public: p.models_public === true, models_dev_id: p.models_dev_id || null,
            auth_header: p.auth_header || null, docs_url: p.docs_url || null,
            search_adapters: p.search_adapters || [],
            data_policy: p.data_policy,
            // A provider's published request limits, kept by the router (server/providers/rate-gate.js).
            rate_limits: p.rate_limits || null,
            // What the provider gives away without a paid plan, with the page and day it was read.
            free_tier: p.free_tier || null,
            // The privacy label of the provider: `private` only where its own terms say it keeps nothing and trains on
            // nothing, `anonymized` for everyone else. The wording and the page it was read from travel with it.
            privacy: p.privacy,
            // The tiers the provider itself sells and at what price (BA1): a Flex tier, a batch API.
            ...(p.tier_rates ? { tier_rates: p.tier_rates } : {}),
            // The traits beyond price (latency class, concurrency, free allowance, payment, sources).
            ...(p.traits ? { traits: p.traits } : {}),
            ...(p.uncensored ? { uncensored: true } : {}),
            ...(p.role ? { role: p.role } : {}),
            // Our account's side of the company's training switch, with what was seen and the day (account-training.js).
            ...(p.account_training ? { account_training: p.account_training } : {}),
        },
    };
}

/** The registry row of one catalogued model: the price, where it came from and what the model can do. */
function modelOf(p, m) {
    const metadata = {
        catalog: 'pool-providers',
        family: m.family || null,
        // The price came from the provider's own page, not from an aggregator's.
        id_source: 'provider-page',
        checked: m.checked || null,
        // What the provider states the weights are served in. Null unless it says so.
        quantization: m.quantization == null ? null : m.quantization,
        // The rate at which this model refuses. Null until a provider publishes its own or a measurement job owns it.
        refusal_rate: m.refusal_rate == null ? null : m.refusal_rate,
        ...(m.note ? { note: m.note } : {}),
        ...(m.uncensored ? { uncensored: true } : {}),
        // A per-offer fact: the OpenRouter provider routing it pins, the service tier it runs on, and any
        // latency classes narrower than the provider's.
        ...(m.routing ? { routing: m.routing } : {}),
        ...(m.service_tier ? { service_tier: m.service_tier } : {}),
        ...(Array.isArray(m.latency_classes) ? { latency_classes: m.latency_classes } : {}),
        data_policy: p.data_policy,
        privacy: p.privacy,
    };
    return {
        provider_key: p.key, model_key: m.model_key, display_name: m.display_name || m.model_key,
        type: 'chat', status: 'active', context_window: m.context_window || null, max_output: m.max_output || null,
        cost: {
            in_per_mtok: m.cost.in_per_mtok, out_per_mtok: m.cost.out_per_mtok,
            cached_per_mtok: m.cost.cached_per_mtok == null ? null : m.cost.cached_per_mtok,
            effective_from: m.checked || null, source: m.source || null, verified_at: m.checked || null,
        },
        supports: { json: true, tools: m.supports.tools !== false, streaming: true, vision: m.supports.vision === true },
        metadata,
    };
}

/** Did the catalogue write this price? Then the catalogue may refresh it; a person's own price it may not. */
function cataloguePrice(row) {
    const source = row && row.cost && row.cost.source;
    if (!source) return false;
    return pool.PROVIDERS.some((p) => p.models.some((m) => m.source === source));
}

/** True when the row the caller planned from is still the current one; a concurrent owner edit is never overwritten. */
async function untouched(read, prev) {
    if (typeof read !== 'function') return true;
    const now = await read();
    return canonical(now == null ? null : now) === canonical(prev == null ? null : prev);
}

/** Write a provider only if it is still the row the decision was read from (one locked transaction with the real registry). */
async function writeProviderIfMatch(registry, input, expected, opts) {
    if (typeof registry.upsertProviderIfMatch === 'function') return (await registry.upsertProviderIfMatch(input, expected, opts)) !== null;
    if (!(await untouched(() => registry.getProvider(input.key), expected))) return false;
    await registry.upsertProvider(input, opts);
    return true;
}

/** Write a model only if it is still the row the decision was read from (one locked transaction with the real registry). */
async function writeModelIfMatch(registry, input, expected, opts) {
    if (typeof registry.upsertModelIfMatch === 'function') return (await registry.upsertModelIfMatch(input, expected, opts)) !== null;
    if (!(await untouched(() => registry.getModel(input.provider_key, input.model_key), expected))) return false;
    await registry.upsertModel(input, opts);
    return true;
}

/**
 * Seed the catalogued providers and their models. A provider the owner has edited (its origin is not 'catalog')
 * keeps everything the owner set: only its key slot and its catalogue metadata are refreshed. A model the owner has
 * edited keeps its price and its status; a price the catalogue wrote is refreshed when the catalogue changes.
 *
 * → { providers: [key], models: [key], skipped: [key] }
 */
async function seedPoolProviders({ registry, actor = 'system', env = process.env }) {
    const out = { providers: [], models: [], skipped: [] };
    const bulkProviders = typeof registry.listProviders === 'function' ? new Map((await registry.listProviders()).map((r) => [r.key, r])) : null;
    const bulkModels = typeof registry.listModels === 'function' ? new Map((await registry.listModels()).map((r) => [`${r.provider_key}/${r.model_key}`, r])) : null;
    for (const p of pool.PROVIDERS) {
        const prev = bulkProviders ? (bulkProviders.get(p.key) || null) : await registry.getProvider(p.key);
        if (!prev) {
            if (await writeProviderIfMatch(registry, recordOf(p), null, { actor, origin: 'catalog' })) out.providers.push(p.key);
        } else if (prev.origin === 'catalog') {
            const defaults = recordOf(p);
            const configured = prev.auth_mode === 'none' || Boolean(providerSecret(prev, env));
            if (configured && prev.base_url !== p.base_url) {
                defaults.metadata.models_endpoint = prev.base_url ? `${prev.base_url.replace(/\/+$/, '')}/models` : null;
                defaults.metadata.check_endpoint = null;
            }
            const metadata = { ...defaults.metadata, ...prev.metadata, search_adapters: [...new Set([...(prev.metadata.search_adapters || []), ...(defaults.metadata.search_adapters || [])])] };
            if (p.key === 'gemini' && prev.base_url === p.base_url && prev.metadata.models_endpoint === `${p.base_url}/models`)
                metadata.models_endpoint = defaults.metadata.models_endpoint;
            // The free tier, the privacy label and the data policy are dated readings of the provider's own pages: a
            // reading at least as new replaces the one the row kept (an older placeholder such as "not verified" too).
            for (const fact of DATED_FACTS) {
                const next = defaults.metadata[fact];
                if (!next) continue;
                const kept = prev.metadata[fact];
                if (!kept || String(next.checked || '') >= String(kept.checked || '')) metadata[fact] = next;
            }
            if (!configured && prev.base_url !== p.base_url) {
                metadata.models_endpoint = defaults.metadata.models_endpoint;
                metadata.api_family = defaults.metadata.api_family;
            }
            // A key is bound to its origin. A documentation refresh must never move a working
            // provider or change its wire format; endpoint changes are explicit owner edits.
            const input = {
                ...defaults,
                ...(configured ? { base_url: prev.base_url, kind: prev.kind, auth_mode: prev.auth_mode } : {}),
                status: prev.status === 'active' && !configured ? 'disabled' : prev.status,
                secret_ref: prev.secret_ref,
                provider_access: prev.provider_access || p.provider_access,
                metadata,
            };
            if (!sameProvider(prev, input)) await writeProviderIfMatch(registry, input, prev, { actor, origin: 'catalog' });
        } else {
            out.skipped.push(p.key);
            const protocol = recordOf(p).metadata;
            if (prev.base_url !== p.base_url) {
                protocol.models_endpoint = prev.base_url ? `${prev.base_url.replace(/\/+$/, '')}/models` : null;
                protocol.check_endpoint = null;
            }
            const additions = Object.fromEntries(Object.entries(protocol).filter(([k]) => ['api_family', 'models_endpoint', 'model_sync_interval_minutes', 'check_endpoint', 'models_public', 'models_dev_id', 'auth_header', 'docs_url', 'search_adapters'].includes(k) && prev.metadata[k] === undefined));
            if (p.key === 'gemini' && prev.base_url === p.base_url && prev.metadata.models_endpoint === `${p.base_url}/models`)
                additions.models_endpoint = protocol.models_endpoint;
            const engines = [...new Set([...(prev.metadata.search_adapters || []), ...(protocol.search_adapters || [])])];
            if (engines.length !== (prev.metadata.search_adapters || []).length) additions.search_adapters = engines;
            // 12-23: a key put in through Setup makes the row the owner's, so the catalogue's newer reading of the provider's
            // pages never reached it and the public list of AI companies said "we don't know" of a page that answers. The
            // reading replaces the one the row kept only when that one states no fact and is older; its privacy wording
            // goes with it when the label stays the same. An owner's own reading, with any fact in it, stays.
            if (protocol.data_policy && statesNothing(prev.metadata.data_policy) && newer(protocol.data_policy, prev.metadata.data_policy)) {
                additions.data_policy = protocol.data_policy;
                const kept = prev.metadata.privacy;
                if (protocol.privacy && (!kept || (kept.label === protocol.privacy.label && newer(protocol.privacy, kept)))) additions.privacy = protocol.privacy;
            }
            // Which side of the training switch our account is on is a dated reading too: a newer one reaches a Setup-owned
            // row (made before this field existed), and a reading the owner recorded later stays.
            if (protocol.account_training && newer(protocol.account_training, prev.metadata.account_training)) additions.account_training = protocol.account_training;
            if (Object.keys(additions).length) await writeProviderIfMatch(registry, { key: p.key, metadata: { ...prev.metadata, ...additions } }, prev, { actor, origin: prev.origin });
        }
        for (const m of p.models) {
            const row = bulkModels ? (bulkModels.get(`${p.key}/${m.model_key}`) || null) : await registry.getModel(p.key, m.model_key);
            if (!row) {
                if (await writeModelIfMatch(registry, modelOf(p, m), null, { actor })) out.models.push(`${p.key}/${m.model_key}`);
                continue;
            }
            if (row.status !== 'active') {
                // The owner turned the model off: it stays off, and its price and status are the owner's. The
                // catalogue still records the offer's own routing and service tier (the OpenRouter Particle pin),
                // because those are facts about the offer, not a price or a switch.
                const next = modelOf(p, m);
                const facts = {};
                if (m.routing && JSON.stringify((row.metadata && row.metadata.routing) || null) !== JSON.stringify(m.routing)) facts.routing = m.routing;
                if (m.service_tier && !(row.metadata && row.metadata.service_tier)) facts.service_tier = m.service_tier;
                if (Object.keys(facts).length) await writeModelIfMatch(registry, { ...row, metadata: { ...(row.metadata || {}), ...facts } }, row, { actor });
                continue;
            }
            if (row.metadata && row.metadata.price_book) continue;    // the price book owns this price: it refreshes it
            if (row.cost.in_per_mtok != null && !cataloguePrice(row)) continue;   // a person's own price: it stays
            const next = modelOf(p, m);
            const input = {
                ...next,
                display_name: row.metadata?.owner_display_name ? row.display_name : next.display_name,
                status: row.status,
                context_window: row.context_window ?? next.context_window,
                max_output: row.max_output ?? next.max_output,
                metadata: { ...row.metadata, ...next.metadata,
                    ...(row.metadata?.owner_content_tier ? { uncensored: row.metadata.uncensored, min_age: row.metadata.min_age } : {}) },
            };
            if (!sameModel(row, input)) await writeModelIfMatch(registry, input, row, { actor });
        }
    }
    return out;
}

/**
 * After the owner syncs a provider's own model list: give the provider's own ids the prices the catalogue recorded
 * (matched by the model's name, its namespace aside) and retire the row the catalogue seeded under a name the
 * provider does not use, so only one row per model ever serves.
 *
 * → { priced: [model_key], retired: [model_key] }
 */
async function applyCatalogPrices({ registry, provider, actor = 'system' }) {
    const out = { priced: [], retired: [] };
    const p = pool.byKey.get(provider.key);
    if (!p) return out;
    const rows = await registry.listModels({ provider: provider.key });
    for (const row of rows) {
        const price = pool.priceOf(provider.key, row.model_key);
        if (!price) continue;
        if (row.metadata && row.metadata.price_book) continue;         // the price book owns this price
        const own = row.cost.in_per_mtok != null && !cataloguePrice(row);
        if (own) continue;                                  // a person's own price: the catalogue does not touch it
        if (row.cost.in_per_mtok === price.cost.in_per_mtok && row.cost.source === price.source) continue;
        await registry.upsertModel({
            provider_key: row.provider_key, model_key: row.model_key, display_name: row.display_name,
            type: row.type, status: row.status,
            context_window: row.context_window, max_output: row.max_output,
            cost: {
                in_per_mtok: price.cost.in_per_mtok, out_per_mtok: price.cost.out_per_mtok,
                cached_per_mtok: price.cost.cached_per_mtok == null ? null : price.cost.cached_per_mtok,
                effective_from: price.checked || null, source: price.source || null, verified_at: price.checked || null,
            },
            supports: row.supports,
            metadata: { ...row.metadata, family: price.family || row.metadata.family || null, id_source: 'provider-list' },
        }, { actor });
        out.priced.push(row.model_key);
    }
    // A catalogue row whose model the provider lists under another id: the provider's own id wins, so the catalogue
    // row is retired (it stays readable, it does not serve).
    for (const m of p.models) {
        const other = rows.find((r) => r.model_key !== m.model_key && pool.leaf(r.model_key) === pool.leaf(m.model_key));
        if (!other) continue;
        const row = await registry.getModel(provider.key, m.model_key);
        if (!row || row.status !== 'active') continue;
        await registry.upsertModel({
            provider_key: provider.key, model_key: m.model_key, status: 'disabled',
            metadata: { ...row.metadata, listed: false, missing_since: new Date().toISOString(), merged_into: other.model_key },
        }, { actor });
        out.retired.push(m.model_key);
    }
    return out;
}

module.exports = { seedPoolProviders, applyCatalogPrices, recordOf, modelOf, cataloguePrice, sameModel, untouched, writeModelIfMatch };
