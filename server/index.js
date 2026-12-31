'use strict';
/**
 * OpenVibe.AI entry point.
 *
 *   node server/index.js            (systemd: openvibe-ai.service)
 *
 * start() is also what the tests use: it takes a config (server/config.js load()) plus injectable
 * clock/fetch/env/log, and returns handles to every part so they can be driven directly.
 */
const { load } = require('./config');
const { openDb, openReviewDb } = require('./db');
const { createRegistry } = require('./registry');
const { createProviderPool } = require('./providers');
const { createBenchEvidence } = require('./bench/evidence');
const { createBenchEvents } = require('./bench/events');
const accountDataLib = require('./account-data');
const { createNetworkSender, startSubscriptions } = require('openvibe-sdk/account-data');
const { createFetcher } = require('./fetcher');
const { createEngine } = require('./workflows/engine');
const { createCache } = require('./cache');
const { createQuotas } = require('./quota');
const { createRunBudgets } = require('./run-budgets');
const { createFreeAllowance } = require('./free-allowance');
const { createTiers } = require('./govern');
const { createRuns } = require('./runs');
const taskKindCaps = require('./setup/caps');
const { seed } = require('./workflows/seed');
const { createAuth, createNetworkKeys } = require('./auth');
const { jwksClient } = require('openvibe-sdk/auth');
const schemas = require('./schemas');
const { createApp } = require('./app');
const { AiError } = require('./util');
const { gracefulStop, telemetry } = require('openvibe-sdk/service');
const { createPgTelemetrySink, startTelemetryRetention } = require('openvibe-sdk/telemetry');

async function start({ searchFetch = null, config, db: givenDb = null, clock = { now: () => Date.now() }, fetchImpl = globalThis.fetch, env = process.env, log = console, listen = true, credentialFetch = null, valkey = null, research = null, search: givenSearch = null, capture: givenCapture = null, deepDive: givenDeepDive = null, deepDiveFetch = null, deepDiveReader = null, machineModels = null, variantEvidence = null, community: givenCommunity = null, communityEndpoints: givenEndpoints = null, webhooks: givenWebhooks = null, abuse: givenAbuse = null, memoryTransport = null, memoryLookup = null, ownerNotify = null, mediaStore: givenMediaStore = null, videoAnalysis: givenVideoAnalysis = null, spawnImpl = null } = {}) {
    config = config || load(env);
    schemas.configure(config.schemaCache);
    // PostgreSQL (ADR-035): opened and migrated here unless the caller (a test) hands in a migrated handle.
    const db = givenDb || await openDb(config, { log });
    const registry = createRegistry(db, { clock, env });
    // AI Exchange F: Billing Credits for paid managed inference (AI_CREDITS, off). The manager is created when the
    // flag is on, including when an owner turns it on live (D11 onExchange below); runs use the facade.
    let credits = null;
    const communityRef = { current: null };
    // Who records Billing's answer to a settle the durable queue delivered later (the own endpoints, below).
    const settledListeners = [];
    const onSettled = async (row, answer) => { for (const fn of settledListeners) await fn(row, answer); };
    function ensureCredits() {
        const testers = config.credits && Array.isArray(config.credits.testers) ? config.credits.testers : [];
        if (credits || !(config.credits && (config.credits.enabled || testers.length))) return credits;
        credits = require('./credits').createCredits({ config, db, registry, env, fetchImpl, clock, log, networkUrl: config.networkInternalUrl,
            onSettled,
            settledHook: (info) => {
                if (!communityRef.current) throw new Error('community settlement hook is not ready');
                return communityRef.current.markSpendable(info);
            } });
        if (credits && !(config.modelCatalog && config.modelCatalog.enabled)) {
            log.warn('[credits] AI_CREDITS is on but AI_MODEL_CATALOG is off: no offer declares managed access, so no request is charged');
        }
        if (credits && listen && config.nodeEnv !== 'test') credits.startSettlements();
        // Past rows marked sent before failed promotions became recoverable: replay their settles against
        // Billing evidence once at boot so any earning still pending from a landed charge flips.
        if (credits && listen && config.nodeEnv !== 'test' && typeof credits.reconcileSettlements === 'function') {
            credits.reconcileSettlements().catch(() => {});
        }
        return credits;
    }
    // D11 owner settings: ai.exchange and ai.provider_keys on openvibe-shared/config. The provider-key store also
    // refreshes the synchronous vault cache, and its one-time migration runs before any provider is built.
    const settings = await require('./settings').createSettings({ db, config, registry, clock, env, log, fetchImpl, onExchange: () => ensureCredits() });
    // The GPU provisioner (the design's "OpenVibe GPUs"): it is off until the owner has set a marketplace
    // API key and a monthly cap in the owner settings (ai.gpus). The reconciler rents, health-checks and
    // scales the instances to zero; it never spends past the cap.
    const gpus = require('./gpu/provisioner').createGpuProvisioner({ db, registry, settings, clock, fetchImpl, env, log });
    // The owner's GPU supply plans (server/platform/supply.js): fixed per-token prices and the ceilings of the host
    // they are approved for. Live supply is an explicit per-model switch; its tick places launch requests only,
    // and the provisioner below still checks the key, the monthly cap and the reservation before it rents.
    const supply = require('./platform/supply').createSupply({ db, registry, clock, gpus, log });
    // The public GPU marketplace prices (server/gpu/market.js): a due-based public-page reader for the console's
    // supply view. It never signs in or rents; a failed source keeps its last reading, marked stale.
    const gpuMarket = require('./gpu/market').createGpuMarket({ db, config, clock, fetchImpl, log });
    const vault = require('./vault').createVault({ settings, clock, log });
    await require('./vault').migrate({ db, config, settings, log }).catch((err) => log.warn(`[Vault] migration failed: ${err.message}`));
    await vault.load().catch((err) => log.warn(`[Vault] ${err.message}`));
    // A person's own machine as their model (server/machines.js), shared with community offers: both reach a machine
    // only through OpenVibe.Bot's bot.machine.ai.
    const machines = machineModels || require('./machines').createMachineModels({ config, env, fetchImpl });
    // Community AI offers (the design's "Offer to the network"; plan E4): read Network's user-owned offers, verify a
    // machine before traffic, and keep its seller ledger. Empty without a Network service secret or Bot.
    // A community endpoint (the design's SDK gap) is registered here with the seller's own developer key and reached
    // through the egress guard; it joins the same offer list, verification and ledger.
    const endpoints = givenEndpoints || (config.community.endpoints && config.community.endpoints.enabled === false
        ? null
        : require('./community/endpoints').createEndpointOffers({ db, config, env, clock, fetchImpl, log }));
    // Exchange webhooks (the plan's "For builders", item 7): the receivers a developer registers, the signed
    // deliveries of usage/earnings/offer.down, and the retry worker. A row per delivery; the worker is off in tests.
    const webhooks = givenWebhooks || require('./exchange/webhooks').createWebhooks({ db, config, clock, log });
    const community = givenCommunity || require('./community').createCommunity({ db, config, env, machines, endpoints, clock, fetchImpl, log });
    communityRef.current = community;
    // Plan E5: the free tier's allowance by trust, device and network signals, proof of work and anomaly throttling.
    const reviewDb = !givenDb && !givenAbuse ? openReviewDb(config, { log }) : null;
    const abuse = givenAbuse || require('./abuse').createAbuse({ db, reviewDb, config, env, clock, fetchImpl, log, registry, community });
    // BENCH-11: Bench's ratings as routing evidence, and the opted-in tie rule inside placement.
    const bench = createBenchEvidence({ db, registry, config, clock, fetchImpl, log });
    // Network owns the 18+ account flag; the adult tier checks it before placement.
    const adultStatus = require('./policy/adult-status').createAdultStatus({ config, env, fetchImpl, clock, log });
    // The price book's off-peak windows (BA1): what a provider's own price is inside the hours it publishes.
    // The router reads them to know when a provider is at its off-peak price (server/providers/tiers.js).
    const offPeak = require('./pricebook/offpeak').createOffPeak({ db, clock });
    const creditGrants = require('./providers/credit-grants').createCreditGrants({ db, env, fetchImpl, clock });
    const sessionCookies = require('./session-cookies').createSessionCookies({ db, config, clock });
    // The owner's inference configuration: one read for the router's economy switches and the runs'
    // answer cache and batch decisions (server/owner-config.js).
    const ownerConfig = require('./owner-config').createOwnerConfig({ db, registry, clock });
    // Auto's decision step (plan 16d): one calibrated question before openvibe/auto picks a cheaper model. OFF unless
    // AI_AUTO_DECISIONS=1, and then it asks only when the gemini provider is active and does not train on inputs.
    const autoDecision = !/^(1|true|on)$/i.test(env.AI_AUTO_DECISIONS || '') ? null : require('./routing/auto-decision').createAutoDecision({
        db, clock, log, decider: require('./api/decisions').createGeminiDecider({ db, registry, env, fetchImpl, log, now: () => clock.now() }),
        explore: Number.isFinite(Number(env.AI_AUTO_EXPLORE)) && env.AI_AUTO_EXPLORE !== '' ? Math.min(0.2, Math.max(0, Number(env.AI_AUTO_EXPLORE))) : 0.05,
    });
    const pool = createProviderPool({ db, registry, config, clock, fetchImpl, env, log, credentialFetch, machineModels: machines, community, bench, variantEvidence, adultStatus, offPeak, creditGrants, ownerNotify, ownerConfig, autoDecision });
    // An open balance/auth circuit that was persisted by an earlier process is announced once (notified_at dedupes).
    if (listen && config.nodeEnv !== 'test') pool.notifyOpenCircuits().catch((err) => log.warn(`[ai] owner alerts: ${err && err.message}`));
    // The hourly provider balance probe (server/providers/balance.js): a gauge for the operator alert, started
    // only when the service listens (never in tests) and off under a restore drill.
    const balance = require('./providers/balance').createBalanceProbe({ registry, config, env, fetchImpl, clock, log });
    // T6 step 8: the SaaS tier budgets on openvibe-sdk/govern in Valkey (server/govern.js); off unless AI_GOVERN_TIERS=1.
    const tiers = createTiers({ config, valkey, clock, log });
    // §2.1.8: the provider free allowance per subject, priced off the pool's own rate cards (server/free-allowance.js);
    // with the tiers on, its counter is in their Valkey store.
    const freeAllowance = createFreeAllowance(db, { cardsFor: pool.rateCardsFor, clock, store: tiers.freeStore, bonusFor: (subject) => community.kudosBonus(subject) });
    const quotas = createQuotas(db, { clock, registry, freeAllowance, tiers, onUsage: pool.forgetUsage });
    // The budget a Codes run token carries (Codes C3), and what that run has spent.
    const runBudgets = createRunBudgets(db, { clock });
    const cache = createCache(db, { clock });
    const fetcher = createFetcher(config);
    // Pictures into Media for the image task (server/media-store.js): one tenant, the owner's namespace.
    const mediaStore = givenMediaStore || require('./media-store').createMediaStore({ config, env, fetchImpl, log });
    // MegaSource (server/research/): the DeepSeek key resolves by name from this environment; tests hand in their own.
    const researcher = research || require('./research').createResearch({ config: config.research, env, log });
    // Exchange's search engines (server/search/): the deep dive's web, picture and icon searches. It shares the
    // same guarded fetch as the platform API; a test hands in its own.
    const search = givenSearch || require('./search').createSearch({
        ...(searchFetch ? { fetchImpl: searchFetch } : {}), now: () => clock.now(), registry, env, publicBase: config.baseUrl,
        // The search breaker is shared between the processes of the service (server/search/circuit.js).
        ...(valkey ? { valkey } : {}),
        // The versioned rate cards live in the database (plan §W.2 step 3).
        db,
    });
    // The capture worker: AI_CAPTURE_URL points at the openvibe-ai-capture unit; unset runs the same capture in
    // this process (tests and a small install). Screenshots land in Media private to the run's owner.
    const localCapture = givenCapture || require('./capture').createCapture({ config, env, log, upload: (o) => mediaStore.put({ ...o, visibility: 'private' }) });
    const captureClient = givenCapture || require('./capture/client').createCaptureClient({ config, env, fetchImpl, log, local: localCapture });
    const deepDive = givenDeepDive || require('./deep-dive').createDeepDive({ config, db, clock, log, registry, pool, research: researcher, search, capture: captureClient, mediaStore, fetcher, sourceFetch: deepDiveFetch, reader: deepDiveReader });
    // The video analysis (workflow video.analyze): ffprobe and ffmpeg on this host, the speech and vision routes,
    // and one model that writes the chapters, the summary and the named things with their times.
    const videoAnalysis = givenVideoAnalysis || require('./video-analysis').createVideoAnalysis({ config, db, clock, log, registry, pool, mediaStore, fetcher, spawnImpl, fetchImpl });
    const engine = createEngine({ registry, pool, fetcher, quotas, config, log, db, clock, mediaStore, research: researcher, deepDive, videoAnalysis });
    // ai.run.* to OpenVibe.Events through the outbox (server/events.js); before recovery, so its failures are announced.
    require('./events').init(db, { log });
    // platform.usage-sample@1 readings to OpenVibe.Billing through their own outbox (server/usage-samples.js).
    require('./usage-samples').init(db, { ...config.billing, clientId: config.console.clientId, networkUrl: config.networkInternalUrl, log });
    // ai.preferences (read) and ai.usage_summary (written): Network user modules (server/user-modules.js).
    const userModules = require('./user-modules').createUserModules({ db, config, env, fetchImpl, clock, log });
    // A person's own provider keys (WS-O task 2; L36 Y1): stored by the service holding their consent, or by the
    // person themselves (owner `self`), used by their runs only. The test seam (a fake fetch) is for tests; production
    // reaches a custom endpoint through the guarded fetcher's egress rules.
    // L55 C3: the apps a person allows to use their own key (per app, per provider or for all). The person's
    // choice; nothing uses a person's key without it.
    const grants = require('./key-grants').createKeyGrants({ db, clock });
    const credentials = require('./credentials').createCredentials({ db, config, clock, fetchImpl: credentialFetch, grants });
    // A person's ai.preferences (L36 Y3): only_my_keys, free_first, a price ceiling and a default model per kind.
    const preferences = require('./person-preferences').createPreferences({ db, clock });
    // The Exchange's routing presets and the receipts of the answered requests (server/exchange/).
    const presets = require('./exchange/presets').createPresets({ db, clock, log });
    const receipts = require('./exchange/receipts').createReceipts({ db, clock, log });
    const measuredMetrics = require('./exchange/metrics-rollup').createMetricsRollup({ db, registry, clock, log,
        retentionDays: config.runs.retentionDays, enabled: config.nodeEnv !== 'test' && !/^(1|true)$/i.test(env.AI_DRILL || '') });
    const observedHourly = require('./exchange/observed-hourly').createHourlyRollup({
        db, raw: require('./exchange/observed').createObserved({ db, clock }).raw, clock, log,
        enabled: config.nodeEnv !== 'test' && !/^(1|true|yes|on)$/i.test(env.AI_DRILL || ''),
    });
    const observations = require('./exchange/metrics-observations').createObservations({ db, registry, clock, log,
        catalog: require('./exchange/catalog').createCatalog({ db, registry, pool, config, env, clock }),
        enabled: config.nodeEnv !== 'test' && !/^(1|true)$/i.test(env.AI_DRILL || '') });
    // The weekly real-traffic share (stage B8): the public read stores the week; the housekeeping pass
    // publishes it even when nobody reads it, before the receipts it came from are pruned.
    const share = require('./exchange/share').createShare({ db, clock, log, k: config.trafficShare.k });
    const { createRatings, createCategoryModel } = require('./choices/ratings');
    const choicesCatalog = require('./exchange/catalog').createCatalog({ db, registry, pool, config, env, clock });
    const choices = require('./choices').createChoices({
        db, registry, preferences, credentials, machines, adultStatus, clock, catalog: choicesCatalog,
        ratings: createRatings({ fetchImpl, clock }),
        categoryModel: config.nodeEnv === 'test' ? undefined : createCategoryModel({ catalog: choicesCatalog, registry, fetchImpl, clock, benchUrl: config.bench?.url }),
    });
    await choices.seed();
    const projectSecrets = require('./project-secrets').createProjectSecrets({ config, env, fetchImpl });
    ensureCredits();
    // A stable facade: the store may create the Credits manager after boot (AI_CREDITS turned on live), and the runs
    // keep the same object. enabled is the live flag, so turning Credits off stops new holds at once.
    const creditsRef = {
        get enabled() { return Boolean(credits && config.credits && config.credits.enabled); },
        // On for everyone, or this person is one of the owner's testers (Charge Credits for these people first).
        enabledFor(subject) {
            if (!credits || !config.credits) return false;
            if (config.credits.enabled) return true;
            return typeof subject === 'string' && Array.isArray(config.credits.testers) && config.credits.testers.includes(subject);
        },
        get accessOf() { return credits ? credits.accessOf : require('./credits').accessOfProvider; },
        get manager() { return credits; },
        begin(o) {
            if (!credits) throw new AiError(503, 'billing.unavailable', 'Billing Credits is not configured on this service');
            return credits.begin(o);
        },
        // BA2: the balance check a batch asks before the provider is given the work.
        async probe(o) {
            if (!credits) return { ok: true, skipped: 'no credits' };
            return credits.probe(o);
        },
        pendingSettlements() { return credits ? credits.pendingSettlements() : Promise.resolve([]); },
        drainSettlements(o) { return credits ? credits.drainSettlements(o) : Promise.resolve({ skipped: 'disabled' }); },
        startSettlements() { return credits ? credits.startSettlements() : null; },
        stopSettlements() { return credits ? credits.stopSettlements() : undefined; },
    };
    // A person's own endpoint (the design's product line 6): a private rent on the same GPU provisioner, with a
    // Billing hold before it starts and the exact seconds settled when it stops. It is off until the owner has
    // a GPU key and a monthly cap AND Balance billing is on; the public status says which one is missing.
    const ownEndpoints = require('./gpu/endpoints').createOwnEndpoints({ db, gpus, credits: creditsRef, config, clock, fetchImpl, log,
        // Billing's public price list: the most GPU margin the own-endpoints status may show and a rent's hold may take.
        priceBook: require('./price-book').createPriceBook({ billingUrl: config.credits && config.credits.billingUrl, fetchImpl, clock, log }) });
    gpus.attachEndpoints(ownEndpoints);
    settledListeners.push((row, answer) => ownEndpoints.settledLater(row, answer));
    // BA3: the runs and the batcher need each other (a batch-class run is created first, then queued), so
    // the runs hold this facade and the batcher fills it in below, before any request can arrive.
    const batchRef = {};
    // "You start it, your Vibes pay" (12-11): who let which service spend their Vibes on AI (server/spend-consents.js).
    const spendConsents = require('./spend-consents').createSpendConsents({ db, clock });
    const shadowLineage = env.AI_D28_SHADOW_LINEAGE === '1'
        ? require('./budget/shadow-lineage').createShadowLineage({ db }) : null;
    const runs = createRuns({ choices, db, registry, engine, shadowLineage, cache, quotas, config, clock, log, userModules, credentials, preferences, tiers, projectSecrets, pool, runBudgets, credits: creditsRef, community, presets, receipts, abuse, webhooks, batch: batchRef, spendConsents, ownerConfig, caps: taskKindCaps,
        // BA2: a run that waits for a provider's batch answer is not interrupted by a restart: it stays
        // queued until the batcher finishes it (the provider is still working on it).
        // A deep dive whose run ends without its worker (a restart, a shutdown or a cancel while queued) ends its own
        // row too, and says so (server/deep-dive/).
        onEnded: (row) => (deepDive && typeof deepDive.runEnded === 'function' ? deepDive.runEnded(row) : null),
        batchWaiting: async (runId) => {
            const row = await db.prepare("SELECT 1 AS one FROM batch_queue WHERE run_id = ? AND status IN ('queued', 'submitted', 'settling') LIMIT 1").get(runId).catch(() => null);
            return Boolean(row);
        } });
    await seed({ registry, quotas, config, env, db });
    // The seed creates or moves providers from the environment: publish their origins (the schema and every key's
    // bind follow), so a key is bound to the host it is for from the first boot.
    await settings.providerKeys.syncOrigins({ actor: { type: 'service', id: 'ai' }, reason: 'providers seeded' })
        .catch((err) => log.warn(`[config] provider origins: ${err.message}`));
    const interrupted = await runs.recoverInterrupted();
    if (interrupted) log.warn(`[ai] marked ${interrupted} interrupted run(s) failed (run.interrupted); callers can retry them`);
    // Dives a release before this one left waiting after their run had ended: they end now, and say so.
    if (deepDive && typeof deepDive.endStranded === 'function') {
        const stranded = await deepDive.endStranded().catch((err) => { log.warn(`[deep-dive] stranded dives not ended: ${err && err.message}`); return 0; });
        if (stranded) log.warn(`[deep-dive] ended ${stranded} dive(s) whose run had already ended`);
    }

    // The Network signing keys live in the SDK's process-wide JWKS client (one per URL): freshness,
    // last-good-keys, backoff and rotation are its job. A pinned PEM never fetches. Not started under
    // NODE_ENV=test (tests pin a PEM or point the URL at a stub and let the client fetch on first use).
    const keys = createNetworkKeys({ config });
    const auth = createAuth({ config, log });
    // The person's memory (Memory M2a): sealed item text, the profile cache and the agent-read audit.
    const memory = require('./memory').createMemory({ db, config, clock, log, registry, pool });
    // The cloud import (Memory M3): parse an export into a sealed, two-hour preview. No note goes to the store
    // until the person chooses it.
    const memoryImport = require('./memory/import').createMemoryImport({ memory, db, config, clock, log });
    // The store's own maintenance (Memory M2c/M3): owner by owner, with a per-run cap, and the expired import
    // drafts. It is off in test mode and off while a provider is in a drill (server/memory/jobs.js).
    const memoryJobs = require('./memory/jobs').createMemoryJobs({ memory, memoryImport, config, clock, log, registry });
    // Memory M5: the memory services with the person's own key (mem0, Letta, Zep), and the store's team sharing.
    // Sharing is null when this deployment has no Network client secret or Events URL; its routes answer 503.
    const memoryServices = require('./memory/services').createMemoryServices({ db, config, clock, log, memory, transport: memoryTransport, lookup: memoryLookup });
    const memorySharing = require('./memory/sharing').createMemorySharing({ db, config, env, clock, log, fetchImpl });
    // The living price book (plan E1): the weekly job that reads every catalogued provider's own price listing and
    // keeps the price the router charges in step with it. A change of more than 20% waits for the owner on the
    // operator console. Off in test mode (the tests replay the recorded listings) and off under a drill.
    const priceBook = require('./pricebook').createPriceBook({ db, registry, config, clock, log, offPeak });
    const modelSync = require('./providers/model-sync').createModelSync({ db, registry, env, fetchImpl, clock, log, providerPool: pool });
    const modelDiscovery = require('./providers/model-discovery').createModelDiscovery({ db, registry, fetchImpl, clock, log });
    // The measured refusal rates (server/refusal/): the weekly job that asks every offer the same published,
    // harmless questions and publishes how often it refused them. Due-based, like the price book.
    const refusal = require('./refusal/job').createRefusalJob({ db, registry, pool, config, env, clock, log });
    // The 18+ board (server/willing/): the willingness rates and the abliteration tax. Both are
    // owner-budget jobs, default off; plan() is the dry run that spends nothing.
    const willingness = require('./willing/job').createWillingnessJob({ db, registry, pool, config, env, clock, log, adultFor: adultStatus.adultFor });
    const abliterationTax = require('./willing/abliteration').createAbliterationTax({ db, pool, config, clock, log, adultFor: adultStatus.adultFor });
    // The native batcher (BA2): the providers' own batch APIs, behind one queue.
    const batcher = require('./batch/batcher').createBatcher({ db, runs, registry, credits: creditsRef, config, clock, log, env, fetchImpl });
    // BA3: a batch-class run asks the batcher where it may wait, and hands its own run to the queue.
    batchRef.planRun = batcher.planRun;
    batchRef.enqueueRun = batcher.enqueueRun;
    // The half-price batches (server/batch/): many prompts, answered later, billed through Billing.
    const batches = require('./batch/service').createBatchService({ db, runs, registry, community, priceBook: offPeak, batcher, config, clock, log });
    batcher.attach(batches);
    // A run cancelled before it was sent closes its customer batch item at once, uncharged.
    batchRef.runCancelled = (runId) => batches.closeCancelledRuns(runId);
    // The Events consumer side: a signed bench.rating.changed webhook, subscribed at boot (server/bench/events.js).
    const accountData = accountDataLib.create({ db, log, memory, runs, config });
    const accountSend = env.OV_OAUTH_CLIENT_SECRET ? createNetworkSender({
        networkInternalUrl: config.networkInternalUrl, clientId: config.console.clientId,
        clientSecret: env.OV_OAUTH_CLIENT_SECRET, fetch: fetchImpl,
    }) : null;
    const benchEvents = createBenchEvents({ bench, accountData, accountSend, config, log, fetchImpl, clientSecret: env.OV_OAUTH_CLIENT_SECRET });
    // The models that can answer decisions (2026-11-14): one list, read from the catalogue and cached for ten minutes.
    const decisionModels = require('./decisions/models').createDecisionModels({ db, registry, pool, config, env, clock, log });
    const app = createApp({ machines, spendConsents, choices, searchFetch, config, db, registry, pool, quotas, cache, runs, auth, keys, env, clock, fetchImpl, log, credentials, preferences, grants, vault, settings, benchEvents, runBudgets, memory, memoryImport, memoryServices, memorySharing, community, endpoints, webhooks, presets, receipts, balance, creditGrants, sessionCookies, gpus, gpuMarket, supply, abuse, priceBook, modelSync, modelDiscovery, ownEndpoints, refusal, willingness, abliterationTax, batches, share, deepDive, videoAnalysis, mediaStore, search, valkey, decisionModels });
    let jwks = null;
    let keyLoaded = Promise.resolve(null);
    if (!keys.pinned && config.nodeEnv !== 'test') {
        jwks = jwksClient(config.networkJwksUrl, { log, fetch: fetchImpl }).start();
        keyLoaded = jwks.keys().catch(() => null);   // resolves once the first fetch is done (null if it failed)
    }

    const housekeeping = setInterval(async () => {
        try {
            const pruned = await runs.prune();
            // The receipts go with the runs they belong to (the same retention window).
            await receipts.prune(config.runs.retentionDays, clock.now());
            const expired = await cache.prune();
            // Billing readings never sent go with their runs (server/usage-samples.js expireUnsent).
            const lapsed = await require('./usage-samples').expireUnsent(db, { days: config.runs.retentionDays, now: clock.now() });
            const abusePruned = await abuse.prune();
            if (pruned || expired || lapsed) log.log(`[ai] retention: ${pruned} old run(s), ${expired} expired cache entr${expired === 1 ? 'y' : 'ies'}, ${lapsed} unsent usage reading(s)`);
            if (Object.values(abusePruned).some((n) => n)) log.log(`[ai] abuse retention: ${Object.entries(abusePruned).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ')}`);
        } catch (err) { log.error(`[ai] retention failed: ${err.message}`); }
        try { await share.ensure(); } catch (err) { log.warn(`[ai] traffic share failed: ${err.message}`); }
        // Auto's thresholds, re-fitted once a week from real outcomes (plan 16d), and its decisions kept 120 days.
        if (autoDecision) {
            try {
                const fit = await autoDecision.fitIfDue();
                if (fit.due) log.log(`[ai] auto thresholds fitted: ${fit.fitted.map((f) => `${f.kind} ${f.threshold} (n ${f.n})`).join(', ') || 'nothing to fit yet'}`);
                await db.prepare('DELETE FROM route_decisions WHERE created_at < ?').run(new Date(clock.now() - 120 * 24 * 3600 * 1000).toISOString());
            } catch (err) { log.warn(`[ai] auto thresholds: ${err.message}`); }
        }
    }, 60 * 60 * 1000);
    housekeeping.unref?.();

    // The GPU reconciler: once a minute it fulfils the owner's requests, health-checks the running
    // instances, scales the idle ones to zero and starts the models that are wanted. Never in test mode.
    let gpuReconciler = null;
    if (listen && config.nodeEnv !== 'test') {
        gpuReconciler = setInterval(() => {
            // Supply queues a launch request first; the provisioner then fulfils it under the cap in the same minute.
            supply.tick()
                .then(() => ownEndpoints.tick())
                .then(() => gpus.tick())
                .catch((err) => log.warn('[gpu] the reconciler failed: ' + err.message));
        }, 60 * 1000);
        gpuReconciler.unref?.();
    }

    let server = null;
    let benchSubscription = null;
    let accountSubscription = null;
    if (listen) userModules.start();
    // The signed webhook retry worker: never in test mode (tests call deliverDue with their own clock).
    if (listen && config.nodeEnv !== 'test') webhooks.start();
    // Search monitors (server/search/monitors.js): due searches, once a minute.
    if (listen && config.nodeEnv !== 'test' && app.locals.searchMonitors) app.locals.searchMonitors.start();
    // Search batches (server/search/batches.js): their items, three at a time.
    if (listen && config.nodeEnv !== 'test' && app.locals.searchBatches) app.locals.searchBatches.start();
    // Search lists (server/search/lists.js): a step of each building list every few seconds.
    if (listen && config.nodeEnv !== 'test' && app.locals.searchLists) app.locals.searchLists.start();
    // Research runs (server/search/research.js): a step of each open run every few seconds.
    if (listen && config.nodeEnv !== 'test' && app.locals.searchResearch) app.locals.searchResearch.start();
    if (listen) balance.start();
    let creditTimer = null;
    if (listen && config.balance.enabled) {
        const tickCredits = () => creditGrants.poll().catch((err) => log.warn(`[ai] credit estimate failed: ${String(err && err.message || err).slice(0, 180)}`));
        creditTimer = setInterval(tickCredits, config.balance.intervalMs);
        if (creditTimer.unref) creditTimer.unref();
        setTimeout(tickCredits, 5000).unref?.();
    }
    if (listen && config.memoryJobs && config.memoryJobs.enabled) memoryJobs.start();
    // Team sharing's expiry sweep and delivery queue: production only, so a test's database has no background writers.
    if (listen && config.nodeEnv !== 'test' && memorySharing) memorySharing.start();
    // The price book reads the providers' listings once a week; it never starts in test mode or under a drill.
    if (listen && config.priceBook && config.priceBook.enabled) priceBook.start();
    if (listen && config.nodeEnv !== 'test' && !/^(1|true|yes|on)$/i.test(String(env.AI_DRILL || ''))) modelSync.start();
    if (listen && config.nodeEnv !== 'test' && !/^(1|true|yes|on)$/i.test(String(env.AI_DRILL || ''))) modelDiscovery.start();
    if (listen) measuredMetrics.start();
    if (listen) observedHourly.start();
    if (listen) observations.start();
    // The public GPU price reader: public pages only, due-based, off in tests and under a drill.
    if (listen && config.gpuMarket && config.gpuMarket.enabled) gpuMarket.start();
    // The refusal job asks the offers the same questions once a week; it never starts in test mode (the
    // tests drive it by hand) and never under a restore drill.
    if (listen && config.refusal && config.refusal.enabled) refusal.start();
    if (listen && config.willingness && config.willingness.enabled) willingness.start();
    if (listen && config.abliterationTax && config.abliterationTax.enabled) abliterationTax.start();
    // The batch worker picks up the queued batches. The queue is in the database, so a restart keeps it.
    if (listen && config.batches && config.batches.enabled && config.nodeEnv !== 'test') batches.start();
    // The native batcher submits the queued groups and settles the answers. It is in the database, so a
    // restart keeps its queue.
    if (listen && config.batches && config.batches.enabled && config.nodeEnv !== 'test') batcher.start();
    // Durable Credit settles: the same jobs rule as Memory (never in test mode, never under a provider drill; the
    // queue's runOnce checks the drill itself).
    if (listen && credits && config.nodeEnv !== 'test') credits.startSettlements();
    if (listen) {
        server = await new Promise((resolve, reject) => {
            // Socket activation (2026-10-31): systemd's .socket unit holds the listener across restarts, so a deploy
            // queues requests in the kernel instead of answering 502. Without the socket unit, the usual listen.
            const socketActivated = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid;
            const s = app.listen(...(socketActivated ? [{ fd: 3 }] : [config.port, config.host]), () => resolve(s));
            s.on('error', reject);
        });
        // Live speech /v1/audio/stream lives in its own default-off PR (#919), not here.
        server.keepAliveTimeout = 65000;
        server.headersTimeout = 66000;
        server.requestTimeout = config.runs.maxWaitMs + 30000;
        log.log(`[ai] listening on http://${config.host}:${server.address().port} (${config.nodeEnv})`);
        // Live speech stream (own default-off PR, Review 5): the Express route always registers
        // (503 while disabled, so the API inventory stays honest); sockets serve only when enabled.
        try { require('./api/audio-stream').attachAudioStream(server, { auth, config, log, app, enabled: !!config.audioStreamEnabled, quotas }); } catch (e) { log.warn(`[ai] audio stream attach failed, continuing without it: ${e && e.message}`); }
        benchSubscription = benchEvents.startSubscriptions({ port: server.address().port });
        if (config.events.subscribe && config.events.url && config.events.secrets.length && env.OV_OAUTH_CLIENT_SECRET) {
            accountSubscription = startSubscriptions({
                eventsUrl: config.events.url, endpoint: config.events.endpoint || `http://127.0.0.1:${server.address().port}/internal/events`,
                secret: config.events.secrets[0], networkInternalUrl: config.networkInternalUrl,
                clientId: config.console.clientId, clientSecret: env.OV_OAUTH_CLIENT_SECRET, fetch: fetchImpl, log,
            });
        }
        const shared = await registry.getProvider('shared');
        log.log(`[ai] shared provider: ${shared.kind} ${shared.status}, credentials ${registry.publicProvider(shared).credentials}; stub fallback ${config.stubFallback ? 'on' : 'off'}`);
    }

    /**
     * Close the service. When gracefulStop owns the HTTP drain (`http: false`), this only finishes the
     * non-HTTP cleanup; otherwise it closes the listening server too. Every step is attempted even if an
     * earlier one fails, and all failures are surfaced at the end.
     */
    async function close({ http = true } = {}) {
        const errors = [];
        const attempt = async (fn) => { try { await fn(); } catch (err) { errors.push(err); } };
        await attempt(() => clearInterval(housekeeping));
        await attempt(() => { if (gpuReconciler) clearInterval(gpuReconciler); });
        await attempt(() => balance.stop());
        await attempt(() => { if (creditTimer) clearInterval(creditTimer); });
        await attempt(() => { if (benchSubscription) benchSubscription.stop(); });
        await attempt(() => { if (accountSubscription) accountSubscription.stop(); });
        await attempt(() => userModules.stop());
        await attempt(() => memoryJobs.stop());
        await attempt(() => { if (memorySharing) memorySharing.stop(); });
        await attempt(() => priceBook.stop());
        await attempt(() => modelSync.stop());
        await attempt(() => modelDiscovery.stop());
        await attempt(() => measuredMetrics.stop());
        await attempt(() => observedHourly.stop());
        await attempt(() => observations.stop());
        await attempt(() => gpuMarket.stop());
        await attempt(() => refusal.stop());
        await attempt(() => willingness.stop());
        await attempt(() => abliterationTax.stop());
        await attempt(() => batches.stop());
        await attempt(() => batcher.stop());
        await attempt(() => webhooks.stop());
        await attempt(() => { if (app.locals.searchMonitors) app.locals.searchMonitors.stop(); });
        await attempt(() => { if (app.locals.searchBatches) app.locals.searchBatches.stop(); });
        await attempt(() => { if (app.locals.searchLists) app.locals.searchLists.stop(); });
        await attempt(() => { if (app.locals.searchResearch) app.locals.searchResearch.stop(); });
        await attempt(() => { if (credits) credits.stopSettlements(); });
        await attempt(() => { if (jwks) jwks.stop(); });
        if (http && server) {
            await attempt(() => new Promise((resolve, reject) => {
                server.closeAllConnections?.();
                server.close((err) => (err ? reject(err) : resolve()));
            }));
        }
        await attempt(() => runs.drain());
        // The shared local model's budget ledger: settled time a failed write kept is tried once more, and still
        // unwritten it is reported here rather than lost silently (a restart would not count it).
        await attempt(() => (typeof pool.flushLocalShare === 'function' ? pool.flushLocalShare() : null));
        await attempt(() => require('./events').stop());   // after the runs: their last ai.run.* rows are queued first
        await attempt(() => require('./usage-samples').stop());   // the readings the runs queued get one last send; unsent rows wait for the next start
        await attempt(async () => {
            const w = await pool.adapter('whisper');
            if (w && w.adapter.killActive) w.adapter.killActive();
        });
        await attempt(() => tiers.close());
        if (!givenAbuse) await attempt(() => abuse.stopReview());
        if (reviewDb) await attempt(() => reviewDb.close());
        if (!givenDb) await attempt(() => db.close());
        if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'ai service close failed');
    }

    return { spendConsents, config, db, registry, pool, quotas, tiers, cache, fetcher, engine, runs, keys, keyLoaded, auth, app, server, choices, bench, benchEvents, memory, memoryJobs, memoryServices, memorySharing, priceBook, modelSync, modelDiscovery, refusal, willingness, abliterationTax, batches, batcher, credits: creditsRef, receipts, settings, vault, community, endpoints, webhooks, gpus, gpuMarket, supply, abuse, ownEndpoints, close };
}

if (require.main === module) {
    require('dotenv').config();
    start().then((handles) => {
        // SIGTERM/SIGINT (openvibe-sdk/service, docs/service.md's handles family): requests in flight get 8 s,
        // then handles.close() (runs drained, the relay stopped, the database closed; a rejection exits 1);
        // past 10 s the process exits 1.
        // Request telemetry (openvibe-sdk/service, plan T1): one aggregated sample per route template, method and status
        // class each minute, stored in this service's telemetry_samples table; rows older than 14 days go daily.
        telemetry.init({ service: 'ai', sink: createPgTelemetrySink({ db: handles.db, log: console }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
        const telemetryRetention = startTelemetryRetention({ db: handles.db, log: console, olderThanDays: 14 });
        // gracefulStop owns the HTTP drain (server); close only the non-HTTP handles afterwards so
        // the listening socket is never closed twice (which rejects with ERR_SERVER_NOT_RUNNING).
        gracefulStop({ name: 'ai', server: handles.server, handles: [{ close: () => handles.close({ http: false }) }], drainMs: 8000, deadlineMs: 10000, stop: [async () => { if (telemetryRetention) await telemetryRetention.stop(); await telemetry.stop(); }] });
    }).catch((err) => {
        console.error(`[ai] failed to start: ${err.stack || err}`);
        process.exit(1);
    });
}

module.exports = { start };
