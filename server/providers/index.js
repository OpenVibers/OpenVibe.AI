'use strict';
/**
 * Provider pool and router.
 *
 *   pool.adapter(key)          the adapter for a provider record (rebuilt when the record changes)
 *   pool.health(key)           circuit-breaker state
 *   pool.execute(route, op, req, ctx)
 *        tries the route's candidates in order, skipping ones that are disabled, circuit-open,
 *        missing credentials or that do not support the operation; applies a strict timeout and
 *        cancellation to every call and one retry on a transient failure; records one request-log
 *        row per attempt or skip (fallback = 1 for every non-first candidate) and returns
 *        { result, provider, model, fallbackUsed, explain }. When nothing answers it throws
 *        AiError 503 provider.unavailable — an explicit state, never a made-up answer.
 *
 * A route either names a `capability` and the pool is built from every provider that can serve it,
 * ordered by openvibe-sdk/placement (objective, price, measured latency, health, with hysteresis
 * through placement_state.current); or it pins `[primary, ...fallbacks]`. `explain` (objective,
 * reasons, selected, candidates with their excluded reasons) rides every run response.
 *
 * Circuit breaker per provider+model (server/providers/failure.js): a run of transient failures opens
 * that offer for 30 s doubling to 10 min; a balance or auth answer opens it at once for the long
 * exhausted cooldown and is never retried; the next real request after the cooldown is the one probe.
 * Another model on the same provider keeps answering. The state is stored (provider_circuits, 0060),
 * so a restart keeps it, and a changed provider key resets it.
 * When nothing can serve because offers are exhausted or paused, the route answers 503 ai.resting with a
 * human sentence and Retry-After. The host's local model is a last offer for short text only, one request at
 * a time, labelled local on the receipt.
 */
const { runWithMemo } = require('../read-memo');
const placement = require('openvibe-sdk/placement');
const contracts = require('openvibe-contracts');
const { AiError, providerSecret, sha256 } = require('../util');
const { retryable, sleep, ProviderError, schemaInstruction, insufficientBalance } = require('./common');
const { classifyFailure, reasonForClass, circuitStatus, offerStatus, pausedUntil, datedLimit, accountLimit, whenOf, iso } = require('./failure');
const { createOwnerNotifier } = require('./owner-notify');
const { sourcesFor, ceilingOf, allowsProvider, allowsCommunity } = require('../free-tier');
const { isRoutingExcludedModel } = require('./pool-providers');
const { createStubProvider } = require('./stub');
const { FREE_BUSY, FREE_WAIT_MS, FREE_RETRY_AFTER_S } = require('./free-chat');
const { createOpenAiProvider } = require('./openai');
const { createResponsesProvider } = require('./responses');
const { createAnthropicProvider } = require('./anthropic');
const { billedUsage, num, addUsage } = require('./usage');
const { createGeminiProvider } = require('./gemini');
const { createHttpSeamProvider } = require('./http');
const { createWhisperProvider } = require('./whisper');
const { createSpeechProvider } = require('./speech');
const { createFalProvider } = require('./fal');
const { createBflProvider } = require('./bfl');
const { createRecraftProvider } = require('./recraft');
const { createIdeogramProvider } = require('./ideogram');
const { createCloudflareProvider } = require('./cloudflare');
const { createReplicateProvider } = require('./replicate');
const { createStabilityProvider } = require('./stability');
const { createDeepgramProvider } = require('./deepgram');
const { createVoyageProvider } = require('./voyage');
const rates = require('./rate-cards');
const { tariffFor } = require('../budget/physical-attempts');
const tiers = require('./tiers');
const traits = require('./traits');
const latency = require('../latency');
const { tokensAbout } = require('./spend-cap');
const usageParser = require('./usage');
/** How an attempt ends without the provider ever saying what it billed. */
const LOST = new Set(['provider.timeout', 'provider.unreachable', 'provider.stream_broken', 'provider.cancelled']);
/** A capped physical attempt's ledger refusals: these end the run, those skip to the next offer (server/budget/physical-attempts.js). */
const PHYSICAL_STOP = new Set(['billing.physical_meter_overrun', 'billing.physical_settlement_pending', 'billing.physical_unavailable', 'billing.charge_unknown']);
const PHYSICAL_SKIP = new Set(['billing.physical_cap', 'billing.physical_rate_unavailable', 'billing.insufficient_funds', 'billing.payer_required']);
const PHYSICAL_BILLING = new Set([...PHYSICAL_STOP, ...PHYSICAL_SKIP]);
const { detectTask, capabilitiesOf, hardNeeds, rank, reasonFor, workKind, leadingText, preferredTarget, preferMatches } = require('./task');
const modelCatalog = require('./model-catalog');
const { createWarmCache } = require('./warm-cache');
const { createSlowOffers, createRouteSpeed, firstAnswerCut } = require('./slow-offers');
const { createProviderMetrics } = require('./metrics');
const { createVariantEvidence } = require('./bench-variant');
const { createRoutingEvidence, POLICIES: EVIDENCE_POLICIES } = require('./evidence');
const exchangeConstraints = require('../exchange/constraints');
const exchangePrivacy = require('../exchange/privacy');
const floor = require('../policy/floor');

/**
 * The floor on an answer. A transcript is what people said, not what a model wrote: it is delivered with the floor's
 * finding on it (`result.floor`, for the caller's own moderation) and never dropped. 2026-11-15: the minors rule (a
 * child word and a body word anywhere in the same text) read five minutes of stream speech at a time and dropped 17
 * of 43 Live speech windows in a day, which hid what was said from moderation and lost it for captions and search.
 * Everything a model writes still meets the floor, and a transcript that feeds a model meets it again as its input.
 *   floorOnResult(operation, result) -> null (deliver) | the refusal ({ rule, detail })
 */
function floorOnResult(operation, result) {
    const answer = floor.checkResult(result);
    if (answer.ok) return null;
    if (operation === 'transcribe' && result && typeof result === 'object') {
        result.floor = { rule: answer.rule || null, detail: answer.detail || null };
        return null;
    }
    return answer;
}
const tier = require('../policy/tier');

/** Is this offer allowed under the request's content policy? Standard never runs an uncensored offer; the adult tier runs nothing else. */
async function policyAllows(registry, provider, modelId, policy = 'standard') {
    if (!provider) return false;
    const row = modelId ? await registry.getModel(provider.key, modelId) : null;
    return offerPolicyAllows(provider, row, policy);
}
/** policyAllows for a model row the caller already has. */
function offerPolicyAllows(provider, row, policy = 'standard') {
    if (!provider) return false;
    const offerUncensored = tier.offerIsUncensored(provider, row);
    return policy === 'uncensored' ? offerUncensored : !offerUncensored;
}

/** 4xx that the request itself caused (bad image, schema, max_tokens...), as opposed to auth, rate or availability. */
function callerFault(err) {
    const st = err && err.status;
    // 402 payment required is the provider's account, not the caller's request: it opens the circuit (exhausted).
    return Number.isInteger(st) && st >= 400 && st < 500 && ![401, 402, 403, 404, 408, 429].includes(st);
}

/** An upstream 429 is rate-limit capacity, not provider ill health: it shifts to the next candidate but must not open the circuit. */
function rateLimited(err) {
    return (err && err.status === 429) || (err && err.code === 'provider.rate_limited');
}

/**
 * The hard floor on a streamed answer (server/policy/floor.js). The text is checked as it grows, before it goes out:
 * a chunk that makes the answer break the floor is never delivered, and the stream stops with `policy.floor_refused`.
 * (Text already delivered cannot be recalled.)
 *
 * Up to FLOOR_EVERY_CHUNK characters the whole answer is checked on every chunk, so a short answer streams exactly
 * as it comes. Past that, every chunk is checked at once over the answer's last FLOOR_WINDOW characters, enough for
 * any phrase rule, and the whole answer (with its tool-call arguments) when it has grown by a sixteenth since the
 * last whole check (up to 2,000 characters) or a chunk carries tool-call arguments. Text past the last whole check
 * is held, so nothing the whole-text rules have not read goes out. Checking the whole answer on every chunk was
 * quadratic: 25,000 characters in 4-character chunks cost 2.6 s of CPU and a long answer minutes, and on 11-14 the
 * service's event loop stood still for 132 s.
 */
const FLOOR_WINDOW = 600;
const FLOOR_EVERY_CHUNK = 4000;   // up to this size the whole answer is checked on every chunk: cheap, and nothing waits
const floorStep = (n) => Math.min(2000, Math.max(32, Math.floor(n / 16)));
function createFloorGuard(emit, { hold = 0 } = {}) {
    let all = '';           // the whole answer so far: the whole-text check reads this, never only the held tail
    let held = '';          // the text not yet delivered (hold characters, plus what the whole check has not read)
    let args = '';
    let checkedAll = 0;     // all.length at the last whole check
    let checkedSize = 0;    // all.length + args.length at the last whole check
    const queued = [];       // { d, text } in arrival order; text is the content the delta carries
    const refuse = (r) => Object.assign(new Error(r.detail), { code: 'policy.floor_refused', status: 403, detail: r.detail, rule: r.rule });
    const checkWhole = () => {
        const r = floor.checkAnswer([all, args].filter(Boolean));
        if (!r.ok) throw refuse(r);
        checkedAll = all.length;
        checkedSize = all.length + args.length;
    };
    const checkTail = () => {
        const r = floor.checkAnswer([all.slice(-FLOOR_WINDOW)]);
        if (!r.ok) throw refuse(r);
    };
    function flush(final) {
        const keep = final ? 0 : hold + (all.length - checkedAll);
        while (queued.length && (final || held.length > keep)) {
            const head = queued[0];
            const over = held.length - keep;
            if (head.text.length && !final && head.text.length > over) {
                // Split the delta: deliver only what is outside the held tail.
                const cut = head.text.length - over;
                emit({ ...head.d, delta: { ...head.d.delta, content: head.text.slice(0, cut) } });
                head.text = head.text.slice(cut);
                held = held.slice(cut);
                return;
            }
            queued.shift();
            held = held.slice(head.text.length);
            emit(head.text && head.d && head.d.delta ? { ...head.d, delta: { ...head.d.delta, content: head.text } } : head.d);
        }
    }
    return {
        push(d) {
            if (!d || typeof d !== 'object') return;
            const content = d.delta && typeof d.delta.content === 'string' ? d.delta.content : '';
            if (content) { all += content; held += content; }
            let withArgs = false;
            for (const t of (d.delta && d.delta.tool_calls) || []) {
                if (t && t.function && t.function.arguments) { args += String(t.function.arguments); withArgs = true; }
            }
            const size = all.length + args.length;
            if (withArgs || size <= FLOOR_EVERY_CHUNK || size - checkedSize >= floorStep(size)) checkWhole();
            else if (content) checkTail();
            queued.push({ d, text: content });
            flush(false);
        },
        finish() {
            checkWhole();
            flush(true);
        },
        get text() { return all; },
    };
}

/** The model a person's credential uses when they stored none, per provider (executeWithCredential). */
const { CREDENTIAL_PROVIDERS, PROVIDER_KIND, DEFAULT_MODEL } = require('../credentials');
const CREDENTIAL_DEFAULT_MODEL = { ...DEFAULT_MODEL, anthropic: 'claude-haiku-5-5', openai: 'gpt-4o-mini', deepseek: 'deepseek-chat', minimax: 'MiniMax-M2', openrouter: 'openrouter/auto' };

/** The key as explain names it, never the key itself (L36 Y1/Y7). */
const paidByOf = (cred) => `your ${cred.provider} key …${String(cred.hint || '').slice(-4) || '????'}`;
// The kind of work a run does (the person's ai.me-preferences.defaults has one default per kind)
// comes from the task detector: server/providers/task.js.
/** The default per-provider timeout when neither the catalogue nor the provider names one. */
const DEFAULT_PROVIDER_TIMEOUT_MS = 30000;
/** The fallback chain's budget when the config does not name one. */
const DEFAULT_MAX_ATTEMPTS = 3;
/**
 * Who the warm-cache memory belongs to: the person, else the app or service that asked, and the route it
 * asked on (the same prompt on another route is another job, and its cache is a different one).
 */
const warmSubject = (ctx = {}, route = null) =>
    (ctx.selfSubject || (ctx.requesterType ? ctx.requesterType + ':' + ctx.requesterId : null) || 'anonymous') + '|' + String((route && route.key) || '');
/** The person's own default model for this kind of work, when they named one (L36 Y3). */
function preferredModelFor(prefs, operation, req, ctx) {
    const kind = workKind(operation, req, ctx);
    const choice = prefs && prefs.defaults ? prefs.defaults[kind] : null;
    return choice && choice !== 'auto' ? choice : null;
}
/**
 * A Chat Completions conversation in the shape bot.command@1's ai command takes (contracts 0.277.0): roles system, user,
 * assistant and tool; text only (a picture part is left out); an assistant's tool calls and a tool message's call id
 * kept. At most 200 messages: the first two (the instructions and the task) and the newest, never starting the newest
 * part on a tool result whose call was left out.
 */
const MACHINE_MAX_MESSAGES = 200;
const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
function machineMessages(list) {
    const text = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => String(p.text || '')).join('\n') : '').slice(0, 65536);
    let out = (Array.isArray(list) ? list : []).filter((m) => m && typeof m === 'object').map((m) => {
        const role = ['system', 'user', 'assistant', 'tool'].includes(m.role) ? m.role : m.role === 'developer' ? 'system' : 'user';
        const one = { role, content: text(m.content) };
        if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
            one.tool_calls = m.tool_calls.slice(0, 32).map((c, i) => {
                const fn = (c && c.function) || {};
                return { id: String((c && c.id) || `call_${i + 1}`).slice(0, 200), type: 'function', function: { name: String(fn.name || ''), arguments: typeof fn.arguments === 'string' ? fn.arguments.slice(0, 65536) : JSON.stringify(fn.arguments || {}) } };
            });
        }
        if (role === 'tool') one.tool_call_id = String(m.tool_call_id || 'call_1').slice(0, 200);
        return one;
    });
    if (out.length > MACHINE_MAX_MESSAGES) {
        let tail = out.slice(-(MACHINE_MAX_MESSAGES - 2));
        while (tail.length && tail[0].role === 'tool') tail = tail.slice(1);
        out = [...out.slice(0, 2), ...tail];
    }
    return out;
}
/** The tools as the machine takes them: function tools with a plain name, at most 64; null when there are none. */
function machineTools(tools) {
    const out = (Array.isArray(tools) ? tools : [])
        .filter((t) => t && t.type === 'function' && t.function && TOOL_NAME_RE.test(String(t.function.name || '')))
        .slice(0, 64)
        .map((t) => ({ type: 'function', function: { name: t.function.name, ...(typeof t.function.description === 'string' ? { description: t.function.description.slice(0, 4096) } : {}), ...(t.function.parameters && typeof t.function.parameters === 'object' ? { parameters: t.function.parameters } : {}) } }));
    return out.length ? out : null;
}

/** Can one stored key serve this operation? (executeWithCredential's own rule, checked before it is called.) */
function credentialCanServe(provider, operation, req) {
    if (!CREDENTIAL_PROVIDERS.includes(provider)) return false;
    const text = ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich'];
    if (text.includes(operation)) return true;
    if (operation === 'messages') return PROVIDER_KIND[provider] === 'anthropic' || provider === 'custom';
    if (operation === 'complete') return PROVIDER_KIND[provider] === 'openai' || provider === 'custom';
    return false;
}
/** The model a self key should use for this run: the person's default for the kind, else their stored model. */
/**
 * The Live role a route names, so a person's own key answers with the model they stored for that role.
 *
 * The background routes (BA1) carry the role too: the AI viewers director plan runs in the background, but a
 * person who gave their key a director model still wants that model to write it.
 */
const ROLE_ROUTE = /^(?:live|background)\.(chat|vision|director|summary|legacy)$/;
const roleOfRoute = (routeKey) => (ROLE_ROUTE.exec(String(routeKey || '')) || [])[1] || null;

function selfModelFor(cred, operation, req, ctx, prefs) {
    const kind = workKind(operation, req, ctx);
    const choice = prefs && prefs.defaults ? prefs.defaults[kind] : 'auto';
    const stored = cred.models || {};
    const role = ctx.role || roleOfRoute(ctx.routeKey);
    const model = (choice && choice !== 'auto') ? choice
        : (req.image && stored.vision) || (role && stored[role]) || stored[kind] || stored.chat
            || CREDENTIAL_DEFAULT_MODEL[cred.provider] || 'gpt-4o-mini';
    const why = choice && choice !== 'auto' ? `your default ${kind} model` : (stored[kind] || stored.chat ? 'the model you stored for this key' : "the provider's default");
    return { model, kind, why };
}

/** The prompt-cache switch is off for this kind: no cache marker and no warm-cache bias may be sent. */
function withoutPromptCache(req) {
    if (!req || typeof req !== 'object') return req;
    const out = { ...req };
    if (Array.isArray(out.system)) out.system = out.system.map((b) => (b && b.cache ? { ...b, cache: false } : b));
    delete out.cacheKey;
    return out;
}

/** A refusal of a person's own daily limit on one key: reached, or its day's use unreadable (server/key-day-limit.js). */
const isKeyDayLimit = require('../key-day-limit').isLimitRefusal;

function createProviderPool({ db, registry, config, clock = { now: () => Date.now() }, fetchImpl = globalThis.fetch, env = process.env, log = console, credentialFetch = null, machineModels = null, community = null, bench = null, variantEvidence = null, adultStatus = null, offPeak = null, creditGrants = null, ownerNotify = null, ownerConfig = null, autoDecision = null }) {
    const rateGate = require('./rate-gate').createRateGate({ now: () => clock.now() });
    // A person's own machine as their model (credential provider node, server/machines.js).
    const machines = machineModels || require('../machines').createMachineModels({ config, env, fetchImpl });
    const cache = new Map();          // key -> { stamp, adapter, usesCredential }
    const stats = {};                 // key -> { calls, failures, ... } (in memory; tests + /api/ready)
    // One local generation at a time (AI_LOCAL_LLM_CONCURRENCY, default 1): the host's model shares its CPU
    // with live streams, so a paid outage must not turn into a local-model stampede.
    const localLimit = Math.max(1, (config.localLlm && config.localLlm.concurrency) || 1);
    // Per-provider in-flight calls, for the concurrency cap a provider states (IteraCompute: 1 per account).
    const activeCalls = new Map();
    // Half-open probes are single-flight per process (FIX AI#956): while one request is probing a
    // recovered circuit, concurrent executes see it as still open and fall back instead of each
    // spending their own probe against the recovering upstream.
    const probesInFlight = new Set();
    const legacyProbeKey = (key) => `${key}\0`;
    const offerProbeKey = (key, model) => `${key}\0model\0${String(model || '')}`;
    // A usage limit stops the key: once its date has passed, one call at a time (whichever model makes it) learns
    // whether the key works again.
    const limitProbeKey = (key) => `${key}\0limit`;
    // One pause as a probe saw it: a later failure writes a new count (and a reopened pause a new opening and retry
    // time), so a success closes only the episode its call was sent to try, not one that opened while it was on its way.
    const episodeOf = (c) => [c.opened_at, c.retry_at, c.consecutive_failures].map((v) => Number(v) || 0).join('\0');
    function releaseProbe(holder) {
        if (holder.key) { probesInFlight.delete(holder.key); holder.key = null; }
        if (holder.limit) { probesInFlight.delete(holder.limit); holder.limit = null; }
    }
    let localActive = 0;
    // Who held the shared local model, and (AI_LOCAL_LLM_CALLER_BUDGETS) how much each caller may (plan new 243).
    // The budget is decided when the slot is claimed (handed over from the queue too), counting the caller's settled time
    // and its calls still holding the slot; budgeted callers' time is kept in ai_local_model_usage across restarts.
    const localShare = require('../budget/local-share').createLocalShare({ budgets: config.localLlm && config.localLlm.callerBudgets,
        windowSeconds: config.localLlm && config.localLlm.budgetWindowSeconds, now: () => clock.now(), db, log });
    // Work only the local model may do waits its turn (2026-12-06): private data has nowhere else to go, and another model's vectors cannot be
    // compared with the stored ones. While Search embedded its backlog, every private request was refused within half a second.
    // First come, first served, a few at most; everything else still goes on to the next offer at once.
    const LOCAL_QUEUE_MAX = 8;
    const localWaitMs = config.localLlm && Number.isFinite(config.localLlm.waitMs) ? config.localLlm.waitMs : 20000;
    const localQueue = [];
    const releaseLocal = () => { const next = localQueue.shift(); if (next) next(true); else localActive--; };
    const freeBusy = (why) => new AiError(429, FREE_BUSY, `${why}; try again in ${FREE_RETRY_AFTER_S} seconds`, { retry_after_seconds: FREE_RETRY_AFTER_S });
    /**
     * → true: the slot is this caller's now (never given back in between); false: not in time, a full queue, or the caller left.
     * `behind` (an Exchange key's free call, 12-28) waits at most waitMs behind every call of our own: a site's call goes
     * ahead of it in the queue, and takes its place when the queue is full, so a key's call never slows one.
     */
    function localTurn(signal, { behind = false, waitMs = localWaitMs } = {}) {
        if (localWaitMs <= 0 || (signal && signal.aborted)) return Promise.resolve(false);
        if (localQueue.length >= LOCAL_QUEUE_MAX) {
            const last = localQueue.findLastIndex((s) => s.behind);
            if (behind || last < 0) return Promise.resolve(false);
            localQueue.splice(last, 1)[0](false);
        }
        return new Promise((resolve) => {
            const settle = (mine) => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', leave); resolve(mine); };
            const leave = () => { const at = localQueue.indexOf(settle); if (at >= 0) localQueue.splice(at, 1); settle(false); };
            const timer = setTimeout(leave, Math.min(waitMs, localWaitMs));
            if (signal) signal.addEventListener('abort', leave, { once: true });
            settle.behind = behind;
            const first = behind ? -1 : localQueue.findIndex((s) => s.behind);
            if (first < 0) localQueue.push(settle); else localQueue.splice(first, 0, settle);
        });
    }
    const exhaustedCooldownMs = () => Math.max(60000, Number(config.breaker.exhaustedCooldownMs) || 60 * 60000);
    // An out-of-credit pause with no date doubles on every failed probe up to a day; a date the provider names holds
    // the pause until then, at most 45 days (a typo'd year must not shelve a provider for good).
    const BALANCE_MAX_MS = 24 * 3600000, NAMED_MAX_MS = 45 * 86400000;
    // L36 Y7: the provider that last answered this prompt, for five minutes (server/providers/warm-cache.js).
    const warm = createWarmCache({ now: () => clock.now() });
    // The owner's inference configuration (server/owner-config.js): spend caps, routing strategy
    // per capability (cheapest / fastest / fixed order with a ceiling and a denylist) and economy
    // toggles. Empty by installation: every check below is a no-op until the owner writes a row.
    const ownerSettings = ownerConfig || (() => { try { return require('../owner-config').createOwnerConfig({ db, registry, clock }); } catch { return null; } })();
    const ownerCapability = (operation, ctx = {}, req = null) => {
        if ((ctx.contentPolicy || 'standard') === 'uncensored') return 'uncensored';
        if (operation === 'embed' || operation === 'embedding') return 'embed';
        if (operation === 'image') return 'image';
        if (operation === 'transcribe' || operation === 'speech') return 'transcribe';
        if (ctx.latencyClass === 'batch' || (req && req.latencyClass === 'batch')) return 'batch';
        return 'chat';
    };
    /**
     * Plan credits (12-13, the owner: "free API credits that are included with our Codex and Claude plans … preference those
     * when we can, because those are free kind of anyway … make the most use of those … intelligently choose"). Offers from a
     * provider whose monthly credit has some left and whose spend today is still under today's pace (what was left spread
     * over the days to the next grant) move ahead of the rest, in the order the router ranked them; past the pace, or once
     * the credit is gone, the router's own order stands. explain.credits says what each credit had and which went first.
     */
    const CREDIT_TEXT_OPS = new Set(['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'complete', 'messages']);
    async function creditFirst(list, explain, { operation = null, ctx = {} } = {}) {
        if (!ownerSettings || typeof ownerSettings.creditState !== 'function' || !list) return list;
        const states = new Map();
        const ahead = [];
        const rest = [];
        for (const c of list) {
            if (!states.has(c.provider)) states.set(c.provider, await ownerSettings.creditState(c.provider).catch(() => null));
            const st = states.get(c.provider);
            (st && st.within_pace ? ahead : rest).push(c);
        }
        // A credit's provider the route's own ranking left out (a price ceiling, a tier, an old pin: 12-13, every service's
        // summaries went to DeepSeek with $300 of plan credit untouched) is offered anyway while today's pace lasts, with its
        // default model, for text work. A person's own key, an app's run and the free allowance keep their own rules.
        const injected = [];
        if (CREDIT_TEXT_OPS.has(operation) && !ctx.freeUse && !ctx.freeOnly && !ctx.appRun && !ctx.credential && typeof ownerSettings.getCredits === 'function') {
            for (const row of await ownerSettings.getCredits().catch(() => [])) {
                if (states.has(row.provider_key)) continue;
                const st = await ownerSettings.creditState(row.provider_key).catch(() => null);
                states.set(row.provider_key, st);
                if (!st || !st.within_pace) continue;
                const p = await registry.getProvider(row.provider_key).catch(() => null);
                if (!p || p.status !== 'active' || !p.default_model) continue;
                if (!(await offeredCapabilities(p)).includes(operation)) continue;
                const m = await registry.getModel(p.key, p.default_model).catch(() => null);
                if (!m || m.status !== 'active') continue;
                injected.push({ provider: p.key, model: p.default_model, credit: true });
            }
        }
        const known = [...states.entries()].filter(([, st]) => st);
        if (known.length) {
            explain.credits = known.map(([provider, st]) => ({ provider, left_usd: Number(st.left_usd.toFixed(4)), spent_today_usd: Number(st.spent_today_usd.toFixed(4)),
                pace_today_usd: Number(st.pace_today_usd.toFixed(4)), next_grant: st.next_grant, preferred: Boolean(st.within_pace) }));
        }
        if (!injected.length && (!ahead.length || !rest.length)) return list;
        return [...ahead, ...injected, ...rest];
    }
    /** One image model's price per picture (metadata.price_per_image_usd), 0 for the stub and local models, else null. */
    async function imagePriceOf(providerKey, model) {
        const provider = await registry.getProvider(providerKey).catch(() => null);
        if (provider && (provider.kind === 'stub' || provider.key === 'stub' || provider.kind === 'local')) return 0;
        const row = model ? await registry.getModel(providerKey, model).catch(() => null) : null;
        const n = Number(row && row.metadata && row.metadata.price_per_image_usd);
        return Number.isFinite(n) && n >= 0 ? n : null;
    }
    /**
     * Images, adjustable (12-13, the owner: "budget … paid models over free preference for some … depends on the
     * importance … not more than like $1 per day"). When OpenVibe's own money pays (ctx.imageNetworkPays), a priced model
     * is skipped once a picture from it would pass the images-wide budget (kind_spend_caps) or the task's own day budget;
     * free models still serve. A task's per-picture ceiling (max_cost_usd) skips dearer models. Then its preference
     * orders what is left: 'free' cheapest first, 'quality' the dearest first (the best the ceiling allows), 'order' (or
     * none) as the task or route listed them. A model with no price card is never counted and goes last when sorting.
     */
    async function imageSpendOrder(list, explain, ctx = {}) {
        if (!list || !list.length) return list;
        const policy = ctx.imagePolicy || null;
        const priced = [];
        for (const c of list) priced.push({ c, price: await imagePriceOf(c.provider, c.model) });
        let budget = null;
        if (ctx.imageNetworkPays && ownerSettings && typeof ownerSettings.imageBudget === 'function') {
            budget = await ownerSettings.imageBudget({ task: policy ? policy.task : null, taskDailyUsd: policy ? policy.budget_usd_per_day : null }).catch(() => null);
        }
        const ceiling = policy && policy.max_usd_per_picture != null ? Number(policy.max_usd_per_picture) : null;
        const kept = [];
        for (const x of priced) {
            // A model on a provider whose plan credit has some left costs OpenVibe nothing (12-13): the budgets do not stop it.
            const credit = typeof ownerSettings?.creditState === 'function' ? await ownerSettings.creditState(x.c.provider).catch(() => null) : null;
            const paid = x.price != null && x.price > 0 && !(credit && credit.left_usd > 0);
            const usd = (n) => `$${Number(n).toFixed(4)}`;
            let reason = null;
            if (paid && ceiling != null && x.price > ceiling) reason = `over_picture_ceiling (${usd(x.price)} > ${usd(ceiling)} a picture)`;
            else if (paid && budget && budget.task && budget.task.left_usd != null && x.price > budget.task.left_usd) {
                reason = `task_budget (${budget.task.name}: today ${usd(budget.task.today_usd)} of ${usd(budget.task.daily_usd)})`;
            } else if (paid && budget && budget.left_usd != null && x.price > budget.left_usd) {
                reason = `image_budget (today ${usd(budget.today_usd)} of ${budget.daily_usd == null ? '∞' : usd(budget.daily_usd)} a day${budget.monthly_usd == null ? '' : `, ${usd(budget.month_usd)} of ${usd(budget.monthly_usd)} this month`})`;
            }
            if (reason) explain.candidates.push({ provider: x.c.provider, model: x.c.model || null, eligible: false, excluded_reason: reason, cost: null, latency: null });
            else kept.push(x);
        }
        const prefer = policy && policy.prefer;
        const rank = (x) => (x.price == null ? Infinity : x.price);
        if (prefer === 'free') kept.sort((a, b) => rank(a) - rank(b));
        else if (prefer === 'quality') kept.sort((a, b) => (a.price == null) - (b.price == null) || (b.price || 0) - (a.price || 0));
        if (policy || budget) explain.image = { prefer: prefer || 'order', ...(ceiling != null ? { max_usd_per_picture: ceiling } : {}), ...(budget ? { budget } : {}) };
        return kept.map((x) => x.c);
    }
    /** Apply the owner's routing row to an already-ranked order: denylist, ceiling, spend caps,
     * then cheapest / fastest / fixed ordering. Excluded offers keep their reason in explain. */
    async function applyOwner(list, explain, { operation, ctx = {}, req = null, economy = undefined }) {
        if (!ownerSettings || !list || !list.length) return list;
        const capability = ownerCapability(operation, ctx, req);
        const routing = await ownerSettings.routingFor(capability).catch(() => null);
        const economyRows = economy === undefined ? await ownerSettings.getEconomy().catch(() => []) : null;
        const eco = economy !== undefined ? economy : (economyRows.find((r) => r.capability === capability) || null);
        const denied = new Set((routing && routing.denylist) || []);
        const ceiling = routing ? routing.ceiling : null;
        const out = [];
        for (const c of list) {
            if (denied.has(c.provider)) { explain.candidates.push({ provider: c.provider, model: c.model || null, eligible: false, excluded_reason: `owner_denylist (${capability})`, cost: null, latency: null }); continue; }
            const cap = await ownerSettings.capHit(c.provider).catch(() => null);
            if (cap && cap.over) { explain.candidates.push({ provider: c.provider, model: c.model || null, eligible: false, excluded_reason: `spend_cap (today $${Number(cap.spent_today).toFixed(4)} of $${cap.daily == null ? '∞' : cap.daily}, month $${Number(cap.spent_month).toFixed(4)} of $${cap.monthly == null ? '∞' : cap.monthly})`, cost: null, latency: null }); continue; }
            if (ceiling != null) {
                const price = await priceFor(c.provider, c.model).catch(() => null);
                let outPrice = price ? Number(price.out) || 0 : 0;
                if (outPrice === 0 && c.model) { const row = await registry.getModel(c.provider, c.model).catch(() => null); if (row && row.cost) outPrice = Number(row.cost.out_per_mtok ?? outPrice) || 0; }
                if (price && outPrice > Number(ceiling)) { explain.candidates.push({ provider: c.provider, model: c.model || null, eligible: false, excluded_reason: `over_owner_ceiling (${outPrice.toFixed(4)} > ${Number(ceiling).toFixed(4)} USD/Mtok)`, cost: null, latency: null }); continue; }
                if (!price && outPrice > Number(ceiling)) { explain.candidates.push({ provider: c.provider, model: c.model || null, eligible: false, excluded_reason: `over_owner_ceiling (${outPrice.toFixed(4)} > ${Number(ceiling).toFixed(4)} USD/Mtok)`, cost: null, latency: null }); continue; }
            }
            out.push(c);
        }
        let order = out;
        // The owner's own order is final: Auto's decision step (plan 16d) never reorders it.
        if (routing && routing.enabled && ['fixed', 'cheapest', 'fastest'].includes(routing.strategy)) explain.owner_routing = routing.strategy;
        if (routing && routing.enabled && routing.strategy === 'fixed') {
            const pos = new Map(routing.choices.map((c, i) => [`${c.provider}/${c.model || ''}`, i]));
            order = choicesSubset(out, routing.choices);
            explain.reasons = [`owner ${capability} fixed order v${routing.updated_at}`, ...(explain.reasons || [])];
        } else if (routing && routing.enabled && routing.strategy === 'cheapest') {
            order = await sortByPrice(out, 'cheapest');
            explain.reasons = [`owner ${capability} cheapest first`, ...(explain.reasons || [])];
        } else if (routing && routing.enabled && routing.strategy === 'fastest') {
            order = await sortByLatency(out);
            explain.reasons = [`owner ${capability} fastest first`, ...(explain.reasons || [])];
        }
        if (eco && eco.small_first && capability === 'chat') {
            order = await sortByTier(out, order, routing && routing.enabled && routing.strategy === 'fixed');
            if (!(routing && routing.enabled && routing.strategy === 'fixed')) explain.reasons = [`owner small-model-first (${capability})`, ...(explain.reasons || [])];
        }
        if (eco) explain.owner_economy = { capability, batches: eco.batches, prompt_cache: eco.prompt_cache, small_first: eco.small_first, output_limit: eco.output_limit, answer_cache: eco.answer_cache };
        if (!(routing && routing.enabled)) return order;
        return order;
    }
    function choicesSubset(list, choices) {
        return choices.flatMap((ch) => list.filter((c) => c.provider === ch.provider && (c.model || null) === (ch.model || null) || (c.provider === ch.provider && c.model == null && ch.model == null)));
    }
    async function sortByPrice(list) {
        const scored = [];
        for (const c of list) {
            if (c.provider === 'stub') { scored.push([Infinity, Infinity, c]); continue; }
            const p = await priceFor(c.provider, c.model).catch(() => ({ out: Infinity }));
            let out = Number(p.out) || 0, inn = Number(p.in) || 0;
            if (out === 0 && inn === 0 && c.model) { const row = await registry.getModel(c.provider, c.model).catch(() => null); if (row && row.cost) { out = Number(row.cost.out_per_mtok ?? out) || 0; inn = Number(row.cost.in_per_mtok ?? inn) || 0; } }
            scored.push([out, inn, c]);
        }
        scored.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
        return scored.map((x) => x[2]);
    }
    async function sortByLatency(list) {
        const stats = await statsByProvider().catch(() => new Map());
        return [...list].sort((a, b) => { const pa = stats.get(a.provider) || {}; const pb = stats.get(b.provider) || {}; return (pa.p95 == null ? Infinity : pa.p95) - (pb.p95 == null ? Infinity : pb.p95); });
    }
    async function sortByTier(list, order, fixed) {
        if (fixed) return order;
        const scored = [];
        for (const c of list) { const row = c.model ? await registry.getModel(c.provider, c.model).catch(() => null) : null; const tier = row && row.metadata && row.metadata.tier ? String(row.metadata.tier) : 'balanced'; const rank = { fast: 0, balanced: 1, strong: 2, frontier: 3 }[tier]; scored.push([rank === undefined ? 1 : rank, c]); }
        scored.sort((a, b) => a[0] - b[0]);
        return scored.map((x) => x[1]);
    }
    // AI Exchange P7: measured per-deployment evidence for alias routing. The feature flag is read live (D11
    // owner settings), so turning routing_evidence on or off in the config store needs no restart; while it is off
    // no metrics are written and no order changes.
    const routingEvidence = createRoutingEvidence({
        db, config, clock, log,
        metrics: createProviderMetrics({ db, clock, alpha: () => (config.routingEvidence && config.routingEvidence.alpha) }),
        bench: variantEvidence || createVariantEvidence({ config, fetchImpl, clock, log }),
        resolveOffer: async (c) => {
            const entry = await adapter(c.provider);
            const p = entry && entry.record;
            if (!p) return null;
            const model = c.model || p.default_model || null;
            const row = model ? await registry.getModel(p.key, model) : null;
            const artifact = row ? modelCatalog.artifactOf(row, p) : null;
            return {
                id: offerId(p.key, model), provider: p.key, model,
                exactId: artifact ? artifact.id : null,
                // The declared build: the exact id's level, else metadata.quant, else the price book's
                // metadata.quantization (server/pricebook/propose.js), so a listed Q4 offer is penalized too.
                quant: (artifact && artifact.quant) || (row && row.metadata && (row.metadata.quant || row.metadata.quantization)) || null,
                contextWindow: row && row.context_window != null ? Number(row.context_window) : null,
                access: modelCatalog.accessOf(p),
                free: isFreeProvider(p),
                retail: row ? modelCatalog.retailRate(row, p) : null,
                cards: isFreeProvider(p) ? null : await rateCardsFor(p.key, model),
            };
        },
    });
    /** Evidence writes must never fail a run: a metrics problem is logged and routing continues. */
    async function recordEvidence(attempt) {
        if (!routingEvidence || !routingEvidence.enabled()) return;
        try { await routingEvidence.record(attempt); } catch (err) { log.warn(`[routing-evidence] ${String(err && err.message || err).slice(0, 200)}`); }
    }

    function statFor(key) { return stats[key] || (stats[key] = { calls: 0, ok: 0, failures: 0, skipped: 0 }); }

    function build(p, apiKey) {
        switch (p.kind) {
            case 'stub': return createStubProvider(p, { stats: statFor(p.key) });
            case 'openai': {
                const a = createOpenAiProvider(p, { apiKey, fetchImpl });
                // The host's local models answered by a Link machine when one is named (plan §AD.23 step 2).
                const lc = p.key === 'local' ? config.localLlm : p.key === 'local2' ? config.localLlm2 : null;
                return lc && lc.machine ? require('./machine-backed').machineBacked(a, { machines, machine: lc.machine, subject: lc.machineSubject, model: lc.machineModel, embedModel: lc.machineEmbedModel, log }) : a;
            }
            case 'responses': return createResponsesProvider(p, { apiKey, fetchImpl });
            case 'anthropic': return createAnthropicProvider(p, { apiKey, fetchImpl });
            case 'gemini': return createGeminiProvider(p, { apiKey, fetchImpl });
            case 'http': return createHttpSeamProvider(p, { apiKey, fetchImpl });
            case 'whisper': return createWhisperProvider(p, { config });
            case 'google-tts':
            case 'gemini-tts':
            case 'polly':
            case 'elevenlabs': return createSpeechProvider(p, { apiKey, fetchImpl, env });
            case 'fal': return createFalProvider(p, { apiKey, fetchImpl });
            case 'bfl': return createBflProvider(p, { apiKey, fetchImpl });
            case 'recraft': return createRecraftProvider(p, { apiKey, fetchImpl });
            case 'ideogram': return createIdeogramProvider(p, { apiKey, fetchImpl });
            case 'cloudflare': return createCloudflareProvider(p, { apiKey, fetchImpl });
            case 'replicate': return createReplicateProvider(p, { apiKey, fetchImpl });
            case 'stability': return createStabilityProvider(p, { apiKey, fetchImpl });
            case 'deepgram': return createDeepgramProvider(p, { apiKey, fetchImpl });
            case 'voyage': return createVoyageProvider(p, { apiKey, fetchImpl });
            // CLIP on a Link machine (plan 3.3b): no host behind it.
            case 'machine-embed': {
                const c = config.localClip || {};
                return require('./machine-embed').createMachineEmbedProvider(p, { machines, machine: c.machine, subject: c.machineSubject, model: c.model });
            }
            default: throw new Error(`unknown provider kind ${p.kind}`);
        }
    }

    // The fingerprint of the key each adapter was built with (the same SHA-256 as stampFor), kept beside the adapter
    // rather than on it: a call's outcome is evidence for the key that sent it, not for one saved while it waited.
    const sentStamps = new WeakMap();
    async function adapter(key) {
        const p = await registry.getProvider(key);
        if (!p) return null;
        // The owner's own endpoint URL (Runpod vLLM) is stored with the controls, never in the catalogue:
        // the provider record keeps its own origin, and the owner's URL is what the adapter calls.
        const control = ownerSettings && ownerSettings.controlFor ? await ownerSettings.controlFor(key).catch(() => null) : null;
        const record = control && control.base_url ? { ...p, base_url: control.base_url } : p;
        // The vault can activate a new key before a row revision changes. Read once and
        // synchronously bind the adapter to that same value. Equality stays in a private
        // closure: never put the credential or a derived identifier on the adapter/record.
        const apiKey = providerSecret(p, env);
        const stamp = `${p.updated_at}|${p.secret_ref}|${control ? control.updated_at : ''}`;
        const hit = cache.get(key);
        if (hit && hit.stamp === stamp && hit.usesCredential(apiKey)) return { record, adapter: hit.adapter };
        const a = build(record, apiKey);
        sentStamps.set(a, p.auth_mode !== 'none' && apiKey ? sha256(apiKey) : null);
        cache.set(key, { stamp, adapter: a, usesCredential: (value) => value === apiKey });
        return { record, adapter: a };
    }

    // ── Circuit breaker (per provider + model) ─────────────
    // A provider can fail one offer while another offer on the same provider still answers, so the
    // breaker is keyed by (provider, model). provider_health stays as the provider-level roll-up for
    // the console, readiness and older callers; the per-offer rows are the authority.
    const getHealth = db.prepare('SELECT * FROM provider_health WHERE provider_key = ?');
    const putHealth = db.prepare(`INSERT INTO provider_health (provider_key, state, consecutive_failures, opened_at, exhausted_at, last_error, last_success_at, last_failure_at)
        VALUES (@provider_key, @state, @consecutive_failures, @opened_at, @exhausted_at, @last_error, @last_success_at, @last_failure_at)
        ON CONFLICT(provider_key) DO UPDATE SET state = excluded.state, consecutive_failures = excluded.consecutive_failures, opened_at = excluded.opened_at,
          exhausted_at = excluded.exhausted_at, last_error = excluded.last_error, last_success_at = excluded.last_success_at, last_failure_at = excluded.last_failure_at`);
    const getCircuit = db.prepare('SELECT * FROM provider_circuits WHERE provider_key = ? AND model_key = ?');
    const listCircuits = db.prepare('SELECT * FROM provider_circuits WHERE provider_key = ? ORDER BY model_key');
    // A row is written only for the key it names: never over another key's row, never beside one (Setup and the reset
    // read a provider's rows as one key's), and only while provider_key_current names that key (claimCurrentKey), in
    // the same statement: an outcome of a key replaced while it waited (a late answer, a slow write) does not land on
    // the new key's rows, even in the same millisecond. → changes 0 when it did not land.
    // Two requests that fail together may both read the circuit closed: the later write must not clear the claim the
    // earlier one made on the same open circuit (announceOnce), or the owner hears it twice.
    const putCircuit = db.prepare(`INSERT INTO provider_circuits
            (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error, last_success_at, last_failure_at, notified_at)
        SELECT CAST(@provider_key AS text), CAST(@model_key AS text), CAST(@state AS text), CAST(@failure_class AS text), CAST(@consecutive_failures AS bigint),
            CAST(@opened_at AS bigint), CAST(@retry_at AS bigint), CAST(@backoff_ms AS bigint), CAST(@key_stamp AS text), CAST(@last_error AS text),
            CAST(@last_success_at AS bigint), CAST(@last_failure_at AS bigint), CAST(@notified_at AS bigint)
        WHERE NOT EXISTS (SELECT 1 FROM provider_circuits other WHERE other.provider_key = CAST(@provider_key AS text) AND NULLIF(other.key_stamp, '') IS DISTINCT FROM CAST(@key_stamp AS text))
            AND EXISTS (SELECT 1 FROM provider_key_current cur WHERE cur.provider_key = CAST(@provider_key AS text) AND NULLIF(cur.key_stamp, '') IS NOT DISTINCT FROM CAST(@key_stamp AS text))
        ON CONFLICT(provider_key, model_key) DO UPDATE SET
            state = excluded.state, failure_class = excluded.failure_class, consecutive_failures = excluded.consecutive_failures,
            opened_at = excluded.opened_at, retry_at = excluded.retry_at, backoff_ms = excluded.backoff_ms, key_stamp = excluded.key_stamp,
            last_error = excluded.last_error, last_success_at = excluded.last_success_at, last_failure_at = excluded.last_failure_at,
            notified_at = CASE WHEN excluded.notified_at IS NULL AND excluded.state = 'open' AND provider_circuits.state = 'open'
                AND provider_circuits.failure_class = excluded.failure_class AND excluded.failure_class IN ('balance', 'auth') THEN provider_circuits.notified_at ELSE excluded.notified_at END
        WHERE NULLIF(provider_circuits.key_stamp, '') IS NOT DISTINCT FROM excluded.key_stamp`);
    // A sibling's account pause closed by another model's answer, only while it is still the episode that call was sent
    // to probe (episodeOf: opening, retry time, failure count, class) and still the current key's, in the same
    // statement: a 402 that lands between the read and this write (while the audit waits) keeps its new pause.
    const closeProbedCircuit = db.prepare(`UPDATE provider_circuits SET state = 'closed', failure_class = NULL, consecutive_failures = 0,
            opened_at = NULL, retry_at = NULL, backoff_ms = 0, notified_at = NULL
        WHERE provider_key = CAST(@provider_key AS text) AND model_key = CAST(@model_key AS text) AND state = 'open'
            AND failure_class IS NOT DISTINCT FROM CAST(@failure_class AS text)
            AND COALESCE(opened_at, 0) = CAST(@opened_at AS bigint) AND COALESCE(retry_at, 0) = CAST(@retry_at AS bigint)
            AND COALESCE(consecutive_failures, 0) = CAST(@consecutive_failures AS bigint)
            AND NULLIF(key_stamp, '') IS NOT DISTINCT FROM CAST(@key_stamp AS text)
            AND EXISTS (SELECT 1 FROM provider_key_current cur WHERE cur.provider_key = CAST(@provider_key AS text) AND NULLIF(cur.key_stamp, '') IS NOT DISTINCT FROM CAST(@key_stamp AS text))`);
    const putFailureCount = db.prepare(`INSERT INTO provider_failure_counts (provider_key, failure_class, count, updated_at)
        VALUES (@provider_key, @failure_class, 1, @updated_at)
        ON CONFLICT(provider_key, failure_class) DO UPDATE SET count = provider_failure_counts.count + excluded.count, updated_at = excluded.updated_at`);
    const notifyOwner = ownerNotify || createOwnerNotifier({ config, env, fetchImpl, log });

    /** The fingerprint of the provider's current key: a SHA-256, never the key itself. */
    function stampFor(p) {
        if (!p || p.auth_mode === 'none') return null;
        const secret = providerSecret(p, env);
        return secret ? sha256(secret) : null;
    }
    async function keyStamp(key) { return stampFor(await registry.getProvider(key)); }

    // The key an outcome may write for (migrations/0131). claimCurrentKey names `stamp` there, then reads the key again:
    // when it moved meanwhile the claim is taken back (only if no one has written since) and the outcome is the
    // replaced key's. Every circuit write, reset and alert checks this row in its own statement, so a check that
    // passed before a rotation cannot carry an old key's outcome onto the new key's rows afterwards.
    const putCurrentKey = db.prepare(`INSERT INTO provider_key_current (provider_key, key_stamp) VALUES (@key, CAST(@stamp AS text))
        ON CONFLICT (provider_key) DO UPDATE SET key_stamp = excluded.key_stamp WHERE provider_key_current.key_stamp IS DISTINCT FROM excluded.key_stamp`);
    const undoCurrentKey = db.prepare(`UPDATE provider_key_current SET key_stamp = CAST(@now AS text)
        WHERE provider_key = @key AND key_stamp IS NOT DISTINCT FROM CAST(@mine AS text)`);
    /** → whether `stamp` is the provider's key now, recorded as such for the guarded writes. */
    async function claimCurrentKey(key, stamp) {
        const mine = stamp || null;
        await putCurrentKey.run({ key, stamp: mine });
        const now = (await keyStamp(key)) || null;
        if (now === mine) return true;
        await undoCurrentKey.run({ key, mine, now });
        return false;
    }

    /**
     * A key change closes every circuit on its provider: a new key may answer where the old one was
     * refused. The provider record's secret_ref alone is not enough (an env value can change under the
     * same reference), so the resolved key's fingerprint is compared. Nothing about the key is stored.
     */
    async function keyChanged(key, stamp) {
        const rows = await listCircuits.all(key);
        return rows.length > 0 && !rows.every((r) => (r.key_stamp || null) === (stamp || null));
    }
    /**
     * Clears the rows of every other key, only while provider_key_current names `stamp` (in the same statement): a
     * caller still holding a key that was replaced meanwhile deletes nothing, whatever the rows' times. `claim` names
     * `stamp` there first (health: a reading not tied to an outcome that has claimed it). → whether any row went.
     */
    async function resetForNewKey(key, stamp, { claim = false } = {}) {
        if (!(await keyChanged(key, stamp))) return false;
        if (claim && !(await claimCurrentKey(key, stamp))) return false;
        const gone = await db.prepare(`DELETE FROM provider_circuits WHERE provider_key = @key
            AND NULLIF(key_stamp, '') IS DISTINCT FROM CAST(@stamp AS text)
            AND EXISTS (SELECT 1 FROM provider_key_current cur WHERE cur.provider_key = @key AND NULLIF(cur.key_stamp, '') IS NOT DISTINCT FROM CAST(@stamp AS text))`)
            .run({ key, stamp: stamp || null });
        if (!gone || !gone.changes) return false;
        await db.prepare('DELETE FROM provider_health WHERE provider_key = ?').run(key);
        if ((await listCircuits.all(key)).length) await syncProviderHealth(key);
        await registry.audit('system', 'provider.circuit_reset', 'provider', key, { metadata: { reason: 'the provider key changed' } });
        return true;
    }
    /** putCircuit, once more after the old key's rows are reset when they blocked it; → whether the row landed. */
    async function putOwnCircuit(row) {
        const first = await putCircuit.run(row);
        if (first && first.changes) return true;
        if (!(await resetForNewKey(row.provider_key, row.key_stamp))) return false;
        const again = await putCircuit.run(row);
        return Boolean(again && again.changes);
    }

    const CLOSED = Object.freeze({ state: 'closed', consecutive_failures: 0, opened_at: null, retry_at: null, backoff_ms: 0, failure_class: null, last_error: null, last_success_at: null, last_failure_at: null, notified_at: null });

    /** One circuit row as the router and the admin API show it; an open row past retry_at is a half-open probe. */
    function circuitView(row) {
        if (!row) return { ...CLOSED, status: 'up', status_reason: null, status_since: null };
        const state = row.state === 'open' && Number(row.retry_at || 0) <= clock.now() ? 'half_open' : row.state;
        const failureClass = row.failure_class || (row.exhausted_at ? 'balance' : null);
        const down = state !== 'closed';
        const until = pausedUntil({ ...row, state, failure_class: failureClass }, clock.now());
        return {
            provider_key: row.provider_key, model_key: row.model_key || '',
            state, failure_class: failureClass, consecutive_failures: Number(row.consecutive_failures) || 0,
            opened_at: row.opened_at == null ? null : Number(row.opened_at),
            retry_at: row.retry_at == null ? null : Number(row.retry_at),
            backoff_ms: Number(row.backoff_ms) || 0,
            exhausted_at: failureClass === 'balance' ? (row.opened_at == null ? null : Number(row.opened_at)) : null,
            last_error: row.last_error || null,
            last_success_at: row.last_success_at == null ? null : Number(row.last_success_at),
            last_failure_at: row.last_failure_at == null ? null : Number(row.last_failure_at),
            notified_at: row.notified_at == null ? null : Number(row.notified_at),
            status: down ? 'down' : 'up',
            status_reason: !down ? null : until ? `paused by the provider until ${whenOf(until)}` : reasonForClass(failureClass),
            status_since: down ? iso(row.opened_at) : null,
            paused_until: until ? iso(until) : null,
        };
    }

    /** A legacy provider_health row (a direct insert, or a state from before 0060), still honoured. */
    function legacyView(h, model = undefined) {
        const failureClass = h.exhausted_at ? 'balance' : null;
        let state = h.state;
        if (state === 'open') {
            const cooldown = h.exhausted_at ? exhaustedCooldownMs() : config.breaker.cooldownMs;
            if (clock.now() - (h.opened_at || 0) >= cooldown) state = 'half_open';
        }
        const down = state !== 'closed';
        return {
            ...CLOSED, ...h, provider_key: h.provider_key, ...(model === undefined ? {} : { model_key: String(model || '') }),
            state, failure_class: failureClass, consecutive_failures: Number(h.consecutive_failures) || 0,
            opened_at: h.opened_at == null ? null : Number(h.opened_at),
            exhausted_at: h.exhausted_at == null ? null : Number(h.exhausted_at),
            status: down ? 'down' : 'up',
            status_reason: down ? reasonForClass(failureClass) : null,
            status_since: down ? iso(h.opened_at) : null,
        };
    }

    /** The provider-level roll-up of its offers, written where readiness and older callers read it. */
    async function syncProviderHealth(key) {
        const rows = await listCircuits.all(key);
        if (!rows.length) { await db.prepare('DELETE FROM provider_health WHERE provider_key = ?').run(key); return; }
        const open = rows.filter((r) => r.state === 'open');
        const half = rows.filter((r) => r.state === 'half_open');
        const state = open.length ? 'open' : half.length ? 'half_open' : 'closed';
        const pick = open[0] || half[0] || rows[0];
        const exhausted = rows.find((r) => r.failure_class === 'balance' && r.state !== 'closed');
        const latest = rows.reduce((a, b) => (Number(b.last_failure_at || 0) > Number(a.last_failure_at || 0) ? b : a), rows[0]);
        const success = Math.max(...rows.map((r) => Number(r.last_success_at) || 0)) || null;
        const failure = Math.max(...rows.map((r) => Number(r.last_failure_at) || 0)) || null;
        await putHealth.run({
            provider_key: key, state, consecutive_failures: Math.max(...rows.map((r) => Number(r.consecutive_failures) || 0)),
            opened_at: pick.opened_at == null ? null : Number(pick.opened_at),
            exhausted_at: exhausted && exhausted.opened_at != null ? Number(exhausted.opened_at) : null,
            last_error: latest.last_error || null, last_success_at: success, last_failure_at: failure,
        });
    }

    /**
     * The health of one offer (model given) or of the provider as a whole (model omitted).
     * A provider-level answer carries every offer's circuit in `circuits`.
     * `readOnly` (a routing plan) writes nothing: circuits a key change would reset read as the closed ones the
     * reset leaves behind (it deletes the provider's circuits and its provider_health row).
     */
    async function health(key, model = undefined, { stamp, readOnly = false, probe = null } = {}) {
        // Internal callers get the identity of the same row that supplied the health;
        // don't infer the identity later from a different database snapshot.
        if (probe) probe.key = legacyProbeKey(key);
        const current = stamp !== undefined ? stamp : await keyStamp(key);
        if (readOnly) {
            if (await keyChanged(key, current)) {
                return model !== undefined
                    ? { ...CLOSED, provider_key: key, model_key: String(model || ''), status: 'up', status_reason: null, status_since: null }
                    : { ...CLOSED, provider_key: key, status: 'up', status_reason: null, status_since: null, circuits: [] };
            }
        } else await resetForNewKey(key, current, { claim: true });
        if (model !== undefined) {
            const row = await getCircuit.get(key, String(model || ''));
            if (row) {
                if (probe) probe.key = offerProbeKey(key, model);
                return circuitView(row);
            }
            // Once a provider has per-offer rows, a model without one has no failure of its own: another
            // model's open circuit must not take it away. provider_health is only a legacy fallback.
            if ((await listCircuits.all(key)).length) {
                return { ...CLOSED, provider_key: key, model_key: String(model || ''), status: 'up', status_reason: null, status_since: null };
            }
            const legacy = await getHealth.get(key);
            return legacy && legacy.state !== 'closed' ? legacyView(legacy, model) : { ...CLOSED, provider_key: key, model_key: String(model || ''), status: 'up', status_reason: null, status_since: null };
        }
        const rows = await listCircuits.all(key);
        if (rows.length) {
            const views = rows.map(circuitView);
            const open = views.find((v) => v.state === 'open');
            const half = views.find((v) => v.state === 'half_open');
            const pick = open || half || views[0];
            const paused = views.find((v) => v.paused_until);
            if (probe) probe.key = offerProbeKey(key, pick.model_key);
            return {
                ...pick, provider_key: key, model_key: undefined,
                ...(paused ? { paused_until: paused.paused_until, status_reason: paused.status_reason, retry_at: paused.retry_at } : {}),
                state: open ? 'open' : half ? 'half_open' : 'closed',
                consecutive_failures: Math.max(...views.map((v) => v.consecutive_failures || 0)),
                last_error: views.reduce((a, b) => (Number(b.last_failure_at || 0) > Number(a.last_failure_at || 0) ? b : a), views[0]).last_error,
                last_success_at: Math.max(...views.map((v) => Number(v.last_success_at) || 0)) || null,
                last_failure_at: Math.max(...views.map((v) => Number(v.last_failure_at) || 0)) || null,
                circuits: views,
            };
        }
        const legacy = await getHealth.get(key);
        return legacy ? legacyView(legacy) : { ...CLOSED, provider_key: key, status: 'up', status_reason: null, status_since: null, circuits: [] };
    }

    /**
     * Whether a call sent with the key `sent` (its adapter's stamp) finished after another key replaced it. Such an
     * outcome says nothing about the key in use now, so it must not be written as that key's circuit or evidence.
     * → { stale, current }; `sent` undefined (no adapter stamp) keeps the old reading of the key at completion. A
     * fresh outcome claims `current` (claimCurrentKey): a key that moves after this is caught by the guarded writes.
     */
    async function sentWithReplacedKey(key, sent, stamp) {
        const current = stamp !== undefined ? stamp : await keyStamp(key);
        if (sent !== undefined && (sent || null) !== (current || null)) return { stale: true, current };
        return { stale: !(await claimCurrentKey(key, current)), current };
    }

    async function recordSuccess(key, model = '', { stamp, sentStamp, seen = null } = {}) {
        const modelKey = String(model || '');
        // An answer to a call sent with a key that has since been replaced is not the current key's answer: no circuit
        // is closed and no last_success_at is written for it (Setup reports it per key, server/api/setup.js). A key
        // replaced after this check is kept off the new key's rows by the provider_key_current guard of every write.
        const late = await sentWithReplacedKey(key, sentStamp, stamp);
        if (late.stale) { countAnswer(key, modelKey, false); slowOffers.answered(key, modelKey); return; }
        const current = late.current;
        const row = await getCircuit.get(key, modelKey);
        // `seen` is what this call was sent to probe (skipReason): model → the episode of its pause. A pause it did not
        // see opened while it was on its way (even in the same millisecond it was sent, or between the check and the
        // send): a call sent before the provider said the account cannot pay (or its usage limit) answered late. It says
        // nothing about now, so the pause stays as it is and the owner is not told again when the next call reopens it.
        const probed = (c) => Boolean(seen && seen[c.model_key || ''] === episodeOf(c));
        if (row && row.state === 'open' && row.failure_class === 'balance' && !probed(row)) {
            countAnswer(key, modelKey, false);
            return;
        }
        const wasOpen = row && row.state && row.state !== 'closed';
        if (wasOpen) await registry.audit('system', 'provider.circuit_closed', 'provider', key, { metadata: { after_failures: Number(row.consecutive_failures) || 0, model: modelKey } });
        const prev = row || {};
        const landed = await putOwnCircuit({
            provider_key: key, model_key: modelKey, state: 'closed', failure_class: null, consecutive_failures: 0,
            opened_at: null, retry_at: null, backoff_ms: 0, key_stamp: current,
            last_error: prev.last_error || null, last_success_at: clock.now(), last_failure_at: prev.last_failure_at || null, notified_at: null,
        });
        if (!landed) { countAnswer(key, modelKey, false); slowOffers.answered(key, modelKey); return; }
        // The key answered, so a usage limit or an empty account it named on another of its models is over too: only the
        // pause this call was sent to probe, and only while it is still that episode.
        for (const other of await listCircuits.all(key)) {
            if ((other.model_key || '') === modelKey || other.state !== 'open' || !accountLimit(other)) continue;
            if (!probed(other)) continue;
            // The close is conditional on that episode in the write itself, and only a close that landed is audited.
            const closed = await closeProbedCircuit.run({
                provider_key: key, model_key: other.model_key || '', failure_class: other.failure_class || null,
                opened_at: Number(other.opened_at) || 0, retry_at: Number(other.retry_at) || 0,
                consecutive_failures: Number(other.consecutive_failures) || 0, key_stamp: current || null,
            });
            if (!closed || !closed.changes) continue;
            await registry.audit('system', 'provider.circuit_closed', 'provider', key, { metadata: { after_failures: Number(other.consecutive_failures) || 0, model: other.model_key || '', by: modelKey } });
        }
        await syncProviderHealth(key);
        countAnswer(key, modelKey, false);
        slowOffers.answered(key, modelKey);
    }

    // ── The empty-answer breaker (plan §V.1 item 6a: "above 20% empty answers in 15 minutes a model leaves the route
    // for an hour, and the operator is alerted") ──
    // An empty answer already fails over to the next offer at once (AI #525/#527), and three in a row open the
    // circuit; a model that answers with nothing on one call in three never trips that. Here every answer of an offer
    // is counted for 15 minutes; past 20% empty (10 answers at least) its circuit opens for an hour with the class
    // 'empty', and the owner hears it once. In memory per process: a restart starts the window again.
    const EMPTY_WINDOW_MS = 15 * 60000, EMPTY_MIN_ANSWERS = 10, EMPTY_RATE = 0.2, EMPTY_OFF_MS = 60 * 60000;
    const answerWindows = new Map();   // provider|model → [{ at, empty }]
    // Offers too slow for a person who waits, and real timeouts in a row (server/providers/slow-offers.js).
    const slowOffers = createSlowOffers({ clock, limitMs: () => config.routing && config.routing.firstAnswerMs });
    // Candidates that are often too slow on a route step behind the ones that answer in time there (slow-offers.js).
    const routeSpeed = createRouteSpeed({ clock, pauseMs: () => config.routing && config.routing.stepBackPauseMs });
    /** Counts one answer; → { answers, empty } when this one put the offer past the rate, else null. */
    function countAnswer(key, model, empty) {
        const k = `${key}|${model || ''}`, now = clock.now();
        const w = (answerWindows.get(k) || []).filter((x) => now - x.at < EMPTY_WINDOW_MS);
        w.push({ at: now, empty: !!empty });
        answerWindows.set(k, w);
        if (!empty || w.length < EMPTY_MIN_ANSWERS) return null;
        const n = w.filter((x) => x.empty).length;
        if (n / w.length <= EMPTY_RATE) return null;
        answerWindows.delete(k);
        return { answers: w.length, empty: n };
    }
    /** Takes an offer off the routes for an hour after too many empty answers, and tells the owner once. */
    async function emptyBreak(key, modelKey, counted, current, row) {
        const now = clock.now();
        const landed = await putOwnCircuit({
            provider_key: key, model_key: modelKey, state: 'open', failure_class: 'empty',
            consecutive_failures: (Number(row && row.consecutive_failures) || 0), opened_at: now, retry_at: now + EMPTY_OFF_MS,
            backoff_ms: EMPTY_OFF_MS, key_stamp: current,
            last_error: `empty on ${counted.empty} of ${counted.answers} answers in 15 minutes`,
            last_success_at: row && row.last_success_at != null ? Number(row.last_success_at) : null, last_failure_at: now, notified_at: null,
        });
        if (!landed) return { opened: false, stale_key: true };
        await registry.audit('system', 'provider.circuit_opened', 'provider', key, {
            metadata: { failure_class: 'empty', model: modelKey, answers: counted.answers, empty: counted.empty },
        });
        await syncProviderHealth(key);
        await announceOnce(key, modelKey, 'empty', now, counted, null, current);
        return { opened: true, state: 'open', opened_at: now, retry_at: now + EMPTY_OFF_MS, backoff_ms: EMPTY_OFF_MS };
    }

    /**
     * Record one failed attempt. Every class is counted (ai_provider_failures_total); only balance, auth
     * and a run of transient failures touch the circuit. rate_limit and request failures move this
     * request on without taking the offer away from anyone else.
     */
    async function recordFailure(key, model = '', err, { stamp, sentStamp } = {}) {
        const failure = classifyFailure(err);
        if (!failure) return null;
        const now = clock.now();
        // Real timeouts in a row (never our own first-answer cut, which does not come here): past the threshold the
        // offer rests for timeoutRestMs instead of the first 30 s pause. Any other failure ends the run.
        const timeoutsInRow = err && err.code === 'provider.timeout' ? slowOffers.timedOut(key, String(model || '')) : (slowOffers.answered(key, String(model || '')), 0);
        // Our own policy refusing an answer is not the provider failing: it produced one.
        const counts = err && err.code !== 'policy.floor_refused';
        if (counts) await putFailureCount.run({ provider_key: key, failure_class: failure.class, updated_at: now });
        // The twin of recordSuccess: a failure of a key that was replaced while the call waited opens, closes or retires
        // nothing on the key in use now (it would mark the new key failing in Setup and pause it for every caller).
        const late = await sentWithReplacedKey(key, sentStamp, stamp);
        if (late.stale) return { ...failure, opened: false, stale_key: true };
        stamp = late.current;
        // An empty answer is a 'request' failure (it moves this request on); it also counts toward the empty-answer
        // breaker, which may take the offer off the routes for an hour.
        if (err && err.code === 'provider.empty') {
            const counted = countAnswer(key, String(model || ''), true);
            if (counted) {
                await resetForNewKey(key, stamp);
                const row = await getCircuit.get(key, String(model || '')) || {};
                return { ...failure, class: 'empty', ...(await emptyBreak(key, String(model || ''), counted, stamp, row)) };
            }
        }
        // The model is gone at this provider: switch its catalogue row off with the provider's words, so routes and the
        // setup stop offering it (the catalogue sync keeps a known model's status, so it stays off). A model this
        // provider does not list (a name sent to the wrong provider) has no row and nothing changes.
        if (failure.class === 'gone' && model) {
            try {
                const row = await registry.getModel(key, String(model));
                if (row && row.status === 'active') {
                    await registry.upsertModel({ provider_key: key, model_key: String(model), status: 'disabled',
                        metadata: { ...(row.metadata || {}), retired: { reason: String(failure.message || '').slice(0, 300), at: new Date(clock.now()).toISOString() } } }, { actor: 'system:retire' });
                    log.warn(`[ai] ${key}/${model} retired: the provider says it is gone (${String(failure.message || '').slice(0, 160)})`);
                    return { ...failure, opened: false, retired: true };
                }
            } catch (e) { log.warn(`[ai] ${key}/${model} could not be retired: ${e.message}`); }
            return { ...failure, opened: false };
        }
        if (!['balance', 'auth', 'transient'].includes(failure.class)) return { ...failure, opened: false };

        const modelKey = String(model || '');
        const current = stamp;
        await resetForNewKey(key, current);
        const row = await getCircuit.get(key, modelKey) || { state: 'closed' };
        const failures = (Number(row.consecutive_failures) || 0) + 1;
        const wasOpen = row.state === 'open' || row.state === 'half_open';
        // A failure after retry_at is the half-open probe failing: the pause starts again from now.
        const probing = row.state === 'half_open' || (row.state === 'open' && Number(row.retry_at || 0) <= now);
        let state = 'closed';
        let openedAt = null;
        let retryAt = null;
        let backoff = 0;
        let notified = row.notified_at == null ? null : Number(row.notified_at);

        if (failure.class === 'balance') {
            // Out of credit, or a usage limit until a date: the provider's state, shared by every request. The pause
            // lasts until the date it names, else the long cooldown, doubling on each failed probe up to a day. A late
            // answer from a call sent before the pause opened neither shortens it nor counts as a probe.
            state = 'open';
            const held = wasOpen && !probing;
            const named = Number(failure.until) > now ? Math.min(Number(failure.until), now + NAMED_MAX_MS) : null;
            openedAt = held && row.opened_at ? Number(row.opened_at) : now;
            if (held) {
                backoff = Number(row.backoff_ms) || 0;
                retryAt = Math.max(Number(row.retry_at) || openedAt + exhaustedCooldownMs(), named || 0);
            } else if (named) {
                retryAt = named;
            } else {
                const prev = Number(row.backoff_ms) || 0;
                backoff = probing && prev > 0 ? Math.min(BALANCE_MAX_MS, prev * 2) : exhaustedCooldownMs();
                retryAt = now + backoff;
            }
            if (!wasOpen) notified = null;
        } else if (failure.class === 'auth') {
            state = 'open';
            openedAt = wasOpen && !probing && row.opened_at ? Number(row.opened_at) : now;
            retryAt = openedAt + exhaustedCooldownMs();
            if (!wasOpen) notified = null;
        } else if (wasOpen || failures >= config.breaker.failureThreshold) {
            state = 'open';
            const initial = config.breaker.transientBackoffMs;
            const max = config.breaker.transientMaxMs;
            backoff = wasOpen ? Math.min(max, Math.max(initial, (Number(row.backoff_ms) || initial) * 2)) : initial;
            const rest = Number(config.breaker.timeoutRestMs) || 0;
            if (!wasOpen && timeoutsInRow >= config.breaker.failureThreshold && rest > backoff) backoff = Math.min(max, rest);
            openedAt = wasOpen && !probing && row.opened_at ? Number(row.opened_at) : now;
            retryAt = now + backoff;
        }

        if (state === 'open' && !wasOpen) {
            await registry.audit('system', 'provider.circuit_opened', 'provider', key, {
                metadata: { failures, failure_class: failure.class, model: modelKey, error: String(failure.message || err && err.message || err).slice(0, 200) },
            });
        }
        const saved = {
            provider_key: key, model_key: modelKey, state,
            failure_class: failure.class, consecutive_failures: failures,
            opened_at: openedAt, retry_at: retryAt, backoff_ms: backoff, key_stamp: current,
            last_error: String(failure.message || err && err.message || err || '').slice(0, 500),
            last_success_at: row.last_success_at == null ? null : Number(row.last_success_at),
            last_failure_at: now, notified_at: notified,
        };
        // Another key's row took this place after the check (the key was replaced meanwhile): nothing opened, no alert.
        if (!(await putOwnCircuit(saved))) return { ...failure, opened: false, stale_key: true };
        await syncProviderHealth(key);
        if (state === 'open' && (failure.class === 'balance' || failure.class === 'auth') && !notified) {
            await announceOnce(key, modelKey, failure.class, now, null, pausedUntil(saved, now), current);
        }
        return { ...failure, opened: state === 'open', state, opened_at: openedAt, retry_at: retryAt, backoff_ms: backoff };
    }

    /**
     * Announce an open circuit at most once: the database row is claimed before the push, so two
     * requests that fail together cannot both send. A failed push releases the claim for a later try. `stamp` (the
     * key the outcome was sent with) claims only that key's row and only while it is the current one: a refusal of a
     * key replaced meanwhile tells the owner nothing.
     */
    async function announceOnce(key, model, failureClass, at = clock.now(), counted = null, until = null, stamp = undefined) {
        const claimed = stamp === undefined
            ? await db.prepare("UPDATE provider_circuits SET notified_at = ? WHERE provider_key = ? AND model_key = ? AND notified_at IS NULL AND state = 'open'")
                .run(at, key, String(model || ''))
            : await db.prepare(`UPDATE provider_circuits SET notified_at = @at WHERE provider_key = @key AND model_key = @model AND notified_at IS NULL AND state = 'open'
                AND NULLIF(key_stamp, '') IS NOT DISTINCT FROM CAST(@stamp AS text)
                AND EXISTS (SELECT 1 FROM provider_key_current cur WHERE cur.provider_key = @key AND NULLIF(cur.key_stamp, '') IS NOT DISTINCT FROM CAST(@stamp AS text))`)
                .run({ at, key, model: String(model || ''), stamp: stamp || null });
        if (!claimed || !claimed.changes) return false;
        if (await alertOwner(key, model, failureClass, counted, until)) return true;
        await db.prepare('UPDATE provider_circuits SET notified_at = NULL WHERE provider_key = ? AND model_key = ? AND notified_at = ?')
            .run(key, String(model || ''), at);
        return false;
    }

    /** One owner message per open balance/auth circuit, with the provider's own class, never a request body. */
    async function alertOwner(key, model, failureClass, counted = null, until = null) {
        const offer = model ? `${key}/${model}` : key;
        if (failureClass === 'balance' && until) {
            return await notifyOwner({ title: 'A provider paused our key', message: `${key} says this key reached its usage limit and works again on ${whenOf(until)}. OpenVibe.AI skips ${key} until then, tries it once after, and uses the other offers meanwhile.` });
        }
        if (failureClass === 'empty') {
            const said = counted ? ` on ${counted.empty} of its last ${counted.answers} answers` : '';
            return await notifyOwner({ title: 'A model keeps answering with nothing', message: `${offer} answered with nothing${said} in 15 minutes. OpenVibe.AI took it off every route for an hour and is answering with the next offers.` });
        }
        const title = failureClass === 'balance' ? 'A provider is out of credit' : 'A provider key was refused';
        const message = failureClass === 'balance'
            ? `${offer} says its account is out of credit. OpenVibe.AI is using the other offers until it is topped up.`
            : `${offer} refused its key. OpenVibe.AI is using the other offers until the key is replaced.`;
        return await notifyOwner({ title, message });
    }

    /** At boot: an open balance/auth circuit that was never announced (a crash before the push) is announced once. */
    async function notifyOpenCircuits() {
        const rows = await db.prepare("SELECT * FROM provider_circuits WHERE state = 'open' AND failure_class IN ('balance', 'auth') AND notified_at IS NULL").all();
        let sent = 0;
        for (const row of rows) {
            if (await announceOnce(row.provider_key, row.model_key, row.failure_class, clock.now(), null, pausedUntil(row, clock.now()))) sent++;
        }
        return sent;
    }

    async function resetHealth(key) {
        await db.prepare('DELETE FROM provider_circuits WHERE provider_key = ?').run(key);
        await db.prepare('DELETE FROM provider_health WHERE provider_key = ?').run(key);
    }

    // ── Pricing: platform.rate-card@1 per metric (server/providers/rate-cards.js; models row -> AI_PRICING_JSON -> flat) ──
    /** The { in, cached, out } rate cards for a provider + model, or null for a provider that is never billed. */
    // supply: what the provider charges OpenVibe (the row's own price, no override and no margin): Billing's supply cost.
    async function rateCardsFor(providerKey, model, { supply = false } = {}) {
        const p = await registry.getProvider(providerKey);
        if (!p || isFreeProvider(p)) return null;
        const row = model ? await registry.getModel(providerKey, model) : null;
        return cardsOf(p, row, model, { supply });
    }
    /** rateCardsFor for a provider record and model row the caller already has. */
    function cardsOf(p, row, model, { supply = false } = {}) {
        if (!p || isFreeProvider(p)) return null;
        const providerKey = p.key;
        const markup = supply ? 0 : (Number(p.metadata && p.metadata.markup_percent) || 0);
        const override = !supply && row && row.metadata && row.metadata.owner_override && row.metadata.owner_override.cost;
        const baseCost = row ? { ...row.cost, ...(override || {}) } : null;
        const billable = row && override ? { ...row, cost: baseCost } : row;
        const cards = rates.buildCards({ providerKey, model: model || null, row: billable, pricing: config.pricing });
        if (!cards || markup <= 0) return cards;
        return Object.fromEntries(Object.entries(cards).map(([kind, card]) => [kind, { ...card, unit_price_usd: Number(card.unit_price_usd) * (1 + markup / 100) }]));
    }
    /**
     * The cards the run of an answer on a person's own key is priced on (its cost_usd): AI_PRICING_JSON only, as typed
     * (an unset price is 0, never the flat rates; no markup, no owner override). The run's receipt (server/runs.js
     * writeReceipt) shows the same prices, so its per-million prices and its cost never disagree.
     */
    function ownKeyRunCards(providerKey, model) {
        return rates.buildCards({ providerKey, model: model || null, pricing: config.pricing, flat: false });
    }
    /** Those prices for the receipt: { in, out, cached, source }, all null for a model AI_PRICING_JSON does not price. */
    function ownKeyRunPrice(providerKey, model) {
        const cards = ownKeyRunCards(providerKey, model);
        const priced = Boolean(rates.tableEntry((config.pricing || {}).table, model || null));
        return { ...(priced ? rates.pricesOf(cards) : { in: null, out: null, cached: null }), source: cards.in.source };
    }
    async function priceFor(providerKey, model) {
        const cards = await rateCardsFor(providerKey, model);
        return cards ? rates.pricesOf(cards) : { in: 0, out: 0, cached: 0 };
    }
    async function costOf(providerKey, model, usage, { supply = false } = {}) {
        const cards = await rateCardsFor(providerKey, model, { supply });
        if (!cards) return 0;
        const longContext = providerKey === 'meta' && model === 'muse-ember-1.0' && Number(usage && usage.input) > 200000;
        return rates.costOfUsage(longContext ? rates.applyMultiplier(cards, 3, 'long_context') : cards, usage);
    }

    // ── The tier a run is priced on (BA1) ────────────────────────────
    /**
     * The order a run that may wait tries its candidates in: the host's own model first, when it is idle
     * and the route's quality allows it.
     *
     * The quality gate: a route that names its model (constraints.model) keeps that model — a small local
     * model never answers work whose route says which model it wants (The Rundown is written by the creative
     * model, never by the host's llama.cpp). The authority is the network's choice of provider, not a demand
     * for a model: the host's own model may still answer first, because it costs the network nothing. The
     * local model serves short text only (localCanServe), and the attempt loop skips it when the host's one
     * local slot is busy, so a paid outage never turns into a stampede and a busy host never waits for it.
     */
    /** Whether some enabled provider has this model active (a minute's answer). See the pin note in the offers loop. */
    const pinChecks = new Map();
    async function pinServed(model) {
        const hit = pinChecks.get(model);
        if (hit && Date.now() - hit.at < 60000) return hit.ok;
        let ok = false;
        for (const p of await registry.listProviders()) {
            if (p.status === 'disabled') continue;
            const m = await registry.getModel(p.key, model).catch(() => null);
            if (m && m.status === 'active') { ok = true; break; }
        }
        if (!ok && (!hit || hit.ok)) console.warn(`[routing] no enabled provider serves the pinned model ${model}: its routes use their pools' own models`);
        pinChecks.set(model, { at: Date.now(), ok });
        if (pinChecks.size > 200) pinChecks.clear();
        return ok;
    }

    async function orderForWaiting(list, { route, operation, req }) {
        const c = (route && route.constraints) || {};
        if (c.model) return list;
        // Opt-in per route (Opus, 11-07): the host's small model writes only where a route says its output may come
        // from one. Without the flag the router's own order stands, so no visible text changes quality.
        if (c.allow_local !== true) return list;
        if (!localCanServe(route, operation, req)) return list;
        const local = [];
        const rest = [];
        for (const candidate of list) {
            const p = await registry.getProvider(candidate.provider);
            if (p && isLocalModel(p)) local.push(candidate);
            else rest.push(candidate);
        }
        return local.length ? [...local, ...rest] : list;
    }

    /**
     * Spend a free allowance first (2026-11-10): while a provider's stated monthly/one-time tokens are not
     * used up and the promotion has not ended, its offers lead the order for eligible work. It is never
     * moved ahead for a person's private data when the provider trains on or retains a prompt.
     */
    async function orderFreeAllowance(list, ctx = {}) {
        const rules = ownerSettings ? await ownerSettings.getRules().catch(() => null) : null;
        const privateRequest = !(rules && rules.private_training === true) && traits.isPrivateRequest(ctx);
        const freeFirst = !(rules && rules.free_allowance_first === false);
        const first = [];
        const rest = [];
        const rank = new Map();
        for (const c of list) {
            const p = await registry.getProvider(c.provider);
            rank.set(c, p ? traits.trainingRank(p) : 1);
            if (!freeFirst) { rest.push(c); continue; }
            // A provider that is off or has no key is never moved ahead: its free tokens cannot be spent yet.
            const usable = p && p.status === 'active' && modelCatalog.hasCredential(p, env);
            if (!usable) { rest.push(c); continue; }
            if (privateRequest && traits.trainsOrRetains(p)) { rest.push(c); continue; }
            const row = c.model ? await registry.getModel(c.provider, c.model) : null;
            const allowed = traits.latencyAllows(p, row, ctx.latencyClass || 'interactive');
            const a = allowed ? traits.allowanceLeft(p, { used: await allowanceUsed(p.key, p), now: clock.now() }) : null;
            if (a && !a.ended && a.left > 0 && traits.traitsOf(p) && traits.traitsOf(p).free_only === true) first.push(c);
            else rest.push(c);
        }
        // Prefer providers that never train on a prompt (the owner, 12-07: people's content goes first to providers whose
        // terms say no-train; the free tiers that train, Gemini's and Mistral's, "if it has the spare usage"). Within the
        // free allowances and within the rest, the no-train offers lead and the training ones follow as overflow, so a free
        // tier that trains is still used before anything paid. Stated no-train first, terms not recorded next, stated
        // training last; the order within each is kept.
        // A route that names its authority (the offer tried first, the rest only if it fails) keeps that order.
        if (ctx.authority) return first.length ? [...first, ...rest] : list;
        const noTrainFirst = (xs) => [0, 1, 2].flatMap((r) => xs.filter((c) => rank.get(c) === r));
        return [...noTrainFirst(first), ...noTrainFirst(rest)];
    }

    /**
     * The tier one candidate may run on, for a run that may wait:
     *
     *   local     the host's own model: capacity the network already pays for;
     *   flex      a provider that publishes a Flex tier (OpenAI, DeepInfra): slower, cheaper;
     *   offpeak   a provider whose own price is lower right now (DeepSeek's off-peak hours);
     *   standard  everything else.
     *
     * The tier is what the run is priced on, so it is only ever a tier the provider actually sells: a
     * provider with no Flex multiplier and no off-peak price is a standard run.
     */
    async function tierFor({ p, model, operation, at }) {
        if (!p) return 'standard';
        if (isLocalModel(p)) return 'local';
        // The owner's tier choice for this provider (migration 0075) is the first word; a provider that does
        // not sell Flex keeps the standard tier rather than being asked for a tier it refused.
        const control = ownerSettings && ownerSettings.controlFor ? await ownerSettings.controlFor(p.key).catch(() => null) : null;
        if (control && control.tier === 'standard') return 'standard';
        if (control && control.tier === 'flex' && tiers.TIERED_OPS.has(operation)) {
            const row = model ? await registry.getModel(p.key, model) : null;
            if (tiers.multiplierOf(p, 'flex') != null || (row && row.metadata && row.metadata.service_tier === 'flex')) return 'flex';
            return 'standard';
        }
        if (tiers.TIERED_OPS.has(operation) && tiers.multiplierOf(p, 'flex') != null) return 'flex';
        if (offPeak && model) {
            const off = await offPeak.priceAt(p.key, model, at);
            if (off && (off.input != null || off.output != null)) return 'offpeak';
        }
        return 'standard';
    }

    /**
     * The cost of one call on the tier it really ran on, and what the wait earned: the standard price
     * minus the real one.
     *
     * A tier nobody priced is priced at the standard rate. The network never claims a saving it cannot
     * see: a provider that does not say which tier it served is priced at the list price.
     */
    /**
     * What an attempt that gave no usable answer cost, told to ctx.onFailedSpend({ cost_usd, unresolved, provider, model }).
     * The provider's own count when it had answered (nothing in it, a refused answer), or had one answer billed before it was
     * asked again (usageSoFar, or `earlier` when another model answered that first ask). A refusal or an error of the provider's costs nothing, nor does a request that never left.
     * One that ended with no count (the caller left, it took too long, the line broke) may still be billed: `unresolved`,
     * with what it had read as the estimate; a spend cap books the most it could cost instead (providers/spend-cap.js).
     */
    async function failedSpend(ctx, { p, c, model, sent, answered, err, earlier = null, capped = false }) {
        try {
            if (!p || isFreeProvider(p)) return;
            const told = answered && answered.usage && (answered.usage.input || answered.usage.output || answered.usage.reasoning) ? answered.usage : null;
            const unresolved = !told && (Boolean(answered) || (Boolean(ctx.signal && ctx.signal.aborted) || LOST.has(err && err.code)) && !(err && err.notSent));
            const read = Array.isArray(sent.input) ? sent.input.join(' ') : `${(sent.system || []).map((x) => x.text).join('')}${JSON.stringify(sent.messages || [])}`;
            const usage = told || usageParser.addUsage(err && err.usageSoFar, unresolved ? { input: tokensAbout(read) + (sent.image ? 1000 : 0), output: 0, cached: 0 } : null);
            if (!usage) return;
            // Under a hard limit (capped) the attempt is priced on the offer's own card, the one its limit was worked out on.
            const priced = await costOnTier({ providerKey: c.provider, model: (!capped && answered && answered.model) || model, usage, tier: 'standard', p });
            // The adapter's earlier call on another model (it asked again with more room, providers/gemini.js): billed
            // too, at the model that ran it.
            const before = earlier ? await costOnTier({ providerKey: c.provider, model: (typeof earlier.model === 'string' && earlier.model) || model, usage: earlier, tier: 'standard', p }) : null;
            const cost = (Number(priced.cost) || 0) + (Number(before && before.cost) || 0);
            if (cost > 0 || unresolved) ctx.onFailedSpend({ cost_usd: cost, ...(unresolved ? { unresolved: true } : {}), provider: c.provider, model });
        } catch (e) { log.warn(`[ai] what a failed attempt cost could not be told: ${e.message}`); }
    }
    async function costOnTier({ providerKey, model, usage, tier, p }) {
        const cards = await rateCardsFor(providerKey, model);
        if (!cards) return { cost: 0, standard: 0, saved: 0 };
        // Meta's Muse Ember long-context tier applies to the whole request when input (cached included) exceeds 200K.
        const longContext = providerKey === 'meta' && model === 'muse-ember-1.0' && Number(usage && usage.input) > 200000;
        const billable = longContext ? rates.applyMultiplier(cards, 3, 'long_context') : cards;
        const standard = rates.costOfUsage(billable, usage);
        if (tier === 'standard' || tier === 'local') return { cost: standard, standard, saved: 0 };
        if (tier === 'offpeak') {
            const off = offPeak ? await offPeak.priceAt(providerKey, model, clock.now()) : null;
            if (!off) return { cost: standard, standard, saved: 0 };
            // The provider's own off-peak price, and only where it is lower than the card's price.
            const cheaper = (card, price) => (price == null || price > card.unit_price_usd ? card : { ...card, unit_price_usd: price });
            const offCards = { in: cheaper(cards.in, off.input), cached: cheaper(cards.cached, off.cached_read), out: cheaper(cards.out, off.output), cache_write: cards.cache_write };
            const cost = rates.costOfUsage(offCards, usage);
            return { cost, standard, saved: Math.max(0, standard - cost) };
        }
        const multiplier = tiers.multiplierOf(p, tier);
        if (multiplier == null) return { cost: standard, standard, saved: 0 };
        const tierCards = rates.cardsForTier(cards, { multiplier, tier });
        const cost = rates.costOfUsage(tierCards, usage);
        return { cost, standard, saved: Math.max(0, standard - cost) };
    }

    // ── Provider state: platform.provider-state@1 per provider, from usage_daily and the breaker ──
    // One read for every candidate per placement, each provider bounded in SQL by its own cards' first day (the
    // keys and days are paired arrays), so a no-reset card's long window never widens a day or month candidate's
    // scan; providerState then trims each metric to its own card's period, so sharing the read changes no total.
    const getPeriodUsage = db.prepare(`SELECT u.provider_key, u.day, u.model_key, SUM(u.tokens_in)::bigint AS tokens_in, SUM(u.tokens_out)::bigint AS tokens_out, SUM(u.tokens_cached)::bigint AS tokens_cached
        FROM unnest(?::text[], ?::text[]) AS b(provider_key, since)
        JOIN usage_daily u ON u.provider_key = b.provider_key AND u.day >= b.since
        GROUP BY u.provider_key, u.day, u.model_key`);
    // Plan 241 (next): the usage placement reads, kept a short while in memory so routing decisions close together do
    // not reread it. An entry is keyed by its provider AND the period start it was read from (the cards' first day, or
    // the free allowance's), so another period never reuses it and each card still trims to its own period. A run's
    // recorded usage clears it (quotas.account() calls forgetUsage), and a read that started before that clear is not
    // kept. Off unless AI_ROUTING_USAGE_CACHE_MS is above zero.
    const USAGE_CACHE_MAX = 2000;
    const usageCache = new Map();
    let usageGeneration = 0;
    const usageCacheMs = () => Math.max(0, Number(config.routing && config.routing.usageCacheMs) || 0);
    function cachedUsage(key) {
        const ttl = usageCacheMs();
        const hit = ttl ? usageCache.get(key) : undefined;
        if (!hit) return undefined;
        const age = clock.now() - hit.at;
        if (age < 0 || age >= ttl) { usageCache.delete(key); return undefined; }
        return hit.value;
    }
    function keepUsage(key, value, generation) {
        if (!usageCacheMs() || generation !== usageGeneration) return;
        if (usageCache.size >= USAGE_CACHE_MAX) usageCache.clear();
        usageCache.set(key, { at: clock.now(), value });
    }
    /** Drop every cached usage total: a run's usage was just recorded. */
    function forgetUsage() {
        usageGeneration++;
        usageCache.clear();
        for (const m of filledAt.values()) m.clear();
    }
    // Plan 241 (next): how many usage reads a cache of each length would have saved, counted whether the cache is on
    // or not, so AI_ROUTING_USAGE_CACHE_MS can be chosen from production's own traffic (ai_routing_usage_rereads_total
    // beside ai_routing_usage_reads_total on /metrics). Each length keeps its own simulated cache, with the real cache's
    // rule: a total is kept from the read that filled it (same provider and period start) until that length has passed
    // or a run is recorded, and a fresh total is not refilled by a later read. A read counts as a repeat for a length
    // only when every total it asked for was fresh in that length's cache, so steady traffic is not counted against
    // the last read (a read every 3 s is not all saved by a 5 s cache: every second one still reads). A failed read is
    // counted as failed, never as a repeat or as a read.
    const USAGE_WINDOWS = [['1s', 1000], ['5s', 5000], ['15s', 15000], ['60s', 60000]];
    const filledAt = new Map(USAGE_WINDOWS.map(([label]) => [label, new Map()]));
    const usageCounts = new Map();
    const countUsage = (kind, name, n = 1) => { const k = `${kind}\u0000${name}`; usageCounts.set(k, (usageCounts.get(k) || 0) + n); };
    /** For each length, which keys its cache holds fresh now, taken before the read starts. */
    function usageFresh(keys) {
        const now = clock.now();
        return USAGE_WINDOWS.map(([label, ms]) => keys.map((key) => {
            const at = filledAt.get(label).get(key);
            return at !== undefined && now - at >= 0 && now - at < ms;
        }));
    }
    /** Fill each length's cache with the keys it did not hold fresh (a read just made, or a real cache hit). */
    function fillUsage(keys, fresh) {
        const at = clock.now();
        USAGE_WINDOWS.forEach(([label], w) => {
            const m = filledAt.get(label);
            keys.forEach((key, i) => {
                if (fresh[w][i]) return;
                if (m.size >= USAGE_CACHE_MAX) m.clear();
                m.set(key, at);
            });
        });
    }
    function countUsageRead(kind, keys, fresh, generation) {
        countUsage(kind, 'read');
        USAGE_WINDOWS.forEach(([label], w) => { if (fresh[w].every(Boolean)) countUsage(kind, `within:${label}`); });
        if (generation !== usageGeneration) return;
        fillUsage(keys, fresh);
    }
    /** A total the real cache answered: each simulated cache that no longer holds it would have read it now. */
    function countUsageHit(kind, key) {
        countUsage(kind, 'cached');
        fillUsage([key], usageFresh([key]));
    }
    /** The counts since this process started: reads, failed reads, totals answered from memory, repeats per window. */
    function usageReadStats() {
        return ['state', 'allowance'].map((kind) => ({
            kind,
            reads: usageCounts.get(`${kind}\u0000read`) || 0,
            failed: usageCounts.get(`${kind}\u0000failed`) || 0,
            cached: usageCounts.get(`${kind}\u0000cached`) || 0,
            rereads: Object.fromEntries(USAGE_WINDOWS.map(([label]) => [label, usageCounts.get(`${kind}\u0000within:${label}`) || 0])),
        }));
    }

    /** One state per provider over the cards the plan uses (cards: { provider: [card, ...] }); each card counts its own period. */
    async function providerStates(cardsByProvider, { readOnly = false } = {}) {
        const now = clock.now();
        const keys = Object.keys(cardsByProvider);
        const rowsOf = new Map(keys.map(key => [key, []]));
        if (keys.length) {
            const since = keys.map(key => rates.usageSince(cardsByProvider[key], now));
            const cacheKey = (i) => `state\u0000${keys[i]}\u0000${since[i]}`;
            const read = [];
            keys.forEach((key, i) => {
                const hit = cachedUsage(cacheKey(i));
                if (hit) { rowsOf.set(key, hit.slice()); countUsageHit('state', cacheKey(i)); }
                else read.push(i);
            });
            if (read.length) {
                const generation = usageGeneration;
                const readKeys = read.map(cacheKey);
                const fresh = usageFresh(readKeys);
                let rows;
                try { rows = await getPeriodUsage.all(read.map(i => keys[i]), read.map(i => since[i])); } catch (e) { countUsage('state', 'failed'); throw e; }
                for (const r of rows) {
                    const list = rowsOf.get(r.provider_key);
                    if (list) list.push({ day: r.day, model_key: r.model_key, tokens_in: Number(r.tokens_in), tokens_out: Number(r.tokens_out), tokens_cached: Number(r.tokens_cached) });
                }
                countUsageRead('state', readKeys, fresh, generation);
                for (const i of read) keepUsage(cacheKey(i), rowsOf.get(keys[i]).slice(), generation);
            }
        }
        const out = [];
        for (const [key, cards] of Object.entries(cardsByProvider)) {
            const p = await registry.getProvider(key);
            out.push(rates.providerState({ provider: key, cards, usageRows: rowsOf.get(key), breaker: (await health(key, undefined, { readOnly })).state, reserve: p && p.metadata ? p.metadata.reserve : null, now }));
        }
        return out;
    }

    // ── Routing ────────────────────────────────────────────
    /**
     * Local execution never enters the media paid pool, even if a record has no explicit price flag. A gateway passes
     * the prompt on to providers it picks whatever its record's local mark says (server/exchange/privacy.js), so it is
     * never the host's own: a provider_scope=local route (media.local) never sends it a recording's text.
     */
    function isLocalProvider(p) {
        return p.kind === 'whisper' || isLocalModel(p);
    }
    /** The host's text model (local / local2), not its local speech-to-text: the caps below are for text generation. */
    function isLocalModel(p) {
        return Boolean(p.metadata && p.metadata.local && !exchangePrivacy.isGateway(p));
    }
    /**
     * What the host's local model is offered: short text only (summaries, titles, moderation hints, a chat line),
     * never code or long reasoning. Routes that write whole apps or wiki pages (max_output_tokens well over a chat
     * answer, or outlast_provider_timeout), and an OpenAI completion carrying tools (an agent's loop), are not for
     * it; embeddings are small and stay welcome, and speech-to-text is a different local provider.
     */
    function localCanServe(route, operation, req = null) {
        if (operation === 'embed' || operation === 'transcribe') return true;
        if (!['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'complete', 'messages'].includes(operation)) return false;
        // A request carrying tools is an agent's loop, not a short chat answer.
        if (operation === 'complete' && req && req.openai && Array.isArray(req.openai.tools) && req.openai.tools.length) return false;
        if (operation === 'messages' && req && Array.isArray(req.tools) && req.tools.length) return false;
        if (route && route.options && route.options.outlast_provider_timeout) return false;
        // The answer this request actually asked for decides (engine.js puts input.max_tokens on req); a route's own
        // cap is the fallback. Over 800 tokens is long reasoning, not a short text answer.
        const wanted = Number(req && req.maxTokens);
        if (Number.isFinite(wanted)) return wanted <= 800;
        const max = Number(route && route.max_output_tokens);
        return !Number.isFinite(max) || max <= 800;
    }
    /**
     * Billing profiles whose capacity is already paid for: a subscription, a free server or a person's own key.
     * They carry no per-token rate card and are offered as prepaid. The profile is the providers.billing_profile
     * column (migrations/0008): registry.upsertProvider seeds it from metadata on create, the column is the
     * authority afterwards, and the router never reads metadata.
     */
    const PREPAID_PROFILES = ['subscription', 'free', 'byok'];
    function billingProfile(p) { return (p && p.billing_profile) || 'metered'; }
    function isPrepaidProvider(p) { return PREPAID_PROFILES.includes(billingProfile(p)); }
    /** A provider that is never metered: the deterministic stub, free or local servers, and every prepaid profile. */
    function isFreeProvider(p) {
        return p.kind === 'stub' || isLocalProvider(p) || Boolean(p.metadata && p.metadata.paid === false) || isPrepaidProvider(p);
    }
    /**
     * May a developer app's run (ADR-014) use this provider? Never a person's byok key, and a free-only run
     * (ctx.freeOnly: a sandbox run, or any app run no tier budget governs) is limited to free and local
     * capacity: the stub, the local model, a free server or a pooled subscription. A provider that fails
     * this is not offered to the planner at all.
     */
    function appOffered(ctx, p) {
        if (!p) return true;   // an unknown provider keeps its place; skipReason reports it, as before
        if (ctx.appRun && billingProfile(p) === 'byok') return false;
        if (ctx.freeOnly && !isFreeProvider(p)) return false;
        return true;
    }
    /**
     * AI Exchange D3: may the network route paid, managed work to this offer? With the catalog flag on, only an
     * owned deployment or an authorized wholesale agreement may be resold; UNVERIFIED (the default), RESTRICTED and
     * CUSTOMER_BYOK offers stay out of the pool. A person's own key and their own machine never pass through here.
     * With `row` (the offer's model row, or null when the model has none) a gateway's model needs its own evidence
     * (modelCatalog.offerAccessOf); without it the question is the provider's alone.
     */
    function accessOffered(p, ctx, row) {
        if (!(config.modelCatalog && config.modelCatalog.enabled)) return true;
        // OpenVibe's own services (Live's summaries, Chat, Media…) use a provider inside our products: integrated use,
        // not resale. The gate is for outside callers (a person, an app, an Exchange key). It applied to every route
        // until 2026-12-07: switching the catalog on cut OpenVibe's own features off from every UNVERIFIED provider.
        if (ctx && ctx.requesterType === 'service') return Boolean(p);
        // A person on Exchange's own search page, through their forwarded site session, is the same integrated use
        // (12-08): the gate means API access only (an Exchange key, an app, a person's own AI token).
        if (ctx && ctx.siteSession === true) return Boolean(p);
        if (row !== undefined) return Boolean(p) && modelCatalog.managedOfferAllowed(p, row, clock.now());
        return Boolean(p) && modelCatalog.managedAccessAllowed(p);
    }
    /** Operations served only by registered models of one type (never a provider's default chat model). */
    const MODEL_TYPE = { embed: 'embedding', transcribe: 'stt', image: 'image' };
    // A model that only embeds, transcribes, speaks, ranks or draws never answers a text request (12-13: the shared
    // provider's text-embedding-3-small, the cheapest offer, was tried first for Blog's JSON tagging and Design's chat,
    // and OpenAI answered "You are not allowed to sample from this model" 31 times a day).
    const NOT_TEXT = new Set(['embedding', 'stt', 'tts', 'rerank', 'image', 'video', 'moderation']);
    const answersOperation = (row, operation) => !row || !row.type || (MODEL_TYPE[operation] ? row.type === MODEL_TYPE[operation] : !NOT_TEXT.has(row.type));
    const offerId = (provider, model) => (model ? `${provider}:${model}` : provider);
    const splitOfferId = (id) => {
        const i = String(id).indexOf(':');
        return i < 0 ? { provider: id, model: null } : { provider: id.slice(0, i), model: id.slice(i + 1) };
    };

    // ── Capability pool (T6 phase 1): placement over every provider that can serve the capability ──
    const getRouteState = db.prepare('SELECT * FROM placement_state WHERE route_key = ?');
    const getProviderStats = db.prepare(`SELECT provider, MAX(latency_p95_ms) AS p95, SUM(requests)::bigint AS requests, SUM(errors)::bigint AS errors
        FROM provider_stats_daily WHERE day >= ? GROUP BY provider`);
    async function statsByProvider(days = 7) {
        const from = new Date(clock.now() - days * 86400000).toISOString().slice(0, 10);
        const m = new Map();
        for (const r of await getProviderStats.all(from)) m.set(r.provider, { p95: r.p95 == null ? null : Number(r.p95), requests: Number(r.requests), errors: Number(r.errors) });
        return m;
    }

    /**
     * The order the router tries for a capability route: openvibe-sdk/placement ranks every provider whose
     * capabilities cover the operation, by objective, price (the model rate card), measured latency and
     * health (placement_state error rate + the breaker); hysteresis through the route's current placement.
     * The stub is never a placement candidate (synthetic output must not win on price) — it is appended last.
     */
    const getAllowanceUsage = db.prepare(`SELECT COALESCE(SUM(tokens_in + tokens_out), 0)::bigint AS t FROM usage_daily WHERE provider_key = ? AND day >= ?`);
    /** Tokens this provider's free allowance has used this period (0 for a provider with no allowance). */
    async function allowanceUsed(providerKey, record) {
        try {
            const since = traits.allowancePeriodStart(record, clock.now());
            const key = `allowance\u0000${providerKey}\u0000${since || ''}`;
            const hit = cachedUsage(key);
            if (hit !== undefined) { countUsageHit('allowance', key); return hit; }
            const generation = usageGeneration;
            const fresh = usageFresh([key]);
            let row;
            try {
                row = since ? await getAllowanceUsage.get(providerKey, since)
                    : await db.prepare('SELECT COALESCE(SUM(tokens_in + tokens_out), 0)::bigint AS t FROM usage_daily WHERE provider_key = ?').get(providerKey);
            } catch (e) { countUsage('allowance', 'failed'); throw e; }
            const used = Number((row && row.t) || 0);
            countUsageRead('allowance', [key], fresh, generation);
            keepUsage(key, used, generation);
            return used;
        } catch { return 0; }
    }
    /** The request's latency class, as the router will use it. */
    const latencyClassOf = (route, ctx) => (ctx.latencyClass && ['interactive', 'background', 'batch'].includes(ctx.latencyClass))
        ? ctx.latencyClass : ((route && route.constraints && route.constraints.latency_class) || 'interactive');

    async function poolCandidates(route, features, operation, ctx = {}) {
        const stats = await statsByProvider();
        const offers = [];
        const rateCards = [];
        const cardsByProvider = {};
        const seen = new Set();
        const accessExcluded = [];
        const traitExcluded = [];
        const latencyClass = latencyClassOf(route, ctx);
        const rules = ownerSettings ? await ownerSettings.getRules().catch(() => null) : null;
        const allowLimitedInteractive = Boolean(rules && rules.latency_limited_interactive === true);
        const allowFlexInteractive = Boolean(rules && rules.flex_interactive === true);
        const allowPrivateTraining = Boolean(rules && rules.private_training === true);
        // A dynamic policy alias (D3) looks at every active chat/vision model the provider registered, not only its
        // default; the placement and the task router then choose among them. Auto keeps today's one-offer-per-provider.
        const expandModels = Boolean(ctx.aliasPolicy && ctx.aliasPolicy !== 'auto') && !(route.constraints && route.constraints.model);
        const addOffer = async (p, model, caps) => {
            const id = offerId(p.key, model);
            if (seen.has(id)) return;
            // The private objective means OpenVibe-run capacity only (openvibe/private: "never an external provider").
            // 11-29: only Anthropic was kept out, so a private request was answered by the shared pool's gpt-5-nano
            // (its own receipt said "anonymized"). Only a provider OpenVibe runs itself (metadata.local: the local
            // models on its own hardware) receives one; with none up, the request fails rather than leaving. A gateway
            // passes the prompt on whatever its record's local mark says (server/exchange/privacy.js), so it never does.
            if ((ctx.aliasPolicy === 'private' || (route.constraints && route.constraints.objective === 'private'))
                && !(p.metadata && p.metadata.local === true && !exchangePrivacy.isGateway(p))) {
                accessExcluded.push({ provider: p.key, model, eligible: false, excluded_reason: 'private requests use only capacity OpenVibe runs itself', cost: null, latency: null });
                return;
            }
            // The content policy narrows the pool before placement: an uncensored offer never answers a standard
            // request, and the adult tier has no other offer to run on.
            if (!(await policyAllows(registry, p, model, ctx.contentPolicy || 'standard'))) return;
            // The offer's own traits (2026-11-10): a background/batch-only provider never answers an
            // interactive request; a provider that trains on or retains a prompt never receives a person's
            // private data; a free-only allowance that ended or is spent is not called again.
            const row = model ? await registry.getModel(p.key, model) : null;
            if (!answersOperation(row, operation)) {
                traitExcluded.push({ provider: p.key, model, eligible: false, excluded_reason: `a ${row.type} model does not answer ${operation}`, cost: null, latency: null });
                return;
            }
            // A gateway's agreement is not every model's (plan 37): its model is resold only with its own evidence.
            if (!accessOffered(p, ctx, row)) {
                accessExcluded.push({ provider: p.key, model, eligible: false, excluded_reason: modelCatalog.accessReason(p, row, clock.now()), cost: null, latency: null });
                return;
            }
            // A trait keeps the offer out of the call, not out of placement: it stays in the pool with its
            // reason (status down, like a credential-less offer), so explain has one entry per placement offer.
            let traitReason = null;
            if (isRoutingExcludedModel(model, row)) {
                traitReason = 'model is explicitly excluded from routing';
            } else if (!traits.latencyAllows(p, row, latencyClass, 'standard', { allowLimitedInteractive, allowFlexInteractive })) {
                traitReason = `latency_class ${latencyClass} not offered (${(traits.latencyClassesOf(p, row) || []).join('/') || 'interactive only'})`;
            } else if (!allowPrivateTraining && traits.isPrivateRequest(ctx) && traits.trainsOrRetains(p)) {
                traitReason = 'private data: the provider trains on or retains prompts';
            } else {
                const allowance = traits.freeAllowanceOf(p) ? traits.allowanceLeft(p, { used: await allowanceUsed(p.key, p), now: clock.now() }) : null;
                if (allowance && allowance.ended) traitReason = `free allowance ended ${allowance.ends_at}`;
                else if (allowance && traits.traitsOf(p) && traits.traitsOf(p).free_only === true && allowance.left <= 0) traitReason = 'free allowance spent';
            }
            if (traitReason) traitExcluded.push({ provider: p.key, model, eligible: false, excluded_reason: traitReason, cost: null, latency: null });
            seen.add(id);
            const creds = modelCatalog.hasCredential(p, env);
            const h = await health(p.key, undefined, { readOnly: Boolean(ctx.planOnly) });
            const st = stats.get(p.key) || { p95: null, requests: 0, errors: 0 };
            const errorRate = st.requests ? st.errors / st.requests : 0;
            const status = traitReason || p.status !== 'active' || !creds ? 'down' : h.state === 'open' ? 'down' : (h.state === 'half_open' || errorRate > 0.5) ? 'degraded' : 'up';
            const free = isFreeProvider(p);
            // Placement prices an offer on one card: input tokens, the part of a call known before it runs.
            // The cached-input and output cards ride along (costOf bills all three; the state counts each metric).
            const cards = free ? null : await rateCardsFor(p.key, model);
            offers.push({
                offer_id: id, kind: 'provider', provider: p.key, region: 'global',
                trust: (p.metadata && p.metadata.local) || p.kind === 'stub' ? 'community' : 'first-party',
                capabilities: caps.map(f => typeof f === 'string' ? `ai:${f}` : f),
                latency_ms: st.p95 ? { p95: st.p95 } : {}, health: { status },
                pricing: cards ? { model: 'per-operation', rate_card: cards.in.id } : { model: 'prepaid' },
                updated_at: p.updated_at,
            });
            if (cards) {
                rateCards.push(cards.in, cards.cached, cards.out);
                (cardsByProvider[p.key] || (cardsByProvider[p.key] = [])).push(cards.in, cards.cached, cards.out);
            }
        };
        const scope = route.constraints && route.constraints.provider_scope;
        // 12-13: a route's named model is the model it wants while some enabled provider serves it. When none does (the
        // retire job took shared/gpt-5-mini on 12-11 17:14 after "You are not allowed to sample from this model", and
        // The Rundown, Space's builder and Wiki writing answered provider.unavailable for a day and a half), the route
        // falls back to its pool's own models instead of refusing everything. A caller whose pinned model was served but
        // could not answer asks the same way (ctx.pinFallback, plan 210: a search's write step): the pin goes last.
        let pinnedModel = route.constraints && route.constraints.model;
        if (pinnedModel && (ctx.pinFallback || !(await pinServed(pinnedModel)))) pinnedModel = null;
        for (const p of await registry.listProviders()) {
            const caps = await offeredCapabilities(p);
            if (p.key === 'stub' || !caps.some(f => features.includes(f))) continue;
            if (!appOffered(ctx, p)) continue;
            if (scope === 'local' && !isLocalProvider(p)) continue;
            if (scope === 'paid' && isFreeProvider(p)) continue;
            if (!accessOffered(p, ctx)) {
                // A commercial-gate exclusion is provider-wide: it names no model, so explain's entry has the
                // same id shape as the placement candidate it stands for.
                accessExcluded.push({ provider: p.key, model: null, eligible: false,
                    excluded_reason: `provider_access ${modelCatalog.accessOf(p)}`, cost: null, latency: null });
                continue;
            }
            if (MODEL_TYPE[operation]) {
                // A chat model advertised by an OpenAI-shaped provider is not an embedding, STT or image model.
                const type = MODEL_TYPE[operation];
                for (const m of await registry.listModels({ provider: p.key })) {
                    if (m.type === type && m.status === 'active') await addOffer(p, m.model_key, caps);
                }
            } else if (expandModels) {
                const models = (await registry.listModels({ provider: p.key })).filter((m) => m.status === 'active' && (m.type === 'chat' || m.type === 'vision'));
                if (models.length) for (const m of models) await addOffer(p, m.model_key, caps);
                else await addOffer(p, p.default_model || null, caps);
            } else {
                // A route that names its model is offered only by the providers that list it. A provider that lists
                // its models but not this one would only answer an error: DeepSeek's API got "gpt-5-mini" 26 times a
                // day after the creative route's own provider timed out (2026-11-15). A provider with no model list
                // keeps the old reading.
                if (pinnedModel && !(await registry.getModel(p.key, pinnedModel))
                    && (await registry.listModels({ provider: p.key })).some((m) => m.status === 'active')) continue;
                // A pin that names its provider ("gemini:gemini-flash-latest", the setup's pin) is that provider's model:
                // another provider that keeps a model list without it stays a failover with its own model; one with no
                // list at all (a local model, a seam) keeps the old reading (12-05: Mistral got
                // "gemini-flash-latest" on every vision call and answered 400 "Invalid model").
                const pinAuthority = route.constraints && typeof route.constraints.authority === 'string' ? route.constraints.authority.split(':')[0] : '';
                if (pinnedModel && pinAuthority && pinAuthority !== p.key && !(await registry.getModel(p.key, pinnedModel))
                    && (await registry.listModels({ provider: p.key })).length > 0) {
                    if (p.default_model) await addOffer(p, p.default_model, caps);
                    continue;
                }
                // 12-13: a provider with no default model that keeps a model list (Mistral) answered every call with
                // "Missing model parameter": it is offered its first active chat model, and skipped when it has none.
                let offerModel = pinnedModel || p.default_model || null;
                if (!offerModel) {
                    const listed = await registry.listModels({ provider: p.key });
                    const active = listed.filter((m) => m.status === 'active' && (!m.type || m.type === 'chat'));
                    if (active.length) offerModel = active[0].model_key;
                    else if (listed.length) continue;
                }
                await addOffer(p, offerModel, caps);
            }
        }
        // A pinned candidate stays in the pool even when the provider's capability list is incomplete (migration):
        // the pin is an explicit admin assertion that it can serve the route's capability.
        for (const pin of route.pinned || []) {
            if (!pin || !pin.provider || pin.provider === 'stub') continue;
            const p = await registry.getProvider(pin.provider);
            if (!p) continue;
            if (!appOffered(ctx, p)) continue;
            if (scope === 'local' && !isLocalProvider(p)) continue;
            if (scope === 'paid' && isFreeProvider(p)) continue;
            if (!accessOffered(p, ctx)) {
                accessExcluded.push({ provider: p.key, model: null, eligible: false,
                    excluded_reason: `provider_access ${modelCatalog.accessOf(p)}`, cost: null, latency: null });
                continue;
            }
            const declared = await offeredCapabilities(p);
            const caps = route.capability && !declared.includes(route.capability) ? [...declared, route.capability] : declared;
            await addOffer(p, pin.model || p.default_model || null, caps);
        }
        const c = route.constraints || {};
        const requirements = {
            kind: 'ai', mobility: 'request', latency_class: c.latency_class || 'interactive', objective: c.objective || 'balanced',
            capabilities: features.map(f => typeof f === 'string' ? `ai:${f}` : f), units: Number(c.units) || 1, latency_op: operation,
            ...(c.max_latency_ms != null ? { max_latency_ms: Number(c.max_latency_ms) } : {}),
            ...(c.max_cost_usd != null ? { max_cost_usd: Number(c.max_cost_usd) } : {}),
            ...(c.trust ? { trust: c.trust } : {}),
            ...(c.authority ? { authority: c.authority } : {}),
        };
        for (const offer of offers) {
            const validation = contracts.validate('platform.resource-offer@1', offer);
            if (!validation.valid) throw new Error(`invalid platform.resource-offer@1 ${offer.offer_id}: ${JSON.stringify(validation.errors)}`);
        }
        // These are SDK planner options, not fields in the workload contract.
        const { units, latency_op, authority, ...contractRequirements } = requirements;
        const validation = contracts.validate('platform.workload-requirements@1', contractRequirements);
        if (!validation.valid) throw new Error(`invalid platform.workload-requirements@1: ${JSON.stringify(validation.errors)}`);
        const state = await getRouteState.get(route.key);
        const current = state && state.current_provider ? offerId(state.current_provider, state.current_model) : null;
        const states = await providerStates(cardsByProvider, { readOnly: Boolean(ctx.planOnly) });
        const result = placement.plan(requirements, offers, {
            rateCards, states, now: clock.now(), current, minGain: config.placement.minGain,
            weights: { cost: config.placement.costWeight, latency: config.placement.latencyWeight },
        });
        // Spend an entered promotional grant first, but only among candidates the route's own tier, capability,
        // trust, price cap and health checks already accepted. A person's own-key choice never reaches this pool.
        const preferredCreditProvider = creditGrants && ['openai', 'anthropic'].find((provider) => creditGrants.shouldPrefer(provider));
        if (preferredCreditProvider && ctx.personPays !== true && !route.pinned?.length
            && ctx.aliasPolicy !== 'private' && !(route.constraints && route.constraints.objective === 'private')) {
            const promotional = result.candidates.find((x) => x.eligible && (x.provider || splitOfferId(x.id).provider) === preferredCreditProvider);
            if (promotional) {
                result.selected = promotional.id;
                result.reasons = [`${preferredCreditProvider} promotional credit is available above its configured floor`, ...result.reasons];
            }
        }
        const byId = new Map(offers.map(o => [o.offer_id, o]));
        const explain = {
            objective: result.objective, reasons: result.reasons, selected: result.selected,
            candidates: result.candidates.map((x) => {
                const o = byId.get(x.id) || {};
                return { provider: o.provider || splitOfferId(x.id).provider, model: splitOfferId(x.id).model, eligible: Boolean(x.eligible),
                    excluded_reason: x.excluded_because || null, cost: x.estimated_cost_usd == null ? null : x.estimated_cost_usd, latency: x.estimated_latency_ms == null ? null : x.estimated_latency_ms };
            }),
        };
        // An offer the commercial gate kept out is named with its reason, never silently missing from the explain.
        for (const x of accessExcluded) if (!explain.candidates.some((c) => c.provider === x.provider && c.model === x.model)) explain.candidates.push(x);
        // An offer the provider's own traits kept out is named with the trait's reason, on the placement
        // entry it already has; an offer placement never saw is added.
        for (const x of traitExcluded) {
            const hit = explain.candidates.find((c) => c.provider === x.provider && (c.model || null) === (x.model || null));
            if (hit) hit.excluded_reason = x.excluded_reason; else explain.candidates.push(x);
        }
        const order = [];
        if (result.selected) order.push(result.selected);
        const rest = result.candidates.filter(x => x.id !== result.selected).sort((a, b) => {
            const ea = a.eligible && Number.isFinite(a.estimated_cost_usd) ? 0 : 1;
            const eb = b.eligible && Number.isFinite(b.estimated_cost_usd) ? 0 : 1;
            return ea - eb || (a.score ?? Infinity) - (b.score ?? Infinity);
        });
        for (const x of rest) order.push(x.id);
        return { order: order.map(splitOfferId), explain, placement: result, rateCards, states };
    }

    /**
     * A pinned route: [primary, ...fallbacks], exactly as before. A provider an app run may not use
     * (a byok key, or anything metered for a free-only run) leaves the order with its
     * reason in explain.candidates; every other candidate keeps its place, as before.
     */
    async function pinnedCandidates(route, features, ctx = {}) {
        const list = [route.primary, ...(route.fallbacks || [])].filter(c => c && c.provider);
        const explain = { objective: null, reasons: ['pinned route: the primary, then its fallbacks'], selected: null, candidates: [] };
        const rules = ownerSettings ? await ownerSettings.getRules().catch(() => null) : null;
        const allowLimitedInteractive = Boolean(rules && rules.latency_limited_interactive === true);
        const allowFlexInteractive = Boolean(rules && rules.flex_interactive === true);
        const allowPrivateTraining = Boolean(rules && rules.private_training === true);
        const order = [];
        for (const c of list) {
            const entry = await adapter(c.provider);
            const p = entry && entry.record;
            const modelId = c.model || (p && p.default_model) || null;
            const why = await skipReason(p, entry && entry.adapter, features, modelId, { readOnly: Boolean(ctx.planOnly) });
            const offered = appOffered(ctx, p);
            const policyOk = p ? await policyAllows(registry, p, modelId, ctx.contentPolicy || 'standard') : false;
            const row = p && modelId ? await registry.getModel(p.key, modelId) : null;
            const access = accessOffered(p, ctx, row);
            const excludedModel = isRoutingExcludedModel(modelId, row);
            const latencyOk = p ? traits.latencyAllows(p, row, (ctx.latencyClass && ['interactive', 'background', 'batch'].includes(ctx.latencyClass)) ? ctx.latencyClass : ((route.constraints && route.constraints.latency_class) || 'interactive'), 'standard', { allowLimitedInteractive, allowFlexInteractive }) : false;
            const privateOk = p ? !(!allowPrivateTraining && traits.isPrivateRequest(ctx) && traits.trainsOrRetains(p)) : false;
            const excluded = excludedModel ? 'model is explicitly excluded from routing'
                : !policyOk ? 'content_policy'
                : !offered ? (p && billingProfile(p) === 'byok' ? 'byok' : 'free_only')
                : !access ? modelCatalog.accessReason(p, row, clock.now()) : !latencyOk ? 'latency_class'
                : !privateOk ? 'private_data_training' : why;
            explain.candidates.push({
                provider: c.provider, model: modelId, eligible: !excludedModel && offered && access && policyOk && latencyOk && privateOk && !why,
                excluded_reason: excluded, cost: null, latency: null,
            });
            if (!excludedModel && offered && access && policyOk && latencyOk && privateOk) order.push({ provider: c.provider, model: c.model || null });
        }
        return { order, explain };
    }

    /**
     * What a provider offers the pool: its declared capabilities, plus `complete` (a Chat Completions request passed
     * through, ai.complete) when it declares chat and its adapter passes one through (the OpenAI format). No provider
     * declares `complete`, so without this the pool had no offer for /v1/chat/completions (2026-10-15).
     */
    async function offeredCapabilities(p) {
        if (!p.capabilities.includes('chat')) return p.capabilities;
        const extra = ['complete', 'messages'].filter(f => !p.capabilities.includes(f));
        if (!extra.length) return p.capabilities;
        const entry = await adapter(p.key);
        const serves = extra.filter(f => entry && entry.adapter && entry.adapter.supports(f));
        return serves.length ? [...p.capabilities, ...serves] : p.capabilities;
    }

    async function candidatesPlanned(route, features, operation, ctx = {}) {
        let { order, explain, placement: result = null, ...rest } = route.capability && operation
            ? await poolCandidates(route, features, operation, ctx)
            : await pinnedCandidates(route, features, ctx);
        // BENCH-11: an opted-in route may put the cheapest offer statistically tied with Bench's leader first.
        // A route without the opt-in (or without evidence) keeps the order placement just produced.
        if (bench) {
            const picked = await bench.select({ route, order, operation });
            order = picked.order;
            explain.bench = picked.view;
            if (picked.view.status === 'selected' && picked.view.selected) {
                explain.selected = offerId(picked.view.selected.provider, picked.view.selected.model);
                explain.reasons = [picked.view.reason, ...(explain.reasons || [])];
            }
        }
        // A scoped route never ends on synthetic text (media.paid falls back to its extractive overview); an image
        // has no such fallback, so the dev/test stub PNG (AI_STUB_FALLBACK, off in production) still closes it.
        if (config.stubFallback && (ctx.contentPolicy || 'standard') !== 'uncensored'
            && (!(route.constraints && route.constraints.provider_scope) || operation === 'image')
            && !order.some(c => c.provider === 'stub') && await registry.getProvider('stub')) {
            order.push({ provider: 'stub', model: null });
            explain.candidates.push({ provider: 'stub', model: null, eligible: true, excluded_reason: null, cost: 0, latency: null });
        }
        // The owner's ordering, caps and denylists (server/owner-config.js). Empty by
        // installation: a call with no owner row leaves the order exactly as ranked.
        order = await applyOwner(order, explain, { operation, ctx });
        return { order, explain, placement: result, rateCards: rest.rateCards || [], states: rest.states || [] };   // placement: the platform.placement-result@1 explain is built from (pool routes)
    }

    /** describeCandidate for a provider record and model row the caller already has (priceFor: rateCardsFor's cards). */
    function knownCandidate(c, { row = null, record = null }) {
        const model = c.model || (record && record.default_model) || null;
        const cards = cardsOf(record, row, model);
        const prices = cards ? rates.pricesOf(cards) : { in: 0, out: 0 };
        return { provider: c.provider, model, caps: capabilitiesOf(row, record), row, record, priceIn: Number(prices.in) || 0, priceOut: Number(prices.out) || 0 };
    }

    /**
     * What the catalogue knows about one candidate (L36 Y7): its capabilities, its prices, its strength tier.
     */
    async function describeCandidate(c) {
        const entry = await adapter(c.provider);
        const p = entry && entry.record;
        const model = c.model || (p && p.default_model) || null;
        const row = model ? await registry.getModel(c.provider, model) : null;
        const caps = capabilitiesOf(row, p);
        const prices = await priceFor(c.provider, model);
        return { provider: c.provider, model, caps, row, record: p, priceIn: Number(prices.in) || 0, priceOut: Number(prices.out) || 0 };
    }

    /**
     * The facts a compatible run's provider policy is judged on, for one route and operation: the catalogue's prices,
     * the provider's declared data policy, the measured latency and throughput (createProviderMetrics) and, for the
     * quality and value sorts, Bench's event-fed rating. The prices are the billed ones: the retail card a Balance
     * charge is settled on (modelCatalog.retailRate: the owner's override and the provider's margin), never the supply
     * cost, so a max_price ceiling holds against what the caller pays (12-22: a $1.50/M ceiling admitted an offer billed
     * at $2/M on $1/M supply). An offer with no card has no known price. → async (candidate, known?) => facts. Dispatch and the routing
     * preview both call it, so a preview judges a sort on the same stored evidence a run does (12-22: the preview had
     * no measurements and excluded every offer under latency, quality or value). `known` ({ row, record }) skips the
     * registry read when the caller already has the rows. Reads only.
     */
    async function compatFacts({ route, operation, sort }) {
        const ratingEvidence = require('../bench/evidence');
        let ratings = [];
        if (bench && ['quality', 'value'].includes(sort)) {
            // Messages shares completion ratings; this is a provider method, not a public capability.
            const ratingOperation = operation === 'messages' ? 'complete' : operation;
            const ratingRoute = operation === 'messages' ? { ...route, capability: ratingOperation } : route;
            for (const kind of bench.kindCandidates(ratingRoute, ratingOperation)) {
                ratings = await bench.list(kind, bench.categoryFor(route));
                if (ratings.length) break;
            }
        }
        const metricsStore = createProviderMetrics({ db, clock });
        return async (c, known = null) => {
            const d = known ? { row: known.row || null, record: known.record || null } : await describeCandidate(c);
            // A gateway's own policy counts only when its routing holds every upstream (server/exchange/privacy.js).
            const privacy = exchangePrivacy.provenPolicyOf(d.record) || {};
            const metrics = await metricsStore.get(c.provider, c.model);
            // Report's board pages read Bench. Use the same event-fed ratings, never a declared tier.
            const rating = ratings.find(row => ratingEvidence.usable(row) && (
                ratingEvidence.matchesOffer(row, c) || ratingEvidence.matchesOffer(row, {
                    ...c, model: require('../exchange/catalog').canonicalOf(d.row, d.record),
                })
            ));
            const card = d.row ? modelCatalog.retailRate(d.row, d.record) : null;
            const usd = (nano) => (nano == null ? null : Number(nano) / 1e9);
            // The run is metered on rateCardsFor's cards (publishUsage, the run's cost_usd an Exchange key settles on),
            // which take the row's price only when it names an input rate and otherwise AI_PRICING_JSON or the flat
            // rates. A side is held at the higher of the two cards, so a ceiling holds against either charge (12-23: a
            // row with only out_per_mtok 1 passed a $1/M completion ceiling and was metered at the $15/M flat rate).
            // A side the Balance card does not price stays unknown, as before.
            const metered = d.record ? cardsOf(d.record, d.row, c.model) : null;
            const billed = (retail, side) => (retail == null ? null
                : metered ? Math.max(retail, Number(metered[side].unit_price_usd) || 0) : retail);
            return { priceIn: billed(usd(card?.input_nano_usd_per_m), 'in'), priceOut: billed(usd(card?.output_nano_usd_per_m), 'out'), training: privacy.training,
                retention: privacy.retention, latency: metrics?.ttft_ms, throughput: metrics?.decode_tps,
                quality: rating ? Number(rating.rating) : null };
        };
    }

    /**
     * The provider's own timeout for one model (L36 Y7): the catalogue's model row first, then the
     * provider's preset. It is the ceiling: a person can never set a longer one.
     */
    async function providerTimeout(p, model) {
        const row = model ? await registry.getModel(p.key, model) : null;
        const meta = row && row.metadata ? row.metadata : {};
        return Number(meta.timeout_ms) || Number(p.timeout_ms) || 0;
    }

    /**
     * What a routing preset's rules need to know about one offer (server/exchange/constraints.js): its price, the
     * catalogue's tier, its quantization, the region it runs in and its privacy class. Everything is read from the
     * catalogue, the rate cards and the provider's own record: nothing is guessed.
     */
    // `known` ({ row, record }): the rows the routing preview already has, described as describeCandidate does without
    // reading the registry again, so its routing preset and data policy are judged on the facts a run judges them on.
    async function constraintFacts(c, known = null) {
        const d = known ? knownCandidate(c, known) : await describeCandidate(c);
        const meta = (d.row && d.row.metadata) || {};
        const artifact = d.row ? modelCatalog.artifactOf(d.row, d.record) : null;
        const declared = exchangePrivacy.dataPolicyOf(d.record);
        const region = (declared && declared.region)
            || (d.record && d.record.metadata && d.record.metadata.region) || null;
        return {
            priceIn: d.priceIn, priceOut: d.priceOut,
            tier: d.caps.tier || 'balanced',
            quant: (artifact && artifact.quant) || meta.quant || null,
            region,
            privacy: exchangePrivacy.labelFor({ record: d.record }),
        };
    }

    /**
     * What the catalogue knows about the model a caller asked for (L37): the provider, and what the model can do.
     * A model the catalogue never described is not refused: the provider decides.
     */
    async function preferredModel(provider, model, task) {
        const entry = provider ? await adapter(provider) : null;
        const p = entry && entry.record;
        const row = model ? await registry.getModel(provider, model) : null;
        const caps = capabilitiesOf(row, p);
        return { known: Boolean(entry), provider, model, caps, missing: hardNeeds(caps, task) };
    }

    /** The health the pool left a candidate with: 0 up, 1 degraded, 2 down. */
    function healthRank(excluded) {
        const why = String(excluded || '');
        if (/health down/.test(why)) return 2;
        if (/health degraded/.test(why)) return 1;
        return 0;
    }

    /**
     * L36 Y7: pick for the task. The hard needs come first (a model that cannot do the job is never tried),
     * then fit and cost: a light job takes the cheapest capable model, a heavy one the catalogue's strength
     * tier first. The explain says what the task was and why every candidate is there.
     */
    /**
     * The price ceiling for a route pinned to a model that is no longer active, or null (see the run). With live set
     * (a caller falling back from a pin that is served but did not answer), an active pin prices the fallback too: by
     * its authority's row, or else by the first enabled provider that lists the named model ($2/Mtok with no price).
     */
    async function deadPinCeiling(route, { live = false } = {}) {
        const c = (route && route.constraints) || {};
        const pin = typeof c.authority === 'string' ? c.authority : '';
        const at = pin.indexOf(':');
        let row = at > 0 ? await registry.getModel(pin.slice(0, at), pin.slice(at + 1)).catch(() => null) : null;
        if (!row && live && c.model) {
            for (const p of await registry.listProviders()) {
                if (p.status === 'disabled') continue;
                row = await registry.getModel(p.key, c.model).catch(() => null);
                if (row) break;
            }
        }
        if (!live && (!row || row.status === 'active')) return null;
        const out = Number(row && row.cost && row.cost.out_per_mtok);
        // A live pin with no price on record still bounds its fallback, at the $2/Mtok floor.
        return Number.isFinite(out) && out >= 0 ? Math.max(2, out * 4) : live ? 2 : null;
    }

    async function rankCandidates({ list, explain, task, route = null, warmProvider = null, preferred = null, ceiling = null, tierFirst = null, keepOrder = false, policy = null }) {
        const byKey = new Map((explain.candidates || []).map((c) => [c.provider + ':' + (c.model || ''), c]));
        const authority = route && route.constraints ? (route.constraints.authority || null) : null;
        const entries = [];
        const rest = [];
        let stub = null;
        for (const c of list) {
            if (c.provider === 'stub') { stub = c; continue; }        // synthetic output is never a candidate
            const seen = byKey.get(c.provider + ':' + (c.model || ''));
            const d = await describeCandidate(c);
            const missing = hardNeeds(d.caps, task);
            if (missing.length) {
                // A model that cannot do this job is never tried: it leaves the order with its reason.
                if (seen) { seen.eligible = false; seen.excluded_reason = missing.join(','); }
                continue;
            }
            const over = ceiling != null && d.priceOut > Number(ceiling);
            const entry = {
                provider: c.provider, model: d.model, price: over ? Infinity : d.priceIn,
                tier: d.caps.tier || 'balanced', health: healthRank(seen && seen.excluded_reason),
                latency: seen ? seen.latency : null, candidate: c, eligible: !(seen && seen.eligible === false), over,
            };
            // A pinned route keeps its own order (and its skipped candidates where the pin put them).
            if (keepOrder) { entries.push(entry); continue; }
            if (!entry.eligible) { rest.push(c); continue; }             // the pool excluded it (health, cost)
            entries.push(entry);
        }
        const ranked = keepOrder
            ? { order: entries.map((e) => e.candidate), ranked: entries.slice(0, 5) }
            : rank(entries, { task, warm: warmProvider, preferred, authority, tierFirst, policy });
        const order = keepOrder ? ranked.order : [...ranked.order.map((e) => ({ provider: e.provider, model: e.model })), ...rest];
        if (stub) order.push(stub);
        const view = ranked.ranked.map((e) => ({ provider: e.provider, model: e.model, why: reasonFor(e, task), cost: Number.isFinite(e.price) ? e.price : null, tier: e.tier }));
        const reasons = new Map(ranked.order.map((e) => [e.provider + ':' + (e.model || ''), reasonFor(e, task)]));
        return { order, ranked: view, reasons, keepOrder };
    }

    // The planning pass reads the same provider/model/control/cap rows for every candidate,
    // several times over: memoize those reads for this one candidates() call (server/read-memo.js).
    // Dispatch-time reads in execute() (adapter(), skipReason(), the traitRow/pricing reads) run
    // outside the memo and stay fresh, so a provider disabled, retired or repriced during an
    // earlier attempt is never dispatched to by a later fallback.
    const candidates = (...args) => runWithMemo(() => candidatesPlanned(...args));

    function circuitBlock(h) {
        if (h.state !== 'open') return null;
        if (h.paused_until) return 'provider_paused';
        if (h.failure_class === 'balance' || h.exhausted_at) return 'exhausted';
        if (h.failure_class === 'auth') return 'key_refused';
        return 'circuit_open';
    }

    /**
     * Why an offer cannot be dispatched from what the records say alone (no health, rate or probe state). skipReason
     * starts with it, and the routing preview drops the offers it names (12-22: the preview listed a model sync had
     * marked gone, which every run skips).
     */
    // The same reading as the model list's availability (model-catalog offerSkip): what one calls available, the other runs.
    function recordSkipReason(p, row) { return modelCatalog.offerSkip(p, row, env); }

    /**
     * Why a compatible run would skip an offer before any live state is read, for the caller ctx describes: the gates
     * the run's offer loop applies on the records (appOffered, the content policy, accessOffered), then
     * recordSkipReason. The routing preview drops what it names, so its empty list and the run's refusal agree (12-22:
     * the preview listed an uncensored offer a standard run always skips, and called "unavailable" what the run answers
     * 400 ai.model_unavailable). The payer and free-use gates depend on who pays and stay with the run.
     */
    function compatRecordSkip(p, row, ctx = {}) {
        if (!p) return 'unknown_provider';
        if (!appOffered(ctx, p)) return 'app_provider_not_allowed';
        if (!offerPolicyAllows(p, row, ctx.contentPolicy || 'standard')) return 'content_policy';
        // The offer's own access: a gateway's model needs its own evidence (plan 37), as eligibleOffers says.
        if (!accessOffered(p, ctx, row)) return 'provider_access';
        return recordSkipReason(p, row);
    }

    async function skipReason(p, a, features, model = undefined, { readOnly = false, probeHolder = null } = {}) {
        if (!p || !a) return 'unknown_provider';
        if (p.status !== 'active') return 'disabled';
        // Read the current model state even on pinned/default routes: a sync retirement or owner switch
        // must take effect before the next attempt, without requiring the route to be rebuilt.
        const row = model ? await registry.getModel(p.key, model) : null;
        const recorded = recordSkipReason(p, row);
        if (recorded) return recorded;
        if (features.some(f => !a.supports(f))) return 'unsupported';
        // Its published limit for this minute is used up (Altare's 60 a minute, 30 for each flagship): the next offer.
        if (rateGate.full(p, model)) return 'rate_limited';
        const options = { stamp: stampFor(p), readOnly };
        const observed = {};
        const h = await health(p.key, model, { ...options, probe: observed });
        const blocked = circuitBlock(h);
        if (blocked) return blocked;
        // A usage limit or an empty account stops the key, not one model: while any offer of this provider holds such a
        // pause, its other models are skipped too instead of each spending a call to hear the same answer.
        if (model !== undefined) {
            const all = await health(p.key, undefined, options);
            const circuits = all.circuits || [];
            if (circuits.some((v) => v.paused_until)) return 'provider_paused';
            // Another model heard it and is still paused (a limit whose date has passed, or out of credit with no date):
            // this one waits, and once the pause is over a single call at a time tries the key, whichever model it is for.
            const mine = String(model || '');
            const held = circuits.find((v) => (v.model_key || '') !== mine && v.state === 'open' && accountLimit(v));
            if (held) return datedLimit(held) ? 'provider_paused' : 'exhausted';
            if (circuits.some((v) => v.state === 'half_open' && accountLimit(v))) {
                const limit = limitProbeKey(p.key);
                if (probesInFlight.has(limit)) return 'provider_paused';
                if (probeHolder && !readOnly) {
                    probesInFlight.add(limit);
                    probeHolder.limit = limit;
                    // The pauses this call tries: its success closes these episodes, nothing that opens meanwhile.
                    probeHolder.seen = { ...(probeHolder.seen || {}) };
                    for (const v of circuits) if (v.state === 'half_open' && accountLimit(v)) probeHolder.seen[v.model_key || ''] = episodeOf(v);
                }
            }
        }
        // During a legacy probe, the provider stays reserved even as it gains its
        // first per-model row. Other modern offers still have independent probes.
        if (probesInFlight.has(observed.key) || probesInFlight.has(legacyProbeKey(p.key))) return 'circuit_open';
        if (h.state !== 'half_open' || !probeHolder) return null;
        probesInFlight.add(observed.key);
        probeHolder.key = observed.key;
        // This read starts after the claim. A previous probe may have committed and
        // released while the first SELECT was returning its older half-open view.
        const current = {};
        const again = await health(p.key, model, { ...options, probe: current });
        if (again.state !== 'half_open') {
            releaseProbe(probeHolder);
            return circuitBlock(again);
        }
        // A health-row transition did not grant us the new circuit's reservation.
        if (current.key !== observed.key) return 'circuit_open';
        probeHolder.seen = { ...(probeHolder.seen || {}), [String(model || '')]: episodeOf(again) };
        return null;
    }

    /**
     * ctx: { runId, routeKey, routeVersion, signal, logRequest(entry), debugRaw }
     * req: canonical request (system, messages, image, json, maxTokens, temperature, cacheKey, input, filePath, ...)
     */
    /**
     * A run with a person's own key (server/credentials.js): that provider only, no fallback, no circuit breaker
     * shared with anyone, chat operations only; the base URL they chose is reached through guardedFetch. One
     * request-log row per attempt under provider_key byo:<owner>:<subject>, priced by the model's list price.
     */
    /**
     * A run on the person's own machine (credential provider node): one chat completion through OpenVibe.Bot to their
     * model server. Text only, no fallback, nothing spent; one request-log row under byo:<owner>:<subject>.
     * The OpenAI-compatible endpoint (operation complete, plan L55 C3) passes its tools and the calls already made, so an
     * agent's loop (Actor) runs on the person's own model; the machine's answer becomes the completion's one choice.
     */
    async function executeOnMachine(cred, operation, req, ctx = {}) {
        const completing = operation === 'complete';
        if (!completing && !['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'image'].includes(operation)) throw new AiError(422, 'credential.unsupported', `a person's own machine answers text only, not ${operation}`);
        if (req.image) throw new AiError(422, 'credential.unsupported', 'a person\'s own machine reads no pictures yet');
        const wanted = ctx.role || roleOfRoute(ctx.routeKey);
        const model = (wanted && cred.models[wanted]) || cred.models.chat;
        if (!model) throw new AiError(422, 'credential.no_model', 'the person\'s own machine credential names no model (models.chat)');
        const sysText = [...(req.system || []).map((x) => x.text), req.json ? schemaInstruction(req.json) : ''].filter(Boolean).join('\n\n');
        const o = completing ? (req.openai || {}) : null;
        const messages = completing ? machineMessages(o.messages) : [
            ...(sysText ? [{ role: 'system', content: sysText }] : []),
            ...(req.messages || []).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user', content: Array.isArray(m.content) ? m.content.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n') : String(m.content || '') })),
        ];
        const tools = completing ? machineTools(o.tools) : null;
        const base = { operation, provider_key: cred.providerKey, model_key: model, route_key: ctx.routeKey || null, route_version: ctx.routeVersion || null, fallback: 0, prompt_hash: ctx.promptHash || null };
        // A person's own machine is their own capacity: CUSTOMER_BYOK, never a managed resale.
        const ownFacts = { resolved_model: `${cred.provider}/${model}`, revision: null, deployment: cred.providerKey, provider_access: 'CUSTOMER_BYOK', rate_version: null, policy: 'byok', fallback_reason: null };
        if (typeof ctx.onRoute === 'function') await ctx.onRoute(ownFacts);
        const t0 = Date.now();
        try {
            const result = await machines.chat({ machine: cred.machine, subject: cred.subject, model, messages, maxTokens: req.maxTokens, temperature: req.temperature, signal: ctx.signal, timeoutMs: Math.max(5000, Math.min(req.timeoutMs || 120000, 300000)),
                ...(tools ? { tools, toolChoice: o.tool_choice === 'none' ? 'none' : 'auto' } : {}) });
            const usage = result.usage;
            const latency = Date.now() - t0;
            if (ctx.logRequest) ctx.logRequest({ ...base, model_key: result.model, status: 'ok', output_hash: sha256(result.text || ''), tokens_in: usage.input, tokens_out: usage.output, tokens_cached: 0, tokens_estimated: 0, cost_usd: 0, latency_ms: latency });
            const message = result.message || { role: 'assistant', content: result.text };
            const out = completing
                ? { completion: { choices: [{ index: 0, message, finish_reason: result.finish || (message.tool_calls ? 'tool_calls' : 'stop') }], system_fingerprint: null }, text: result.text, json: null, model: result.model, usage }
                : { incomplete: result.incomplete, text: result.text, json: null, model: result.model, usage };
            return { result: out, provider: cred.providerKey, providerKind: 'link', model: result.model, fallbackUsed: false, usage, cost: 0, latencyMs: latency, synthetic: false, tried: [], startedAt: t0,
                explain: { objective: 'own-machine', reasons: [cred.machine === 'any' ? 'the fastest of the person\'s own machines that answered, by their choice' : 'the person\'s own machine, by their choice'],
                    paid_by: 'your machine',
                    selected: { provider: 'link', machine: result.machine || cred.machine, model: result.model },
                    candidates: (result.tried || []).map((x) => ({ provider: 'link', machine: x.machine, skipped: x.error })),
                    attempts: [{ key: 'your machine', provider: 'link', model: result.model, why: 'your own machine', status: 'ok', error: null }],
                    openvibe: ownFacts } };
        } catch (err) {
            if (ctx.logRequest) ctx.logRequest({ ...base, ...(err && err.cooling ? { skip_reason: 'node_cooling_down' } : {}), status: err && err.cooling ? 'skipped' : 'error', latency_ms: Date.now() - t0, error: String(err && err.message || err).slice(0, 500), error_class: classifyFailure(err)?.class || null });
            if (ctx.signal && ctx.signal.aborted) throw new AiError(409, 'run.cancelled', 'run was cancelled');
            throw err;
        }
    }

    /**
     * What one answer on a person's own key cost the key, for its request-log row and so its daily limit (the run's own
     * cost is not this: see executeWithCredential). A model AI_PRICING_JSON prices keeps that price, as before. Any other
     * model (12-24, change list 14: a limited key must not spend uncounted): the cost the provider's answer reported
     * (OpenRouter's usage.cost), else the catalog's price for that model at that provider (its models row as typed: no
     * markup, no override), only when the key reaches that provider's own host; else 0, which the key's daily limit
     * still counts at the standard rates (server/key-day-limit.js). A catalog that cannot be read is logged and leaves 0.
     * Returns { usd, reported }: reported is true only for the provider's own report, so its 0 (an OpenRouter ':free'
     * model) is logged as free (requests.cost_reported) and the daily limit does not count it at the standard rates.
     */
    async function ownKeyCost(cred, operation, models, usage, reported) {
        const names = [...new Set(models.filter(Boolean))];
        const answered = names[0] || null;
        if (rates.tableEntry((config.pricing || {}).table, answered)) {
            return { usd: rates.costOfUsage(ownKeyRunCards(cred.providerKey, answered), usage), reported: false };
        }
        if (reported != null) return { usd: reported, reported: true };
        return { usd: await catalogCost(cred, operation, names, usage), reported: false };
    }
    async function catalogCost(cred, operation, names, usage) {
        if (operation === 'image') return 0;   // a picture is not priced per token: never guessed from a token card
        try {
            const p = await registry.getProvider(cred.provider);
            const host = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return null; } };
            if (!p || !p.base_url || !cred.base_url || host(p.base_url) !== host(cred.base_url)) return 0;
            for (const name of names) {
                const row = await registry.getModel(p.key, name);
                if (row && row.cost && Number.isFinite(row.cost.in_per_mtok) && Number.isFinite(row.cost.out_per_mtok)) {
                    return rates.costOfUsage(rates.buildCards({ providerKey: cred.providerKey, model: name, row }), usage);
                }
            }
        } catch (err) {
            log.warn(`[ai] the catalog price of an answer on a person's ${cred.provider} key could not be read: ${err && err.message}`);
        }
        return 0;
    }

    /**
     * A request for a data policy (a preset's, the caller's data_policy, options.private) on a person's own key or a
     * project's provider: the label its answer would get on the receipt (server/runs.js privacyLabelFor), read before
     * the call, so a private request is never sent where the answer would be labelled below it. Null when it meets the
     * request, else { wanted, label }. A record that cannot be read is no promise: that answer is not private.
     */
    async function ownKeyPrivacyMiss(cred, ctx = {}) {
        const policy = ctx.presetPolicy || null;
        const wanted = policy && policy.data_policy ? String(policy.data_policy).toLowerCase() : ctx.private === true ? 'private' : null;
        if (!wanted || !cred) return null;
        const byo = String(cred.providerKey || '').startsWith('byo:');
        const record = await registry.getProvider(byo ? cred.provider : cred.providerKey).catch(() => null);
        const label = (byo ? exchangePrivacy.ownKeyLabel(record, cred) : exchangePrivacy.labelFor({ record })).label;
        return exchangePrivacy.satisfies(label, wanted) ? null : { wanted, label };
    }

    async function executeWithCredential(cred, operation, req, ctx = {}) {
        if (cred.provider === 'link') return await executeOnMachine(cred, operation, req, ctx);
        // Text operations are all chat completions on the person's provider (templated workflows use generate).
        // A project's own provider (ADR-056 secret, ai.complete) passes a Chat Completions request through as written.
        // The OpenAI-format providers: a Chat Completions request is passed through as written (Codes C3: OpenRouter
        // speaks that format too, so a person's OpenRouter key answers it as well).
        const completing = operation === 'complete' && (PROVIDER_KIND[cred.provider] === 'openai' || cred.provider === 'custom');
        // Codes C3: POST /v1/messages on the person's own key. Only a provider that speaks Anthropic's Messages API serves
        // it — Anthropic itself, DeepSeek and MiniMax (their own Anthropic-compatible endpoints) and a custom endpoint.
        const messaging = operation === 'messages';
        const anthropicFormat = PROVIDER_KIND[cred.provider] === 'anthropic' || cred.provider === 'anthropic' || cred.provider === 'custom';
        if (messaging && !anthropicFormat) throw new AiError(422, 'credential.unsupported', `the ${cred.provider} credential does not speak the Messages API`);
        if (!messaging && !completing && !['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'image'].includes(operation)) throw new AiError(422, 'credential.unsupported', `a person's own key is used for text only, not ${operation}`);
        const guardedFetch = credentialFetch || require('./guarded-fetch').guardedFetch;
        // The person's model for this role: the run's input.role, else the Live role its route names (live.director).
        const wanted = ctx.role || roleOfRoute(ctx.routeKey);
        const role = wanted && cred.models[wanted] ? wanted : null;
        // On the person's Anthropic key the model the caller asked for is theirs to choose; elsewhere the model they stored
        // is the one their provider serves (a Claude Code model name does not exist at DeepSeek).
        const model = ctx.defaultModel || (messaging
            ? ((cred.provider === 'anthropic' || cred.provider === 'custom') && req.model) || cred.models.chat || CREDENTIAL_DEFAULT_MODEL[cred.provider] || 'claude-haiku-4-5-20251001'
            : (req.image && cred.models.vision) || (role && cred.models[role]) || cred.models.chat || CREDENTIAL_DEFAULT_MODEL[cred.provider] || 'gpt-4o-mini');
        const record = { key: cred.providerKey, kind: cred.provider, base_url: cred.base_url, capabilities: cred.capabilities || ['chat', 'json', 'vision'], timeout_ms: 60000 };
        const a = anthropicFormat ? createAnthropicProvider(record, { apiKey: cred.apiKey, fetchImpl: guardedFetch }) : createOpenAiProvider(record, { apiKey: cred.apiKey, fetchImpl: guardedFetch });
        const base = { operation, provider_key: cred.providerKey, model_key: model, route_key: ctx.routeKey || null, route_version: ctx.routeVersion || null, fallback: 0, prompt_hash: ctx.promptHash || null };
        // An upstream's error text is kept in the request log and the run's error; a provider that echoes the key (in a
        // 401 body, a URL) must not put it there, or in a log line, or in an answer.
        const scrub = (text) => {
            const t = String(text == null ? '' : text);
            return cred.apiKey ? t.split(String(cred.apiKey)).join('[redacted]') : t;
        };
        const paidBy = paidByOf(cred);
        const explain = cred.explain || {
            objective: 'own-key', reasons: ['your own key: no shared provider is called'],
            paid_by: paidBy, selected: `${cred.provider}/${model}`, candidates: [],
            attempts: [{ key: paidBy, provider: cred.provider, model, why: 'your own key', status: 'ok', error: null }],
        };
        const timeoutMs = Math.max(1000, Math.min(req.timeoutMs || 60000, 120000));
        // The person's own key (BYOK) is never a managed resale offer: the disclosure says CUSTOMER_BYOK.
        const ownFacts = { resolved_model: `${cred.provider}/${model}`, revision: null, deployment: cred.providerKey, provider_access: 'CUSTOMER_BYOK', rate_version: null, policy: 'byok', fallback_reason: null };
        const call = operation === 'image' ? a.image : messaging ? a.messages : completing ? a.complete : a.chat;
        if (typeof call !== 'function') throw new AiError(422, 'credential.unsupported', 'this provider cannot generate images');
        let streamed = false;
        const onDelta = (completing || messaging) && typeof req.onDelta === 'function' ? (d) => { streamed = true; req.onDelta(d); } : null;
        let lastErr = null;
        // The person's "Stop at $X a day" on this key (server/key-day-limit.js), taken right before the request is
        // sent and given back once its answer is in the request log: at the limit this request is refused, and one
        // already running is never stopped. A retry below is the same request, not a new one.
        // On a key with a limit the requests take turns; a run cancelled while it waits stops waiting.
        const dayHold = typeof cred.holdDay === 'function' ? await cred.holdDay({ signal: ctx.signal || null }) : null;
        let logged = null;
        let charge = null;
        try {
        for (let attempt = 0; attempt <= config.providerRetries; attempt++) {
            if (ctx.signal && ctx.signal.aborted) throw new AiError(409, 'run.cancelled', 'run was cancelled');
            if (typeof ctx.onRoute === 'function') await ctx.onRoute(ownFacts);
            const t0 = Date.now();
            try {
                const result = await call({ ...req, ...(onDelta ? { onDelta } : {}), model, signal: ctx.signal, timeoutMs });
                const usage = billedUsage(result.usage);
                // The run's cost stays what it was (AI_PRICING_JSON only): the Setup page's monthly caps, an Exchange key's
                // monthly cap and the supply report read it as what OpenVibe spent, and an own key's answer costs OpenVibe
                // nothing. What the key spent (keyCost) goes on the key's request-log row, which its daily limit reads.
                // Both are priced on the provider's own disjoint counts: costOfUsage bills the reasoning beside the output.
                const cost = rates.costOfUsage(ownKeyRunCards(cred.providerKey, result.model || model), result.usage || usage);
                const keyCost = await ownKeyCost(cred, operation, [result.model, model], result.usage || usage, usage.reported_usd ?? null);
                const latency = Date.now() - t0;
                charge = { model: result.model || model, cost: keyCost.usd, reported: keyCost.reported, tokensIn: usage.input || 0, tokensOut: usage.output || 0 };
                if (ctx.logRequest) {
                    logged = ctx.logRequest({ ...base, model_key: result.model || model, status: 'ok', output_hash: sha256(result.json || result.text || ''), tokens_in: usage.input || 0, tokens_out: usage.output || 0, tokens_reasoning: usage.reasoning || 0,
                        tokens_cached: usage.cached || 0, tokens_cache_write: usage.cache_write || 0, tokens_estimated: usage.estimated ? 1 : 0, cost_usd: keyCost.usd, cost_reported: keyCost.reported, latency_ms: latency });
                }
                // A key stored with a gateway's endpoint (a base_url at OpenRouter on another provider's name): the receipt's
                // privacy label must not read the house record of that name (server/exchange/privacy.js). Only the fact.
                const atGateway = exchangePrivacy.isGateway({ kind: cred.provider, base_url: cred.base_url });
                return { result, provider: cred.providerKey, providerKind: cred.provider, model: result.model || model, fallbackUsed: false, usage: result.usage || usage, cost, latencyMs: latency, synthetic: false, tried: [],
                    startedAt: t0, explain: { ...explain, selected: `${cred.provider}/${result.model || model}`, openvibe: ownFacts, ...(atGateway ? { gateway: true } : {}) } };
            } catch (err) {
                lastErr = err;
                if (ctx.signal && ctx.signal.aborted) throw new AiError(409, 'run.cancelled', 'run was cancelled');
                if (ctx.logRequest) ctx.logRequest({ ...base, ...(err && err.cooling ? { skip_reason: 'node_cooling_down' } : {}), status: err && err.cooling ? 'skipped' : err && err.code === 'provider.timeout' ? 'timeout' : 'error', latency_ms: Date.now() - t0, error: scrub(err && err.message || err).slice(0, 500), error_class: classifyFailure(err)?.class || null });
                // L36 Y8: the provider refused the key (401/403). The key becomes failing and the event says so.
                if (err && (err.status === 401 || err.status === 403) && typeof ctx.onCredentialFailed === 'function') {
                    await ctx.onCredentialFailed({ owner: cred.owner || null, subject: cred.subject || null, provider: cred.provider, providerKey: cred.providerKey, error: scrub(err.message) });
                }
                if (err && err.code === 'EADDRNOTPUBLIC') throw new AiError(422, 'credential.endpoint_refused', scrub(err.message));
                if (streamed) throw new AiError(502, 'provider.stream_broken', `the answer broke off after it began streaming: ${scrub(err && err.message || err).slice(0, 200)}`);
                if (attempt < config.providerRetries && retryable(err)) { await sleep(config.retryDelayMs, ctx.signal).catch(() => {}); continue; }
                break;
            }
        }
        } finally {
            // The next request on the key must see this one's cost, so the hold ends after the log row is written.
            // An answer whose log row could not be written (or that nothing logs) is still counted, so the next request
            // on the key sees what the provider charged for it.
            if (dayHold) {
                let written = Boolean(logged);
                await Promise.resolve(logged).catch(() => { written = false; });
                if (charge && !written) log.warn(`[ai] the request log has no row for an answer on a person's ${cred.provider} key with a daily limit; the limit counts it from memory`);
                await dayHold.done({ charge, logged: written });
            }
        }
        throw new AiError(502, 'credential.provider_failed', `the person's own provider did not answer: ${scrub(lastErr && lastErr.message || lastErr).slice(0, 200)}`);
    }

    /**
     * The offers the routing lists for one operation of one route: the eligible candidates in the
     * order placement would try them, as { provider, model }. GET /api/v1/routes publishes these and
     * a pinned run is accepted only when it names one of them.
     */
    async function offers(route, operation, ctx = {}) {
        const { order, explain } = await candidates(route, [operation], operation, ctx);
        const rank = new Map((order || []).map((c, i) => [offerId(c.provider, c.model || null), i]));
        const out = [];
        const seen = new Set();
        // The order placement would try, including a Bench-tie winner when an opted-in route has evidence.
        for (const c of [...explain.candidates].sort((a, b) => (rank.get(offerId(a.provider, a.model || null)) ?? Infinity) - (rank.get(offerId(b.provider, b.model || null)) ?? Infinity))) {
            if (!c || !c.eligible || !c.provider) continue;
            const id = offerId(c.provider, c.model || null);
            if (seen.has(id)) continue;
            seen.add(id);
            out.push({ provider: c.provider, model: c.model || null });
        }
        return out;
    }

    /**
     * The offers a routing preset's rules allow (server/exchange/constraints.js), with the facts execute() reads:
     * a caller that picks one offer before the call (the advisor) picks only from offers the send would accept.
     */
    async function constrainOffers(list, policy) {
        return await exchangeConstraints.applyConstraints({ list, policy, facts: constraintFacts });
    }

    /** The Bench evidence a route used and why, for GET /api/v1/routes/:key and the operator console. */
    async function benchView(route, operation, ctx = {}) {
        if (!bench) return null;
        const { explain } = await candidates(route, [operation], operation, ctx);
        return explain.bench || null;
    }

    /** The providers that could serve this request, for the ai.needs_key answer (L36 Y1). */
    async function servingProviders(route, features, operation, req, selfList = []) {
        const out = new Set();
        const add = (key) => { if (CREDENTIAL_PROVIDERS.includes(key)) out.add(key); };
        const scope = route.constraints && route.constraints.provider_scope;
        if (route.primary && route.primary.provider) {
            for (const c of [route.primary, ...(route.fallbacks || [])]) if (c && c.provider) add(c.provider);
        } else {
            for (const p of await registry.listProviders()) {
                if (p.key === 'stub' || !appOffered({}, p)) continue;
                if (scope === 'local' && !isLocalProvider(p)) continue;
                if (scope === 'paid' && isFreeProvider(p)) continue;
                const caps = await offeredCapabilities(p);
                if (features.some(f => !caps.includes(f))) continue;
                add(p.key);
            }
        }
        for (const c of selfList) if (credentialCanServe(c.provider, operation, req)) add(c.provider);
        // A route whose network providers are all unknown to the credential table still names the console's providers:
        // that is what the person can add under Your AI.
        if (!out.size) for (const id of CREDENTIAL_PROVIDERS) if (credentialCanServe(id, operation, req)) out.add(id);
        return [...out].sort();
    }

    // The operations whose answer is text, JSON or tool calls: one with none of them is empty.
    const EMPTY_CHECKED_OPS = new Set(['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich']);
    function isEmptyAnswer(result) {
        if (!result) return true;
        if (result.json != null) return false;
        if (Array.isArray(result.toolCalls) && result.toolCalls.length) return false;
        if (Array.isArray(result.tool_calls) && result.tool_calls.length) return false;
        if (result.message || result.completion) return false;
        return !String(result.text == null ? '' : result.text).trim();
    }

    /**
     * A routing plan's order: each candidate as the loop below would meet it, with the reason it is where it is.
     * The evidence step's own numbers ride along when it ranked the candidate; the pool's exclusion, when it
     * marked one, is kept as eligible: false (such a candidate stays in the order and the loop skips it). Reads only.
     */
    async function planOrder(list, explain, ranked) {
        const idOf = (provider, model) => `${provider}:${model || ''}`;
        const index = (rows) => new Map((rows || []).map((x) => [idOf(x.provider, x.model), x]));
        const pooled = index(explain.candidates);
        const ev = explain.evidence || null;
        const measured = index(ev && ev.candidates);
        const held = index(ev && ev.held_back);
        const whyOf = (c, id, m, i) => {
            if (c.provider === 'stub') return 'the synthetic fallback, always last (AI_STUB_FALLBACK)';
            if (held.has(id)) return held.get(id).why;
            if (m && m.selected) return ev.reason;
            if (m) {
                const cost = m.cost_per_success_nano_usd == null ? 'unknown' : `${m.cost_per_success_nano_usd} nano-USD`;
                return `${EVIDENCE_POLICIES[ev.policy] || ev.policy}: measured evidence, cost per success ${cost} (n=${m.samples})`;
            }
            return ranked.reasons.get(id) || (i === 0 && explain.reasons && explain.reasons[0]) || 'the router\'s order';
        };
        const out = [];
        for (const [i, c] of list.entries()) {
            const p = c.provider === 'stub' ? null : await registry.getProvider(c.provider).catch(() => null);
            const model = c.model || (p && p.default_model) || null;
            const id = idOf(c.provider, model);
            const seen = pooled.get(id) || pooled.get(idOf(c.provider, c.model));
            const m = measured.get(id);
            const why = whyOf(c, id, m, i);
            out.push({
                position: i + 1, provider: c.provider, model, why,
                eligible: !(seen && seen.eligible === false), ...(seen && seen.eligible === false ? { excluded_reason: seen.excluded_reason || null } : {}),
                ...(m ? { evidence: { cost_per_success_nano_usd: m.cost_per_success_nano_usd, p_success: m.p_success, samples: m.samples,
                    sparse_evidence: m.sparse_evidence, ttft_ms: m.ttft_ms, decode_tokens_per_s: m.decode_tokens_per_s } } : {}),
            });
        }
        return out;
    }

    /**
     * Can one of `others` still take this run? Read-only, every check the execute() loop makes before it calls an offer,
     * in its order (12-23, Gemma 4 on Gemini): a later offer the loop would skip (its concurrency cap reached by another
     * request, over the person's price ceiling, no payer) cannot take the run. Asked before an offer measured slow is cut
     * short for a person who waits: by the loop about the next network offers, and for a community machine about the
     * network that answers after it (server/community). Unknown is no: the slow offer keeps its whole time, as before.
     */
    async function canTakeRun(others, { route, operation, req, ctx, features, latencyClass, rules, freeSources, ceiling, isExcluded = () => false }) {
        const allowLimitedInteractive = Boolean(rules && rules.latency_limited_interactive === true);
        const allowFlexInteractive = Boolean(rules && rules.flex_interactive === true);
        const allowPrivateTraining = Boolean(rules && rules.private_training === true);
        // The request's own hook (ctx.onRoute) is asked inside the attempt and may refuse a paid offer: a Balance hold that
        // cannot be extended, a spend cap's over_budget. It holds money, so it cannot be asked ahead: a paid offer under a
        // hook that may refuse is not one that can take the run. A hook that never refuses says so (mayRefuse: false).
        const refusingHook = typeof ctx.onRoute === 'function' && ctx.onRoute.mayRefuse !== false;
        // A capped run's ledger (ctx.physicalBudget, server/budget/physical-attempts.js) is such a hook too: inside each
        // attempt it reads the offer's tariff and reserves its bound against what is left of max_cost_usd, and a cut
        // attempt's own reserve stays held (no usage, no release). It cannot be asked ahead, so no later offer counts.
        if (ctx.physicalBudget) return false;
        try {
            for (const other of others) {
                const next = await adapter(other.provider);
                const r = next && next.record;
                if (!r) continue;
                // An offer the caller excluded (it already wrote for this request) is never asked: it is no other.
                if (isExcluded(other.provider, other.model, other.model || r.default_model)) continue;
                const otherModel = other.model || r.default_model || null;
                const row = otherModel ? await registry.getModel(r.key, otherModel) : null;
                if (!traits.latencyAllows(r, row, latencyClass, 'standard', { allowLimitedInteractive, allowFlexInteractive })) continue;
                if (!allowPrivateTraining && traits.isPrivateRequest(ctx) && traits.trainsOrRetains(r)) continue;
                const otherCap = traits.concurrencyOf(r);
                if (otherCap != null && (activeCalls.get(other.provider) || 0) >= otherCap) continue;
                if (freeSources && !allowsProvider(other.provider, r, freeSources)) continue;
                if (ceiling != null) {
                    const cards = await rateCardsFor(other.provider, otherModel);
                    if ((cards ? Number(rates.pricesOf(cards).out) || 0 : 0) > Number(ceiling)) continue;
                }
                if (ctx.creditsRequired && !isFreeProvider(r)) {
                    const card = row ? modelCatalog.retailRate(row, r) : null;
                    if (card && card.version) continue;
                }
                if (await skipReason(r, next.adapter, features, otherModel, { readOnly: true })) continue;
                if (isLocalModel(r) && !localCanServe(route, operation, req)) continue;
                // A caller over its local model budget is skipped there (local_budget): that offer cannot take the run.
                if (isLocalModel(r) && localShare.enabled) { await localShare.ready(); if (!localShare.would(ctx)) continue; }
                if (isLocalModel(r) && localActive >= localLimit) continue;
                if (refusingHook && !isFreeProvider(r)) continue;
                return true;
            }
        } catch (err) { log.warn(`[ai] could not tell whether another offer can answer: ${String(err && err.message || err).slice(0, 160)}`); }
        return false;   // unknown is no: the offer keeps its whole time, as before
    }

    /**
     * ctx.planOnly (GET /api/v1/admin/console/aliases/:alias/route, server/routing/alias-plan.js): the order the
     * network router would try and why, returned just before the candidate loop as { planOnly, order, explain,
     * maxAttempts }. No provider is called, nothing is held, logged or stored: health reads skip the key-change
     * reset (readOnly), the evidence step is a dry run (no incumbent write, no exploration pick) and Auto's
     * decision step, which asks a model, is left out. ctx.planEvidence (true/false) plans as if routing_evidence
     * were on/off without changing the setting. A plan covers the network router only: a personal key, a person's
     * own keys, a task choice or community capacity would be tried before it, so such a ctx is refused.
     */
    async function execute(route, operation, req, ctx = {}) {
        if (ctx.physicalBudget && (operation !== 'complete' || ctx.credential || ctx.communityOptIn ||
            ctx.selfPreferences?.only_my_keys || (ctx.taskChoice && ctx.taskChoice.choice?.source !== 'openvibe'))) {
            throw new AiError(402, 'billing.physical_rate_unavailable', 'this operation or credential has no bounded physical tariff');
        }
        if (ctx.planOnly && (ctx.credential || ctx.taskChoice || ctx.communityOptIn
            || (Array.isArray(ctx.selfCredentials) && ctx.selfCredentials.length) || (ctx.selfSubject && ctx.selfPreferences?.only_my_keys)))
            throw new AiError(400, 'input.invalid', 'a routing plan covers the network router only: not a personal key, own keys, a task choice or community capacity');
        if (ctx.compatRouting && (ctx.credential || ctx.byok || ctx.selfPreferences?.only_my_keys))
            throw new AiError(400, 'input.invalid', 'Provider routing cannot be combined with an explicit credential or only_my_keys');
        // A caller retrying on another writer names the offers that already wrote for it (ctx.excludeOffers,
        // 'provider:model', or 'provider:' for every model of a provider). Unlike avoidOffers they are never asked
        // again: the request goes to another eligible offer or fails with provider.no_other_offer before anything is
        // spent. A named key or a task choice is a single writer, so it has no other one.
        const excluded = new Set(Array.isArray(ctx.excludeOffers) ? ctx.excludeOffers.map(String).filter((x) => x.includes(':')) : []);
        const isExcluded = (provider, ...models) => excluded.size > 0 && (excluded.has(`${provider}:`) || models.some((m) => m && excluded.has(`${provider}:${m}`)));
        const noOtherOffer = (extra) => new AiError(503, 'provider.no_other_offer', 'no other eligible offer can answer this request', extra);
        if (excluded.size && !ctx.planOnly && (ctx.credential || (ctx.taskChoice && !ctx.routePin))) throw noOtherOffer();
        let excludedSkipped = 0;
        // A caller that owns its own retry (Standard Search's answer) may ask for one provider call (ctx.singleAttempt: no
        // provider retry, no fallback offer, no second key). An offer its spend cap skips (ctx.onRoute,
        // providers/spend-cap.js) is not that call: the next offer the cap lets in is. Off unless set.
        const singleAttempt = ctx.singleAttempt === true;
        /** The stable id of an offer, 'provider:model' as the router lists it (never the name a provider answers with). */
        const offerOf = (provider, model) => `${provider}:${model || ''}`;
        if (ctx.taskChoice && !ctx.routePin) return require('../choices/execute').executeChoice({ execute, registry, poolRates: rateCardsFor, recordSkip: compatRecordSkip, maxAttempts: config.providerRetries + 1, route, operation, req, ctx });
        const contentPolicy = ctx.contentPolicy || 'standard';
        const refuseFloor = (r) => new AiError(403, 'policy.floor_refused', r.detail, { rule: r.rule, policy: contentPolicy });
        if (ctx.credential) {
            // A person's own key is not an offer marked uncensored, and the adult tier is network supply only. The
            // hard floor still holds: it is about the request and the answer, not about who pays.
            if (contentPolicy === 'uncensored') throw new AiError(403, 'policy.uncensored_refused', 'the adult tier is served by network offers only; a personal key cannot answer it');
            const asked = floor.checkRequest(req);
            if (!asked.ok) throw refuseFloor(asked);
            // A private request is checked here as the network's offers are (exchange/constraints.js): before the call.
            const miss = await ownKeyPrivacyMiss(ctx.credential, ctx);
            if (miss) {
                throw new AiError(403, 'policy.privacy_unavailable', `Strict privacy is on: an answer on this key would be labelled ${miss.label}, not ${miss.wanted}. Nothing was sent to it.`,
                    { data_policy: miss.wanted, label: miss.label });
            }
            const out = await executeWithCredential(ctx.credential, operation, req, ctx);
            const answer = floorOnResult(operation, out.result);
            if (answer) throw refuseFloor(answer);
            return out;
        }
        const features = [operation];
        if (req.image) features.push('vision');
        if (req.json) features.push('json');
        if (req.openai && Array.isArray(req.openai.tools) && req.openai.tools.length) features.push('tools');
        // The Exchange remake's content policy: standard (every request) or uncensored (18+ accounts only, uncensored
        // offers only). The 18+ answer comes from Network (server/policy/adult-status.js), never from the caller.
        const admission = await tier.admit({
            policy: contentPolicy,
            appRun: Boolean(ctx.appRun),
            subject: ctx.onBehalfOf ? { type: 'user', id: String(ctx.onBehalfOf) } : null,
            adultFor: adultStatus ? (id) => adultStatus.adultFor(id) : null,
        });
        if (!admission.ok) throw new AiError(admission.status, admission.code, admission.detail, { policy: contentPolicy });
        const uncensored = admission.uncensored;
        if (uncensored && !['chat', 'complete', 'messages'].includes(operation)) {
            throw new AiError(422, 'input.invalid', `the uncensored policy is for chat answers, not ${operation}`);
        }
        // The hard floor holds on every offer, uncensored or not: the request is refused before a provider is called.
        const floorIn = floor.checkRequest(req);
        if (!floorIn.ok) throw refuseFloor(floorIn);
        // L36 Y7: the task, read off the request itself: what it needs, what it wants out, how heavy it is.
        const task = detectTask({ operation, req, ctx, route });
        // L37: a soft preference. The caller names a provider (and a model if it wants one). It never disables the
        // person's own keys, never overrides only_my_keys, never beats the price ceiling, and never forces a model
        // that fails a hard need. An unknown id is ignored, never an error.
        const prefer = preferredTarget(req.prefer);
        const preferState = prefer ? { provider: prefer.provider, model: prefer.model, honoured: false, why: '' } : null;
        const tried = [];
        let unreadable = null;   // a candidate could not read the caller's media (whisper's ffmpeg): no other will either
        let resting = false;     // a paid provider is out of balance, or every remaining offer is paused: answer ai.resting

        // A streamed answer (/v1/chat/completions, stream: true) is the caller's once a delta has gone out: a failure
        // after that is final, never retried or handed to a fallback whose words would follow the first one's.
        let streamed = false;
        // L40: the time to the first token, when the answer streams.
        let attemptStart = 0;
        let ttftMs = null;
        const floorGuard = typeof req.onDelta === 'function' ? createFloorGuard(req.onDelta) : null;
        const onDelta = floorGuard ? (d) => { streamed = true; if (ttftMs === null && attemptStart) ttftMs = Date.now() - attemptStart; floorGuard.push(d); } : null;
        // L36 Y1: a run on behalf of a person tries the person's OWN keys first, for the providers that can serve the
        // request. With only_my_keys it never falls back; otherwise the network is the fallback and the explain says so.
        const prefs = ctx.selfPreferences || {};
        // Spend safety: the free allowance and the anonymous Try it (ctx.freeUse, server/runs.js) may use only
        // offers from AI_FREE_PROVIDERS (server/free-tier.js) and at or below this output price. A person's own
        // token (their Balance) or their own key is not capped this way. A person's own price ceiling still
        // applies to the network fallback as before.
        const freeCeiling = ctx.freeUse ? ceilingOf(config.freeUse) : null;
        // A held free speech call (ctx.speechHeld, server/speech-free.js) may also use the voices' own providers.
        const freeSources = ctx.freeUse ? sourcesFor(config.freeUse, operation, ctx) : null;
        const ceiling = freeCeiling != null ? freeCeiling : prefs.price_ceiling_usd_per_mtok;
        let freeCeilingSkipped = false;   // every capable offer was dearer than the free ceiling
        let freeProviderSkipped = false;  // every capable offer came from a source the free tier may not use
        const selfAttempts = [];
        let dayLimited = null;
        // The adult tier is network supply only: a person's own provider key is not an offer marked uncensored, and
        // only such an offer may answer an uncensored request. Their key is still used for every standard request.
        const selfList = ctx.physicalBudget || uncensored || ctx.compatRouting || ctx.routePin ? [] : (Array.isArray(ctx.selfCredentials) ? ctx.selfCredentials : []);
        if (!uncensored && (selfList.length || (ctx.selfSubject && prefs.only_my_keys))) {
            const order = [...selfList].sort((a, b) => {
                const rank = (x) => (x.status === 'failing' ? 2 : x.status === 'untested' ? 1 : 0);
                // L37: the person's own key for the provider they asked for answers first, at no fee.
                const want = (x) => (prefer && prefer.provider && String(x.provider) === prefer.provider) ? 0 : 1;
                return want(a) - want(b) || rank(a) - rank(b) || String(a.provider).localeCompare(String(b.provider));
            });
            for (const cred of order) {
                if (!credentialCanServe(cred.provider, operation, req)) {
                    selfAttempts.push({ key: paidByOf(cred), provider: cred.provider, model: null, why: 'your own key', status: 'skipped', error: `this key cannot serve ${operation}` });
                    continue;
                }
                let pick = selfModelFor(cred, operation, req, ctx, prefs);
                // L37: the model they named, when it can do this job. A model that cannot is never forced.
                if (prefer && prefer.model && (!prefer.provider || String(cred.provider) === prefer.provider)) {
                    const check = await preferredModel(prefer.provider || cred.provider, prefer.model, task);
                    if (check.missing.length) {
                        if (preferState && !preferState.why) preferState.why = check.missing.includes('no_vision') ? 'the model you named cannot see' : 'the model you named cannot do this job';
                    } else {
                        pick = { model: prefer.model, why: 'your own ' + cred.provider + ' key, with the model you asked for' };
                    }
                }
                if (isExcluded(cred.provider, pick.model)) {
                    excludedSkipped += 1;
                    selfAttempts.push({ key: paidByOf(cred), provider: cred.provider, model: pick.model, why: 'your own key', status: 'skipped', error: 'excluded' });
                    continue;
                }
                const key = paidByOf(cred);
                // A private request skips a key whose answer would be labelled below it, before anything is sent.
                const miss = await ownKeyPrivacyMiss(cred, ctx);
                if (miss) {
                    selfAttempts.push({ key, provider: cred.provider, model: pick.model, why: pick.why, status: 'skipped', error: `data_policy (${miss.label} < ${miss.wanted})` });
                    continue;
                }
                try {
                    const out = await executeWithCredential(cred, operation, req, { ...ctx, defaultModel: pick.model });
                    const answer = floorOnResult(operation, out.result);
                    if (answer) throw refuseFloor(answer);
                    const attempts = [...selfAttempts, { key, provider: cred.provider, model: pick.model, offer: offerOf(cred.provider, pick.model), why: pick.why, status: 'ok', error: null }];
                    // L37: the preference was honoured when their own key for that provider answered.
                    if (preferState && prefer.provider && String(cred.provider) === prefer.provider) {
                        preferState.honoured = true;
                        preferState.why = 'your own ' + cred.provider + ' key answered, as you asked';
                    } else if (preferState && !preferState.honoured && !preferState.why) {
                        preferState.why = 'your ' + cred.provider + ' key answered instead: you have no key for the one you asked for';
                    }
                    return {
                        ...out, offer: offerOf(cred.provider, pick.model), fallbackUsed: false,
                        explain: {
                            objective: 'own-keys', reasons: ['your own keys are tried before the network\'s providers'],
                            paid_by: key, selected: `${cred.provider}/${pick.model}`, candidates: [], attempts,
                            prefer: preferState ? { ...preferState } : null,
                            // The key's endpoint is a gateway (executeWithCredential): the receipt's label reads it.
                            ...(out.explain && out.explain.gateway === true ? { gateway: true } : {}),
                        },
                    };
                } catch (err) {
                    // A breach is the request's, not the key's: never fall back to another provider to get it answered.
                    if (err && err.code === 'policy.floor_refused') throw err;
                    if (isKeyDayLimit(err) && !dayLimited) dayLimited = err;
                    const detail = String(err && (err.detail || err.message) || err).slice(0, 300);
                    selfAttempts.push({ key, provider: cred.provider, model: pick.model, offer: offerOf(cred.provider, pick.model), why: pick.why, status: 'failed', error: detail });
                    // One attempt for a caller that owns the retry: the failure goes back to it, never to another key.
                    if (singleAttempt) throw new AiError(503, 'provider.unavailable', 'the one attempt asked for did not answer', { tried, explain: { objective: 'own-keys', reasons: ['one attempt: the caller retries'], paid_by: key, selected: null, candidates: [], attempts: selfAttempts } });
                }
            }
            // A key stopped by the person's own daily limit, and no other key of theirs answered: the request says so
            // and is not handed to the network, which could charge them in a way they did not choose.
            if (dayLimited) throw dayLimited;
            if (prefs.only_my_keys) {
                const providers = await servingProviders(route, features, operation, req, selfList);
                const names = providers.length ? providers.join(', ') : 'any provider that can serve this request';
                throw new AiError(422, 'ai.needs_key',
                    `only_my_keys is on and none of your keys could serve this request; add a key for ${names} under Your AI`,
                    { providers, paid_by: null, attempts: selfAttempts, explain: { objective: 'own-keys', reasons: ['only_my_keys: no network fallback'], paid_by: null, selected: null, candidates: [], attempts: selfAttempts, prefer: preferState ? { ...preferState, why: preferState.why || 'you have no key for it, and only_my_keys never falls back to the network' } : null } });
            }
        }

        const latencyClass = latency.isClass(ctx.latencyClass) ? ctx.latencyClass : latency.DEFAULT;
        // A route that outlasts the provider's timeout (an image, space.build, wiki.write) takes its time by design.
        const quick = operation !== 'image' && !(route.options && route.options.outlast_provider_timeout);
        const personWaits = quick && latencyClass === latency.DEFAULT && !ctx.exact;
        // How fast each candidate answers on this route is measured on interactive attempts only (routeSpeed).
        const measureRoute = quick && latencyClass === latency.DEFAULT;
        const orderKind = features.includes('vision') ? 'vision' : features.includes('tools') ? 'tools' : operation;
        // A community machine measured slow gets the same first-answer limit while a person waits, when the network that
        // answers after it can take the run: the network's order as below (the owner's order, then candidates), and every
        // check the loop makes before it calls an offer (canTakeRun). Asked when the limit is reached, read-only.
        const networkCanAnswer = async () => {
            const owned = await require('./order').createProviderOrder({ registry }).read(orderKind);
            const inOrder = owned?.enabled === true;
            const asked = inOrder ? { ...route, capability: route.capability || operation, pinned: owned.choices } : route;
            let { order } = await candidates(asked, features, operation, ctx);
            if (inOrder) order = require('./order').orderedSubset(order, owned.choices);
            // The ranking below drops a model that cannot do this job (hardNeeds: its context window, vision, tools, ...)
            // before the loop sees it, pinned route or not: such a model is no one that can take the run.
            const able = [];
            for (const c of order) {
                if (c.provider !== 'stub' && hardNeeds((await describeCandidate(c)).caps, task).length) continue;
                able.push(c);
            }
            order = able;
            const rules = ownerSettings ? await ownerSettings.getRules().catch(() => null) : null;
            return await canTakeRun(order, { route, operation, req, ctx, features, latencyClass, rules, freeSources, ceiling });
        };
        // Community placement runs before the catalog pool. A preset with price, privacy, region, or quality
        // rules must use the catalog path so those rules are checked before any offer is called.
        const communityPresetSafe = !ctx.presetPolicy || Object.keys(ctx.presetPolicy).every((key) => key === 'community');
        if (!ctx.compatRouting && community && ctx.communityOptIn && communityPresetSafe && !ctx.credential && !ctx.byok && !ctx.exact && !ctx.routePin
            && !excluded.size && !singleAttempt) {
            // Community capacity is a free-tier source only when the allowlist names it: without that, the
            // ordinary network answers and the skip is named in the explain, never silently used.
            if (freeSources && !allowsCommunity(freeSources)) {
                tried.push({ provider: 'community', skipped: 'free_provider_not_allowed' });
                freeProviderSkipped = true;
            } else {
                try {
                    const out = await community.execute({ route, operation, req, ctx, measure: quick, elseAnswers: personWaits ? networkCanAnswer : null });
                    if (out) return out;
                } catch (err) {
                    // A Stop ends the run here: the network is never asked after it.
                    if ((err && err.code === 'run.cancelled') || (ctx.signal && ctx.signal.aborted)) throw new AiError(409, 'run.cancelled', 'run was cancelled');
                    const why = String((err && (err.detail || err.message)) || err).slice(0, 300);
                    tried.push({ provider: 'community', error: why });
                    log.warn(`[ai] community ${operation} failed, falling back to the network: ${why}`);
                }
            }
        }
        // CHECKPOINT D3: an exact id runs only its own artifact. The candidates are the catalog's deployments of
        // that id, filtered first by commercial access and what the request needs; no other model is ever added.
        const exact = ctx.exact || null;
        const ownerOrder = await require('./order').createProviderOrder({ registry }).read(orderKind);
        const ordered = ownerOrder?.enabled === true;
        // Feed configured models through the existing eligibility and policy checks.
        if (ordered && !exact) route = { ...route, capability: route.capability || operation, pinned: ownerOrder.choices };
        // A routing preset's objective is the more specific request: it decides what the router optimises
        // (cheapest, fastest, balanced, private). An exact id stays exact: a pin is never re-ranked.
        const presetObjective = ctx.presetPolicy && ctx.presetPolicy.objective ? ctx.presetPolicy.objective : null;
        const policy = (exact || ctx.policy === 'exact') ? 'exact' : (presetObjective || ctx.policy || null);
        let list;
        let explain;
        if (exact) {
            const candidatesView = [];
            const usable = [];
            let payerSkipped = false;
            for (const offer of exact.offers || []) {
                const p = await registry.getProvider(offer.provider);
                const entry = p ? await adapter(offer.provider) : null;
                const row = offer.model ? await registry.getModel(offer.provider, offer.model) : null;
                const missing = hardNeeds(capabilitiesOf(row, p), task);
                const why = [];
                const card = row ? modelCatalog.retailRate(row, p) : null;
                const policyOk = p ? await policyAllows(registry, p, offer.model, ctx.contentPolicy || 'standard') : false;
                if (!p) why.push('unknown_provider');
                else if (!appOffered(ctx, p)) why.push('app_provider_not_allowed');
                else if (!policyOk) why.push('content_policy');
                else if (ctx.creditsRequired && !isFreeProvider(p) && card && card.version) { why.push('payer_required'); payerSkipped = true; }
                else if (freeSources && !allowsProvider(p.key, p, freeSources)) {
                    // The free allowance / anonymous Try it may pin only a model from one of its sources...
                    why.push('free_provider_not_allowed');
                    freeProviderSkipped = true;
                } else {
                    // ...and never one above the output price ceiling.
                    const price = freeCeiling != null && !isFreeProvider(p) ? await priceFor(offer.provider, offer.model) : null;
                    if (price && Number(price.out) > freeCeiling) { why.push('over_price_ceiling'); freeCeilingSkipped = true; }
                    else {
                        if (!accessOffered(p, ctx, row)) why.push(modelCatalog.accessReason(p, row, clock.now()));
                        const skip = await skipReason(p, entry && entry.adapter, features, offer.model, { readOnly: Boolean(ctx.planOnly) });
                        if (skip) why.push(skip);
                    }
                }
                if (missing.length) why.push(...missing);
                const reason = why.length ? [...new Set(why)].join(',') : null;
                candidatesView.push({ provider: offer.provider, model: offer.model, eligible: !reason, excluded_reason: reason, cost: null, latency: null });
                if (!reason) usable.push({ provider: offer.provider, model: offer.model });
            }
            explain = { objective: 'exact', policy: 'exact', reasons: [`exact model ${exact.id}: only its own deployment may answer`], selected: null, candidates: candidatesView,
                ...(freeCeiling != null ? { free_ceiling_usd_per_mtok: freeCeiling } : {}),
                ...(freeSources ? { free_providers: [...freeSources] } : {}) };
            if (!usable.length) {
                if (payerSkipped) throw new AiError(402, 'billing.payer_required', `the exact model ${exact.id} needs someone to pay for it (a person's Vibes, or an app's project); it was not run`, { explain });
                if (freeProviderSkipped) throw new AiError(402, 'billing.payer_required', `the exact model ${exact.id} comes from a provider the free allowance may not use (${[...freeSources].join(', ')}); use your own key, or run with your own token so your Balance pays`, { explain });
                if (freeCeilingSkipped) throw new AiError(402, 'billing.payer_required', `the exact model ${exact.id} is above the free-use ceiling of $${freeCeiling} per 1M output tokens; use your own key, or run with your own token so your Balance pays`, { explain });
                throw new AiError(400, 'ai.model_unavailable', `the artifact ${exact.id} cannot run this request`, { explain });
            }
            list = usable;
        } else {
            ({ order: list, explain } = await candidates(route, features, operation, ctx));
            if (policy) explain.policy = policy;
        }
        // The adult tier only runs offers explicitly marked uncensored; when none is live (no key, no agreement, the
        // circuit open) the answer is the reason, never a standard model quietly standing in.
        if (uncensored && list.length === 0) {
            throw new AiError(503, 'policy.uncensored_unavailable', 'no uncensored offer can answer this request right now', { explain });
        }
        // L36 Y3: free_first puts the free tiers ahead of metered ones for this person's fallback. Own-key attempts above
        // are already free to them, so this only reorders the network.
        if (prefs.free_first && ctx.selfSubject) {
            const free = new Map();
            for (const c of list) {
                if (c.provider === 'stub') { free.set(c.provider, true); continue; }
                const p = await registry.getProvider(c.provider);
                free.set(c.provider, !p || isFreeProvider(p));
            }
            list = [...list].sort((a, b) => Number(free.get(b.provider)) - Number(free.get(a.provider)));
        }
        // The owner's economy row for this kind, read once: the prompt-cache switch decides whether a
        // warm-cache bias or a cache-control marker may be sent at all, before any candidate is tried.
        const capability = ownerCapability(operation, ctx, req);
        const ownerEconomy = ownerSettings ? await ownerSettings.economyFor(capability).catch(() => null) : null;
        const promptCacheOn = !ownerEconomy || ownerEconomy.prompt_cache !== false;
        if (!promptCacheOn) req = withoutPromptCache(req);
        // L36 Y7: pick for the task. The hard needs first (a model that cannot do the job is never tried), then
        // fit and cost: a light job takes the cheapest capable model, a heavy one the catalogue's strength tier.
        const warmDeployment = promptCacheOn ? warm.getDeployment(warmSubject(ctx, route), leadingText(req)) : null;
        const warmProvider = warmDeployment ? warmDeployment.provider : null;
        // L36 Y3: with free_first on, the free tiers lead (the price decides); with it off, the strength tier
        // leads and the free tiers are the failover, not the first choice.
        const freeFirst = ctx.selfSubject ? prefs.free_first !== false : true;
        // A pinned route whose model is gone (12-13: OpenAI shut down gpt-5-mini and gpt-5-nano; 14 routes still pinned
        // them, and the fallback for background.creative took Claude Opus 5.5 at $20/Mtok out, 70 % of a day's $1 cap in
        // 39 requests): the fallback may cost at most 4x the pinned model's output price, and at least $2/Mtok, unless
        // the run already carries a ceiling. Dearer offers stay a last resort.
        const pinFallback = Boolean(ctx.pinFallback && route.constraints && route.constraints.model);
        // A fallback from a pin that did not answer is priced by the pin even under a looser ceiling of the caller's, and
        // that price is a hard limit below (it is a second try the caller asked for, not the route's only way to answer).
        const pinCeiling = ceiling == null || pinFallback ? await deadPinCeiling(route, { live: pinFallback }) : null;
        if (pinFallback) explain.pin_fallback = { model: route.constraints.model, ceiling_usd_per_mtok: pinCeiling };
        else if (pinCeiling != null) explain.pin_gone = { authority: route.constraints.authority, ceiling_usd_per_mtok: pinCeiling };
        const ranked = exact
            // The exact id's own deployment order is already the only order there is: never re-rank in another model.
            ? { order: list, ranked: [], reasons: new Map(), keepOrder: true }
            : await rankCandidates({
                list, explain, task, route, warmProvider,
                preferred: preferredModelFor(prefs, operation, req, ctx),
                ceiling: ceiling != null ? ceiling : pinCeiling,
                tierFirst: task.weight === 'heavy' || !freeFirst,
                policy,
                // A pinned route keeps its own order: the pin is the admin's decision, not the router's.
                keepOrder: !(route.capability && operation),
            });
        list = ranked.order;
        explain.task = task;
        explain.ranked = ranked.ranked;
        // L37: the soft preference. The provider (and model) the caller asked for goes first, when it can do the
        // job; a pinned route keeps its own order (the pin is the admin's decision).
        if (preferState) {
            if (prefer.provider && !(await registry.getProvider(prefer.provider))) preferState.why = 'no provider by that name';
            else if (prefer.model) {
                // L37: the model they named cannot do this job: it is never forced.
                const check = await preferredModel(prefer.provider, prefer.model, task);
                if (check.missing.length) preferState.why = check.missing.includes('no_vision') ? 'the model you named cannot see' : 'the model you named cannot do this job';
            }
            if (ranked.keepOrder) {
                preferState.why = exact ? 'the exact model is the pin; nothing else may answer' : 'this route is pinned; the pin decides';
            } else {
                const at = list.findIndex((c) => preferMatches(c.provider, c.model, prefer));
                if (at > 0) {
                    const [chosen] = list.splice(at, 1);
                    list.unshift(chosen);
                } else if (at < 0 && !preferState.why) {
                    preferState.why = 'no ' + (prefer.provider || 'provider') + (prefer.model ? '/' + prefer.model : '') + ' offer could serve this request';
                }
            }
            explain.prefer = preferState;
        }
        // The routing preset's rules (server/exchange/constraints.js): the floor, the ceiling, the hard max_price,
        // the quantization, the region, the data policy and the community switch. An offer a rule removes leaves
        // the order with its reason; a hard max_price that no offer fits refuses the request here, before any
        // provider is called, with the prices that were refused.
        if (ctx.presetPolicy && Object.keys(ctx.presetPolicy).length) {
            const { order: allowed, excluded } = await exchangeConstraints.applyConstraints({
                list, policy: ctx.presetPolicy, facts: constraintFacts,
            });
            // With strict privacy beside the cap, an order that only the data policy emptied is a privacy refusal:
            // the price was never the reason, so the caller is not told to raise it.
            // An offer counts as shut out by the price only when every other rule lets it answer: one that keeps or
            // trains on the prompt (or runs outside the region) was never one a higher cap would reach, so it neither
            // turns the refusal into a price one nor names the cheapest price to raise the cap to.
            let priceExcluded = excluded;
            if (ctx.presetPolicy.max_price != null && !allowed.length && ctx.presetPolicy.data_policy) {
                const { max_price: _cap, ...withoutCap } = ctx.presetPolicy;
                const { order: fitsButPrice } = await exchangeConstraints.applyConstraints({ list, policy: withoutCap, facts: constraintFacts });
                const only = new Set(fitsButPrice.map((c) => `${c.provider}:${c.model || ''}`));
                priceExcluded = excluded.filter((x) => only.has(`${x.provider}:${x.model || ''}`));
            }
            const priceShut = priceExcluded.some((x) => /^(over_max_price|price_unknown)/.test(x.reason || ''));
            if (ctx.presetPolicy.max_price != null && !allowed.length && (priceShut || !ctx.presetPolicy.data_policy)) {
                const refusal = exchangeConstraints.refusal({ policy: ctx.presetPolicy, excluded: priceExcluded });
                throw new AiError(400, refusal.code, refusal.detail, {
                    max_price: refusal.max_price,
                    lowest_price: refusal.lowest_price,
                    excluded: refusal.excluded,
                    explain: { ...explain, preset: { name: ctx.presetName || null, policy: ctx.presetPolicy } },
                });
            }
            // Strict privacy: a preset that asks for a data policy no offer meets refuses the request here, with a
            // plain message. It never falls back to an offer that keeps or trains on the prompt.
            if (ctx.presetPolicy.data_policy && !allowed.length) {
                const refusal = exchangeConstraints.privacyRefusal({ policy: ctx.presetPolicy, excluded });
                throw new AiError(503, refusal.code, refusal.detail, {
                    data_policy: refusal.data_policy,
                    excluded: refusal.excluded,
                    explain: { ...explain, preset: { name: ctx.presetName || null, policy: ctx.presetPolicy } },
                });
            }
            list = allowed;
            for (const x of excluded) {
                explain.candidates.push({ provider: x.provider, model: x.model, eligible: false, excluded_reason: x.reason, cost: null, latency: null });
            }
            explain.preset = { name: ctx.presetName || null, policy: ctx.presetPolicy };
        }
        // A free allowance is spent first for the work it can answer (2026-11-10).
        if (!exact && !ordered) list = await orderFreeAllowance(list, { ...ctx, latencyClass: ctx.latencyClass || (route.constraints && route.constraints.latency_class) || 'interactive', authority: (route.constraints && route.constraints.authority) || null });
        // The owner's fixed/cheapest/fastest order survives the router's re-ranking: re-apply
        // here, on the authoritative list, so an owner's uncensored first/second always holds.
        // The floor (server/policy/floor.js) and the 18+ gate run before/after every attempt
        // regardless of this order; there is no switch that skips either.
        if (!exact) list = await applyOwner(list, explain, { operation, ctx, req, economy: ownerEconomy });
        // Images (12-13): the images-wide day budget, an image task's own budget and its preference, on every path
        // (an exact task pin too: applyOwner skips those).
        if (operation === 'image') list = await imageSpendOrder(list, explain, ctx);
        // Plan credits (12-13): a provider whose monthly plan credit has some left today goes first (a task's exact pin and
        // a person's own key are never reordered).
        if (!exact) list = await creditFirst(list, explain, { operation, ctx });
        // A caller retrying after an unusable answer can name the offers that gave it (ctx.avoidOffers, 'provider:model'):
        // they go last for this request, never out of it, so a run that has nothing else still runs (12-05: deep dives
        // asked the same model again and failed the same way).
        if (Array.isArray(ctx.avoidOffers) && ctx.avoidOffers.length && list.length > 1) {
            const avoid = new Set(ctx.avoidOffers.map(String));
            const isAvoided = (c) => avoid.has(`${c.provider}:${c.model || ''}`);
            list = [...list.filter((c) => !isAvoided(c)), ...list.filter(isAvoided)];
        }
        // A fallback from a pin that did not answer (plan 210) tries the route's other models first; the pin stays last.
        if (pinFallback && list.length > 1) {
            const isPin = (c) => c.model === route.constraints.model;
            list = [...list.filter((c) => !isPin(c)), ...list.filter(isPin)];
        }
        // AI Exchange P7: an alias route (economy/fast/balanced/auto) is ranked by measured evidence when
        // AI_ROUTING_EVIDENCE is on. planAi (openvibe-sdk/placement) is the planner: this only prepares its
        // inputs, keeps the incumbent for N decisions and explains the answer. Private never leaves local
        // capacity, and an exact id never reaches here.
        // A plan may ask what evidence would do while the flag is off, or the order without it while it is on.
        const evidenceOn = ctx.planOnly && typeof ctx.planEvidence === 'boolean' ? ctx.planEvidence : Boolean(routingEvidence && routingEvidence.enabled());
        if (routingEvidence && evidenceOn && ctx.aliasPolicy && ctx.aliasPolicy !== 'private' && !exact) {
            // The quality floor (plan AD.43 B; the 12-07 probe: openvibe/auto, balanced and economy answered from the
            // host's own Llama 3.2 1B because a free, fast offer wins on cost and latency alone). The host's small
            // models are not ranked for an alias unless the route opts in (constraints.allow_local, the same rule as
            // orderForWaiting): they wait behind every other offer, never out of the list, so a run with nothing else
            // still answers.
            const allowLocal = Boolean(route && route.constraints && route.constraints.allow_local === true);
            let ranked = list;
            let held = [];
            if (!allowLocal) {
                const local = [];
                const rest = [];
                for (const c of list) {
                    const p = c && c.provider ? await registry.getProvider(c.provider).catch(() => null) : null;
                    (p && isLocalModel(p) ? local : rest).push(c);
                }
                if (local.length && rest.length) { ranked = rest; held = local; }
            }
            const picked = await routingEvidence.choose({ routeKey: route.key, policy: ctx.aliasPolicy, list: ranked, req, ctx, warmDeployment, preferred: prefer, dryRun: Boolean(ctx.planOnly) });
            if (picked && picked.view) {
                list = [...picked.order, ...held];
                explain.evidence = held.length ? { ...picked.view, held_back: held.map((c) => ({ provider: c.provider, model: c.model || null, why: 'the host\'s own small model: this route does not ask for it' })) } : picked.view;
                explain.policy = ctx.aliasPolicy;
                explain.reasons = [picked.view.reason, ...(explain.reasons || [])];
            } else if (held.length) {
                list = [...ranked, ...held];
            }
        }
        if (ctx.compatRouting) {
            const facts = await compatFacts({ route, operation, sort: ctx.compatRouting.policy.sort });
            const result = await require('../exchange/compat-routing').selectGroups(list, ctx.compatRouting.offers, ctx.compatRouting.policy, facts);
            const ordered = result.allowed;
            for (const x of result.excluded) explain.candidates.push({ ...x, eligible: false, excluded_reason: x.reason });
            list = ordered;
            if (!list.length) throw new AiError(503, 'ai.routing_unavailable', 'No provider satisfies the requested routing policy', { explain });
        }
        // Auto's decision step (plan 16d): on openvibe/auto, one calibrated question may put the cheaper model first.
        // A plan never asks: the step is a model call (Decisions) and a stored route_decisions row.
        if (autoDecision && !ordered) {
            if (!ctx.planOnly) list = await autoDecision.step({ list, ctx, req, route, operation, explain, describe: describeCandidate, exact: Boolean(exact) });
            else if (ctx.aliasPolicy === 'auto') explain.reasons = [...(explain.reasons || []), 'plan only: Auto\'s decision step was not asked (it is a model call); a real request may put the cheaper model first'];
        }
        const evidenceReason = explain.evidence ? explain.evidence.reason : null;
        explain.content_policy = contentPolicy;
        if (uncensored) explain.label = tier.LABEL;
        const attempts = [...selfAttempts];
        // A failed attempt the provider still billed (an adapter's measured call before its own retry broke) is
        // logged on that attempt's row; an answer that comes later carries it too, so the run totals it once.
        const carried = { input: 0, output: 0, reasoning: 0, cached: 0, cache_write: 0, cost: 0 };
        explain.paid_by = 'openvibe';
        if (ordered) {
            list = require('./order').orderedSubset(list, ownerOrder.choices);
            explain.reasons = [`owner ${ownerOrder.capability} order v${ownerOrder.version}`, ...(explain.reasons || [])];
        }
        explain.attempts = attempts;
        explain.reasons = [...(explain.reasons || []), ...(selfAttempts.length ? ['your own keys did not answer; the network is the fallback'] : [])];
        // A first-party service's generate run may name one offer from GET /api/v1/routes; the advisor's own
        // ai.chat child run names its stronger model the same way. The run then tries that offer alone: no
        // fallback to another model, so the caller gets the model it asked for or an explicit failure.
        // server/runs.js validates the pin against this same offer list first.
        if (ctx.routePin && ['generate', 'chat'].includes(operation) && !exact) {
            const pin = ctx.routePin;
            const chosen = list.find((c) => c.provider === pin.provider && (pin.model == null || c.model === pin.model));
            if (!chosen) {
                throw new AiError(422, 'route.not_offered', `route ${pin.model ? `${pin.provider}/${pin.model}` : pin.provider} is not offered for ${operation}; GET /api/v1/routes?operation=${operation} lists the offers`);
            }
            if (ctx.pinnedTaskCap != null) {
                await require('../choices/execute').reserveTaskOffers({
                    offers: [chosen], maxCost: ctx.pinnedTaskCap, budget: ctx.choiceBudget,
                    req, registry, poolRates: rateCardsFor, maxAttempts: config.providerRetries + 1,
                });
            }
            list = [chosen];
            explain.reasons = [`pinned to ${chosen.model ? `${chosen.provider}/${chosen.model}` : chosen.provider} for this run`, ...(explain.reasons || [])];
        }
        // L36 Y7: the fallback chain stops after three providers.
        const maxAttempts = singleAttempt ? 1 : ordered ? ownerOrder.choices.length : (config.routing && config.routing.maxAttempts) || DEFAULT_MAX_ATTEMPTS;
        let attemptsMade = 0;
        // BA1: a run that may wait (the 'background' class) looks for capacity that is cheap because it may
        // take minutes: the host's own idle model first, when the route's quality allows it. The provider
        // order stays the router's own (the authority keeps critical work); what changes is the tier each
        // candidate runs on, and that is decided per candidate below.
        // The owner's routing rules (migration 0075): the safe value is the default when no row exists.
        const inferenceRules = ownerSettings ? await ownerSettings.getRules().catch(() => null) : null;
        const allowLimitedInteractive = Boolean(inferenceRules && inferenceRules.latency_limited_interactive === true);
        const allowFlexInteractive = Boolean(inferenceRules && inferenceRules.flex_interactive === true);
        const allowPrivateTraining = Boolean(inferenceRules && inferenceRules.private_training === true);
        if (latencyClass !== latency.DEFAULT && !exact && !ordered) {
            list = await orderForWaiting(list, { route, operation, req });
            explain.latency_class = latencyClass;
        }
        // The plan ends here, before any candidate is tried: no provider request, no request-log row, no hold.
        if (ctx.planOnly) return { planOnly: true, order: await planOrder(list, explain, ranked), explain, maxAttempts };
        // A candidate that is often too slow on this route (half of its recent attempts took most of their limit or ran
        // into it) steps behind the ones that answer in time, for a caller who waits; a call that may wait keeps it in
        // its place, with its longer limit. The order among the rest is kept, so free stays first among them. The host's
        // own models are never moved. After a pause one call at a time tries it in its place again (slow-offers.js).
        // Stepping back never costs it a call it had: one that stood within the chain's attempt budget in its own place
        // is still asked after the budget is spent on the ones ahead of it (`pastBudget`, checked in the loop below).
        const pastBudget = new Set();
        if (personWaits && !ctx.routePin && !uncensored && list.length > 1) {
            const inTime = [], back = [];
            for (const [at, c] of list.entries()) {
                const rec = await registry.getProvider(c.provider).catch(() => null);
                const m = c.model || (rec && rec.default_model) || null;
                const behind = rec && !isLocalModel(rec) && routeSpeed.behind(route.key, c.provider, m);
                (behind ? back : inTime).push(c);
                if (behind && at < maxAttempts && !singleAttempt) pastBudget.add(c);   // one attempt asked for is one
            }
            if (back.length && inTime.length) list = [...inTime, ...back];
            else pastBudget.clear();
        }
        // A person who waits (an interactive run the router may move on) is not kept on one slow model: is there a later
        // offer that may still take this run? Read-only, every check the loop below makes before it calls an offer, in
        // its order (12-23, Gemma 4 on Gemini): a later offer the loop would skip (its concurrency cap reached by another
        // request, over the person's price ceiling, no payer) cannot take the run, so the slow one keeps its time.
        // (latencyClass, quick and personWaits are read once, above the community placement, which asks the same.)
        const anotherCanAnswer = async (i) => {
            if (!personWaits || attemptsMade >= maxAttempts) return false;
            return await canTakeRun(list.slice(i + 1), { route, operation, req, ctx, features, latencyClass, rules: inferenceRules, freeSources, ceiling, isExcluded });
        };
        candidate:
        for (let i = 0; i < list.length; i++) {
            const c = list[i];
            const entry = await adapter(c.provider);
            const p = entry && entry.record;
            const a = entry && entry.adapter;
            const model = c.model || (p && p.default_model) || null;
            const chosen = ranked.reasons.get(c.provider + ':' + (model || '')) || null;
            const fallback = i > 0;
            const base = { operation, provider_key: c.provider, model_key: model, route_key: ctx.routeKey || null, route_version: ctx.routeVersion || null, fallback: fallback ? 1 : 0, prompt_hash: ctx.promptHash || null, input_hash: ctx.inputHash || null };
            // The provider's own traits, checked before the call: a class it does not offer, a person's
            // private data it would train on or retain, or a concurrency cap already reached. Each is a
            // skip with its reason, never an error: the next offer answers.
            if (isExcluded(c.provider, c.model, model)) {
                excludedSkipped += 1;
                tried.push({ provider: c.provider, skipped: 'excluded' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, offer: offerOf(c.provider, model), why: 'it already wrote for this request', status: 'skipped', error: 'excluded' });
                continue;
            }
            const traitRow = p && model ? await registry.getModel(p.key, model) : null;
            if (p && !traits.latencyAllows(p, traitRow, latencyClass, 'standard', { allowLimitedInteractive, allowFlexInteractive })) {
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: 'latency_class' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: 'the provider does not serve this latency class', status: 'skipped', error: 'latency_class' });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'latency_class' });
                continue;
            }
            if (p && !allowPrivateTraining && traits.isPrivateRequest(ctx) && traits.trainsOrRetains(p)) {
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: 'private_data_training' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: 'the provider trains on or retains prompts', status: 'skipped', error: 'private_data_training' });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'private_data_training' });
                continue;
            }
            const concurrencyCap = p ? traits.concurrencyOf(p) : null;
            if (concurrencyCap != null && (activeCalls.get(c.provider) || 0) >= concurrencyCap) {
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: 'concurrency_cap' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: 'the provider is at its concurrency cap', status: 'skipped', error: `concurrency_cap (${concurrencyCap})` });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'concurrency_cap' });
                continue;
            }
            // Spend safety: the free allowance / anonymous Try it runs only from its named sources
            // (server/free-tier.js). A provider outside them is skipped even when it is cheaper: who pays
            // matters, not only the price. The person's own keys (above) are always tried first and are never
            // gated here.
            if (freeSources && !allowsProvider(c.provider, p, freeSources)) {
                if (preferState && preferMatches(c.provider, model, prefer)) { preferState.honoured = false; preferState.why = 'it is not a provider the free tier may use'; }
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: 'free_provider_not_allowed' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: 'free_provider_not_allowed' });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'free_provider_not_allowed' });
                freeProviderSkipped = true;
                continue;
            }
            // L36 Y3 / spend safety: a price ceiling caps the network's fallback; the person's own keys are never
            // capped (above). The free allowance's ceiling is the network's, so an over-ceiling offer is skipped.
            if (ceiling != null) {
                const cards = await rateCardsFor(c.provider, model);
                const outputPrice = cards ? Number(rates.pricesOf(cards).out) || 0 : 0;
                if (outputPrice > Number(ceiling)) {
                    const whyPrice = `over_price_ceiling (${outputPrice} > ${ceiling} USD/Mtok)`;
                    if (freeCeiling != null) freeCeilingSkipped = true;
                    if (preferState && preferMatches(c.provider, model, prefer)) { preferState.honoured = false; preferState.why = 'it is over your price ceiling'; }
                    statFor(c.provider).skipped++;
                    tried.push({ provider: c.provider, skipped: 'over_price_ceiling' });
                    attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: whyPrice });
                    if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'over_price_ceiling' });
                    continue;
                }
            }
            // Plan 210: the fallback from a pin that did not answer stays within the pin's price. A dearer offer is
            // skipped, never a last resort: a search's write step held what the pin costs, and its caller pays the rest.
            if (pinFallback && pinCeiling != null) {
                const cards = await rateCardsFor(c.provider, model);
                const outputPrice = cards ? Number(rates.pricesOf(cards).out) || 0 : 0;
                if (outputPrice > Number(pinCeiling)) {
                    if (preferState && preferMatches(c.provider, model, prefer)) { preferState.honoured = false; preferState.why = 'it is over the pinned model\'s price'; }
                    statFor(c.provider).skipped++;
                    tried.push({ provider: c.provider, skipped: 'over_pin_ceiling' });
                    attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: `over_pin_ceiling (${outputPrice} > ${pinCeiling} USD/Mtok)` });
                    if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'over_pin_ceiling' });
                    continue;
                }
            }
            // AI Exchange F: a run with no payer (no person and no app project) must not be served a paid managed
            // offer that carries a versioned retail card: nobody could be charged for it. Offers without a card keep
            // today's behaviour, as do free and prepaid ones.
            if (ctx.creditsRequired && p && !isFreeProvider(p)) {
                const row = model ? await registry.getModel(p.key, model) : null;
                const card = row ? modelCatalog.retailRate(row, p) : null;
                if (card && card.version) {
                    statFor(c.provider).skipped++;
                    tried.push({ provider: c.provider, skipped: 'payer_required' });
                    attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: 'payer_required' });
                    if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'payer_required' });
                    continue;
                }
            }
            const probeHolder = {};
            // Cover the claim itself, asynchronous eligibility, all retries and outcome recording.
            try {
            const why = await skipReason(p, a, features, model, { probeHolder });
            if (why) {
                if (why === 'exhausted' || why === 'provider_paused' || why === 'circuit_open' || why === 'key_refused') resting = true;
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: why });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: why });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: why });
                continue;
            }
            // A request the adapter refuses before sending anything (a Polly voice whose engine the configured region
            // does not offer) is a skip with its reason: nothing reached the provider, so no failure, evidence or
            // request is counted against it.
            const refusal = typeof a.refuses === 'function' ? a.refuses(operation, req) : null;
            if (refusal) {
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: refusal.reason, error: String(refusal.message).slice(0, 300) });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: String(refusal.message).slice(0, 300) });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: refusal.reason });
                continue;
            }
            // The host's local model is the last offer, and only for short text: never code or long reasoning, and
            // one request at a time (AI_LOCAL_LLM_CONCURRENCY) so a paid outage cannot starve the streams it shares
            // the machine with. Its answer is labelled local on the run's receipt (provider_key = local / local2).
            const local = isLocalModel(p);
            if (local && !localCanServe(route, operation, req)) {
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: 'unsupported' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: 'the local model is not offered this job' });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'unsupported' });
                continue;
            }
            // A first look, so a caller already over its budget does not wait in the queue for nothing; the decision
            // itself is taken again when the slot is claimed (below).
            if (local && localShare.enabled) await localShare.ready();
            const share = local ? localShare.admit(ctx) : null;
            if (share && !share.ok && ctx.exchangeFree) throw freeBusy(`People have used their share of our own model for now (${share.why})`);
            if (share && !share.ok) {
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: 'local_budget' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: share.why });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'local_budget' });
                continue;
            }
            let holdsLocal = false;
            if (local && localActive >= localLimit && attemptsMade < maxAttempts) {
                const privateOnly = (!allowPrivateTraining && traits.isPrivateRequest(ctx)) || Boolean(route.constraints && route.constraints.provider_scope === 'local');
                let elsewhere = !privateOnly;
                for (const other of privateOnly ? list.slice(i + 1) : []) {
                    const next = await adapter(other.provider);
                    const r = next && next.record;
                    if (!r || isLocalModel(r) || traits.trainsOrRetains(r)) continue;
                    if (!await skipReason(r, next.adapter, features, other.model || r.default_model || null)) { elsewhere = true; break; }   // one that is on and able
                }
                if (ctx.exchangeFree) holdsLocal = localActive < localLimit ? false : await localTurn(ctx.signal, { behind: true, waitMs: FREE_WAIT_MS });
                else if (operation === 'embed' || !elsewhere) holdsLocal = localActive < localLimit ? false : await localTurn(ctx.signal);
            }
            // A key's free call that found the node busy with our own sites' calls for FREE_WAIT_MS: a 429, nothing sent.
            if (local && ctx.exchangeFree && !holdsLocal && localActive >= localLimit) throw freeBusy('Our own model is busy with OpenVibe\'s own sites right now');
            if (local && !holdsLocal && localActive >= localLimit) {
                resting = true;
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: 'busy' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: 'the local model is busy with another answer' });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'busy' });
                continue;
            }
            // L36 Y7: the fallback chain stops after three providers. A candidate stepped back for being slow that stood
            // within those three in its own place is still asked (pastBudget, above).
            if (attemptsMade >= maxAttempts && !pastBudget.has(c)) {
                if (list.slice(i + 1).some((x) => pastBudget.has(x))) continue;
                break;
            }
            // The caller's local budget, decided with the claim (no await in between): work that waited for its turn, or
            // was handed the slot while a sibling still holds the other lane, is counted with that sibling's time.
            const localClaim = local ? localShare.claim(ctx) : null;
            if (localClaim && !localClaim.ok) {
                if (holdsLocal) releaseLocal();
                if (ctx.exchangeFree) throw freeBusy(`People have used their share of our own model for now (${localClaim.why})`);
                statFor(c.provider).skipped++;
                tried.push({ provider: c.provider, skipped: 'local_budget' });
                attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'skipped', error: localClaim.why });
                if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: 'local_budget' });
                continue;
            }
            const localTicket = localClaim ? localClaim.ticket : null;
            attemptsMade += 1;
            if (!ctx.physicalBudget) rateGate.take(p, model);
            // Claim the local slot and the provider's concurrency slot synchronously, before any await, so two
            // requests cannot both pass the check.
            if (local && !holdsLocal) localActive++;
            if (concurrencyCap != null) activeCalls.set(c.provider, (activeCalls.get(c.provider) || 0) + 1);
            let lastErr = null;
            let physicalOffer = null;
            try {
            if (ctx.physicalBudget) {
                physicalOffer = ctx.physicalBudget.forOffer({ base, onDispatch() { rateGate.take(p, model); statFor(c.provider).calls++; }, async loadTariff() {
                    // Re-read on every wire attempt, including an adapter's own recursive retry. The
                    // existing adapter must still name the same endpoint/credential; never apply another
                    // route's newer tariff to the old transport.
                    const current = await registry.getProvider(p.key);
                    const sameProvider = current?.status === 'active' && ['kind', 'base_url', 'auth_mode', 'secret_ref', 'provider_access', 'billing_profile']
                        .every(field => current[field] === p[field]);
                    const row = model && sameProvider ? await registry.getModel(p.key, model) : null;
                    // The offer's own access, as the router read it (#1060): a gateway's model needs its own evidence.
                    if (local || !sameProvider || row?.status !== 'active' || row.metadata?.missing_since || !modelCatalog.managedOfferAllowed(current, row, clock.now()))
                        throw new AiError(402, 'billing.physical_rate_unavailable', 'the exact provider offer is no longer available to cap');
                    const meta = { retail: modelCatalog.retailRate(row, current), retailFor: (m) => modelCatalog.retailRate(row, current, { maxMarkup: m }) };
                    const retail = ctx.physicalBalance
                        ? await ctx.physicalBalance.routeRate({ provider_access: modelCatalog.accessOf(current) }, meta)
                        : meta.retail;
                    const tariff = tariffFor({ provider: current, row, model, retail, useRetail: true });
                    if (!tariff) throw new AiError(402, 'billing.physical_rate_unavailable', 'the exact offer has no complete supply and retail tariff');
                    // Each tier scales the same base rates by a positive multiplier.
                    const { supply, charged } = tariff.tiers.standard;
                    const priced = [...Object.values(supply), ...Object.values(charged)].some(rate => rate !== '0');
                    if (priced && isFreeProvider(current)) throw new AiError(402, 'billing.physical_rate_unavailable', 'this prepaid offer has no verified zero or bounded retail charge');
                    if (priced && !ctx.physicalBalance && !ctx.physicalServiceBudgeted)
                        throw new AiError(402, 'billing.payer_required', 'this priced offer needs a payer before dispatch');
                    return { tariff, needsFunding: Boolean(ctx.physicalBalance) };
                } });
            }
            // An image generation outlasts the shared provider's chat timeout (AI_PROVIDER_TIMEOUT_MS): the route's wins. So does a
            // route that says so (options.outlast_provider_timeout: space.build writes a whole app, a minute or two). Otherwise
            // the provider's timeout stays strict, so a slow provider fails over quickly.
            // BA1: a run that may wait gets the room its class allows (a Flex tier answers in minutes, not
            // seconds), so the provider's own chat timeout does not cut it short.
            const waiting = latencyClass !== latency.DEFAULT;
            const outlast = operation === 'image' || Boolean(route.options && route.options.outlast_provider_timeout);
            const own = await providerTimeout(p, model);
            const room = waiting ? Math.max(latency.timeoutMs(latencyClass), Number(route.timeout_ms) || 0) : 0;
            const cap = (outlast || waiting) ? Math.max(own, Number(route.timeout_ms) || 0, room, operation === 'image' ? 600000 : 0) : (own || 600000);
            const timeoutMs = Math.max(1000, Math.min(req.timeoutMs || route.timeout_ms || own || DEFAULT_PROVIDER_TIMEOUT_MS, cap));
            const retries = (ordered || singleAttempt) ? 0 : config.providerRetries;
            // An offer measured slow gets a short first answer when a person waits and another model can take the run.
            const firstAnswerMs = personWaits && slowOffers.slow(c.provider, model) && slowOffers.limit() < timeoutMs
                && await anotherCanAnswer(i) ? slowOffers.limit() : 0;
            // BA1: the tier this candidate runs on. A background run asks for the cheaper tier the
            // provider sells. A refusal of that tier (a Flex tier with no capacity, or a model that does
            // not serve it) sends the same run once more on the standard tier: the refusal is counted and
            // logged, and it produced no tokens, so nothing is billed for it. The batch class has no tier
            // yet: its own API is BA2, so a batch run is priced at the standard rate until then.
            // An offer that names its own service tier (the OpenRouter Particle Flex offer) runs on that tier;
            // every other offer asks the provider's own tier rule.
            const tierRow = p && model ? await registry.getModel(p.key, model) : null;
            const offeredTier = tierRow && tierRow.metadata && tierRow.metadata.service_tier;
            const wantedTier = latencyClass === 'background'
                ? (offeredTier === 'flex' ? 'flex' : await tierFor({ p, model, operation, at: clock.now() }))
                : 'standard';
            let askedTier = wantedTier;
            let attempt = 0;
            while (attempt <= retries) {
                if (ctx.signal && ctx.signal.aborted) throw new AiError(409, 'run.cancelled', 'run was cancelled');
                const started = clock.now();
                const t0 = Date.now();
                attemptStart = t0;
                let sent = null, answered = null;   // for what a failed attempt cost (ctx.onFailedSpend)
                let cut = null;                       // the first-answer limit of a slow offer while a person waits
                // The disclosure is known before the call starts, so a streamed answer can carry it as its first
                // SSE comment without waiting for the run to finish (server/api/{openai,messages}.js).
                const attemptFacts = await modelCatalog.facts({
                    registry, providerRecord: p, model,
                    policy: policy || (exact ? 'exact' : null),
                    policyReason: evidenceReason,
                    fallbackReason: fallback ? `the first eligible offer did not answer; a later offer on this same route answered${evidenceReason ? ` (${evidenceReason})` : ''}` : null,
                });
                // The label is known before the call, so a streamed answer can carry it in its first SSE comment.
                if (uncensored) { attemptFacts.content_policy = 'uncensored'; attemptFacts.label = tier.LABEL; }
                // The hold needs the offer's retail card, whether it is prepaid, and the real output cap.
                const attemptRow = p && model ? await registry.getModel(p.key, model) : null;
                // A reasoning model spends the same max_tokens allowance thinking before it writes: a caller's
                // 300-token cap can be all reasoning, leaving content empty (finish_reason 'length', output 0).
                // The registry says how much room this model needs on top of the answer the caller asked for.
                const reserve = Number(attemptRow && attemptRow.metadata && attemptRow.metadata.reasoning_reserve_tokens) || 0;
                const requestedMax = Number(req.maxTokens);
                const modelMaxBase = reserve > 0 && Number.isSafeInteger(requestedMax) && requestedMax >= 1
                    && ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'complete', 'messages'].includes(operation)
                    ? requestedMax + reserve
                    : req.maxTokens;
                // The owner's output limit per capability (server/owner-config.js): a cap, not
                // a floor. It only ever lowers what the request asked for.
                const ownerCap = explain.owner_economy && explain.owner_economy.output_limit ? Number(explain.owner_economy.output_limit) : null;
                const modelMax = ownerCap != null && Number.isSafeInteger(ownerCap) && ownerCap >= 1
                    ? Math.min(Number(modelMaxBase) || ownerCap, ownerCap)
                    : modelMaxBase;
                const attemptMeta = { tracked: true, provider: p ? p.key : null, model, maxTokens: modelMax, paid: !isFreeProvider(p), retail: modelCatalog.retailRate(attemptRow, p),
                    // A person's locked margin (Billing's price book) charges the lower one: the Balance session asks for it.
                    retailFor: (maxMarkup) => modelCatalog.retailRate(attemptRow, p, { maxMarkup }),
                    // A speech line's length, so a hold on its characters is taken before the call (server/speech-free.js).
                    ...(operation === 'speak' ? { characters: String(req.text || '').length } : {}) };
                const routed = typeof ctx.onRoute === 'function' ? await ctx.onRoute(attemptFacts, attemptMeta) : null;
                if (routed && routed.skip) {
                    statFor(c.provider).skipped++;
                    tried.push({ provider: c.provider, skipped: routed.skip });
                    attempts.push({ key: 'openvibe', provider: c.provider, model, offer: offerOf(c.provider, model), why: chosen || 'the router chose it', status: 'skipped', error: routed.skip });
                    if (ctx.logRequest) ctx.logRequest({ ...base, status: 'skipped', skip_reason: routed.skip });
                    // A skip asked nobody: a caller's one attempt goes to the next offer its cap lets in.
                    if (singleAttempt) attemptsMade -= 1;
                    continue candidate;
                }
                // max_cost_usd, when it binds, comes back as the affordable output cap for this attempt.
                const callMax = routed && Number.isSafeInteger(routed.maxTokens) && routed.maxTokens >= 1 && routed.maxTokens !== modelMax ? routed.maxTokens : null;
                let callReq = modelMax !== req.maxTokens ? { ...req, maxTokens: modelMax } : req;
                if (callMax != null) callReq = { ...callReq, maxTokens: callMax };
                // The host's model writes a short answer: its own cap, never more, whatever the route asked for.
                if (local && operation !== 'embed') {
                    const localMax = Math.max(1, (config.localLlm && config.localLlm.maxTokens) || 512);
                    callReq = { ...callReq, maxTokens: Math.min(Number(callReq.maxTokens) || localMax, localMax) };
                }
                // A hard limit (a spend cap, providers/spend-cap.js): the provider is asked for no more tokens than were paid
                // for, its thinking included, and the adapter adds no room of its own nor asks again with more.
                if (routed && routed.hard && Number.isSafeInteger(Number(callReq.maxTokens)) && Number(callReq.maxTokens) >= 1) callReq = { ...callReq, hardMaxTokens: Number(callReq.maxTokens) };
                // The card an attempt is priced on: the model the provider says answered or, under a hard limit, the offer's
                // own card the limit was worked out on (12-22: a provider answering with a dated name that has no card was
                // priced at the flat rate, $0.0123 on a $0.010 limit). The receipt still names the model that answered.
                const pricedModel = (out) => (routed && routed.hard ? model : (out && out.model) || model);
                // The service tier travels with the request (BA1): a Flex tier is slower and cheaper.
                if (askedTier === 'flex') callReq = { ...callReq, serviceTier: 'flex' };
                // OpenRouter's provider routing, from the offer's own settings (only/order/sort, max_price,
                // data_collection, quantizations): the offer can pin one endpoint exactly.
                if (attemptRow && attemptRow.metadata && attemptRow.metadata.routing) callReq = { ...callReq, routing: attemptRow.metadata.routing };
                let rejectedUsage = null;
                let stopOnEmpty = false;
                let earlierUsage = null;   // the adapter's earlier call on another model, logged by logEarlier
                // A provider call the adapter measured but did not answer with (its retry failed, or another model
                // answered the retry): priced at the model that ran it, carried into the run's totals once, and
                // returned as the fields of its own request row. priceAs is the card when it is not the model that ran it
                // (this attempt's own answer under a hard limit: pricedModel); the row still names the model that ran it.
                const measuredRow = async (raw, { answer = null, priceAs = null } = {}) => {
                    const spent = billedUsage(raw);
                    const ran = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : model;
                    const priced = await costOnTier({ providerKey: c.provider, model: priceAs || ran, usage: raw, tier: tiers.tierOfAnswer(answer, askedTier), p });
                    for (const field of ['input', 'output', 'reasoning', 'cached', 'cache_write']) carried[field] += num(raw[field]);
                    carried.cost += Number(priced.cost) || 0;
                    return { model_key: ran, synthetic: Boolean((answer && answer.synthetic) || (a && a.synthetic)), tokens_in: num(spent.input), tokens_out: num(spent.output), tokens_reasoning: num(spent.reasoning),
                        tokens_cached: num(spent.cached), tokens_cache_write: num(spent.cache_write), tokens_estimated: spent.estimated ? 1 : 0, cost_usd: priced.cost };
                };
                // The adapter's earlier call on another model (it asked again with more room): its own row, at its own
                // price, whatever the answer that followed turns out to be.
                const logEarlier = async (result) => {
                    if (!result || !result.measuredUsage) return;
                    earlierUsage = result.measuredUsage;
                    const earlier = await measuredRow(result.measuredUsage);
                    delete result.measuredUsage;
                    if (ctx.logRequest && !physicalOffer) ctx.logRequest({ ...base, ...earlier, status: 'error', latency_ms: 0, error: 'cut off before any answer; asked again with more room' });
                };
                // Each request to the local model is decided here, with no await before it is sent: the first is the
                // claim's, a retry only while the caller's budget lasts (it may have run out during the wait before it).
                // The adapter asks the same before it sends again on its own (a Link machine, then the host's server).
                // A capped (physical) attempt is never sent to a local model (refused just below), so it sends nothing.
                if (localTicket && !physicalOffer) {
                    if (!localShare.send(localTicket)) break;
                    callReq = { ...callReq, sendAgain: () => localShare.send(localTicket) };
                }
                try {
                    if (physicalOffer && (p.kind !== 'openai' || local || a.machine))
                        throw new AiError(402, 'billing.physical_rate_unavailable', 'this transport has no bounded physical tariff');
                    const fn = a[operation];
                    if (typeof fn !== 'function') throw new ProviderError(`${operation} not implemented`, { code: 'provider.unsupported' });
                    if (!physicalOffer && p.kind !== 'stub') statFor(c.provider).calls++;   // stub counts its own calls
                    // BA1: a Flex attempt for a caller that waits gets only the part of the wait it may use, so a
                    // too-slow tier gives way to the standard one in time (ctx.flexBudgetMs, server/runs.js).
                    const flexCapped = askedTier === 'flex' && Number(ctx.flexBudgetMs) > 0;
                    const attemptTimeout = flexCapped ? Math.max(1000, Math.min(timeoutMs, Number(ctx.flexBudgetMs))) : timeoutMs;
                    sent = callReq;
                    cut = firstAnswerMs ? firstAnswerCut(firstAnswerMs, ctx.signal, () => anotherCanAnswer(i)) : null;
                    const delta = physicalOffer ? null : onDelta;   // a physical attempt is one unstreamed request
                    const attemptDelta = cut && delta ? (d) => { cut.clear(); delta(d); } : delta;
                    const result = await fn({ ...callReq, ...(attemptDelta ? { onDelta: attemptDelta } : {}),
                        ...(physicalOffer ? { physical: physicalOffer } : {}), model, signal: cut ? cut.signal : ctx.signal, timeoutMs: attemptTimeout });
                    if (cut) cut.clear();
                    answered = result;
                    if (physicalOffer && !physicalOffer.sent) throw new AiError(503, 'billing.physical_unavailable', 'adapter returned without admitted transport');
                    // The counts a request row and the quotas keep (the output with its reasoning); the price is made on the
                    // provider's own disjoint counts (result.usage), as costOfUsage bills the reasoning beside the output.
                    const usage = billedUsage(result.usage);
                    if (operation === 'embed' && (!Array.isArray(result.vectors) || result.vectors.length !== req.input.length
                        || result.vectors.some(v => !Array.isArray(v) || !v.length || v.some(n => typeof n !== 'number' || !Number.isFinite(n)))))
                        throw new ProviderError('embedding response has invalid vectors', { code: 'provider.output' });
                    // The floor on the way out, over the answer's own shape (chat text, completion choices, tool
                    // arguments, a message's blocks): an answer that carries a breach never leaves this function.
                    if (floorGuard) floorGuard.finish();
                    const floorOut = floorOnResult(operation, result);
                    // An answer with nothing in it is a failed attempt, not a success: the next offer answers instead, and
                    // the provider's record counts it (2026-11-10 to 11-13 a model answered "ok" with no text on most
                    // background calls, and every one of them was counted a success).
                    if (floorOut || (EMPTY_CHECKED_OPS.has(operation) && isEmptyAnswer(result))) {
                        // A blank or refused answer was still measured and billed, by the model that ran it: both of the
                        // adapter's calls keep their spend (each at its own model), on this attempt's rows, and in the
                        // run's totals when a later offer answers. The outcome stays what it was: the next offer is
                        // tried, or (retryEmpty false) the run ends as output.empty.
                        await logEarlier(result);
                        rejectedUsage = await measuredRow({ ...(result.usage || {}), model: result.model || model }, { answer: result, priceAs: pricedModel(result) });
                        stopOnEmpty = req.retryEmpty === false;
                        if (floorOut) throw new AiError(403, 'policy.floor_refused', floorOut.detail, { rule: floorOut.rule, policy: contentPolicy });
                        throw new ProviderError('the provider answered with nothing', { code: 'provider.empty' });
                    }
                    if (uncensored) { result.policy = 'uncensored'; result.label = tier.LABEL; }
                    const latency = Date.now() - t0;
                    if (quick) slowOffers.note(c.provider, model, latency);
                    if (measureRoute) routeSpeed.note(route.key, c.provider, model, latency, timeoutMs);
                    // This attempt's part of the Balance settle: the answer's billed counts, and the adapter's earlier call on
                    // another model when it asked again (the run's totals carry that one too).
                    // The synthetic or estimated part rides along as unaccepted, as its request row says (a live viewer
                    // reply pays for neither, runs.js).
                    const earlierBilled = result.measuredUsage ? billedUsage(result.measuredUsage) : null;
                    routed?.finishUsage?.(earlierBilled ? addUsage(earlierBilled, usage) : usage, undefined, { unaccepted: addUsage(
                        result.synthetic || a.synthetic || usage.estimated ? usage : null,
                        earlierBilled && (a.synthetic || earlierBilled.estimated) ? earlierBilled : null) });
                    await recordEvidence({ provider: c.provider, model, ok: true, timeout: false, ttftMs, latencyMs: latency,
                        outputTokens: usage.output || 0, inputTokens: usage.input || 0, cachedTokens: usage.cached || 0 });
                    // An image is metered per image (usage.output = images). The image task (workflow image.picture)
                    // sets ctx.imagePriceUsd from the offer's metadata.price_per_image_usd before the call, so the
                    // measured count settles at that price; every other image run has no card and costs 0 rather
                    // than the image count being read as output tokens.
                    const ranOn = tiers.tierOfAnswer(result, askedTier);
                    // 12-13: every other image run cost $0 whatever the model charged, so no budget could count it. An
                    // image attempt is priced from its model's own card (metadata.price_per_image_usd) when the caller set
                    // none; a model with no card still costs 0, as before.
                    const imagePrice = ctx.imagePriceUsd != null ? Number(ctx.imagePriceUsd)
                        : operation === 'image' ? await imagePriceOf(c.provider, result.model || model) : null;
                    const priced = operation === 'image'
                        ? (Number.isFinite(imagePrice) && imagePrice >= 0
                            ? { cost: imagePrice * (Number(usage.output) || 0), standard: imagePrice * (Number(usage.output) || 0), saved: 0 }
                            : { cost: 0, standard: 0, saved: 0 })
                        : await costOnTier({ providerKey: c.provider, model: pricedModel(result), usage: result.usage || usage, tier: ranOn, p });
                    const cost = priced.cost;
                    statFor(c.provider).ok++;
                    await recordSuccess(c.provider, model, { sentStamp: sentStamps.get(a), seen: probeHolder.seen });
                    // The adapter's earlier call on another model (its retry answered): its own row, at its own price.
                    await logEarlier(result);
                    if (ctx.logRequest && !physicalOffer) {
                        ctx.logRequest({
                            ...base, model_key: result.model || model, status: 'ok', synthetic: Boolean(result.synthetic || a.synthetic), output_hash: sha256(result.json || result.text || result.vectors || result.segments || result.images || ''),
                            tokens_in: usage.input || 0, tokens_out: usage.output || 0, tokens_reasoning: usage.reasoning || 0, tokens_cached: usage.cached || 0, tokens_cache_write: usage.cache_write || 0, tokens_estimated: usage.estimated ? 1 : 0,
                            cost_usd: cost, latency_ms: latency,
                            debug_prompt: ctx.debugRaw ? JSON.stringify({ system: req.system, messages: req.messages }).slice(0, 200000) : null,
                            debug_response: ctx.debugRaw ? String(result.text || '').slice(0, 200000) : null,
                        });
                    }
                    explain.selected = c.provider;
                    explain.paid_by = 'openvibe';
                    // L37: the preference was honoured when the offer it named answered.
                    if (preferState && preferMatches(c.provider, model, prefer)) {
                        preferState.honoured = true;
                        preferState.why = 'the ' + c.provider + ' offer answered, as you asked';
                    }
                    attempts.push({ key: 'openvibe', provider: c.provider, model: result.model || model, offer: offerOf(c.provider, model), why: chosen || (fallback ? 'the next network provider after an earlier attempt failed' : 'the first network offer for this route'), status: 'ok', error: null });
                    warm.remember(warmSubject(ctx, route), leadingText(req), c.provider, model);
                    explain.attempts = attempts;
                    // The receipt names the model that answered (12-07: local2 was asked for deepseek-flash, a name it has no
                    // record of, answered as llama3.2:1b, and the receipt still said deepseek-flash). The facts were set before
                    // the call; when the registry knows nothing of the requested model and the provider reports another, the
                    // reported one is what ran. A known row (an exact artifact) keeps its own id.
                    const answeredModel = result && typeof result.model === 'string' ? result.model.trim() : '';
                    if (attemptFacts && answeredModel && answeredModel !== model && !attemptRow) {
                        attemptFacts.requested_model = attemptFacts.resolved_model;
                        attemptFacts.resolved_model = `${c.provider}/${answeredModel}`;
                    }
                    explain.openvibe = attemptFacts;
                    if (local) explain.provider_local = true;   // the Exchange receipt labels the offer local (server/exchange/receipts.js)
                    // BA1: the tier the run really ran on, and what waiting earned.
                    explain.service_tier = ranOn;
                    if (wantedTier !== 'standard') explain.requested_tier = wantedTier;
                    if (priced.saved > 0) explain.saved_usd = priced.saved;
                    const answeredUsage = result.usage || usage;
                    const carriedAny = carried.input || carried.output || carried.reasoning || carried.cost;
                    const runUsage = carriedAny ? { ...answeredUsage, input: num(answeredUsage.input) + carried.input, output: num(answeredUsage.output) + carried.output,
                        reasoning: num(answeredUsage.reasoning) + carried.reasoning, cached: num(answeredUsage.cached) + carried.cached, cache_write: num(answeredUsage.cache_write) + carried.cache_write } : answeredUsage;
                    return { result, provider: c.provider, providerKind: p.kind, local, model: result.model || model, offer: offerOf(c.provider, model), fallbackUsed: fallback || selfAttempts.some(a => a.status !== 'skipped'), usage: runUsage, cost: cost + carried.cost, latencyMs: latency, ttftMs, synthetic: Boolean(result.synthetic || a.synthetic), tried, startedAt: started, serviceTier: ranOn, savedUsd: priced.saved, standardCostUsd: priced.standard, explain };
                } catch (caught) {
                    let err = caught;
                    // An attempt that did not answer still pays for what it measured (a blank or refused answer, a call cut
                    // off and asked again), as the run's totals carry it; nothing measured gives the reservation back.
                    // Each part carries whether its request row is synthetic or estimated (unaccepted, as above).
                    const earlierPart = earlierUsage ? billedUsage(earlierUsage) : null;
                    const thrownPart = !rejectedUsage && caught && typeof caught === 'object' && (caught.measuredUsage || caught.usageSoFar) ? billedUsage(caught.measuredUsage || caught.usageSoFar) : null;
                    const parts = [
                        earlierPart && { u: earlierPart, unaccepted: Boolean((a && a.synthetic) || earlierPart.estimated) },
                        rejectedUsage && { u: { input: rejectedUsage.tokens_in, output: rejectedUsage.tokens_out, cached: rejectedUsage.tokens_cached, cache_write: rejectedUsage.tokens_cache_write },
                            unaccepted: Boolean(rejectedUsage.synthetic || rejectedUsage.tokens_estimated) },
                        thrownPart && { u: thrownPart, unaccepted: Boolean((a && a.synthetic) || thrownPart.estimated) },
                    ].filter(Boolean);
                    const unanswered = parts.reduce((sum, x) => addUsage(sum, x.u), null);
                    const unacceptedPart = parts.filter((x) => x.unaccepted).reduce((sum, x) => addUsage(sum, x.u), null);
                    routed?.finishUsage?.(unanswered, undefined, { unaccepted: unacceptedPart });
                    // Our own first-answer limit ended the attempt (not the caller): a timeout the next model answers past.
                    if (cut) {
                        cut.clear();
                        // A physical attempt's own billing refusal is never relabelled a timeout: the ledger decides it.
                        if (cut.fired && !(ctx.signal && ctx.signal.aborted) && !(physicalOffer && PHYSICAL_BILLING.has(err?.code))) err = Object.assign(new ProviderError(`no first answer within ${Math.round(firstAnswerMs / 1000)}s while a person waits; the next model answers`, { code: 'provider.timeout' }), { firstAnswerCut: true });
                    }
                    if (quick && err && err.code === 'provider.timeout') slowOffers.note(c.provider, model, Infinity);
                    if (measureRoute && err && err.code === 'provider.timeout') routeSpeed.note(route.key, c.provider, model, Infinity, timeoutMs);
                    lastErr = err;
                    if (physicalOffer && PHYSICAL_STOP.has(err?.code)) throw err;
                    if (physicalOffer && PHYSICAL_SKIP.has(err?.code)) {
                        if (!physicalOffer.sent) attemptsMade -= 1;
                        tried.push({ provider: c.provider, skipped: err.code });
                        attempts.push({ key: 'openvibe', provider: c.provider, model, offer: offerOf(c.provider, model), status: 'skipped', error: err.code });
                        if (ctx.logRequest) await ctx.logRequest({ ...base, status: 'skipped', skip_reason: err.code });
                        continue candidate;
                    }
                    if (sent && typeof ctx.onFailedSpend === 'function') await failedSpend(ctx, { p, c, model, sent, answered, err, earlier: earlierUsage, capped: Boolean(routed && routed.hard) });
                    // The adapter's failure after a measured provider call keeps its own error (and the fallback it
                    // allows); only the spend rides along, on this attempt's row: measuredUsage names the model that ran
                    // it, usageSoFar (an answer asked again with more room, providers/usage.js withFirst) ran on this one.
                    const spentBefore = caught && typeof caught === 'object'
                        ? (caught.measuredUsage || (caught.usageSoFar ? { ...caught.usageSoFar, model } : null)) : null;
                    if (!rejectedUsage && spentBefore) {
                        rejectedUsage = await measuredRow(spentBefore);
                        delete caught.measuredUsage;
                        err.measuredRetained = true;
                    }
                    if (ctx.signal && ctx.signal.aborted) {
                        if (ctx.logRequest && !physicalOffer) ctx.logRequest({ ...base, ...rejectedUsage, status: 'cancelled', latency_ms: Date.now() - t0, error: 'cancelled' });
                        throw new AiError(409, 'run.cancelled', 'run was cancelled');
                    }
                    await recordEvidence({ provider: c.provider, model, ok: false, timeout: Boolean(err && err.code === 'provider.timeout'), latencyMs: Date.now() - t0 });
                    statFor(c.provider).failures++;
                    const failure = classifyFailure(err);
                    if (ctx.logRequest && !physicalOffer) ctx.logRequest({ ...base, ...rejectedUsage, ...(err && err.cooling ? { skip_reason: 'node_cooling_down' } : {}), status: err && err.cooling ? 'skipped' : err && err.code === 'provider.timeout' ? 'timeout' : 'error', latency_ms: Date.now() - t0, error: String(err && err.message || err).slice(0, 500), error_class: failure ? failure.class : null });
                    if (rejectedUsage && stopOnEmpty && !err.measuredRetained) {
                        if (err instanceof AiError) throw err;
                        await recordFailure(c.provider, model, err, { sentStamp: sentStamps.get(a) });
                        throw new AiError(502, 'output.empty', 'the provider answered, but not with anything usable');
                    }
                    // A stream that broke off still delivers what the upstream had already said (the guard's held tail
                    // included), unless that tail itself breaks the floor.
                    if (streamed && floorGuard) {
                        try { floorGuard.finish(); }
                        catch (guardErr) {
                            if (guardErr && guardErr.code === 'policy.floor_refused') throw new AiError(403, 'policy.floor_refused', guardErr.detail || guardErr.message, { rule: guardErr.rule, policy: contentPolicy });
                            throw guardErr;
                        }
                    }
                    if (streamed && err && err.code === 'policy.floor_refused') throw new AiError(403, 'policy.floor_refused', err.detail || err.message, { rule: err.rule, policy: contentPolicy });
                    if (streamed) throw new AiError(502, 'provider.stream_broken', `the answer broke off after it began streaming: ${String(err && err.message || err).slice(0, 200)}`, { tried: [...tried, { provider: c.provider, error: String(err && err.message || err).slice(0, 200) }], explain });
                    // A timed-out image may still be generated and billed upstream: never pay for it twice.
                    // An insufficient-balance or refused-key answer is never retried: the offer cannot answer
                    // until it is topped up or the key is replaced.
                    if (failure && (failure.class === 'balance' || failure.class === 'auth')) resting = true;
                    // BA1: the provider refused the tier we asked for (a Flex tier with no capacity, or a
                    // model that does not serve it). The same run goes once more on the standard tier: the
                    // refusal is counted and logged above, and it produced no tokens, so nothing is billed
                    // for it. The retry does not spend one of the provider's own retries.
                    const flexTooSlow = askedTier === 'flex' && Number(ctx.flexBudgetMs) > 0 && err && err.code === 'provider.timeout' && !(ctx.signal && ctx.signal.aborted);
                    if (askedTier === 'flex' && (tiers.isTierRefusal(err, 'flex') || flexTooSlow)) {
                        askedTier = 'standard';
                        const why = flexTooSlow ? 'the flex tier was slower than the caller waits' : 'the provider refused the flex tier';
                        attempts.push({ key: 'openvibe', provider: c.provider, model, why: chosen || 'the router chose it', status: 'failed', error: why });
                        log.warn(`[ai] ${c.provider}: ${why}; the same run goes again on the standard tier`);
                        continue;
                    }
                    // A person who waits is not kept on a model that just timed out: the next one answers instead of a retry.
                    if (err && err.code === 'provider.timeout' && (err.firstAnswerCut || await anotherCanAnswer(i))) break;
                    // A retry on the local model is more of the caller's budget: not once it is spent (and again before it is sent).
                    if (attempt < retries && !insufficientBalance(err) && retryable(err) && !(operation === 'image' && err.code === 'provider.timeout') && localShare.within(localTicket)) { attempt += 1; await sleep(config.retryDelayMs + Math.floor(Math.random() * Math.min(700, config.retryDelayMs)), ctx.signal).catch(() => {}); continue; }
                    break;
                }
            }
            } finally {
                if (local) { localShare.settle(localTicket); releaseLocal(); }
                if (concurrencyCap != null) activeCalls.set(c.provider, Math.max(0, (activeCalls.get(c.provider) || 1) - 1));
            }
            if (lastErr && lastErr.code === 'media.unreadable') unreadable = lastErr;
            // classifyFailure decides what a failure means: balance/auth open at once, a run of transient
            // failures opens for a doubling backoff, a 429 or a malformed request never opens a circuit.
            // Our own cut says the offer is slow for a person, not that it is down: no circuit, background runs keep it.
            const failedAs = lastErr && lastErr.firstAnswerCut ? { ...classifyFailure(lastErr), opened: false } : await recordFailure(c.provider, model, lastErr, { sentStamp: a ? sentStamps.get(a) : undefined });
            tried.push({ provider: c.provider, error: String(lastErr && lastErr.message || lastErr).slice(0, 200), error_class: failedAs && failedAs.class });
            attempts.push({ key: 'openvibe', provider: c.provider, model: lastErr && lastErr.model || model, offer: offerOf(c.provider, model), why: chosen || (fallback ? 'the next network provider after an earlier attempt failed' : 'the first network offer for this route'), status: lastErr && lastErr.code === 'provider.timeout' ? 'timeout' : 'failed', error: String(lastErr && lastErr.message || lastErr).slice(0, 300), error_class: failedAs && failedAs.class });
            log.warn(`[ai] ${operation} via ${c.provider}/${model || '-'} failed: ${lastErr && lastErr.message}`);
            } finally { releaseProbe(probeHolder); }
        }
        explain.selected = null;
        explain.paid_by = 'openvibe';
        explain.attempts = attempts;
        if (ctx.physicalBudget && attempts.some(a => a.error === 'billing.physical_cap' || a.error === 'billing.insufficient_funds')) {
            throw new AiError(402, 'billing.physical_cap', 'no remaining priced attempt fits this request', { tried, explain });
        }
        if (ctx.physicalBudget && !attempts.some(a => a.status !== 'skipped')) {
            throw new AiError(402, 'billing.physical_rate_unavailable', 'no eligible offer has a complete bounded physical tariff', { tried, explain });
        }
        // The media itself could not be read: no provider will do better, and the caller should hear why (and not
        // retry as if a provider were down).
        if (unreadable) {
            explain.reasons = [...(explain.reasons || []), 'the media could not be read'];
            throw new AiError(422, 'media.unreadable', String(unreadable.message || 'the media could not be read').slice(0, 300), { tried, explain });
        }
        if (resting) {
            explain.reasons = [...(explain.reasons || []), 'a provider is out of balance or paused; AI is resting'];
            throw new AiError(503, 'ai.resting', 'AI is resting for a moment', { retry_after_seconds: Math.ceil(Math.min(exhaustedCooldownMs(), 15 * 60000) / 1000), tried, explain });
        }
        // The free allowance / anonymous Try it had capable offers, but every one was outside its sources or
        // above its ceiling. That is not an outage: the caller needs their own key, or their own token so
        // their Balance can pay.
        if (attemptsMade === 0 && (freeCeilingSkipped || freeProviderSkipped)) {
            const allowed = [...freeSources].join(', ');
            const cap = freeCeiling == null ? '' : ` at up to $${freeCeiling} per 1M output tokens`;
            explain.free_providers = [...freeSources];
            if (freeCeiling != null) explain.free_ceiling_usd_per_mtok = freeCeiling;
            explain.reasons = [...(explain.reasons || []),
                ...(freeProviderSkipped ? [`every capable offer comes from a provider outside the free tier (${allowed})`] : []),
                ...(freeCeilingSkipped ? [`every capable offer costs more than the free-use ceiling of $${freeCeiling} per 1M output tokens`] : [])];
            const detail = freeProviderSkipped
                ? `this run has no payer, so its free allowance may use only ${allowed}${cap}; the model it needs is outside that. Use your own key, or run with your own token so your Balance pays.`
                : `this run has no payer, so its free allowance may use models up to $${freeCeiling} per 1M output tokens; the model it needs is dearer. Use your own key, or run with your own token so your Balance pays.`;
            throw new AiError(402, 'billing.payer_required', detail, { tried, explain });
        }
        if (attemptsMade === 0 && excludedSkipped) {
            explain.reasons = [...(explain.reasons || []), 'every eligible offer already wrote for this request'];
            throw noOtherOffer({ tried, explain });
        }
        // Every offer was passed over because its price is not known whole (credits.js onRoute): nothing was asked or
        // charged, and it is Balance that cannot pay here, not an outage (402; runs.js names a free model).
        if (attempts.every((a) => a.status === 'skipped') && tried.some((t) => t && t.skipped === 'rate_unavailable')) {
            explain.reasons = [...(explain.reasons || []), 'no offer on this route has a whole price'];
            throw new AiError(402, 'billing.rate_unavailable', 'No model here has a whole price yet, so your Balance cannot pay for this', { tried, explain });
        }
        explain.reasons = [...(explain.reasons || []), 'no provider on this route could answer'];
        throw new AiError(503, 'provider.unavailable', 'no provider on this route could answer', { tried, explain });
    }

    /**
     * What the provider's adapter refuses before any call ({ reason, message }), or null: a Polly voice whose engine the
     * configured region does not offer. The speech step asks it before choosing a stand-in voice, so a refusal is never
     * answered by another provider in another voice, whatever the circuit or key state that made the pin unusable.
     * A lookup that fails (a database read of the provider row) is thrown, never read as "no refusal": that answer would
     * send the text to the stand-in.
     */
    async function refuses(providerKey, operation, req) {
        const entry = await adapter(providerKey);
        const a = entry && entry.adapter;
        return a && typeof a.refuses === 'function' ? a.refuses(operation, req) || null : null;
    }

    return { adapter, refuses, health, resetHealth, notifyOpenCircuits, execute, executeWithCredential, offers, constrainOffers, benchView, priceFor, costOf, rateCardsFor, ownKeyRunPrice, providerStates, allowanceUsed, forgetUsage, usageReadStats, stats, statFor, candidates, machines, routingEvidence, compatFacts, compatRecordSkip, constraintFacts, localShare: localShare.snapshot, localShareReport: localShare.report, flushLocalShare: localShare.flush };
}

module.exports = { createProviderPool, createFloorGuard, floorOnResult, policyAllows, machineMessages, machineTools };
