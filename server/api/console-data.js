'use strict';

const express = require('express');
const q = require('../console/queries');
const { CAPS } = require('../auth');
const { AiError, providerSecret } = require('../util');
const providerPresets = require('../console/presets');
const providerCatalog = require('../providers/catalog');
const poolSeed = require('../providers/pool-seed');
const gpuCatalog = require('../gpu/catalog');
const { tokenCosts } = require('../gpu/token-cost');
const aliasPlan = require('../routing/alias-plan');
const modelsPage = require('../console/models-page');
const { capCoverage, countKinds } = require('../budget/cap-coverage');
const setupCaps = require('../setup/caps');
const vaultKeys = require('../vault');
const usageSamples = require('../usage-samples');
const { ACCOUNTS } = require('../setup/hosts');
const { readAccountCap } = require('../setup/account-caps');

/** Read-only JSON read models for Exchange's owner console. Every query is bounded and the query module redacts runs. */
/** A provider key a credit record may name: Anthropic, OpenAI or any catalogued or registered provider (a lowercase key). */
function creditProviderOf(value) {
    const key = String(value || '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(key)) throw new AiError(422, 'ai.invalid', 'name a provider key, such as openai, anthropic or altare');
    return key;
}

function consoleDataRouter({ db, registry, pool, quotas, cache, runs, ops, auth, clock = { now: () => Date.now() }, fetchImpl = globalThis.fetch, env = process.env, gpus = null, gpuMarket = null, supply = null, abuse = null, priceBook = null, modelSync = null, creditGrants = null, sessionCookies = null, vault = null, settings = null, config = {}, log = console, choices = null, usagePanelMs = 3000 }) {
    const r = express.Router();
    const providerOrder = require('../providers/order').createProviderOrder({ registry });
    const supplyManager = supply || require('../platform/supply').createSupply({ db, registry, clock });
    const ownerConfig = require('../owner-config').createOwnerConfig({ db, registry, clock });
    // Images, adjustable (12-13): the console's Images page and its writes (server/images/admin.js).
    const images = require('../images/admin').createImagesAdmin({ db, registry, ownerConfig, choices, clock });
    const gpuPolicy = settings?.gpus ? require('../gpu/policy').createGpuPolicy({ db, settings, clock }) : null;
    // The public marketplace readings and the per-token cost they imply, added to both console sections. Data only:
    // Exchange renders it with its existing console classes.
    const marketPayload = async () => {
        if (!gpuMarket) return { market: null, token_costs: [] };
        const market = await gpuMarket.report();
        return { market, token_costs: tokenCosts({ market, models: await registry.listModels(), catalog: gpuCatalog }) };
    };
    const json = express.json({ limit: '64kb' });
    const read = auth.requireCap(CAPS.usageRead);
    const write = auth.requireCap(CAPS.providerManage);
    const workflowWrite = auth.requireCap(CAPS.workflowManage);
    // The offer's route and the owner's one action that opens it (server/exchange/offers.js): the same registry
    // facts the catalog and router read, never a second list of models or prices.
    const offerRoutes = require('../exchange/offers').createOfferRoutes({ registry, priceBook, env, clock, log });
    const modelView = (m, provider, pending = 0) => ({ ...m, provider: m.provider_key, model: m.model_key, accepted_price: m.cost,
        content_tier: require('../providers/pool-providers').isUncensored(provider, m) ? 'uncensored' : 'standard',
        owner_override: m.metadata?.owner_override || null,
        route: offerRoutes.routeOf({ provider, model: m, pending, env }) });
    const actor = (req) => {
        const subject = String(req.get('x-ov-subject') || '');
        return /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject) ? subject : req.principal.sub;
    };
    // The person Exchange's service names (x-ov-subject, a well-formed usr_ id), or null when the caller is anyone else
    // or names no person. Exchange only reaches its console's routes as a verified owner (OpenVibe.Exchange
    // server/http/console.js gates every route on the viewer's Network role), so its subject is the person who acted.
    const exchangeSubject = (req) => {
        const subject = String(req.get('x-ov-subject') || '');
        return req.principal?.sub === 'svc:exchange' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject) ? subject : null;
    };
    // An owner action's gate is stricter: Exchange must also say the role it verified (x-ov-role: owner).
    const exchangeOwner = (req) => (req.get('x-ov-role') === 'owner' ? exchangeSubject(req) : null);
    const gpuOwner = (req, res, next) => {
        if (!exchangeOwner(req)) return res.status(403).json({ code: 'gpu.owner_only', error: 'Only the owner may change GPU supply settings.' });
        return next();
    };
    const wrap = (fn) => async (req, res) => {
        try { res.set('Cache-Control', 'no-store').json(await fn(req)); }
        catch (err) { log.error(`[console-json] ${req.method} ${req.path} failed (${err && err.code || 'ai.internal'})`); res.status(err.status || 500).json({ error: 'AI admin data is unavailable.', code: err.code || 'ai.internal' }); }
    };
    // One offer's route, and the owner's one action that opens it: approve its waiting prices (or write the
    // owner's fixed per-token price), switch the provider and the model on, then answer the route as it stands.
    r.get('/api/v1/admin/console/models/:provider/:model/route', read, wrap(async (req) => ({ route: await offerRoutes.read(req.params.provider, req.params.model) })));
    r.post('/api/v1/admin/console/models/:provider/:model/open', write, json, wrap(async (req) => {
        const body = req.body || {};
        const price = body.price && typeof body.price === 'object' ? body.price : null;
        return await offerRoutes.open(req.params.provider, req.params.model, { price, actor: actor(req), trace: req.ov && req.ov.traceId });
    }));
    // The order an alias would try, and why (server/routing/alias-plan.js): the router's own execute() stopped before
    // its first candidate, so no model is called and nothing is written. ?input_tokens=&output_tokens=&evidence=on|off.
    // A refused request (an unknown alias, a bad count) answers its own reason; anything else is the usual failure.
    r.get('/api/v1/admin/console/aliases/:alias/route', read, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try { res.json(await aliasPlan.plan({ registry, pool, config, alias: req.params.alias, query: req.query })); }
        catch (err) {
            const status = (err && err.status) || 500;
            if (status < 500 && err.code) return res.status(status).json({ error: String(err.detail || err.message).slice(0, 300), code: err.code });
            log.error(`[console-json] ${req.method} ${req.path} failed (${err && err.code || 'ai.internal'})`);
            res.status(status).json({ error: 'AI admin data is unavailable.', code: (err && err.code) || 'ai.internal' });
        }
    });
    // The shared local model per caller (plan new 243): calls, seconds and refusals since the start, this window's
    // seconds against each budget (AI_LOCAL_LLM_CALLER_BUDGETS). Callers are service ids, `app`, `person` or `other`.
    // Every caller's budget is the owner's to see: only Exchange, naming the owner it verified, reads it; another
    // service holding ai.usage.read is refused (review of #1039, point 1).
    const localModelOwner = (req, res, next) => {
        if (req.principal?.sub !== 'svc:exchange' || req.get('x-ov-role') !== 'owner' || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(req.get('x-ov-subject') || '')))
            return res.status(403).json({ code: 'local_model.owner_only', error: 'Only the owner may read the local model\'s per-caller budgets.' });
        return next();
    };
    r.get('/api/v1/admin/console/local-model', read, localModelOwner, wrap(async () => {
        // Either local model is the shared one: local2 is budgeted with local. A model is on when its provider is
        // seeded, which is when its URL is set (server/workflows/seed.js); a Link machine only answers for it.
        const on = (lc) => Boolean(lc && lc.url);
        const models = { local: on(config.localLlm) ? 'on' : 'off', local2: on(config.localLlm2) ? 'on' : 'off' };
        const report = pool && typeof pool.localShareReport === 'function' ? await pool.localShareReport() : null;
        return { local_model: models.local === 'on' || models.local2 === 'on' ? 'on' : 'off', local_models: models, ...(report || { budgets: 'off', ledger: 'off', window: null,
            other_callers_budget_seconds: null, counted_since: null, callers: [], totals: { calls: 0, seconds: 0, refused: 0 } }) };
    }));
    r.get('/api/v1/admin/console/:section', read, wrap(async (req) => {
        const section = req.params.section;
        if (section === 'gpu-policy') return gpuPolicy ? gpuPolicy.read() : { global: null, providers: [] };
        if (section === 'supply') return { ...await supplyManager.report(), ...await marketPayload() };
        if (section === 'overview') {
            const since = new Date(clock.now() - 86400000).toISOString();
            return { status: await ops.status(), counts24: await q.statusCounts(db, since), failures24: await q.failures(db, since), queue: runs.stats(), cache: await cache.stats() };
        }
        if (section === 'providers') {
            const hints = vault && vault.hints ? await vault.hints() : new Map();
            const rows = (await Promise.all((await registry.listProviders()).map(ops.providerView))).map((p) => ({
                ...p, key_present: p.credentials === 'configured', preference_order: p.priority,
                keys_url: require('../providers/pool-providers').byKey.get(p.key)?.keys_url || null,
                key_state: p.auth_mode === 'none' ? { source: 'not_required', hint: null, set_at: null }
                    : { source: hints.has(p.key) ? 'stored' : p.credentials === 'configured' ? 'environment' : 'missing',
                        hint: hints.get(p.key)?.hint || (providerSecret(p, env) ? `…${providerSecret(p, env).slice(-4)}` : null),
                        set_at: hints.get(p.key)?.updated_at || null },
                last_check: p.metadata?.last_check || null,
                markup_percent: Number(p.metadata && p.metadata.markup_percent) || 0,
                uncensored: Boolean(p.metadata && p.metadata.uncensored),
            }));
            const poolProviders = require('../providers/pool-providers').PROVIDERS;
            // Every provider with credit on record (prepaid, promotional, or a plan's monthly grant), Anthropic and OpenAI always.
            const creditPlans = creditGrants && creditGrants.listPlans ? await creditGrants.listPlans() : [];
            const creditProviders = [...new Set(['anthropic', 'openai', ...creditPlans.map((p) => p.provider_key), ...(creditGrants ? creditGrants.values().map((v) => v.provider) : [])])];
            const estimates = creditGrants ? await Promise.all(creditProviders.map(async (provider) => ({
                provider, grants: await creditGrants.list(provider), estimate: creditGrants.values().find((x) => x.provider === provider) || null,
                preference: await creditGrants.preference(provider),
                plans: creditPlans.filter((p) => p.provider_key === provider).map((p) => ({ id: Number(p.id), label: p.label, monthly_usd: Number(p.monthly_usd), renews_day: Number(p.renews_day),
                    starts_on: p.starts_on, ends_on: p.ends_on || null, active: Boolean(Number(p.active)), notes: p.notes || null })),
            }))) : [];
            const cookies = sessionCookies ? await sessionCookies.list('operator', 'owner') : [];
            const balances = sessionCookies ? await Promise.all(cookies.map((c) => sessionCookies.balance('operator', 'owner', c.id))) : [];
            const pendingBy = await offerRoutes.pendingByModel();
            return { providers: rows, models: (await registry.listModels()).map(m => modelView(m, rows.find(p => p.key === m.provider_key), offerRoutes.pendingOf(pendingBy, m.provider_key, m.model_key))), presets: poolProviders.map((p) => ({ key: p.key, display_name: p.display_name, base_url: p.base_url, default_model: p.default_model, provider_access: p.provider_access, uncensored: Boolean(p.uncensored), models: p.models })), credit_estimates: estimates, session_credentials: cookies, session_balances: balances };
        }
        if (section === 'models') {
            const provider = typeof req.query.provider === 'string' ? req.query.provider : undefined;
            const providers = await registry.listProviders();
            // ?per_page= asks for one provider's page (server/console/models-page.js) instead of the whole catalogue:
            // the page is ranked and cut in the database, so only its rows are read however many models the provider
            // has; the chips come from counts, and a malformed size is refused.
            const perPage = modelsPage.perPageOf(req.query.per_page);
            if (perPage) {
                const [counts, waitingBy] = await Promise.all([registry.modelCounts(), offerRoutes.pendingProviders()]);
                const chips = modelsPage.providerChips({ registered: providers.map((p) => p.key), counts, waitingBy });
                const pick = modelsPage.pickProvider(chips, provider);
                const q = modelsPage.searchOf(req.query.q);
                const cut = pick
                    ? await offerRoutes.page({ provider: pick, q, page: modelsPage.pageOf(req.query.page), perPage, counted: waitingBy !== null })
                    : { rows: [], total: 0, found: 0, page: 1, pages: 1, provider: null };
                return { models: cut.rows.map(({ model, pending }) => modelView(model, cut.provider, pending)),
                    total: cut.total, found: cut.found, page: cut.page, pages: cut.pages, per_page: perPage, q, provider: pick, providers: chips,
                    // false: some waiting counts could not be read; they are null (unknown), not 0.
                    pending_known: waitingBy !== null,
                    sync_log: modelSync && pick ? await modelSync.read(pick) : [] };
            }
            const pendingBy = await offerRoutes.pendingByModel();
            return { models: (await registry.listModels({ provider })).map(m => modelView(m, providers.find(p => p.key === m.provider_key), offerRoutes.pendingOf(pendingBy, m.provider_key, m.model_key))),
                provider: provider || null, sync_log: modelSync ? await modelSync.read(provider) : [] };
        }
        if (section === 'orders') return { orders: await providerOrder.list() };
        if (section === 'sync') return { sync_log: modelSync ? await modelSync.read() : [] };
        if (section === 'runs') {
            const { filters, form, bad } = q.parseRunFilters(req.query);
            const list = await q.listRuns(db, filters);
            return { rows: list.rows, next: list.next, filters: form, invalid_filters: bad, facets: await q.runFacets(db) };
        }
        if (section === 'run') {
            const run = await runs.explained(await runs.get(req.query.id));
            if (!run) return { run: null };
            return { run, citations: await runs.citations(run.id), requests: await runs.requestsFor(run.id), input: q.preview(run.input), output: q.preview(run.output) };
        }
        if (section === 'quotas') return { quotas: await quotas.list(), current: await quotas.counters() };
        if (section === 'usage') {
            const { filters, form, bad } = q.parseUsageFilters(req.query, clock.now());
            // Billing readings by where they are (sending, held in AI, retrying, refused) and the free allowance with how it resets (plan 260).
            // Each is a supplemental panel, read beside the usage totals and on its own time bound: one that fails or
            // stalls never holds the totals or the other panel, and reads null with `panels.<name>` 'unavailable' (or
            // 'off' when this host has no free allowance), never as an empty list. A result that comes after the bound
            // is dropped, never merged into an answer already given.
            const panels = {};
            const panel = (name, fn) => {
                if (!fn) { panels[name] = 'off'; return Promise.resolve(null); }
                return new Promise((resolve) => {
                    let done = false;
                    const finish = (state, value, why) => {
                        if (done) return;
                        done = true; clearTimeout(timer); panels[name] = state;
                        if (why) log.error(`[console-json] usage panel ${name} ${why}`);
                        resolve(value);
                    };
                    const timer = setTimeout(() => finish('unavailable', null, `timed out after ${usagePanelMs} ms`), usagePanelMs);
                    if (timer.unref) timer.unref();
                    Promise.resolve().then(fn).then((v) => finish('ok', v), (err) => finish('unavailable', null, `failed (${err && err.code || 'ai.internal'})`));
                });
            };
            const [report, billingReadings, freeAllowance] = await Promise.all([q.usageReport(quotas, filters),
                panel('billing_readings', () => usageSamples.deliveryReport(db)),
                panel('free_allowance', quotas.freeAllowance ? () => quotas.freeAllowance.current({ now: clock.now() }) : null)]);
            return { ...report, filters: form, invalid_filters: bad, billing_readings: billingReadings, free_allowance: freeAllowance, panels };
        }
        if (section === 'cache') return { cache: await cache.stats() };
        if (section === 'audit') {
            const { filters, form, bad } = q.parseAuditFilters(req.query);
            const result = await q.listAudit(db, filters);
            return { rows: result.rows, next: result.next, filters: form, invalid_filters: bad, kinds: q.AUDIT_KINDS };
        }
        if (section === 'gpus') return { state: gpus ? await gpus.state() : null, ...await marketPayload() };
        if (section === 'pricebook') return { report: priceBook ? priceBook.last : null, state: priceBook ? await priceBook.state.read() : null,
            pending: priceBook ? await priceBook.pending(50) : [], recent: priceBook ? await priceBook.changes({ status: 'applied', limit: 50 }) : [],
            // The reviewed readings bundled with this release (scripts/pricebook-proposals-*.json), which the owner
            // loads into the waiting list before deciding them. Nothing here writes a price or creates a model.
            confirmed: await ownerConfig.confirmedPrices() };
        if (section === 'exchange') return { credits: await q.settleQueue(db, clock.now()), routing: await q.routingEvidence(db) };
        if (section === 'abuse') return { report: abuse ? await abuse.overview() : null };
        if (section === 'abuse-review') return abuse ? await abuse.reviewCases({ status: req.query.status || null, limit: req.query.limit }) : { cases: [], counts: {} };
        if (section === 'glossary') return { providers: await registry.listProviders(), models: await registry.listModels() };
        if (section === 'images') return await images.overview();
        // Plan credits (12-13): each provider's monthly plan credit, what it spent this cycle and today, and today's pace.
        if (section === 'credits') return { credits: await ownerConfig.creditStates(),
            providers: (await registry.listProviders()).filter((p) => p.status === 'active').map((p) => ({ key: p.key, display_name: p.display_name || p.key })) };
        // What each spend cap really holds (plan item 36): read only, it never sets or raises a cap.
        // A lookup that fails is passed on as null and reported as unavailable, never as an empty list.
        if (section === 'cap-coverage') {
            const tryRead = async (fn) => { try { return await fn(); } catch (err) { log.warn(`[console-json] cap-coverage: a lookup failed (${err && err.code || 'ai.internal'})`); return null; } };
            const providers = await tryRead(() => registry.listProviders());
            const providerCaps = await tryRead(() => ownerConfig.getCaps());
            // The spend each provider cap is checked against (owner-config spendFor, what capHit reads).
            const providerSpend = {};
            for (const c of providerCaps || []) providerSpend[c.provider_key] = await tryRead(() => ownerConfig.spendFor(c.provider_key));
            // The key each provider would really send, as the router finds it (util.providerSecret): its own vault entry
            // when that is open in this process (a locked or missing one is not), else secret_ref. Yes/no only, never a value.
            const credentials = providers ? await tryRead(async () => Object.fromEntries(providers.map((p) =>
                [p.key, { own: Boolean(vaultKeys.get(p.key)), sent: Boolean(providerSecret(p, env)) }]))) : null;
            const routeCaps = await tryRead(() => db.prepare('SELECT task_kind, monthly_cap_usd FROM task_kind_caps').all());
            const routes = await tryRead(() => registry.listRoutes());
            // Each Setup cap's count is read with check()'s own query, one task kind at a time, so one failure stays its own.
            const now = clock.now();
            const kindCounts = {};
            for (const kind of countKinds({ routeCaps })) kindCounts[kind] = await tryRead(() => setupCaps.kindSpend({ db, kind, now }));
            return capCoverage({ providers, providerCaps, providerSpend, credentials, routeCaps, routes, kindCounts,
                routeSpend: await tryRead(() => setupCaps.spendByRouteKey({ db, now })),
                aliasHistory: await tryRead(() => setupCaps.aliasPairs({ db })),
                attempts: await tryRead(() => setupCaps.attemptSpend({ db, now })) });
        }
        if (section === 'owner-inference') {
            const providers = await registry.listProviders();
            const caps = await ownerConfig.getCaps();
            const spend = await Promise.all(caps.map(async (c) => ({ provider_key: c.provider_key, ...(await ownerConfig.spendFor(c.provider_key)) })));
            const prices = {};
            for (const m of await registry.listModels()) prices[`${m.provider_key}/${m.model_key}`] = m.cost;
            const kinds = {};
            for (const cap of ['chat', 'uncensored', 'embed', 'image', 'transcribe', 'batch']) kinds[cap] = { savings: await ownerConfig.savings(cap) };
            return {
                providers: providers.map((p) => ({ key: p.key, display_name: p.display_name, kind: p.kind, status: p.status, base_url: p.base_url,
                    priority: p.priority, capabilities: p.capabilities, uncensored: Boolean(p.metadata && p.metadata.uncensored),
                    key_state: p.auth_mode === 'none' ? 'not_required' : (providerSecret(p, env) ? 'configured' : 'missing'),
                    last_check: p.metadata?.last_check || null,
                    spend_cap: caps.find((c) => c.provider_key === p.key) || null,
                    spend: spend.find((s) => s.provider_key === p.key) || null })),
                models: (await registry.listModels()).map((m) => { const p = providers.find((x) => x.key === m.provider_key); return modelView(m, p); }),
                controls: await ownerConfig.providerState(), rules: await ownerConfig.getRules(),
                compute: await ownerConfig.compute(),
                pricebook: { confirmed: await ownerConfig.confirmedPrices() },
                prices, caps, routing: await ownerConfig.getRouting(), economy: await ownerConfig.getEconomy(),
                costs_24h: await ownerConfig.costs('24h'), costs_7d: await ownerConfig.costs('7d'), kinds,
                // Plan item 36: beside the provider caps, each Setup account (Vertex AI) and whether any spend cap in AI
                // can hold it at all: the same answer as its Setup test (server/setup/account-caps.js). A failed read is
                // unknown, never "none".
                accounts: await Promise.all(ACCOUNTS.map(async (a) => ({ id: a.id, name: a.name,
                    cap_control: await readAccountCap(a, { listProviders: () => registry.listProviders(), listControls: () => ownerConfig.controls() }) }))),
            };
        }
        throw Object.assign(new Error('no such console section'), { status: 404 });
    }));
    r.get('/api/v1/admin/console/gpus/:model/quote', read, wrap(async (req) => {
        if (!gpus) throw new AiError(409, 'ai.conflict', 'GPU quotes are off on this host');
        return await gpus.preview(String(req.params.model), { strategy: req.query.strategy || undefined, jobClass: req.query.class || undefined, checkpoint: req.query.checkpoint || undefined });
    }));
    // Read the public marketplace pages now instead of waiting for the due tick. It still never rents anything.
    r.post('/api/v1/admin/console/gpus/prices/refresh', write, wrap(async () => {
        if (!gpuMarket) throw new AiError(409, 'ai.conflict', 'GPU price sources are off on this host');
        return { ...await gpuMarket.refresh(), ...await marketPayload() };
    }));
    r.post('/api/v1/admin/console/supply/quotes', json, write, wrap(async req => ({ recorded: await require('../pricebook/gpus').recordGpuQuotes(db, JSON.stringify(req.body.quotes)), dry_run: true })));
    r.post('/api/v1/admin/console/supply', json, write, wrap(req => supplyManager.save(req.body || {}, actor(req))));
    r.post('/api/v1/admin/console/gpu-policy/:scope', json, write, gpuOwner, wrap(req => {
        if (!gpuPolicy) throw new AiError(503, 'gpu.unavailable', 'GPU supply settings are unavailable');
        return gpuPolicy.save(req.params.scope, req.body || {}, actor(req), req.ov?.traceId);
    }));
    r.post('/api/v1/admin/console/gpu-policy/:scope/key', json, write, gpuOwner, wrap(req => {
        if (!gpuPolicy) throw new AiError(503, 'gpu.unavailable', 'GPU supply settings are unavailable');
        return gpuPolicy.setKey(req.params.scope, req.body?.api_key, actor(req), req.ov?.traceId);
    }));
    r.post('/api/v1/admin/console/orders/:capability', json, write, wrap(req => providerOrder.save(req.params.capability, req.body, { actor: actor(req), trace: req.traceId })));
    // Images (12-13): the images-wide budget (a day and a month of OpenVibe's own money) and one model's switch and price.
    // A provider's monthly plan credit (12-13): amount, the day it arrives, where it comes from; status disabled to stop it.
    r.post('/api/v1/admin/console/abuse-review/:id/disposition', json, write, wrap(async (req) => {
        if (!abuse) { const err = new Error('abuse module unavailable'); err.status = 503; err.code = 'abuse.unavailable'; throw err; }
        const body = req.body || {};
        // Reviewed-by is the person who acted: the one Exchange's service names (it sends x-ov-subject only; its console
        // admits owners alone), unless it says that person's role is something other than owner. Else it is the
        // authenticated principal (the write cap already admitted this caller). An x-ov-subject header from any other
        // service is never trusted: it is not bound to the principal, so it could attribute a disposition to someone
        // else. The header fallback only serves principal-less test doubles.
        const role = req.get('x-ov-role');
        const person = role === undefined || role === 'owner' ? exchangeSubject(req) : null;
        const by = person || (req.principal && req.principal.sub ? req.principal.sub : actor(req));
        return await abuse.disposeCase({ id: req.params.id, status: body.status, note: body.note || null, by, trace: req.ov && req.ov.traceId });
    }));
    r.post('/api/v1/admin/console/credits', json, write, wrap(async (req) => ({ credit: await ownerConfig.setCredit(req.body || {}, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/images/budget', json, write, wrap(async (req) => ({ budget: await ownerConfig.setKindCap({ ...(req.body || {}), kind: 'image' }, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    // Free speech's day/month cap (kind_spend_caps kind `speech`, server/speech-free.js), beside the picture budget.
    r.get('/api/v1/admin/console/speech/budget', read, wrap(async () => ({ budget: await require('../speech-free').createFreeSpeech({ db, config: { freeUse: {} }, clock }).summary() })));
    r.post('/api/v1/admin/console/speech/budget', json, write, wrap(async (req) => ({ budget: await ownerConfig.setKindCap({ ...(req.body || {}), kind: 'speech' }, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/images/models', json, write, wrap(async (req) => ({ model: await images.setModel(req.body || {}, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/owner-inference/spend-caps', json, write, wrap(async (req) => ({ cap: await ownerConfig.setCap(req.body || {}, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/owner-inference/routing', json, write, wrap(async (req) => ({ routing: await ownerConfig.setRouting(req.body || {}, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/owner-inference/economy', json, write, wrap(async (req) => ({ economy: await ownerConfig.setEconomy(req.body || {}, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/owner-inference/providers', json, write, wrap(async (req) => ({ provider: await ownerConfig.setProvider(req.body || {}, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/owner-inference/rules', json, write, wrap(async (req) => ({ rules: await ownerConfig.setRules(req.body || {}, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/owner-inference/endpoint', json, write, wrap(async (req) => ({ provider: await ownerConfig.setEndpoint(req.body || {}, { actor: actor(req), trace: req.ov && req.ov.traceId }) })));
    r.post('/api/v1/admin/console/providers/:key/key', json, write, wrap(async (req) => {
        if (!vault || !settings) throw new AiError(503, 'vault.unavailable', 'provider keys cannot be stored on this host');
        const provider = await registry.getProvider(req.params.key);
        if (!provider) throw new AiError(404, 'ai.not_found', 'no such provider');
        const value = String((req.body || {}).api_key || '');
        if (value.length < 8 || value.length > 400) throw new AiError(422, 'ai.invalid', 'the provider key must be 8-400 characters');
        const who = { actor: actor(req), trace: req.ov && req.ov.traceId };
        await vault.put(provider.key, value, who);
        // Read again: storing the key stamped the record (metadata.key_changed_at, server/settings.js), and the copy read
        // before it would write that stamp away, so a training-switch reading of the old key would count for the new one.
        const stored = (await registry.getProvider(provider.key)) || provider;
        await registry.upsertProvider({ key: provider.key, secret_ref: `vault:${provider.key}`, metadata: { ...stored.metadata, last_check: null } }, { ...who, origin: 'admin' });
        await registry.audit(who.actor, 'provider.key_replaced', 'provider', provider.key, { trace: who.trace });
        return { ok: true, provider: provider.key };
    }));
    r.delete('/api/v1/admin/console/providers/:key/key', write, wrap(async (req) => {
        if (!vault || !settings) throw new AiError(503, 'vault.unavailable', 'provider keys cannot be stored on this host');
        const provider = await registry.getProvider(req.params.key);
        if (!provider) throw new AiError(404, 'ai.not_found', 'no such provider');
        const who = { actor: actor(req), trace: req.ov && req.ov.traceId };
        // Disable first: a request racing the store deletion must not fall back to an environment key.
        await registry.upsertProvider({ key: provider.key, status: 'disabled', secret_ref: null,
            metadata: { ...provider.metadata, last_check: null } }, { ...who, origin: 'admin' });
        await vault.remove(provider.key);
        await registry.audit(who.actor, 'provider.key_removed', 'provider', provider.key, { trace: who.trace });
        return { ok: true, provider: provider.key };
    }));
    r.post('/api/v1/admin/console/providers/:key/check', json, write, wrap(async (req) => {
        const provider = await registry.getProvider(req.params.key);
        if (!provider) throw new AiError(404, 'ai.not_found', 'no such provider');
        const keyOverride = (req.body || {}).api_key;
        if (keyOverride != null && (typeof keyOverride !== 'string' || keyOverride.length < 8 || keyOverride.length > 400))
            throw new AiError(422, 'ai.invalid', 'the provider key must be 8-400 characters');
        const { checkProvider } = require('../providers/check');
        const result = await checkProvider(provider, { env, now: clock.now, keyOverride,
            fetchImpl: fetchImpl === globalThis.fetch ? require('../providers/guarded-fetch').guardedFetch : fetchImpl });
        // A check does not enable a provider or overwrite settings changed while its request was in flight.
        const current = await registry.getProvider(provider.key);
        if (!keyOverride && current.updated_at === provider.updated_at) await registry.upsertProvider({ key: provider.key, metadata: { ...current.metadata, last_check: result } }, { actor: actor(req), origin: current.origin });
        return { provider: provider.key, ...result };
    }));
    r.post('/api/v1/admin/console/providers/:key/sync', write, wrap(async (req) => {
        if (!modelSync) throw new AiError(503, 'ai.unavailable', 'model sync is unavailable');
        return modelSync.run(req.params.key, { actor: actor(req) });
    }));
    r.post('/api/v1/admin/console/providers/:key/model-settings', json, write, wrap(async (req) => {
        const provider = await registry.getProvider(req.params.key);
        if (!provider) throw new AiError(404, 'ai.not_found', 'no such provider');
        const b = req.body || {};
        if (typeof b.auto_list_new_models !== 'boolean' || ![0, 60, 360, 1440].includes(b.model_sync_interval_minutes)) throw new AiError(422, 'ai.invalid', 'choose a model sync interval and automatic listing preference');
        await registry.upsertProvider({ key: provider.key, metadata: { ...provider.metadata,
            auto_list_new_models: b.auto_list_new_models, model_sync_interval_minutes: b.model_sync_interval_minutes } }, { actor: actor(req), origin: 'admin' });
        return { ok: true, provider: provider.key };
    }));
    r.post('/api/v1/admin/console/providers', json, write, wrap(async (req) => {
        if (!vault || !settings) throw new AiError(503, 'vault.unavailable', 'provider keys cannot be stored on this host');
        const b = req.body || {};
        const preset = providerPresets.byId(String(b.preset || 'custom')) || providerPresets.byId('custom');
        const key = String(b.key || preset.id).trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9._-]{1,40}$/.test(key)) throw new AiError(422, 'ai.invalid', 'the provider name must be 2-41 lowercase letters, digits, dots and dashes');
        if (await registry.getProvider(key)) throw new AiError(409, 'ai.conflict', 'a provider with that name already exists');
        const apiKey = String(b.api_key || '');
        if (apiKey.length < 8 || apiKey.length > 400) throw new AiError(422, 'ai.invalid', 'the provider key must be 8-400 characters');
        const baseUrl = String(b.base_url || preset.base_url || '').trim();
        if (!/^https:\/\/[^\s]+$/i.test(baseUrl)) throw new AiError(422, 'ai.invalid', 'the base URL must use https');
        const actorInfo = { actor: actor(req), trace: req.ov && req.ov.traceId };
        const provider = await registry.upsertProvider({ key, display_name: String(b.display_name || preset.name || key).slice(0, 80),
            kind: preset.kind, status: 'active', base_url: baseUrl.replace(/\/+$/, ''),
            auth_mode: preset.kind === 'anthropic' ? 'x-api-key' : 'bearer', secret_ref: `vault:${key}`,
            default_model: String(b.default_model || preset.model || '').trim() || null,
            capabilities: [...providerPresets.TEXT_CAPS, ...(b.vision === true ? ['vision'] : [])],
            timeout_ms: 60000, priority: 50, billing_profile: 'metered', metadata: { added_from: 'exchange-console', preset: preset.id },
        }, { ...actorInfo, origin: 'admin' });
        await vault.put(key, apiKey, actorInfo);
        if (settings.providerKeys && settings.providerKeys.setOrigin) await settings.providerKeys.setOrigin(key, baseUrl, { actor: { type: 'service', id: 'ai' }, reason: 'provider added' });
        await providerCatalog.sync({ registry, provider, apiKey, fetchImpl, actor: actorInfo.actor }).catch(() => null);
        await poolSeed.applyCatalogPrices({ registry, provider, actor: actorInfo.actor }).catch(() => null);
        return { ok: true, provider: await ops.providerView(provider) };
    }));
    r.post('/api/v1/admin/console/provider-credits', json, write, wrap(async (req) => {
        if (!creditGrants) throw new AiError(503, 'ai.unavailable', 'provider credit records are not configured');
        const b = req.body || {};
        const provider = creditProviderOf(b.provider);
        const grant = await creditGrants.add({ provider_key: provider, kind: String(b.kind || 'promotional'), amount_usd: Number(b.amount_usd),
            as_of: String(b.as_of || ''), received_at: String(b.received_at || b.as_of || ''),
            remaining_as_of_usd: b.remaining_as_of_usd == null ? Number(b.amount_usd) : Number(b.remaining_as_of_usd),
            remaining_as_of: String(b.remaining_as_of || b.as_of || ''),
            expires_at: b.expires_at ? new Date(`${b.expires_at}T23:59:59Z`).toISOString() : null,
            applies_to: String(b.applies_to || '').slice(0, 200) || null });
        return { grant };
    }));
    // Monthly credits that come with a subscription or a plan (ChatGPT Pro's API credits, an Anthropic allowance, Altare's
    // free $100 a month): one promotional grant per billing cycle, spent first, gone when the cycle ends.
    r.post('/api/v1/admin/console/provider-credit-plans', json, write, wrap(async (req) => {
        if (!creditGrants || !creditGrants.addPlan) throw new AiError(503, 'ai.unavailable', 'provider credit plans are not configured');
        const b = req.body || {};
        try {
            const plan = await creditGrants.addPlan({ provider_key: creditProviderOf(b.provider), label: b.label, monthly_usd: Number(b.monthly_usd), renews_day: Number(b.renews_day),
                starts_on: String(b.starts_on || ''), ends_on: b.ends_on ? String(b.ends_on) : null, prorate_first: b.prorate_first !== false && b.prorate_first !== 'off', notes: b.notes || null });
            await creditGrants.poll().catch(() => null);
            return { plan };
        } catch (err) {
            if (err instanceof TypeError) throw new AiError(422, 'ai.invalid', err.message);
            throw err;
        }
    }));
    r.post('/api/v1/admin/console/provider-credit-plans/:id', json, write, wrap(async (req) => {
        if (!creditGrants || !creditGrants.setPlanActive) throw new AiError(503, 'ai.unavailable', 'provider credit plans are not configured');
        if (!/^\d{1,12}$/.test(String(req.params.id))) throw new AiError(422, 'ai.invalid', 'a plan id is a number');
        const changed = await creditGrants.setPlanActive(Number(req.params.id), (req.body || {}).active === true || (req.body || {}).active === 'on');
        if (!changed) throw new AiError(404, 'ai.not_found', 'no such plan');
        await creditGrants.poll().catch(() => null);
        return { ok: true };
    }));
    r.post('/api/v1/admin/console/provider-credit-preference', json, write, wrap(async (req) => {
        if (!creditGrants) throw new AiError(503, 'ai.unavailable', 'provider credit preferences are not configured');
        const b = req.body || {};
        const provider = creditProviderOf(b.provider);
        return { preference: await creditGrants.setPreference({ provider_key: provider, enabled: b.enabled === true, floor_usd: Number(b.floor_usd) }) };
    }));
    r.post('/api/v1/admin/console/provider-session-credentials', json, write, wrap(async (req) => {
        if (!sessionCookies) throw new AiError(503, 'ai.unavailable', 'provider session credentials are not configured');
        const b = req.body || {};
        return { credential: await sessionCookies.add('operator', 'owner', { provider: b.provider, cookie: String(b.cookie || ''), label: b.label, expires_at: b.expires_at || null, org_id: b.org_id }) };
    }));
    r.delete('/api/v1/admin/console/provider-session-credentials/:id', write, wrap(async (req) => {
        if (!sessionCookies) throw new AiError(503, 'ai.unavailable', 'provider session credentials are not configured');
        return { removed: await sessionCookies.remove('operator', 'owner', req.params.id) };
    }));
    r.post('/api/v1/admin/console/gpus/:model/:action', write, wrap(async (req) => {
        if (!gpus) throw new AiError(409, 'ai.conflict', 'GPU controls are off on this host');
        const action = String(req.params.action);
        if (!['launch', 'stop'].includes(action)) throw new AiError(404, 'ai.not_found', 'no such GPU action');
        await gpus.request(String(req.params.model || ''), action, actor(req), { jobClass: (req.body || {}).class, checkpoint: (req.body || {}).checkpoint });
        return { ok: true };
    }));
    r.post('/api/v1/admin/console/pricebook/changes/:id', write, wrap(async (req) => {
        if (!priceBook) throw new AiError(409, 'ai.conflict', 'the price book is off on this host');
        const decision = String((req.body || {}).decision) === 'approve' ? 'approve' : 'reject';
        const id = String(req.params.id).slice(0, 60);
        const out = await priceBook.decide(id, { decision, actor: actor(req) });
        if (!out.ok) throw new AiError(409, 'ai.conflict', out.error);
        await registry.audit(actor(req), decision === 'approve' ? 'price_change.approved' : 'price_change.rejected', 'price_change', id, { trace: req.ov && req.ov.traceId, metadata: { decision } });
        return { ok: true, decision, change: out.change };
    }));
    r.post('/api/v1/admin/console/pricebook/run', write, wrap(async (req) => {
        if (!priceBook) throw new AiError(409, 'ai.conflict', 'the price book is off on this host');
        const report = await priceBook.runOnce({ force: true });
        await registry.audit(actor(req), 'pricebook.run', 'pricebook', 'run', { trace: req.ov && req.ov.traceId, metadata: { sources: (report.sources || []).length, applied: (report.applied || []).length, pending: (report.pending || []).length } });
        return report;
    }));
    // A reviewed reading goes into the log as pending; only the owner's approve writes the live price. This is how
    // a provider or a model the weekly job has not read yet gets in front of the owner.
    r.post('/api/v1/admin/console/pricebook/proposals', write, json, wrap(async (req) => {
        if (!priceBook) throw new AiError(409, 'ai.conflict', 'the price book is off on this host');
        const body = req.body || {};
        const proposals = Array.isArray(body) ? body : body.proposals;
        const out = await priceBook.propose(proposals, { actor: actor(req) });
        await registry.audit(actor(req), 'price_changes.proposed', 'price_book', 'propose', { trace: req.ov && req.ov.traceId,
            metadata: { proposed: out.proposed.length, unchanged: out.unchanged.length, models_created: out.models_created.length } });
        return out;
    }));
    r.post('/api/v1/admin/console/runs/:id/cancel', workflowWrite, wrap(async (req) => {
        const subject = actor(req);
        const run = await runs.cancel(req.params.id, { sub: subject, subject: { type: 'user', id: subject } }, {
            trace: req.ov && req.ov.traceId, principalHas: (cap) => cap === CAPS.workflowManage,
        });
        return { run };
    }));
    r.post('/api/v1/admin/console/exchange/credits/:id/resolve', workflowWrite, wrap(async (req) => {
        const id = String(req.params.id || '').slice(0, 300);
        const row = id ? await db.prepare('SELECT id, hold_id, request_id, status FROM credit_settle_queue WHERE id = ?').get(id) : null;
        if (!row) throw new AiError(404, 'ai.not_found', 'no such settle queue row');
        if (row.status !== 'review') throw new AiError(409, 'ai.conflict', 'only a row in review can be marked resolved');
        const now = new Date(clock.now()).toISOString();
        await db.prepare(`UPDATE credit_settle_queue SET status = 'resolved', resolved_at = ?::timestamptz, resolved_by = ?, updated_at = ?::timestamptz WHERE id = ? AND status = 'review'`)
            .run(now, actor(req), now, id);
        return { ok: true, id };
    }));
    return r;
}

module.exports = { consoleDataRouter };
