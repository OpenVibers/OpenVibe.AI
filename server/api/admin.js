'use strict';
/**
 * Registry and admin API. Provider responses never include secret values — only the secret
 * reference name and whether it resolves.
 *
 *   GET   /api/v1/status                                   summary (ai.usage.read)
 *   GET   /api/v1/providers | /providers/:key              (ai.provider.manage | ai.usage.read)
 *   POST  /api/v1/providers                                create/replace (ai.provider.manage)
 *   PATCH /api/v1/providers/:key                           update (ai.provider.manage)
 *   POST  /api/v1/providers/:key/{disable,enable,reset}    status / circuit reset (ai.provider.manage)
 *   GET   /api/v1/models            POST /api/v1/models    PATCH /api/v1/models/:provider/:model
 *   GET   /api/v1/routes[/:key]     POST /api/v1/routes/:key/versions     POST /routes/:key/versions/:v/status
 *   GET   /api/v1/templates[/:key]  POST /api/v1/templates/:key/versions  POST /templates/:key/versions/:v/status
 *   GET   /api/v1/workflows[/:key]  POST /api/v1/workflows/:key/versions  POST /workflows/:key/versions/:v/status
 *         (routes/templates/workflows: read with ai.workflow.manage, ai.run.create or ai.usage.read; write with ai.workflow.manage)
 *   GET   /api/v1/quotas            POST /api/v1/quotas (ai.provider.manage)
 *   GET   /api/v1/usage, /api/v1/requests, /api/v1/audit, /api/v1/cache (ai.usage.read)
 *   GET   /api/v1/usage/series          aggregate demand, only with AI_USAGE_SERIES=on (ai.usage.read)
 *   DELETE /api/v1/cache[?workflow=]                        purge (ai.provider.manage)
 *
 * Provider status, circuit reset, cache purge and the status summary are server/ops.js, shared with
 * the operator console (server/console) so both make the same change and write the same audit row.
 */
const express = require('express');
const { CAPS } = require('../auth');
const { AiError, sendError } = require('../util');
const { createOps } = require('../ops');
const { originOf } = require('../settings');

function adminRouter({ config = {}, db, registry, pool, quotas, cache, runs, auth, settings = null, priceBook = require('../price-book').createPriceBook({ billingUrl: config.credits && config.credits.billingUrl }), ops = createOps({ db, registry, pool, quotas, cache, runs }), log = console }) {
    const r = express.Router();
    // The routes listing's cache (below). Any write here (providers, models, routes, quotas) clears it.
    const listing = new Map();
    r.use((req, _res, next) => { if (req.method !== 'GET' && req.method !== 'HEAD') listing.clear(); next(); });
    const provRead = auth.requireCap(CAPS.providerManage, CAPS.usageRead);
    const provWrite = auth.requireCap(CAPS.providerManage);
    const defRead = auth.requireCap(CAPS.workflowManage, CAPS.runCreate, CAPS.usageRead);
    const defWrite = auth.requireCap(CAPS.workflowManage);
    const usageRead = auth.requireCap(CAPS.usageRead);
    const wrap = (fn) => async (req, res) => { try { const out = await fn(req, res); if (out !== undefined) res.json(out); } catch (err) { sendError(res, err, req.ov, log); } };
    const actor = (req) => {
        const delegated = String(req.get('x-ov-subject') || '');
        const isExchange = String(req.principal && req.principal.sub || '').replace(/^svc:/, '') === 'exchange';
        return { actor: isExchange && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(delegated) ? delegated : req.principal.sub, trace: req.ov.traceId };
    };
    // Operators see the billing profile and shared pool name (migrations/0008) alongside the secret reference:
    // names only, never a value.
    const view = async (p) => { const v = await ops.providerView(p); return v && { ...v, billing_profile: p.billing_profile, pool_key: p.pool_key }; };
    const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

    const agentDefaults = require('../effort/defaults').createDefaults({ db, registry });
    r.get('/api/v1/agent-role-defaults', auth.requireCap(CAPS.configManage), wrap(async () => ({ roles: await agentDefaults.get() })));
    r.put('/api/v1/agent-role-defaults/:role', auth.requireCap(CAPS.configManage), wrap(async (req) => ({ role: req.params.role, default: await agentDefaults.put(req.params.role, body(req), actor(req)) })));

    r.get('/api/v1/status', usageRead, wrap(async () => await ops.status()));

    // Providers
    r.get('/api/v1/providers', provRead, wrap(async () => ({ providers: (await Promise.all((await registry.listProviders()).map(view))) })));
    r.get('/api/v1/providers/:key', provRead, wrap(async (req) => {
        const p = await registry.getProvider(req.params.key);
        if (!p) throw new AiError(404, 'ai.not_found', 'no such provider');
        return { provider: await view(p), models: await registry.listModels({ provider: p.key }), stats: pool.stats[p.key] || null };
    }));
    r.post('/api/v1/providers', provWrite, wrap(async (req, res) => {
        const b = body(req);
        if ('api_key' in b || 'secret' in b) throw new AiError(422, 'ai.invalid', 'send secret_ref (env:NAME), never a secret value');
        const provider = await registry.upsertProvider(b, { ...actor(req), origin: 'admin' });
        // D11: the provider's origin is the bind of its ai.provider_keys secret; AI writes it itself.
        if (settings && provider.base_url) {
            await settings.providerKeys.setOrigin(provider.key, provider.base_url, { actor: { type: 'service', id: 'ai' }, reason: 'provider created' })
                .catch((err) => log.warn(`[config] ${provider.key} origin: ${err.message}`));
        }
        res.status(201);
        return { provider: await view(provider) };
    }));
    r.patch('/api/v1/providers/:key', provWrite, wrap(async (req) => {
        const b = body(req);
        if ('api_key' in b || 'secret' in b) throw new AiError(422, 'ai.invalid', 'send secret_ref (env:NAME), never a secret value');
        const prev = await registry.getProvider(req.params.key);
        if (!prev) throw new AiError(404, 'ai.not_found', 'no such provider');
        const moved = b.base_url !== undefined && originOf(b.base_url) !== originOf(prev.base_url);
        // Move the bind before the record: a key sealed to the old origin stops opening at once, so it can never be
        // sent to the new host while the provider row still points at the old one (or if this request then fails).
        if (moved && settings) {
            if (!String(b.base_url || '').trim()) throw new AiError(422, 'ai.invalid', 'a provider needs a base URL');
            await settings.providerKeys.setOrigin(prev.key, b.base_url, { actor: { type: 'service', id: 'ai' }, reason: 'provider base_url changed' });
        }
        const access = ['OWN_DEPLOYMENT', 'AUTHORIZED_WHOLESALE', 'CUSTOMER_BYOK', 'RESTRICTED', 'UNVERIFIED'];
        // Network's admin page sent the access only inside metadata (2026-12-06: Save closed the form and changed nothing):
        // taken from there when the top level does not say it
        if (b.provider_access === undefined && b.metadata && b.metadata.provider_access !== undefined) b.provider_access = b.metadata.provider_access;
        if (b.provider_access !== undefined && !access.includes(b.provider_access)) throw new AiError(422, 'ai.invalid', 'provider_access is not a supported access mode');
        if (b.status !== undefined && !['active', 'disabled'].includes(b.status)) throw new AiError(422, 'ai.invalid', 'status must be active or disabled');
        const meta = { ...(prev.metadata || {}), ...(b.metadata || {}) };
        if (b.uncensored !== undefined) {
            if (typeof b.uncensored !== 'boolean') throw new AiError(422, 'ai.invalid', 'uncensored must be a boolean');
            meta.uncensored = b.uncensored;
        }
        if (b.preference_order !== undefined && b.priority === undefined) b.priority = b.preference_order;
        if (b.markup_percent !== undefined) {
            const markup = Number(b.markup_percent);
            if (!Number.isFinite(markup) || markup < 0 || markup > 500) throw new AiError(422, 'ai.invalid', 'markup_percent must be between 0 and 500');
            meta.markup_percent = markup;
        }
        // Billing's price book is the authority on margins (12-08, locked prices): a provider's markup may be lower than
        // the book's AI margin, never higher, so no price rises without the owner's row in the book first.
        const before = Number(prev.metadata && prev.metadata.markup_percent) || 0;
        const after = Number(meta.markup_percent) || 0;
        if (after > before && priceBook) {
            const top = await priceBook.ceiling('ai.credits');
            if (top != null && after > top) throw new AiError(422, 'ai.price_book', `markup_percent ${after} is above OpenVibe's published AI margin of ${top} %: a higher price needs the owner's new row in Billing's price book first (people who joined before it keep the lower one)`);
        }
        const provider = await registry.upsertProvider({ ...b, metadata: meta, key: req.params.key }, { ...actor(req), origin: 'admin' });
        const answer = { provider: await view(provider) };
        if (moved && String(provider.secret_ref || '').startsWith('vault:')) {
            answer.key_reentry_required = true;
            answer.notice = 'the key must be entered again for the new origin';
        }
        return answer;
    }));
    for (const [action, status] of [['disable', 'disabled'], ['enable', 'active']]) {
        r.post(`/api/v1/providers/:key/${action}`, provWrite, wrap(async (req) => ({ provider: await view(await ops.setProviderStatus(req.params.key, status, actor(req))) })));
    }
    r.post('/api/v1/providers/:key/reset', provWrite, wrap(async (req) => ({ health: await ops.resetCircuit(req.params.key, actor(req)) })));

    // Models
    r.get('/api/v1/models', provRead, wrap(async (req) => ({ models: await registry.listModels({ provider: req.query.provider }) })));
    r.post('/api/v1/models', provWrite, wrap(async (req, res) => { res.status(201); return { model: await registry.upsertModel(body(req), actor(req)) }; }));
    r.patch('/api/v1/models/:provider/:model', provWrite, wrap(async (req) => {
        if (!await registry.getModel(req.params.provider, req.params.model)) throw new AiError(404, 'ai.not_found', 'no such model');
        const b = body(req);
        const prev = await registry.getModel(req.params.provider, req.params.model);
        const metadata = { ...(prev.metadata || {}), ...(b.metadata || {}) };
        if (b.display_name !== undefined) {
            if (typeof b.display_name !== 'string' || !b.display_name.trim() || b.display_name.length > 200) throw new AiError(422, 'ai.invalid', 'display_name must contain 1-200 characters');
            metadata.owner_display_name = true;
        }
        if (b.status === 'active' && prev.metadata?.missing_since) throw new AiError(409, 'ai.model_gone', 'sync the provider before enabling a model that is no longer listed');
        if (b.content_tier !== undefined) {
            if (!['standard', 'uncensored'].includes(b.content_tier)) throw new AiError(422, 'ai.invalid', 'content_tier must be standard or uncensored');
            const provider = await registry.getProvider(req.params.provider);
            if (b.content_tier === 'standard' && require('../providers/pool-providers').isUncensored(provider, { model_key: req.params.model })) throw new AiError(422, 'ai.invalid', 'an uncensored provider or model keeps its 18+ tier');
            metadata.uncensored = b.content_tier === 'uncensored';
            metadata.owner_content_tier = true;
            if (metadata.uncensored) metadata.min_age = 18;
            else delete metadata.min_age;
        }
        if (b.owner_override !== undefined) {
            const override = b.owner_override;
            if (override === null) {
                delete metadata.owner_override;
            } else {
            if (!override || typeof override !== 'object' || !String(override.reason || '').trim()) throw new AiError(422, 'ai.invalid', 'owner_override requires a reason');
            const supplied = override.cost;
            const fields = ['in_per_mtok', 'out_per_mtok', 'cached_per_mtok'];
            if (!supplied || typeof supplied !== 'object' || !fields.some((k) => supplied[k] != null) ||
                fields.some((k) => supplied[k] != null && (!Number.isFinite(Number(supplied[k])) || Number(supplied[k]) < 0)))
                throw new AiError(422, 'ai.invalid', 'owner_override cost fields must be non-negative numbers or null');
            const price = Object.fromEntries(fields.filter((k) => supplied[k] != null).map((k) => [k, Number(supplied[k])]));
            metadata.owner_override = { cost: price, reason: String(override.reason).trim().slice(0, 500), updated_at: new Date().toISOString() };
            }
        }
        return { model: await registry.upsertModel({ ...b, metadata, provider_key: req.params.provider, model_key: req.params.model }, actor(req)) };
    }));

    // Versioned definitions
    const kinds = {
        routes: { list: registry.listRoutes, get: registry.getRoute, create: registry.createRouteVersion, one: 'route' },
        templates: { list: registry.listTemplates, get: registry.getTemplate, create: registry.createTemplateVersion, one: 'template' },
        workflows: { list: registry.listWorkflows, get: registry.getWorkflow, create: registry.createWorkflowVersion, one: 'workflow' },
    };

    /**
     * The offers one route's routing lists for an operation: the eligible provider/model candidates in the
     * order placement would try them. GET /api/v1/routes publishes these (and the operation can be asked for
     * with ?operation=generate); a generate run may pin one, and server/runs.js checks it against this same list.
     */
    function operationFor(route, requested) {
        const own = route && route.capability ? route.capability : null;
        if (!requested) return own || 'chat';
        if (!own || own === requested) return requested;
        // A chat route serves generate too; every other route keeps its own operation's offers.
        return own === 'chat' && requested === 'generate' ? requested : own;
    }
    async function routeOffers(route, operation, req) {
        if (!route || route.status !== 'active') return [];
        try {
            let target = route;
            if (route.alias_of) {
                target = await registry.resolveRoute(route.key);
                if (!target || target.disabled) return [];
            }
            return await pool.offers(target, operationFor(target, operation), { requesterType: req.principal.subject.type, requesterId: req.principal.subject.id });
        } catch (err) {
            log.warn(`[ai] offers for route ${route.key}: ${err.message}`);
            return [];
        }
    }
    // The listing, answered from a short cache (12-05: p95 8.75 s; Design's /create, Network's AI setup and Vision's
    // /compare each waited on it). Kept per caller (offers depend on who asks) and per query; fresh for 30 s, then
    // the last answer is served at once while one refresh runs, for up to 10 minutes. A registry write clears it.
    const LISTING_FRESH_MS = 30_000;
    const LISTING_STALE_MS = 10 * 60_000;
    r.get('/api/v1/routes', defRead, wrap(async (req) => {
        const key = JSON.stringify([req.principal.subject.type, req.principal.subject.id, req.query.operation || null, req.query.history === '1', req.query.namespace || null]);
        const hit = listing.get(key);
        const age = hit ? Date.now() - hit.at : Infinity;
        if (hit && age < LISTING_FRESH_MS) return hit.value;
        const refresh = () => {
            if (hit && hit.pending) return hit.pending;
            const entry = hit || {};
            entry.pending = buildListing(req).then((value) => {
                listing.set(key, { value, at: Date.now() });
                if (listing.size > 200) listing.delete(listing.keys().next().value);
                return value;
            }).finally(() => { entry.pending = null; });
            if (!hit) listing.set(key, entry);
            return entry.pending;
        };
        if (hit && hit.value && age < LISTING_STALE_MS) { refresh().catch((err) => log.warn(`[ai] routes listing refresh: ${err.message}`)); return hit.value; }
        return await refresh();
    }));
    async function buildListing(req) {
        const operation = req.query.operation ? String(req.query.operation) : null;
        const routes = await registry.listRoutes({ history: req.query.history === '1', namespace: req.query.namespace });
        // Six routes at a time (11-28: one after another, 45 routes took ~25 s, each placement ~0.5 s, and Vision's
        // /compare waited on it after every cache expiry). Bounded so a listing never takes the whole database pool.
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(6, routes.length) }, async () => {
            while (next < routes.length) {
                const route = routes[next++];
                route.offers = await routeOffers(route, operation, req);
            }
        }));
        // With ?operation=…, also the operation's own menu. For the default operations that is the
        // default route's list (ai.generate uses default.chat), so every offer there is pinnable for
        // that operation; an operation with no default route gets the routes' union.
        if (!operation) return { routes };
        const baseKey = operation === 'chat' || operation === 'generate' ? 'default.chat'
            : operation === 'embed' ? 'default.embedding'
                : operation === 'image' ? 'default.image' : null;
        const base = baseKey ? routes.find((x) => x.key === baseKey) : null;
        const offers = [];
        const seen = new Set();
        for (const route of (base ? [base] : routes)) for (const o of route.offers) {
            const id = `${o.provider}|${o.model || ''}`;
            if (seen.has(id)) continue;
            seen.add(id);
            offers.push(o);
        }
        return { routes, offers };
    }
    r.get('/api/v1/routes/:key', defRead, wrap(async (req) => {
        const latest = await registry.getRoute(req.params.key, req.query.version ? Number(req.query.version) : undefined);
        if (!latest) throw new AiError(404, 'ai.not_found', `no route ${req.params.key}`);
        const versions = (await registry.listRoutes({ history: true })).filter(x => x.key === req.params.key).map(x => ({ version: x.version, status: x.status, created_by: x.created_by, created_at: x.created_at }));
        const operation = req.query.operation ? String(req.query.operation) : null;
        // BENCH-11: the evidence this route used, the leader it compared against and why the offer order
        // changed (or stayed). Null while there is no placement to learn from (an inactive route).
        let bench = null;
        if (latest.status === 'active' && pool.benchView) {
            try {
                const target = latest.alias_of ? await registry.resolveRoute(latest.key) : latest;
                if (target && target.status === 'active') {
                    bench = await pool.benchView(target, operationFor(target, operation), { requesterType: req.principal.subject.type, requesterId: req.principal.subject.id });
                }
            } catch (err) {
                log.warn(`[ai] bench evidence for route ${latest.key}: ${err.message}`);
            }
        }
        return { route: { ...latest, offers: await routeOffers(latest, operation, req), bench }, versions };
    }));

    for (const [plural, k] of Object.entries(kinds)) {
        if (plural !== 'routes') {
            r.get(`/api/v1/${plural}`, defRead, wrap(async (req) => ({ [plural]: await k.list({ history: req.query.history === '1', namespace: req.query.namespace }) })));
            r.get(`/api/v1/${plural}/:key`, defRead, wrap(async (req) => {
                const latest = await k.get(req.params.key, req.query.version ? Number(req.query.version) : undefined);
                if (!latest) throw new AiError(404, 'ai.not_found', `no ${k.one} ${req.params.key}`);
                const versions = (await k.list({ history: true })).filter(x => x.key === req.params.key).map(x => ({ version: x.version, status: x.status, created_by: x.created_by, created_at: x.created_at }));
                return { [k.one]: latest, versions };
            }));
        }
        // An edit is always a new version; the previous one stays readable.
        r.post(`/api/v1/${plural}/:key/versions`, defWrite, wrap(async (req, res) => {
            try {
                const created = await k.create(req.params.key, body(req), actor(req));
                res.status(201);
                return { [k.one]: created };
            } catch (err) {
                if (err instanceof AiError) throw err;
                throw new AiError(422, 'ai.invalid', err.message);
            }
        }));
        r.post(`/api/v1/${plural}/:key/versions/:version/status`, defWrite, wrap(async (req) => ({
            [k.one]: await registry.setStatus(k.one, req.params.key, Number(req.params.version), body(req).status, actor(req)),
        })));
    }

    // Quotas, usage, logs, audit, cache
    r.get('/api/v1/quotas', usageRead, wrap(async () => ({ quotas: await quotas.list(), current: await quotas.counters() })));
    // Aggregate demand for Host's inference planner (AI_USAGE_SERIES, off by default): per day and
    // model only, no caller id, prompt, answer, project or cost.
    if (config.usageSeries && config.usageSeries.enabled) {
        r.get('/api/v1/usage/series', usageRead, wrap(async (req) => await quotas.usageSeries({ days: req.query.days })));
    }
    r.post('/api/v1/quotas', provWrite, wrap(async (req, res) => { res.status(201); return { quota: await quotas.upsert(body(req), { ...actor(req), origin: 'admin' }) }; }));
    r.get('/api/v1/usage', usageRead, wrap(async (req) => ({ usage: await quotas.usage({ from: req.query.from, to: req.query.to, requester: req.query.requester }) })));
    r.get('/api/v1/requests', usageRead, wrap(async (req) => {
        const where = [];
        const args = [];
        if (req.query.provider) { where.push('provider_key = ?'); args.push(req.query.provider); }
        if (req.query.status) { where.push('status = ?'); args.push(req.query.status); }
        if (req.query.run) { where.push('run_id = ?'); args.push(req.query.run); }
        if (req.query.fallback === '1') where.push('fallback = 1');
        // Raw debug fields only for provider managers who ask for them (and only exist when opted in).
        const debug = req.query.debug === '1' && auth.principalHas(req, CAPS.providerManage);
        const cols = debug ? '*' : 'id, run_id, seq, operation, provider_key, model_key, route_key, route_version, status, skip_reason, fallback, prompt_hash, input_hash, output_hash, tokens_in, tokens_out, tokens_cached, tokens_estimated, cost_usd, latency_ms, error, created_at';
        return { requests: await db.prepare(`SELECT ${cols} FROM requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(500, Number(req.query.limit) || 100)) };
    }));
    r.get('/api/v1/audit', usageRead, wrap(async (req) => ({ audit: await registry.listAudit({ action: req.query.action, targetType: req.query.target_type, targetId: req.query.target_id, limit: Number(req.query.limit) || 100, before: req.query.before }) })));
    r.get('/api/v1/cache', usageRead, wrap(async () => ({ cache: await cache.stats() })));
    r.delete('/api/v1/cache', provWrite, wrap(async (req) => ({ removed: await ops.purgeCache(req.query.workflow, actor(req)) })));

    return r;
}

module.exports = { adminRouter };
