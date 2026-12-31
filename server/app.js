'use strict';
/** Express app: request context, health/readiness, metrics, the v1 run API and the admin/registry API. */
const path = require('path');
const express = require('express');
const { http } = require('openvibe-contracts');
const { instrument } = require('openvibe-shared/metrics');
const { createRelease } = require('openvibe-shared/release');
const { createAiReadiness, registerAiGauges } = require('./observability');
const { runsRouter } = require('./api/runs');
const { actionsRouter } = require('./api/actions');
const { AiError, sendError, providerSecret } = require('./util');
const creations = require('./creations');
const { conditional, notModified, tagOf } = require('./conditional');
const home = require('./home');
const openapi = require('./openapi');
const { adminRouter } = require('./api/admin');
const { setupRouter } = require('./api/setup');
const { CAPS } = require('./auth');
const { createOps } = require('./ops');
const { consoleRouter } = require('./console');
const { createPersonSessions } = require('./person-session');
const { runPageRouter } = require('./run-pages');
const ovServe = require('openvibe-shared/serve');
const agentFiles = require('./agent-files');
const pkg = require('../package.json');

const { adminRoutes } = require('openvibe-shared/config');
const ownerInputs = require('./owner-inputs');
const { readAccountCap } = require('./setup/account-caps');

function createApp({ machines = null, choices = null, spendConsents = null, searchFetch = null, config, db, registry, pool, quotas, cache, runs, auth, keys, env = process.env, clock = { now: () => Date.now() }, fetchImpl = globalThis.fetch, log = console, credentials = null, preferences = null, grants = null, vault = null, settings = null, benchEvents = null, runBudgets = null, memory = null, memoryImport = null, memoryServices = null, memorySharing = null, community = null, endpoints = null, webhooks = null, presets = null, receipts = null, balance = null, creditGrants = null, sessionCookies = null, gpus = null, gpuMarket = null, supply = null, abuse = null, priceBook = null, modelSync = null, modelDiscovery = null, ownEndpoints = null, refusal = null, willingness = null, abliterationTax = null, batches = null, share = null, deepDive = null, videoAnalysis = null, mediaStore = null, search = null, valkey = null, decisionModels = null, findProfiles = null }) {
    const app = express();
    // /.well-known/agent.json (openvibe-shared/agent-layer, SEO-2): what this site serves, for agents.
    // auto: false: the public pages moved to Exchange, and so did their Markdown twins (home.js sends each old address there). A twin made
    // here would only point to one Exchange does not have, as /console.md did.
    require('openvibe-shared/agent-layer').mount(app, { descriptor: require('./agent-descriptor'), auto: false });
    app.disable('x-powered-by');
    app.set('trust proxy', 'loopback');
    const release = createRelease({ service: 'ai', root: path.join(__dirname, '..') });
    const releaseLastmod = release.full().released_at === release.full().booted_at ? undefined : release.full().released_at;
    // HTTP golden signals by route template, process metrics, release_info and the AI gauges;
    // GET /metrics answers direct loopback callers only (Track O).
    const metrics = instrument(app, { service: 'ai', release: release.release });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()
    registerAiGauges(metrics.registry, { runs, registry, pool, balance, creditGrants, gpus, abuse, db });
    app.use(http.middleware());
    // Plan E5: the signed HttpOnly device id and the request's trust metadata on the model and Exchange APIs.
    // The address/device stay in the request: only keyed hashes reach the database (server/abuse/).
    if (abuse) {
        app.use(['/v1', '/api/v1'], abuse.middleware());
        app.use(abuse.router());
    }
    // Browser reads of the two public GETs (/stats, /release.json) only: an exact origin from
    // AI_CORS_ORIGINS is echoed back, never credentials, and OPTIONS answers their preflight.
    // Token (/api/v1/*) and console (/console, /auth/*) routes never reach this branch.
    const publicCorsPaths = new Set(['/stats', '/release.json']);
    // The creation catalogue is public data for every origin: an app or a page may read it without a
    // token, so it answers `*` rather than the exact-origin list above.
    const openCorsPaths = new Set(['/api/v1/creations', '/api/v1/creations.md', '/api/v1/decisions/models', '/api/v1/ai-companies', '/api/v1/work-day']);
    const corsOrigins = new Set((config.cors && config.cors.origins) || []);
    app.use((req, res, next) => {
        if (openCorsPaths.has(req.path)) {
            if (req.method !== 'GET' && req.method !== 'OPTIONS') return next();
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Expose-Headers', 'ETag');
            res.vary('Origin');
            if (req.method === 'OPTIONS') {
                res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
                // If-None-Match is not a safelisted header: a page revalidating its copy asks for it first.
                res.setHeader('Access-Control-Allow-Headers', 'Accept, If-None-Match');
                res.setHeader('Access-Control-Max-Age', '600');
                return res.sendStatus(204);
            }
            return next();
        }
        if (!publicCorsPaths.has(req.path) || (req.method !== 'GET' && req.method !== 'OPTIONS')) return next();
        const origin = req.get('Origin');
        const allowed = Boolean(origin) && corsOrigins.has(origin);
        res.vary('Origin');
        // openvibe-shared/release sends a wildcard ACAO itself: keep the exact-origin decision ours,
        // and let nothing (a rejected origin included) send Access-Control-Allow-Origin.
        const rawSetHeader = res.setHeader.bind(res);
        res.setHeader = (name, value) => {
            if (String(name).toLowerCase() !== 'access-control-allow-origin') return rawSetHeader(name, value);
            return allowed ? rawSetHeader(name, value === '*' ? origin : value) : res;
        };
        if (req.method === 'OPTIONS') {
            res.vary('Access-Control-Request-Method');
            const method = req.get('Access-Control-Request-Method');
            if (allowed && (!method || method === 'GET')) {
                rawSetHeader('Access-Control-Allow-Origin', origin);
                rawSetHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
                rawSetHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');
                rawSetHeader('Access-Control-Max-Age', '600');
            }
            return res.sendStatus(204);
        }
        if (allowed) rawSetHeader('Access-Control-Allow-Origin', origin);
        return next();
    });
    // One W3C trace across services (openvibe-shared/trace): calls made while serving a request carry its traceparent.
    require('openvibe-shared/trace').install(app);
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        next();
    });
    // The product home's browser files (the OpenVibe Frame, openvibe-shared/serve) under content-addressed
    // /shared/* URLs from this repo's pinned openvibe-shared; each answer sets its own asset cache policy.
    app.use('/shared', ovServe.handler());
    // Terms, Privacy and DMCA moved with the human site: /terms, /privacy and /dmca answer 301 to
    // OpenVibe.Exchange's own legal pages (see the page map below).
    // Inline images arrive as data URLs; the per-run input cap is enforced again in runs.create.
    app.use(['/api', '/v1', '/v1beta', '/exa'], express.json({ limit: Math.ceil(config.runs.maxInputBytes * 1.5), type: ['application/json', 'application/*+json'] }));

    app.get('/api/health', (_req, res) => {
        res.json({ status: 'ok', service: 'openvibe-ai', version: pkg.version });
    });

    // What AI can make (ai.creation-list@1): every creation that is live now, built from the registered
    // workflows and tasks. Public and cached for five minutes; the Markdown twin is the same list for AI
    // readers and a page that wants plain text. A workflow that is not active leaves the list.
    async function creationList() {
        const [workflows, tasks] = await Promise.all([registry.listWorkflows(), choices ? choices.tasks() : []]);
        return creations.catalogue({ workflows, tasks });
    }
    // Both answers are tagged over what they say, never over when they were made (plan 238): a reader who
    // sends the tag back gets a 304 with no body, so polling an unchanged list moves nothing.
    const sendCreations = (markdown) => [conditional(), async (req, res, next) => {
        try {
            const list = await creationList();
            const generatedAt = new Date(clock.now()).toISOString();
            res.setHeader('Cache-Control', 'public, max-age=300');
            if (markdown || req.query.format === 'markdown') {
                if (notModified(req, res, tagOf(creations.renderMarkdown(list)))) return;
                return res.set('Content-Type', 'text/markdown; charset=utf-8').send(creations.renderMarkdown(list, { generatedAt }));
            }
            return res.json({ creations: list, count: list.length, generated_at: generatedAt });
        } catch (err) { next(err); }
    }];
    app.get('/api/v1/creations', sendCreations(false));
    app.get('/api/v1/creations.md', sendCreations(true));
    // The AI companies OpenVibe sends work to now (server/companies.js): public, cached for five minutes, read by
    // Network's /privacy and the shared How it works page. No key, price, spend or internal name leaves it.
    app.get('/api/v1/ai-companies', require('./companies').companiesRoute({ registry, env, clock, log }));
    // What AI did for OpenVibe in the last 24 completed hours, as counts (server/work-day.js; openvibe.network/ai draws it).
    app.get('/api/v1/work-day', require('./work-day').workDayRoute({ db, clock, log }));
    // The public price table (plan §AB.10, §AB.17): what a GPU hour and an agent desktop cost, read from the
    // providers themselves. Cached for an hour; no token, and nothing here spends anything.
    app.use('/api/v1/prices', require('./api/prices').pricesRouter({ settings, gpuMarket, fetchImpl, clock, log, maxBytes: config.publicReads ? config.publicReads.maxAnswerBytes : undefined }));
    app.get('/llms.txt', async (req, res, next) => {
        try {
            res.setHeader('Cache-Control', 'public, max-age=300');
            res.type('text/plain; charset=utf-8').send(home.llmsTxt({ siteUrl: config.baseUrl, creations: await creationList() }));
        } catch (err) { next(err); }
    });

    // Readiness (openvibe-shared/ready): 503 when the database, the workflows or the Network key
    // fail; provider configuration is optional and degrades it (see observability.js).
    const readiness = createAiReadiness({ db, registry, pool, keys, runs, release: release.release });
    app.get('/api/ready', readiness.handler);
    // Private CLIP precedes Exchange key admission: never create a paid hold, replay record or persisted run.
    require('./api/local-clip').mountLocalClip(app, { auth, config, registry, quotas, machines, log });
    // Opaque Exchange keys are admitted only by the platform middleware; management keeps Network auth.
    const baseAppOrCap = auth.appOrCap.bind(auth);
    auth = { ...auth, appOrCap: (...caps) => {
        const guard = baseAppOrCap(...caps);
        return (req, res, next) => { if (req.exchangePrincipal) { req.principal = req.exchangePrincipal; return next(); } return guard(req, res, next); };
    } };
    const searchLlm = registry && pool ? require('./deep-dive/llm').createLlm({ registry, pool, config, log, clock }) : null;
    const exchangePlatform = require('./platform/router').platform({ db, auth, clock, log, credentials, registry, env, searchFetch, publicBase: config.baseUrl, valkey, llm: searchLlm, webhooks, findProfiles });
    // GET /openapi.json: the public OpenAPI 3.1 document (server/openapi.js); /api/v1/openapi.json redirects here. Its /v1/find
    // profile list is the profiles of the finder that answers /v1/find, so an extra profile given to it is documented too.
    openapi.mount(app, openapi.openapi({ findProfiles: exchangePlatform.search.findProfiles().data.map((p) => p.id) }));
    // Search monitors run on a timer the server starts (server/index.js), never in a test.
    app.locals.searchMonitors = exchangePlatform.monitors;
    app.locals.searchBatches = exchangePlatform.batches;
    app.locals.searchLists = exchangePlatform.lists;
    app.locals.searchResearch = exchangePlatform.research;
    app.use(exchangePlatform.keyMiddleware);
    app.use(exchangePlatform.router);
    // OpenVibe.Exchange's read API (server/api/exchange.js): the public catalog and aggregate usage. Public on
    // purpose — the site and anyone comparing prices reads the same numbers the router ranks on.
    app.use(require('./api/exchange').exchangeRouter({ config, db, registry, pool, quotas, env, clock, presets, receipts, auth, log, ownEndpoints, fetchImpl, share, modelSync }));
    if (modelDiscovery) app.use(require('./api/model-spots').modelSpotsRouter({ discovery: modelDiscovery, auth, registry, log }));
    // What is left on each provider account, read live where the provider publishes it (plan §AB.21): the owner's Setup.
    const providerBalances = require('./providers/balances').createProviderBalances({ registry, creditGrants, vault,
        estimateMaxAgeMs: 2 * ((config.balance && config.balance.intervalMs) || 60 * 60 * 1000), fetchImpl, clock, env, log });
    app.get('/api/v1/admin/console/provider-balances', auth.requireCap(CAPS.configManage), async (req, res) => {
        try { res.set('Cache-Control', 'no-store').json({ providers: await providerBalances.list() }); }
        catch (err) { sendError(res, err, req.ov, log); }
    });
    // The 18+ board's public read API (server/willing/): the measured willingness rates, the published
    // prompt set, and the abliteration tax. Read-only; plan=1 is the dry run and never calls a provider.
    app.use(require('./api/willing').createWillingRouter({ db, willingness, abliterationTax, log }));
    // A person's own endpoint (the Exchange remake, product line 6): the private rent's person API and its
    // OpenAI-compatible proxy. Only the owner's own Network user token reaches it; a service token never does.
    app.use((req,_res,next) => { if (/^\/api\/v1\/exchange\/deployments(?:\/|$)/.test(req.path)) req.url = req.url.replace('/api/v1/exchange/deployments','/api/v1/own-endpoints'); next(); });
    if (ownEndpoints) app.use(require('./api/own-endpoints').createOwnEndpointsRouter({ endpoints: ownEndpoints, auth, config, clock, log }));
    // The public seller API: a standalone OpenAI-compatible server registered by its own https address with the
    // seller's developer key (the design's SDK gap). Its offers join the community router's trust and ledger.
    if (endpoints) app.use(require('./api/seller').sellerRouter({ endpoints, community, webhooks, auth, log }));
    // Exchange webhooks (the plan's "For builders", item 7): a developer registers an https receiver and reads its
    // delivery log. The signature is the one openvibe-sdk/exchange verifies; the receiver URL goes through the guard.
    if (webhooks) app.use(require('./api/webhooks').webhooksRouter({ webhooks, auth, log }));
    // The half-price batches: many prompts submitted at once, answered later (server/batch/).
    if (batches) app.use(require('./api/batches').batchesRouter({ batches, auth, config, clock, log }));
    // The resource index (ADR-048, plan 212): OpenVibe.Services lists AI's batches as ai.batch metadata.
    app.use(require('./api/resources').resourcesRouter({ db, auth, log }));
    // GET /release.json (ADR-016) and POST /release-metrics (open tabs' update reports into /metrics).
    release.mount(app, { registry: metrics.registry });

    // Events → AI (BENCH-11): loopback only, like every service's /internal. Events posts the signed v2
    // delivery; nginx answers 404 for /internal, and a request carrying forwarding headers is not loopback.
    app.use('/internal', (req, res, next) => {
        if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']) {
            return http.sendProblem(res, 404, 'ai.not_found', { ctx: req.ov });
        }
        return next();
    });
    if (benchEvents) app.use(benchEvents.router);
    // D28 observation mode only. This must not change admission, legacy pacing or cash caps.
    if (env.AI_BUDGET_OBSERVE === '1') {
        let budgetAccounts = null;
        try { budgetAccounts = require('./budget/accounts').createBudgetAccounts({ env, fetchImpl, clock }); }
        catch { log.warn('[ai] invalid credit budget observation configuration'); }
        app.get('/internal/budget/accounts', auth.requireCap(CAPS.configManage), async (req, res) => {
            res.set('Cache-Control', 'private, no-store');
            if (!budgetAccounts) return http.sendProblem(res, 503, 'ai.budget_config_unavailable', { ctx: req.ov });
            try { return res.json({ accounts: await budgetAccounts.list() }); }
            catch (err) { sendError(res, err, req.ov, log); }
        });
    }


    // D11 owner settings (openvibe-shared/config): Network's admin proxy, acting for the owner, reads and writes
    // ai.exchange, ai.provider_keys and ai.gpus (the GPU provisioner's marketplace keys and its monthly cap). Loopback only (the /internal guard above), guarded by ai.config.manage; the
    // actor is Network's X-OV-Subject (usr_…), and a secret or x-danger change needs X-OV-Fresh: 1.
    if (settings) {
        if (creditGrants) {
            const express = require('express');
            const creditsRouter = express.Router();
            creditsRouter.use(auth.requireCap(CAPS.configManage));
            creditsRouter.get('/', async (req, res) => {
                try { res.json({ providers: await Promise.all(['anthropic', 'openai'].map(async (provider) => ({ provider, grants: await creditGrants.list(provider), estimate: creditGrants.values().find((x) => x.provider === provider) || null, preference: await creditGrants.preference(provider) }))) }); }
                catch (err) { sendError(res, err, req.ov, log); }
            });
            creditsRouter.post('/', async (req, res) => {
                try {
                    const provider = ['anthropic', 'openai'].includes(String(req.body.provider)) ? String(req.body.provider) : 'anthropic';
                    const grant = await creditGrants.add({ ...req.body, provider_key: provider });
                    creditGrants.poll().catch((err) => log.warn(`[ai] credit estimate failed: ${String(err && err.message || err).slice(0, 180)}`));
                    res.status(201).json({ grant });
                } catch (err) { sendError(res, err, req.ov, log); }
            });
            creditsRouter.put('/preference', async (req, res) => {
                try { res.json({ preference: await creditGrants.setPreference({ enabled: req.body.enabled, floor_usd: req.body.floor_usd, provider_key: ['anthropic', 'openai'].includes(String(req.body.provider)) ? String(req.body.provider) : 'anthropic' }) }); }
                catch (err) { sendError(res, err, req.ov, log); }
            });
            app.use('/internal/provider-credits', creditsRouter);
        }
        if (sessionCookies) {
            const express = require('express'); const cookiesRouter = express.Router();
            cookiesRouter.use(auth.requireCap(CAPS.configManage));
            cookiesRouter.get('/', async (req, res) => { try { res.set('Cache-Control', 'no-store').json({ credentials: await sessionCookies.list('operator', 'owner') }); } catch (err) { sendError(res, err, req.ov, log); } });
            cookiesRouter.post('/', async (req, res) => { try { res.status(201).set('Cache-Control', 'no-store').json({ credential: await sessionCookies.add('operator', 'owner', req.body || {}) }); } catch (err) { sendError(res, err, req.ov, log); } });
            cookiesRouter.delete('/:id', async (req, res) => { try { const gone = await sessionCookies.remove('operator', 'owner', req.params.id); res.status(gone ? 204 : 404).end(); } catch (err) { sendError(res, err, req.ov, log); } });
            cookiesRouter.get('/:id/balance', async (req, res) => { try { res.set('Cache-Control', 'no-store').json({ balance: await sessionCookies.balance('operator', 'owner', req.params.id) }); } catch (err) { sendError(res, err, req.ov, log); } });
            app.use('/internal/provider-session-credentials', cookiesRouter);
        }
        const configRoutes = adminRoutes([settings.exchange, settings.providerKeys.proxy, settings.gpus.proxy,
            settings.servers.proxy, settings.accounts.proxy, settings.decisions.proxy], {
            basePath: '/internal/config',
            requireAdmin: auth.requireCap(CAPS.configManage),
            actor: (req) => {
                const id = String(req.get('x-ov-subject') || '').trim();
                return /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(id) ? { type: 'user', id } : null;
            },
            requireFresh: (req) => String(req.get('x-ov-fresh') || '') === '1',
            log,
        });
        // The Setup tab's Test button (owner-setup design): one cheap authenticated read with the stored key, an answer
        // in one line, never the key (server/owner-inputs.js). Before the config routes, so a Shared
        // release with its own test hook never shadows this one.
        // The owner's saved endpoints (provider_controls, the rows the pool's adapter() reads one by one), for cap_control.
        const capControls = (() => {
            let owner = null;
            return async () => (owner || (owner = require('./owner-config').createOwnerConfig({ db, registry, clock }))).controls();
        })();
        app.use(ownerInputs.testRoute({
            guard: auth.requireCap(CAPS.configManage),
            log,
            now: clock.now,
            resolve: async (namespace, key) => {
                if (namespace === settings.providerKeys.namespace && key.endsWith('.key')) {
                    const provider = await registry.getProvider(key.slice(0, -4));
                    if (!provider || provider.kind === 'stub' || provider.kind === 'whisper' || provider.auth_mode === 'none') return null;
                    const own = require('./vault').get(provider.key);
                    // Which saved revision the test sends, whether the Setup value opened, a staged change and availability.
                    const keyState = await ownerInputs.providerKeyState({ store: settings.providerKeys.store, key, provider, own, pool, registry, search });
                    const name = provider.display_name || provider.key;
                    if (own) return { value: own, source: 'vault', provider, keyState, name };
                    const ref = /^env:([A-Z][A-Z0-9_]{0,63})$/.exec(String(provider.secret_ref || ''));
                    const value = providerSecret(provider, env);
                    return { value, source: value ? (ref ? 'env' : 'vault') : null, env: ref ? ref[1] : null, provider, keyState, name };
                }
                // The GPU marketplaces and the server hosts: one key per host, with the other fields of the
                // same row (a consumer key, a region, an organization) the host asks for.
                if (namespace === settings.gpus.namespace && key.endsWith('.key')) {
                    const host = ownerInputs.hostRow('gpus', key.slice(0, -4));
                    // A host with no public API to read has no test: the hook answers 404, as it does for
                    // a key that has no test at all.
                    if (!host || !host.test) return null;
                    const v = settings.gpus.values();
                    const value = String(v.provider_keys[host.id] || '');
                    const parts = (v.parts && v.parts[host.id]) || {};
                    return { value, source: value ? 'vault' : null, host, origin: host.origin, parts, secrets: [] };
                }
                if (namespace === settings.servers.namespace && key.endsWith('.key')) {
                    const host = ownerInputs.hostRow('servers', key.slice(0, -4));
                    if (!host || !host.test) return null;
                    const v = settings.servers.values();
                    const value = String(v.keys[host.id] || '');
                    const parts = v.parts[host.id] || {};
                    // The other fields of a row are ids (a consumer key, a region, an organization), not
                    // secrets: the answer may name them, the key itself never leaves here.
                    return { value, source: value ? 'vault' : null, host, parts, secrets: [] };
                }
                if (namespace === settings.accounts.namespace && key.endsWith('.key')) {
                    const account = ownerInputs.accountRow(key.slice(0, -4));
                    if (!account) return null;
                    const v = settings.accounts.values();
                    const value = String(v.keys[account.id] || '');
                    const parts = v.parts[account.id] || {};
                    return { value, source: value ? 'vault' : null, account, parts, secrets: [] };
                }
                return null;
            },
            run: async (namespace, key, value, found) => {
                if (found.provider) return ownerInputs.testProviderKey(found.provider, value, { fetchImpl });
                if (found.account) {
                    // Plan item 36: a working account is not cap coverage. The answer says whether any AI provider
                    // sends calls to it, so a spend cap in AI could hold it at all (server/setup/account-caps.js).
                    const out = await ownerInputs.testAccountKey(found.account, value, { fetchImpl, parts: found.parts });
                    // The pool calls a provider at the owner's saved endpoint when there is one (provider_controls), so
                    // both are read; either read failing is unknown, never "none". A healthy test's line always ends
                    // with the cap note, unknown's too, so a failed read never leaves a bare green test.
                    const cap = await readAccountCap(found.account, { listProviders: () => registry.listProviders(), listControls: capControls });
                    return { ...out, message: out.ok ? `${out.message} ${cap.note}` : out.message, cap_control: { state: cap.state, providers: cap.providers, message: cap.message } };
                }
                if (found.host) {
                    // Vast.ai and RunPod were the two the provisioner rented from; their own readers say more.
                    if (found.host.id === 'vast' || found.host.id === 'runpod') {
                        return ownerInputs.testGpuKey(found.host.id, value, { fetchImpl, origin: found.origin });
                    }
                    return ownerInputs.testHostKey(found.host, value, { fetchImpl, parts: found.parts });
                }
                return { ok: false, message: 'There is no test for this key.' };
            },
        }));
        app.use(configRoutes.handle);
    }

    // Operator actions shared by the admin API and the operator console (one implementation, one audit row).
    const ops = createOps({ db, registry, pool, quotas, cache, runs });
    app.use(runsRouter({ choices, runs, registry, auth, config, log }));
    // The one front door for AI calls made outside AI (ai.call-report@1, ai.usage.report): AI prices, dedupes
    // and publishes each as ai.call.recorded@1, so every product's calls land in the same meter.
    app.use(require('./api/usage-calls').usageCallsRouter({ db, pool, config, auth, clock, log }));
    // Deep dives (workflow design.deep_dive): the Exchange feature's API and the Design integration's.
    app.use(require('./api/deep-dives').deepDivesRouter({ config, runs, auth, deepDive, store: deepDive && deepDive.store, capture: deepDive && deepDive.capture, mediaStore, log }));
    // Video analyses (workflow video.analyze): OpenVibe.Video's page, and anyone who may read the video.
    app.use(require('./api/video-analyses').videoAnalysesRouter({ config, runs, auth, videoAnalysis, store: videoAnalysis && videoAnalysis.store, mediaStore, log }));
    app.use(require('./api/orientation').createOrientation({ choices, runs, registry, auth, db, config, log }));
    app.use(actionsRouter({ runs, registry, auth, log }));
    // People's own controls (2026-11-11): one task that turns words into a checked ui.layout@1.
    app.use(require('./api/ui-layout').uiLayoutRouter({ runs, auth, log }));
    // Decisions (2026-11-12; the model list and the escalation of 2026-11-14): closed-set questions about one input,
    // Google's Decisions API first, the router's cheap structured route without it (server/api/decisions.js).
    app.use(require('./api/decisions').decisionsRouter({ runs, auth, db, registry, pool, config, env, fetchImpl, log, clock,
        models: decisionModels, decisions: settings && settings.decisions }));
    app.use(require('./api/compat-extra').compatExtra({ runs, auth, config, log }));
    // The cover kit (server/covers/, 12-11): a cover from a post's screenshots and words, in OpenVibe's house look.
    app.use(require('./covers/routes').coverRoutes({ runs, auth, config, log }));
    // The OpenAI-compatible endpoint (POST /v1/chat/completions, GET /v1/models): runs of ai.complete.
    app.use(require('./api/routing-preview').routingPreview({ auth, registry, pool, config, presets, db, log }));
    app.use(require('./api/openai').openaiRouter({ runs, auth, config, registry, presets, receipts, db, env, credentials, log }));
    // The Anthropic-compatible endpoint (POST /v1/messages, GET /v1/models): runs of ai.messages (Codes C3).
    app.use(require('./api/messages').messagesRouter({ runs, auth, config, registry, presets, receipts, db, env, credentials, log }));
    // The Exchange speech endpoint (POST /v1/audio/speech): runs of ai.speak, metered per character.
    app.use(require('./api/speech').speechRouter({ runs, auth, config, machines, presets, receipts, db, log }));
    app.use(require('./api/audio-lines').audioLinesRouter({ runs, auth, config, presets, receipts, db, mediaStore, log }));
    app.use(require('./api/attribution-quotas').attributionQuotasRouter({ db, quotas, auth, clock, sendError: (res, err, ctx) => sendError(res, err, ctx, log) }));
    if (memory) app.use(require('./memory').memoryRouter({ memory, memoryImport, services: memoryServices, sharing: memorySharing, auth, config, clock, log, sendError: (res, err, ctx) => sendError(res, err, ctx, log) }));
    // Memory M5: the uniform share routes for kind memory-store (and /api/v1/share/people, /api/v1/shared-with-me).
    if (memorySharing) app.use(memorySharing.router());
    if (credentials) app.use(require('./credentials').credentialsRouter({ credentials, auth, registry, sendError: (res, err, ctx) => sendError(res, err, ctx, log) }));
    // The budget of a Codes run token (Codes C3): Codes registers it when it mints the token.
    if (runBudgets) app.use(require('./api/run-budgets').runBudgetsRouter({ runBudgets, auth, log, sendError: (res, err, ctx) => sendError(res, err, ctx, log) }));
    // Community capacity (design: "Offer to the network"): the public offers Exchange lists and the seller's /sell
    // dashboard, an API for Exchange. Nothing here writes an offer; the offer belongs to Network and the Link owner.
    if (community) app.use('/api/v1', require('./api/community').communityRouter({ community, auth, log }));
    app.use(setupRouter({ config, db, registry, pool, runs, auth, settings, search, env, clock, log, fetchImpl, decisionModels, choices }));
    app.use(adminRouter({ config, db, registry, pool, quotas, cache, runs, auth, settings, ops, log }));
    app.use(require('./api/console-data').consoleDataRouter({ db, registry, pool, quotas, cache, runs, ops, auth, clock, fetchImpl, env, gpus, gpuMarket, supply, abuse, priceBook, modelSync, creditGrants, sessionCookies, vault, settings, config, log, choices }));
    // The owner's search rate cards (plan §W.2 step 3): a new price is a draft until the owner activates it,
    // and activating it retires the card it replaces.
    app.use(require('./api/search-rate-cards').searchRateCardsRouter({ db, registry, auth, clock, log }));
    // The operator console moved to OpenVibe.Exchange. Keep the legacy AI paths as permanent redirects;
    // run receipts still use the person-session routes below and the AI JSON admin APIs stay here.
    // Person sessions are separate, read-only and open one run receipt each (server/person-session.js).
    const personSessions = createPersonSessions({ db, config, clock });
    // The person's own AI settings (L36 Y1/Y3): their keys under owner `self`, and their routing preferences. Only
    // the person's Network token or their AI site session (same origin) reaches them; a service token is refused.
    if (credentials && preferences && grants) {
        app.use(require('./me').meRouter({ choices, credentials, preferences, grants, auth, registry, config, clock, log, personSessions, sessionCookies, abuse, spendConsents, sendError: (res, err, ctx) => sendError(res, err, ctx, log) }));
    }
    // GET /api/v1/allowance/:subject (ai.run.create, a first-party service only): the free allowance a person has left
    // today, for a service that acts for them. Actor checks a turn fits before it starts one on the free AI, so a turn
    // that cannot finish never burns the person's tokens (plan §AD.17; 11-17: two probe turns spent 22k tokens, no answer).
    // A third-party app, even with the capability, is refused: what a person used is not an app's to read.
    app.get('/api/v1/allowance/:subject', auth.requireCap('ai.run.create'), async (req, res) => {
        try {
            const subj = req.principal && req.principal.subject;
            if (!subj || subj.type !== 'service') throw new AiError(403, 'capability.denied', 'only a first-party service reads a person\'s allowance');
            const subject = String(req.params.subject || '');
            if (!/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject)) throw new AiError(404, 'allowance.not_found', 'no allowance for that subject');
            const allowance = abuse && typeof abuse.allowanceOf === 'function' ? await abuse.allowanceOf(subject) : null;
            res.set('Cache-Control', 'no-store').json({ subject, allowance });
        } catch (err) { sendError(res, err, req.ov, log); }
    });
    // The person's human settings moved to Exchange; keep the JSON API here for first-party clients.
    app.use('/you', (req, res) => res.redirect(301, `${config.exchangeUrl}/privacy/keys${req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : ''}`));
    app.use('/console', (req, res) => res.redirect(301, `${config.exchangeUrl}${req.originalUrl}`));
    app.get('/auth/login', (req, res) => res.redirect(301, `${config.exchangeUrl}/auth/login${req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : ''}`));
    // Person sign-in for /runs/:id shares the console SSO router, but the legacy operator pages are intercepted above.
    app.use(consoleRouter({ config, db, registry, env, clock, fetchImpl, log, personSessions }));
    app.use(runPageRouter({ runs, personSessions, log }));

    // ── The public pages moved to OpenVibe.Exchange (2026-11-07) ────
    // ai.openvibe.services keeps the API and a run's receipt. Every human page it used
    // to serve answers 301 to its Exchange home: the page map is exact, an unknown human path goes to the home,
    // and no API path is ever redirected. The site's page list, price page, update log, legal pages and
    // crawl artifacts moved with it.
    const EXCHANGE = config.exchangeUrl;
    // A moved address keeps its query, and an old page asked for as Markdown (?format=markdown or Accept: text/markdown,
    // the twin forms it answered before the move) goes to its Exchange twin, not to the HTML page.
    const queryOf = (req) => (req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '');
    // Accept counts only when the client prefers Markdown to HTML, as Exchange decides it (server/app.js there): a
    // refusal (text/markdown;q=0) or a lower weight than HTML (text/html, text/markdown;q=0.1) gets the HTML page.
    const wantsTwin = (req) => req.query.format === 'markdown' || Boolean(req.get('accept') && req.accepts(['text/html', 'text/markdown']) === 'text/markdown');
    // A moved page is short and public (server/agent-files.js); one that switches on Accept says so in Vary.
    const moved = (to, twin) => (req, res) => {
        if (twin) res.vary('Accept');
        res.set('Cache-Control', agentFiles.PAGE_CACHE).redirect(301, `${EXCHANGE}${twin && wantsTwin(req) ? twin : to}${queryOf(req)}`);
    };
    app.get('/', (req, res) => {
        res.vary('Accept');
        // The home has three answers, so the three formats are weighed together: a separate HTML-against-Markdown
        // comparison let a wildcard pick Markdown for a client that put text/plain first and refused HTML
        // (text/plain, text/html;q=0, */*;q=0.1). On a tie the curl index wins, so */* stays plain text; ?format=markdown
        // still overrides Accept.
        const pick = req.accepts(['text/plain', 'text/html', 'text/markdown']);
        const markdown = req.query.format === 'markdown' || pick === 'text/markdown';
        const html = !markdown && pick === 'text/html';
        if (html || markdown) {
            res.set('Cache-Control', agentFiles.PAGE_CACHE);
            return res.redirect(301, `${EXCHANGE}${markdown ? '/index.md' : '/'}${queryOf(req)}`);
        }
        return textIndex(req, res);
    });
    // The text index for curl: a fixed name, so the short rule and a 304 for a reader who has it (server/agent-files.js).
    const textIndex = agentFiles.namedFile('text/plain; charset=utf-8', () => [
        'OpenVibe.AI: providers, models, routing, versioned prompt templates and workflows, runs, citations, scoped cache, quotas and audit.',
        '',
        'The public pages (home, prices and latency, the changelog, the FAQ) are OpenVibe.Exchange now:',
        `${EXCHANGE}/`,
        '',
        'POST /api/v1/runs {workflow, input, target?, idempotency_key}   run a workflow (?wait=ms)',
        'GET  /api/v1/runs/:id    POST /api/v1/runs/:id/cancel|retry',
        'POST /api/v1/{chat,generate,summarize,classify,extract,enrich,embed}',
        'GET  /api/v1/workflows | templates | routes | providers | models | quotas | usage | audit',
        'GET  /api/v1/creations      what AI can make (public, cached, CORS open); .md for Markdown',
        'GET  /llms.txt              the same catalogue for AI readers',
        'GET  /api/health, /api/ready, /release.json',
        'GET  /runs/:id  your run receipt (OpenVibe.Network sign-in; your own runs only)',
        `GET  ${EXCHANGE}/privacy/keys   your own provider keys and session cookies`,
        `GET  ${EXCHANGE}/console        owner-only AI operator console`,
        '',
        'Callers authenticate with OpenVibe.Network tokens (audience openvibe.ai): first-party service tokens, or a',
        "developer app's token (ai.app.run) on the six direct operations and GET /api/v1/runs/:id.",
        'Developer apps: https://openvibe.services/projects',
        'AI output is a draft/evidence package attributed to a workflow, model and run, never to a person.',
        '',
        'Source: https://github.com/OpenVibers/OpenVibe.AI',
        '',
    ].join('\n'));
    // The exact page map. A Markdown twin points at its Exchange twin, not at the HTML page.
    app.get('/stats', moved('/models', '/models.md'));
    app.get('/updates', moved('/status', '/status.md'));
    app.get('/index.md', moved('/index.md'));
    app.get('/stats.md', moved('/models.md'));
    app.get('/updates.md', moved('/status.md'));
    for (const p of ['/terms', '/privacy', '/dmca', '/sitemap.xml', '/llms-full.txt']) app.get(p, moved(p));

    // Discovery: the human site is Exchange, so this origin asks crawlers to leave it alone and names the map
    // that matters. Machine routes (the API, release.json, a run's receipt) are not crawled anyway.
    app.get('/robots.txt', agentFiles.namedFile('text/plain; charset=utf-8', () => `User-agent: *\nAllow: /llms.txt\nAllow: /api/v1/creations\nAllow: /api/v1/creations.md\nDisallow: /\nDisallow: /runs\nDisallow: /console\nDisallow: /auth/\nDisallow: /api/\n\n# The human site is OpenVibe.Exchange; the API stays here.\nSitemap: ${EXCHANGE}/sitemap.xml\n`));

    // A browser asking for a page that is not here goes to the same path on Exchange: the human site moved, so a
    // stale link lands on the page of that name, and a page that never existed is Exchange's honest 404 (11-12: sending
    // every miss to the home was a soft 404 the release browser check failed on). An API or session path still answers
    // as it did (the Gemini /v1beta and Exa /exa API paths included). HEAD is answered as GET is, so a link checker or crawler probing an old address sees the same move.
    // Case-insensitive, as Express's own routing is: /API/v1/… reaches the API handlers, so a mixed-case miss is an API miss too.
    const MACHINE_PATH = /^\/(?:api|v1|v1beta|exa|internal|metrics|shared|release\.json|release-metrics|auth|console|runs|favicon\.ico|robots\.txt)(?:\/|$)/i;
    app.use((req, res) => {
        if ((req.method === 'GET' || req.method === 'HEAD') && !MACHINE_PATH.test(req.path) && req.accepts(['application/json', 'text/html']) === 'text/html') {
            return res.redirect(301, `${EXCHANGE}${req.originalUrl.startsWith('/') ? req.originalUrl : '/'}`);
        }
        return http.sendProblem(res, 404, 'ai.not_found', { detail: `no route ${req.method} ${req.path}`, ctx: req.ov });
    });

    // AI's own codes for a miss and a bad body (openvibe-sdk/service jsonErrors() would answer not_found and
    // request.invalid_json); everything else goes through sendError (openvibe-sdk/service): 500 ai.internal.
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        if (err.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'input.bad_json', { detail: 'request body is not valid JSON', ctx: req.ov });
        if (err.type === 'entity.too.large') return http.sendProblem(res, 413, 'input.too_large', { detail: 'request body too large', ctx: req.ov });
        if (res.headersSent) { log.error(`[app] ${req.method} ${req.path}: ${err.stack || err}`); return res.end(); }
        return sendError(res, { stack: `${req.method} ${req.path}: ${err.stack || err}` }, req.ov, log);   // never the error's own status: a 500
    });

    app.locals.metrics = metrics;
    return app;
}

module.exports = { createApp };
