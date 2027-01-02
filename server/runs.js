'use strict';
/**
 * Runs: create (idempotent), cache, quota, execute (sync with wait, or queued), cancel, retry.
 *
 * Order of a create, which is what the guarantees rest on:
 *   1. resolve the workflow and validate input against the newest ACTIVE version, or the version
 *      already bound to this requester's idempotency key
 *   2. the same caller inputs replay the original run; changed inputs under that key are a
 *      409 idempotency.conflict, regardless of subsequent default changes
 *   3. cache: a hit in THIS request's scope becomes a run with status 'cached' (no provider call)
 *   4. quota: every applicable quota is checked and counted — a refusal is a 429 before any
 *      provider is touched
 *   5. queue caps: a run that would have to wait is refused (429 queue.full + Retry-After) when the
 *      queue already holds AI_MAX_QUEUED_RUNS runs, or AI_MAX_QUEUED_RUNS_PER_CALLER of this
 *      requester's, so one caller cannot fill the queue for everyone — also before any provider call
 *   6. the run is stored 'queued' and executed (inline up to ?wait=ms, else by the worker)
 * Every create, cancel and retry writes an audit row. Output is attributable to workflow + version
 * + template version + route version + provider/model + run id — never to a person.
 */
const { whileResting } = require('./resting-retry');
const { shadowWorkflowMatches } = require('./budget/shadow-lineage');
const { ids } = require('openvibe-contracts');
const { AiError, sha256, stableStringify, parseJson, iso } = require('./util');
const { parseCostUsd, retailChargeNano } = require('./credits');
const { withFreeModel, BALANCE_CANNOT_PAY } = require('./providers/free-chat');
const { CACHE_INPUT, CACHE_KEEP } = require('./workflows/hooks');
const viewerPlan = require('./workflows/viewer-plan-v3');
const { uncheckedHook } = require('./workflows/product-unknowns');
const { preferenceLines } = require('./user-modules');
const { preferredTarget } = require('./providers/task');
const latency = require('./latency');
const tier = require('./policy/tier');
const { capabilityOfRun } = require('./owner-config');
const schemas = require('./schemas');
const events = require('./events');
const usageRecord = require('./usage-record');
const usageSamples = require('./usage-samples');
const effortDefaults = require('./effort/defaults');
const { receiptEffort } = require('./effort/receipt');
const advisor = require('./advisor');
const { removeOrphanFrames } = require('./video-analysis/store');
const { namesVideo } = require('./video-analysis/source');
const { buildReceipt, refusalReceipt } = require('./exchange/receipts');
const privacy = require('./exchange/privacy');
const exchangeConstraints = require('./exchange/constraints');
const { DEFAULT_PRESET } = require('./exchange/presets');

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'cached']);
// What a cancel of a batch-class run says about its work: never sent, being sent, or already sent. A run cancelled
// after the provider took its item stays cancelled, and the provider's answer is still settled on it once
// (completeBatch), so the cancel never tells anyone that work the provider charges for was free.
const BATCH_UNSENT_DETAIL = 'Cancelled before it was sent to the provider. You were not charged.';
const BATCH_SENT_DETAIL = 'Cancelled, but it was already sent to the provider\'s batch: the provider still answers it, and that answer is charged.';
const BATCH_SENDING_DETAIL = 'Cancelled while it was being sent to the provider\'s batch: if the provider takes it, its answer is charged; if the send fails, you are not charged.';
const QUEUE_RETRY_AFTER_S = 5;
// A no-retention workflow keeps no input, so a failed or cancelled run recovers only when its owner supplies fresh
// input. Bound the retry lineage so a broken caller cannot loop recovery forever.
const MAX_FRESH_INPUT_RETRIES = 3;
const newRunId = () => `run_${ids.ulid()}`;
// The runs whose price the API route computes and the run holds on the tier budgets: a deep dive and a video analysis.
const PRICED_RUNS = new Set(['design.deep_dive', 'research.deep_dive', 'video.analyze']);

/**
 * BA3: how long a batch-class run may wait for a provider's own batch API, in hours (1 to 72). The
 * caller names it in options.deadline_hours; the default is the batcher's own 24 hours.
 */
function batchDeadlineHours(value) {
    if (value == null || value === '') return 24;
    const n = Number(value);
    if (!Number.isFinite(n)) throw new AiError(422, 'input.invalid', 'deadline_hours must be a number of hours');
    if (n < 1 || n > 72) throw new AiError(422, 'input.invalid', 'deadline_hours is between 1 and 72');
    return Math.trunc(n);
}

function entityKey(ref) { return ref ? `${ref.service}:${ref.type}:${ref.id}` : null; }
function subjectKey(ref) { return ref ? `${ref.type}:${ref.id}` : null; }

// The verified Media viewer of a transcribe or video-analysis run is deliberately separate from on_behalf_of, which stays the run's
// billing attribution. Media access is checked/asked as this person throughout processing, replay and polling.
const MEDIA_VIEWER_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// The workflows that read a Media object as a person: each binds the verified viewer at create and reads only as it.
const MEDIA_VIEWER_WORKFLOWS = new Set(['live.media.transcribe', 'video.analyze']);
const bindsMediaViewer = (key) => MEDIA_VIEWER_WORKFLOWS.has(key);
function normaliseMediaViewer(value) {
    if (value == null) return null;
    const v = String(value);
    if (!MEDIA_VIEWER_RE.test(v)) throw new AiError(422, 'input.invalid', 'media viewer must be a user subject');
    return v;
}
function verifiedMediaViewer(principal) {
    if (!principal) return null;
    if (principal.kind === 'user' && principal.subject && principal.subject.type === 'user' && MEDIA_VIEWER_RE.test(String(principal.subject.id || ''))) return String(principal.subject.id);
    if (typeof principal.onBehalfOf === 'string' && MEDIA_VIEWER_RE.test(principal.onBehalfOf)) return principal.onBehalfOf;
    return null;
}
function rowMediaViewer(row) {
    if (!row) return null;
    const opts = parseJson(row.options, {});
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'media_viewer')) {
        return typeof opts.media_viewer === 'string' && MEDIA_VIEWER_RE.test(opts.media_viewer) ? opts.media_viewer : null;
    }
    // Runs created before the separate viewer binding stored the person in on_behalf_of. A video analysis made before
    // it took on_behalf_of from the body unchecked, so only its own signed-in requester is trusted as the viewer.
    const o = row.workflow_key === 'video.analyze' ? null : parseJson(row.on_behalf_of, null);
    if (o && o.type === 'user' && MEDIA_VIEWER_RE.test(String(o.id || ''))) return String(o.id);
    if (row.requester_type === 'user' && MEDIA_VIEWER_RE.test(String(row.requester_id || ''))) return String(row.requester_id);
    return null;
}

/**
 * A workflow whose metadata says retain_input: false keeps no input on its run and no raw prompt or answer in its
 * request log, even with AI_DEBUG_RAW_LOG and options.debug both on (AI#974: the debug opt-in is for passthrough
 * prompts, never for a workflow that promised not to keep its input).
 */
function keepsNoInput(wf) {
    return Boolean(wf && wf.metadata && wf.metadata.retain_input === false);
}

/** Integer nano-USD as an exact decimal string (parseCostUsd reads it back to the same value). */
function usdOfNano(nano) {
    const n = BigInt(nano);
    return `${n / 1000000000n}.${String(n % 1000000000n).padStart(9, '0')}`;
}

/**
 * What a run record keeps of its input. Inline images are replaced by their hash and size (they
 * would bloat every row and are not needed after the call). A passthrough workflow's input IS the
 * caller's raw prompt, so it is not kept at all unless raw debug logging is on and the caller
 * opted in — only its hash (the run still has input_hash). A workflow that says retain_input: false
 * keeps nothing whatever the debug settings (keepsNoInput). Such runs retry only with fresh input.
 */
function retainedInput(input, wf, debugRaw) {
    const passthrough = wf.metadata && (wf.metadata.passthrough || wf.metadata.retain_input === false);
    if (passthrough && (!debugRaw || keepsNoInput(wf))) return { value: { not_retained: 'passthrough prompt; see input_hash' }, full: false };
    let redacted = false;
    const walk = (v) => {
        if (Array.isArray(v)) return v.map(walk);
        if (v && typeof v === 'object') {
            const out = {};
            for (const [k, x] of Object.entries(v)) {
                if (k === 'data_url' && typeof x === 'string' && x.length > 256) {
                    redacted = true;
                    out.data_url_sha256 = sha256(x);
                    out.data_url_bytes = x.length;
                } else out[k] = walk(x);
            }
            return out;
        }
        return v;
    };
    const value = walk(input);
    return { value, full: !redacted };
}

// An app's own provider for ai.complete (POST /v1/chat/completions, x_openvibe.provider): an OpenAI-format API at an
// https base URL, its model, and the name of the project secret that holds its key (ADR-056 names).
const SECRET_NAME_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
function projectProviderOf(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new AiError(422, 'input.invalid', 'provider must be { base_url, model, secret }');
    let u;
    try { u = new URL(String(spec.base_url || '')); } catch { throw new AiError(422, 'input.invalid', 'provider.base_url must be a URL'); }
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) throw new AiError(422, 'input.invalid', 'provider.base_url must be https, without credentials, query or fragment');
    if (!MODEL_RE.test(String(spec.model || ''))) throw new AiError(422, 'input.invalid', 'provider.model must name the model (letters, digits and . _ : / @ + -, at most 200)');
    if (!SECRET_NAME_RE.test(String(spec.secret || ''))) throw new AiError(422, 'input.invalid', 'provider.secret must be the name of a project secret (lower case, at most 64)');
    return { base_url: `${u.origin}${u.pathname.replace(/\/+$/, '')}`, model: String(spec.model), secret: String(spec.secret) };
}

/**
 * A generate run's `route: { provider, model }`: one offer from GET /api/v1/routes. Only a first-party
 * service may ask for one, on the generate operation and on the chat passthrough the advisor's own call
 * uses; the offer itself is checked against the routing's own list later, once the run's route is resolved.
 */
const ROUTE_PIN_KEYS = new Set(['provider', 'model']);
function routePinRequest(value, principal, wf, internal = false) {
    if (value == null) return null;
    // A first-party service pins a route on the generate operation. The advisor's own ai.chat child run is
    // created with the app's (or service's) principal and passes `internal`; no caller's request reaches the
    // chat pin, so a caller still cannot pin anything but generate.
    if (principal.kind === 'app' && !(internal && wf && wf.key === 'ai.chat')) throw new AiError(403, 'capability.denied', 'a developer app may not pin a route; use the routing pool');
    if (principal.kind !== 'app' && (!principal.subject || principal.subject.type !== 'service')) throw new AiError(403, 'capability.denied', 'only a first-party service may pin a route');
    if (!wf || !(wf.key === 'ai.generate' || (internal && wf.key === 'ai.chat'))) throw new AiError(422, 'input.invalid', 'route pinning is available on the generate operation (ai.generate) only');
    if (typeof value !== 'object' || Array.isArray(value)) throw new AiError(422, 'input.invalid', 'route must be { provider, model }');
    for (const k of Object.keys(value)) if (!ROUTE_PIN_KEYS.has(k)) throw new AiError(422, 'input.invalid', `route has no field ${k}; send { provider, model }`);
    const provider = typeof value.provider === 'string' ? value.provider.trim() : '';
    if (!provider || provider.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(provider)) {
        throw new AiError(422, 'input.invalid', 'route.provider must name a provider from GET /api/v1/routes');
    }
    let model = null;
    if (value.model != null) {
        if (typeof value.model !== 'string') throw new AiError(422, 'input.invalid', 'route.model must be a model name or null');
        model = value.model.trim();
        if (!model || model.length > 200) throw new AiError(422, 'input.invalid', 'route.model must be a model name or null');
    }
    return { provider, model };
}

function createRuns({ choices = null, spendConsents = null, db, registry, engine, cache, quotas, config, clock = { now: () => Date.now() }, log = console, userModules = null, credentials = null, preferences: personPreferences = null, tiers = null, projectSecrets = null, pool = null, runBudgets = null, credits = null, community = null, presets = null, receipts = null, abuse = null, webhooks = null, batchWaiting = null, batch = null, ownerConfig = null, caps = null, shadowLineage = null, onInterrupted = null, onQueuedCancelled = null }) {
    // The owner's economy switches (server/owner-config.js). An unconfigured kind keeps its old
    // behaviour (ECONOMY_DEFAULTS), so this only ever turns a way of paying less off.
    const economyConfig = ownerConfig || (() => { try { return require('./owner-config').createOwnerConfig({ db, registry, clock }); } catch { return null; } })();
    // Free speech (12-28): a line read for a person without a key is held by the speech caps before each provider call.
    const freeSpeech = require('./speech-free').createFreeSpeech({ db, config, clock });
    const inflight = new Map();     // run id -> { controller, promise, release, caller }
    // BA2: the runs that wait for a provider's own batch API: they are created at once and finish later.
    const deferred = new Map();     // run id -> { controller, scope, ctx, input, hold, resolveDone }
    const queue = [];               // run ids waiting for the worker
    let active = 0;
    let shuttingDown = false;

    const agentDefaults = effortDefaults.createDefaults({ db, registry, clock });
    /**
     * What a free run counts on the person's daily allowance (12-09, Codex's walk: a three-word task through Actor counted
     * 24k tokens, Actor's own instructions and tool list, and spent the whole 20k day): what the person said (the user
     * messages, never more than the run's input) and what came back. A calling service's system prompt, tools and
     * earlier context are its own overhead, never the person's. An input without messages counts as before.
     */
    function personTokens(input, usage = {}) {
        const inTok = Number(usage.input) || 0;
        const outTok = Number(usage.output) || 0;
        const msgs = input && Array.isArray(input.messages) ? input.messages : null;
        if (!msgs || !msgs.length) return inTok + outTok;
        const last = [...msgs].reverse().find((m) => m && m.role === 'user');
        if (!last) return inTok + outTok;
        const text = typeof last.content === 'string' ? last.content
            : Array.isArray(last.content) ? last.content.map((part) => (part && typeof part.text === 'string' ? part.text : '')).join(' ') : '';
        return Math.min(inTok, require('./providers/task').tokensOf(text)) + outTok;
    }

    function decode(r) {
        if (!r) return null;
        const run = decodeRow(r);
        // A blank label would make Bench fall back to the requested name.
        if (run.source_service === 'bench' && run.explain?.unconfirmed_model === true) run.provenance.model = 'unknown';
        // Auto's receipt (plan §V.1 routing item 4): what answered and why, in one sentence (receipt-why.js).
        run.receipt = run.status === 'succeeded' ? require('./receipt-why').receiptOf(run) : null;
        return run;
    }
    /**
     * A person's receipt projection never carries a protected transcript or video analysis output: the analysis is
     * read through /api/v1/video-analyses, which asks Media first.
     */
    function stripProtectedOutput(run) {
        if (!run || !MEDIA_VIEWER_WORKFLOWS.has(run.workflow?.key)) return run;
        return { ...run, output: null };
    }
    /**
     * Does Media still let this verified viewer read the object the run's input names? True when the input names
     * none; false only when Media says the viewer may not read it. A Media or authority failure stays an error, so it
     * is never mistaken for an allowed read.
     */
    async function mediaReadable(workflowKey, input, viewer) {
        if (!MEDIA_VIEWER_WORKFLOWS.has(workflowKey) || !input || (input.media_id == null && !(workflowKey === 'video.analyze' && namesVideo(input)))) return true;
        if (typeof engine.authorizeCachedInput !== 'function') throw new AiError(503, 'media.unavailable', 'Media access cannot be checked on this service');
        try {
            await engine.authorizeCachedInput({ key: workflowKey }, input, { mediaViewer: viewer });
            return true;
        } catch (err) {
            if (err && err.code === 'media.not_readable') return false;
            throw err;
        }
    }
    /**
     * Recheck current Media access before a stored transcript or video analysis output is read back (poll/history). A
     * denied object omits the stored output (output: null); an authority/Media-availability failure stays an error.
     */
    async function gateRun(run, viewer, row = null) {
        if (!run) return null;
        const input = row && MEDIA_VIEWER_WORKFLOWS.has(row.workflow_key) ? (await storedMediaInput(row)).input : run.input;
        return await mediaReadable(run.workflow?.key, input, viewer) ? run : { ...run, output: null };
    }
    /**
     * What a stored Media run read, for the recheck: { input, known }. A person's history: false clears the run's input
     * when it runs (execute), so the input alone no longer names the object: the run keeps it in options.media_id (null
     * when it named none), and a video analysis cleared before that still has it on its analysis row. known is false
     * only for a Media run whose input is gone with nothing left that names its object.
     */
    async function storedMediaInput(row) {
        if (!row || !MEDIA_VIEWER_WORKFLOWS.has(row.workflow_key)) return { input: row ? parseJson(row.input, null) : null, known: true };
        const input = parseJson(row.input, null);
        const kept = Boolean(input && typeof input === 'object' && !Array.isArray(input));
        if (kept && input.media_id != null) return { input, known: true };
        const opts = parseJson(row.options, {}) || {};
        if (opts.media_id != null) return { input: { media_id: String(opts.media_id) }, known: true };
        if (!kept && row.workflow_key === 'video.analyze') {
            const va = await db.prepare('SELECT media_id, input FROM video_analyses WHERE id = ?').get(row.id);
            const vaInput = va ? parseJson(va.input, null) : null;
            const mediaId = vaInput && typeof vaInput === 'object' && vaInput.media_id != null ? vaInput.media_id : (va ? va.media_id : null);
            if (mediaId != null) return { input: { media_id: String(mediaId) }, known: true };
            // A video named by attachment or Media URL: the analysis row still names it, so Media can be asked.
            if (vaInput && typeof vaInput === 'object' && namesVideo(vaInput)) return { input: vaInput.attachment_id ? { attachment_id: String(vaInput.attachment_id) } : { url: String(vaInput.url) }, known: true };
        }
        return { input: kept ? input : null, known: kept || Object.prototype.hasOwnProperty.call(opts, 'media_id') };
    }
    /**
     * May the stored video analysis `id` still be read? Asked as the run's verified viewer; a run row that is gone
     * leaves nobody as the viewer, so only an object anyone may read stays readable. The run names the video; when its
     * input was cleared (history: false), the analysis's own input does.
     */
    async function videoAnalysisReadable(id, input) {
        const row = await getRow(id);
        const stored = row ? (await storedMediaInput(row)).input : null;
        return await mediaReadable('video.analyze', stored && stored.media_id != null ? stored : (input || stored || {}), rowMediaViewer(row));
    }
    /**
     * May the stored output of run `id` still be written out (the account export)? Read again now, as the run's
     * verified viewer, like gateRun. True for a run that names no Media object; false when Media says no, the run is
     * gone, or its input was cleared with nothing left to ask Media about; a Media failure throws.
     */
    async function outputReadable(id) {
        const row = await getRow(id);
        if (!row) return false;
        const { input, known } = await storedMediaInput(row);
        if (!known) return false;
        return await mediaReadable(row.workflow_key, input || {}, rowMediaViewer(row));
    }
    /** Recheck the stored run's verified Media viewer; throws the access/unavailable outcome for a withheld output. */
    async function assertTranscriptOutput(runId) {
        const row = await getRow(runId);
        if (!row || row.workflow_key !== 'live.media.transcribe') return true;
        const input = parseJson(row.input, {});
        if (!input || input.media_id == null || typeof engine.authorizeCachedInput !== 'function') return true;
        await engine.authorizeCachedInput({ key: row.workflow_key }, input, { mediaViewer: rowMediaViewer(row) });
        return true;
    }
    function decodeRow(r) {
        return {
            id: r.id, status: r.status,
            ...receiptEffort(r, parseJson(r.explain, null)),
            workflow: { key: r.workflow_key, version: r.workflow_version },
            template: r.template_key ? { key: r.template_key, version: r.template_version } : null,
            route: r.route_key ? { key: r.route_key, version: r.route_version } : null,
            requester: { type: r.requester_type, id: r.requester_id },
            on_behalf_of: parseJson(r.on_behalf_of, null),
            attribution: parseJson(r.attribution, null),
            source_service: r.source_service,
            target: parseJson(r.target, null),
            input: parseJson(r.input, null),
            output: parseJson(r.output, null),
            error: r.error_code ? { code: r.error_code, detail: r.error_detail } : null,
            synthetic: Boolean(r.synthetic),
            provenance: {
                origin: 'ai', workflow: r.workflow_key, workflow_version: r.workflow_version, template_version: r.template_version, route: r.route_key, route_version: r.route_version,
                provider: r.provider_key, model: r.model_key, fallback_used: Boolean(r.fallback_used), run_id: r.id, cached_from: r.cached_from, synthetic: Boolean(r.synthetic),
            },
            // BA1: how long the caller may wait, and the tier the run really ran on.
            latency_class: r.latency_class || latency.DEFAULT,
            service_tier: r.service_tier || null,
            // BA3: a caller that asked for a faster class than the workflow allows is told so (the class asked
            // for and the class the run really ran in); nothing else about the run changes.
            latency_clamped: (parseJson(r.options, {}) || {}).latency_clamped || null,
            usage: { tokens_in: r.tokens_in, tokens_out: r.tokens_out, cost_usd: r.cost_usd, attempts: r.attempts, usage_sample_ids: r.usage_sample_ids || (r.usage_sample_id ? [r.usage_sample_id] : null) },
            choice: (parseJson(r.options, {}) || {}).task_choice?.choice || null,
            answered: parseJson(r.explain, null)?.task_choice?.answered || null,
            explain: parseJson(r.explain, null),
            citations_count: r.citations_count,
            grounding: parseJson(r.grounding, null),
            retry_of: r.retry_of,
            idempotency_key: r.idempotency_key,
            trace_id: r.trace_id,
            created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at,
        };
    }
    const getRow = async (id) => await db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    /** The verified Media viewer a run was bound to (never its on_behalf_of), or null for nobody. */
    const mediaViewerOf = async (id) => rowMediaViewer(await getRow(id));
    // gate: false is for a caller that does its own Media check and never returns the output (video-analyses.js).
    const get = async (id, { viewer = undefined, gate = true } = {}) => {
        const row = await getRow(id);
        if (!gate) return decode(row);
        return await gateRun(decode(row), viewer !== undefined ? viewer : rowMediaViewer(row), row);
    };

    // The advice runs a call stopped waiting for (advise): each records its use, or gives it back, when it ends.
    const lateAdvice = new Set();
    /** Every advisor use on a run, oldest first, in ai.advice@1 shape (the receipt and explain carry them). */
    async function advisorUsesOf(runId) {
        // A use still being answered (words NULL, server/runs.js advise) is not on the receipt until its advice is back;
        // the use number counts the answered ones, so a reservation that was given back leaves no gap.
        const rows = await db.prepare(`SELECT run_id, seq, advice_run_id, model, effort, tokens_in, tokens_out, cost_usd, words, created_at
            FROM run_advisor_uses WHERE run_id = ? AND words IS NOT NULL ORDER BY seq`).all(String(runId || ''));
        return rows.map(({ seq, ...r }, i) => ({ ...r, tokens_in: Number(r.tokens_in) || 0, tokens_out: Number(r.tokens_out) || 0, cost_usd: Number(r.cost_usd) || 0, use: i + 1, words: Number(r.words) }));
    }
    const advisorPolicyOf = (options) => parseJson(options, {}).advisor_policy || { max_uses: 3, max_words: 100 };
    const advisorSummaryOf = async (row) => {
        const uses = await advisorUsesOf(row.id);
        return uses.length ? advisor.summary(uses, advisorPolicyOf(row.options)) : null;
    };

    async function citations(runId) {
        return (await db.prepare('SELECT * FROM citations WHERE run_id = ? ORDER BY ordinal, id').all(runId))
            .map(c => ({ ...c, trust: parseJson(c.trust, {}), provenance: parseJson(c.provenance, {}) }));
    }
    async function addCitations(runId, list, attachedBy) {
        const ins = db.prepare(`INSERT INTO citations (run_id, ordinal, source_type, source_id, url, title, author, published_at, retrieved_at, snippet, content_hash, trust, provenance, attached_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const base = (await db.prepare('SELECT COUNT(*) AS n FROM citations WHERE run_id = ?').get(runId)).n;
        await db.tx(async () => {
            for (const [i, c] of list.entries()) await ins.run(runId, c.ordinal != null ? c.ordinal : base + i, c.source_type, c.source_id || null, c.url || null, c.title || null, c.author || null,
                c.published_at || null, c.retrieved_at || null, c.snippet || null, c.content_hash || null, JSON.stringify(c.trust || {}), JSON.stringify(c.provenance || {}), attachedBy, iso(clock.now()));
            await db.prepare('UPDATE runs SET citations_count = (SELECT COUNT(*) FROM citations WHERE run_id = ?) WHERE id = ?').run(runId, runId);
        });
    }

    const insReq = db.prepare(`INSERT INTO requests (run_id, seq, operation, provider_key, model_key, route_key, route_version, status, skip_reason, fallback, prompt_hash, input_hash, output_hash,
        tokens_in, tokens_out, tokens_cached, tokens_cache_write, tokens_estimated, cost_usd, cost_reported, latency_ms, error, error_class, debug_prompt, debug_response, created_at)
        VALUES (@run_id, @seq, @operation, @provider_key, @model_key, @route_key, @route_version, @status, @skip_reason, @fallback, @prompt_hash, @input_hash, @output_hash,
        @tokens_in, @tokens_out, @tokens_cached, @tokens_cache_write, @tokens_estimated, @cost_usd, @cost_reported, @latency_ms, @error, @error_class, @debug_prompt, @debug_response, @created_at)`);

    // ── Create ─────────────────────────────────────────────
    function validateRefs(body) {
        const { validate } = require('openvibe-contracts');
        if (body.target != null) {
            const v = validate('common.entity-ref@1', body.target);
            if (!v.valid) throw new AiError(422, 'input.invalid', `target is not an EntityRef: ${v.errors.map(e => `${e.path} ${e.message}`).join('; ')}`);
        }
        if (body.attribution != null) {
            const v = validate('common.entity-ref@1', body.attribution);
            if (!v.valid) throw new AiError(422, 'input.invalid', `attribution is not an EntityRef: ${v.errors.map(e => `${e.path} ${e.message}`).join('; ')}`);
        }
        if (body.on_behalf_of != null) {
            const v = validate('identity.subject-ref@1', body.on_behalf_of);
            if (!v.valid) throw new AiError(422, 'input.invalid', 'on_behalf_of is not a SubjectRef');
        }
    }

    /**
     * body: { workflow, version?, input, target?, attribution?, on_behalf_of?, idempotency_key?, options?: { cache, debug } }
     * principal: { sub, subject: {type, id} }
     * Returns { run, created, promise? }.
     */
    /**
     * The model that embeds here when it can: OpenVibe's own, or null without one. Vectors of two models cannot be compared, so what a
     * stand-in made while it was away is not handed out again once it is back. On 2026-12-05 Search's next 32 pages were kept for a week in
     * the stand-in's 1,536 numbers, and every retry got those again.
     */
    async function embeddingHome() {
        const key = config.localLlm && config.localLlm.url && config.localLlm.embedModel;
        if (!key) return null;
        const provider = await registry.getProvider('local');
        const model = provider && provider.status === 'active' ? await registry.getModel('local', key) : null;
        return model && model.status === 'active' ? key : null;
    }

    async function create(body, principal, opts = {}) {
        // A recovery create (pending) runs inside its caller's transaction (retry()): a receipt written there would roll
        // back with it, and the refusal would name a receipt that does not exist. Its refusal stays a plain one.
        if (opts && opts.pending) return await createRun(body, principal, opts);
        const seen = {};
        try { return await createRun(body, principal, opts, seen); } catch (err) { throw await withRefusalReceipt(err, seen, principal); }
    }

    /**
     * 12-09: Vibe's Compare sent ai.complete the temperature "1" (Chat's numeric column, read back as text). AI refused it
     * with 422 before any run existed, so there was no receipt, and Chat could only say "AI answered 422". A request
     * refused with 422 once its workflow is known now leaves a refusal receipt: no run, no provider call, nothing charged,
     * never the input. The problem names it (receipt_id). The same refused request with the same idempotency key keeps the
     * same receipt. A receipt that could not be written leaves the refusal exactly as it was.
     */
    async function withRefusalReceipt(err, seen, principal) {
        if (!receipts || !(err instanceof AiError) || err.status !== 422 || !seen.wf || (err.extra && err.extra.receipt_id)) return err;
        try {
            const requester = principal.subject;
            const asked = seen.body;
            // Whose refusal it is, by the run's own rule: a person's own token is theirs; a service names a person only
            // with a valid on_behalf_of (seen.body is set once the refs are checked); an app's run is its project's.
            const person = !asked || principal.kind === 'app' ? null
                : principal.kind === 'user' && requester.type === 'user' ? requester.id
                    : asked.on_behalf_of && asked.on_behalf_of.type === 'user' && typeof asked.on_behalf_of.id === 'string' ? asked.on_behalf_of.id : null;
            const idem = asked && asked.idempotency_key != null ? String(asked.idempotency_key) : null;
            const owner = person ? { type: 'user', id: String(person) } : null;
            // The owner is part of the key: one service refused with one key for two people leaves two receipts, each
            // its own person's, never one shared (and attributed to whoever was refused first).
            const receipt = refusalReceipt({
                workflow: seen.wf.key, version: seen.wf.version, code: err.code, detail: err.detail,
                key: idem ? stableStringify([requester.type, requester.id, owner ? owner.type : null, owner ? owner.id : null, idem, seen.wf.key, err.code, err.detail, asked.input === undefined ? null : sha256(asked.input)]) : null,
                createdAt: iso(clock.now()),
            });
            // Written once, and named only when the stored receipt is this requester's and this owner's.
            if (await receipts.recordRefusal(receipt, { requester: { type: requester.type, id: requester.id }, owner })) {
                err.extra = { ...(err.extra || {}), receipt_id: receipt.id };
            } else {
                log.warn(`[runs] ${seen.wf.key}: the refusal's receipt id is held by another requester or owner; not named`);
            }
        } catch (writeErr) {
            log.warn(`[runs] ${seen.wf.key}: the refusal's receipt was not written: ${writeErr && writeErr.message}`);
        }
        return err;
    }

    async function createRun(body, principal, { trace = null, requestId = null, retryOf = null, onDelta = null, onRoute = null, abuse: requestAbuse = null, discount = null, exact = null, costCheck = null, communityOfferId = null, deferTarget = null, callerWaitMs = 0, advisorInternal = false, taskParent = null, mediaViewer = undefined, shadowIngress = false, strictCost = false, forceNoRetention = false, pending = null } = {}, seen = {}) {
        if (!body || typeof body !== 'object') throw new AiError(400, 'input.invalid', 'JSON body required');
        if (strictCost && !config.physicalAttemptCap?.enabled) throw new AiError(503, 'billing.physical_disabled', 'capped physical attempts are not enabled');
        const requester = principal.subject;
        const idem = body.idempotency_key != null ? String(body.idempotency_key) : null;
        if (idem !== null && !/^[A-Za-z0-9._:-]{8,128}$/.test(idem)) throw new AiError(422, 'input.invalid', 'idempotency_key must be 8-128 of [A-Za-z0-9._:-]');
        const prev = idem ? await db.prepare('SELECT * FROM runs WHERE requester_type = ? AND requester_id = ? AND idempotency_key = ?').get(requester.type, requester.id, idem) : null;
        const conflict = () => { throw new AiError(409, 'idempotency.conflict', 'this idempotency_key was used with a different workflow, input or route'); };
        // An Exchange key's replay takes no hold (server/platform/router.js): it hands back the runs its first request made and
        // never makes one. 12-28: a moderation whose run 2 was refused made run 2 on the retry, paid and outside the key's cap.
        if (!prev && principal.replayOnly) throw new AiError(409, 'idempotency.incomplete', 'The request with this Idempotency-Key did not make this run (it is still running, or it stopped before it); send it again with a new Idempotency-Key');
        const namedTask = choices && body.task ? await choices.task(String(body.task)) : null;
        if (body.task && !namedTask) throw new AiError(404, 'task.not_found', 'unknown task');
        const wfKey = String(body.workflow || namedTask?.workflow || '');
        if (prev && (prev.workflow_key !== wfKey || (body.version && Number(body.version) !== Number(prev.workflow_version)))) conflict();
        const wf = prev ? await registry.getWorkflow(wfKey, Number(prev.workflow_version))
            : body.version ? await registry.getWorkflow(wfKey, Number(body.version)) : await registry.activeWorkflow(wfKey);
        if (!wf) throw new AiError(404, 'workflow.not_found', `no active workflow ${wfKey}${body.version ? ` v${body.version}` : ''}`);
        seen.wf = wf;
        if (!prev && body.version && !['active', 'deprecated'].includes(wf.status)) throw new AiError(409, 'workflow.inactive', `${wfKey} v${wf.version} is ${wf.status}`);
        const viewer = bindsMediaViewer(wf.key)
            ? (mediaViewer !== undefined ? normaliseMediaViewer(mediaViewer) : verifiedMediaViewer(principal))
            : null;
        const pinned = routePinRequest(body.route, principal, wf, advisorInternal);
        if (pinned && body.credential != null) throw new AiError(422, 'input.invalid', 'a pinned route cannot be combined with a person\'s credential; the pin is the provider');
        // A run token names the person it acts for (Codes C3, `on_behalf_of` in the claims). The run records that
        // person exactly as a body field would, so they pay, the run is theirs and caches never cross persons. The
        // body may repeat the claim but never change it; an app's run is its project's (server/api/runs.js appBody),
        // so the claim is left alone there.
        // An app's run is its project's on every route (the runs API's appBody, /v1/audio/speech, /v1/chat/completions,
        // /v1/messages): a person named in the body would put the run in their Action Center and their cache scope.
        if (principal.kind === 'app' && body.on_behalf_of != null) throw new AiError(403, 'capability.denied', 'an app run is attributed to its project, never to a person');
        if (principal.kind !== 'app' && principal.onBehalfOf != null) {
            const claimed = String(principal.onBehalfOf);
            const given = body.on_behalf_of && body.on_behalf_of.id != null ? String(body.on_behalf_of.id) : null;
            if (given != null && given !== claimed) throw new AiError(403, 'capability.denied', 'on_behalf_of does not match the token');
            if (body.on_behalf_of == null) body = { ...body, on_behalf_of: { type: 'user', id: claimed } };
        }
        validateRefs(body);
        seen.body = body;
        // The Exchange remake's content policy. It is a control field, never part of the workflow's input; the pool
        // enforces the 18+ gate and the offer filter (server/providers/index.js), and the answer carries the label.
        const askedPolicy = tier.parsePolicy(body.policy != null ? body.policy : body.options && body.options.policy);
        if (askedPolicy.error) throw new AiError(422, askedPolicy.error, askedPolicy.detail);
        const contentPolicy = askedPolicy.policy;
        const input = body.input === undefined ? {} : body.input;
        if (strictCost && (wf.key !== 'ai.complete' || input?.max_cost_usd == null || principal.deferBatch || body.community || body.credential || body.project_provider)) {
            throw new AiError(422, 'input.invalid', 'capped completions require max_cost_usd and bounded managed text without a credential, project provider, batch or community placement');
        }
        const prevOptions = prev ? parseJson(prev.options, {}) : null;
        // input_hash includes the resolved policy for cache/usage identity. For an idempotency
        // comparison reuse the stored resolution after checking only the caller's effort controls.
        const savedEffort = prevOptions?.effort_policy;
        let effortPolicy;
        let taskDefaults;
        if (savedEffort) {
            const asked = effortDefaults.requested(body);
            if (['effort_requested', 'agent_role', 'ladder_id', 'effort_rung', 'kind'].some(key => asked[key] !== savedEffort[key])) conflict();
            effortPolicy = savedEffort;
        } else {
            taskDefaults = choices ? (await choices.defaults())[body.task || wf.key] : null;
            const taskEffort = taskDefaults?.effort || await choices?.taskQuality(body.task || wf.key, namedTask, wf.key);
            effortPolicy = await effortDefaults.resolve(body, { ...wf, metadata: { ...wf.metadata, ...(taskEffort ? { effort: taskEffort } : {}) } }, agentDefaults);
        }
        // AL3: the advisor is off unless this run asked for it. Parsed before the input hash, so a different
        // advisor policy is a different run and never replays another policy's answer.
        const advisorPolicy = advisor.policy(body, wf);
        // A capped run spends only through its own physical-attempt budget; an advisor call would be a separate paid
        // ai.chat run outside max_cost_usd and outside the parent's physical_cost, so a capped run cannot ask for one.
        if (strictCost && advisorPolicy.enabled) throw new AiError(422, 'input.invalid', 'capped completions cannot use the advisor: its calls would be charged outside max_cost_usd');
        const inputJson = stableStringify(input);
        if (Buffer.byteLength(inputJson) > config.runs.maxInputBytes) throw new AiError(413, 'input.too_large', `input is larger than ${config.runs.maxInputBytes} bytes`);
        const v = schemas.validate(wf.input_schema, input);
        // Where it failed, in the message too (12-10: Claude Code showed only "input does not match ai.messages v5", and
        // nothing was logged): the first error's path and rule, never a value.
        if (!v.valid) {
            const first = (v.errors || [])[0];
            const where = first ? `: ${String(first.path || '/').slice(0, 120)} ${String(first.message || '').slice(0, 160)}` : '';
            throw new AiError(422, 'input.invalid', `input does not match ${wf.key} v${wf.version}${where}`, { errors: v.errors });
        }
        const inputHash = sha256({ input, effortPolicy, advisorPolicy, choice: body.choice || null, task: body.task || null, ...(strictCost ? { strictCost: true } : {}) });
        // A developer app (ADR-014): the requester IS its project, the run is metered with the project's
        // id on every Billing reading, and a sandbox run may use free/local capacity only (server/providers).
        const app = principal.kind === 'app' ? { projectId: principal.projectId, sandbox: principal.env === 'sandbox' } : null;
        if (prev) {
            const prevPin = prevOptions?.pinned_offer || null;
            if (prev.input_hash !== inputHash || stableStringify(prevPin) !== stableStringify(pinned)) conflict();
            if (bindsMediaViewer(prev.workflow_key) && rowMediaViewer(prev) !== viewer) {
                throw new AiError(409, 'idempotency.conflict', 'this idempotency_key was used by another Media viewer');
            }
            if (typeof engine.authorizeCachedInput === 'function') {
                const replayPerson = principal.kind === 'user' ? String(principal.subject && principal.subject.id || '')
                    : (body.on_behalf_of && body.on_behalf_of.type === 'user' && body.on_behalf_of.id ? String(body.on_behalf_of.id) : (principal.onBehalfOf || null));
                await engine.authorizeCachedInput(wf, input, { onBehalfOf: replayPerson || null, mediaViewer: viewer });
            }
            return { run: decode(prev), created: false, promise: inflight.get(prev.id) ? inflight.get(prev.id).promise : null };
        }

        // A local V3 result (or input insufficiency) needs no estimate, but still goes through
        // the same authorization, request quotas, queue, audit and run lifecycle below.
        const noInference = viewerPlan.noInference(wf, input);
        const llmStep = wf.steps.find(s => s.kind === 'llm');
        const tpl = llmStep ? await registry.activeTemplate(llmStep.template) : null;
        const routeKey = (wf.steps[0] && wf.steps[0].route) || (tpl && tpl.default_route) || wf.default_route || null;
        const route = routeKey && !String(routeKey).includes('{') ? await registry.resolveRoute(routeKey) : null;
        if (pinned) {
            if (!route || route.disabled) throw new AiError(503, 'route.unavailable', `route ${routeKey || '(none)'} is not available, so its offers cannot be listed`);
            if (!pool) throw new AiError(503, 'route.unavailable', 'routing is not available on this service');
            const step = wf.steps.find((x) => x.kind === 'llm') || wf.steps[0];
            const operation = (step && (step.operation || (step.kind === 'passthrough' ? 'chat' : step.kind === 'complete' ? 'complete' : step.kind === 'messages' ? 'messages' : null))) || 'generate';
            const offers = await pool.offers(route, operation, { requesterType: requester.type, requesterId: requester.id });
            const offered = offers.some((o) => o.provider === pinned.provider && (pinned.model == null || o.model === pinned.model));
            if (!offered) {
                const shown = pinned.model ? `${pinned.provider}/${pinned.model}` : pinned.provider;
                throw new AiError(422, 'input.invalid', `route ${shown} is not offered for ${operation} to this caller; GET /api/v1/routes?operation=${operation} lists the offers`);
            }
        }
        // The Setup page's monthly cap for this task kind: checked before any cache, quota or provider
        // call, so a cap refuses the run before it can spend. 0 is no cap.
        if (!noInference && caps && route && route.key) await caps.check({ db, routeKey: route.key, now: clock.now() });
        const options = body.options && typeof body.options === 'object' ? body.options : {};
        // BA1: the latency class of this run. The workflow's own class is the route it uses
        // (constraints.latency_class); a caller may ask for a SLOWER class with options.latency and never a
        // faster one: a background workflow stays in the background whatever the caller asks for.
        const workflowClass = latency.ofRoute(route);
        // The Exchange API's service tier (2026-11-10): flex asks for the slower, cheaper tier the router already
        // knows as the background class. Any other value is refused rather than ignored.
        const askedTier = body.service_tier == null ? null : String(body.service_tier).trim().toLowerCase();
        if (askedTier != null && !['auto', 'default', 'standard', 'flex', 'priority'].includes(askedTier)) {
            throw new AiError(422, 'input.invalid', 'service_tier must be auto, standard or flex');
        }
        if (askedTier === 'flex' && options.latency == null) options.latency = 'background';
        const askedLatency = options.latency != null ? options.latency : null;
        const resolvedLatency = latency.resolve(workflowClass, askedLatency);
        if (resolvedLatency.error) throw new AiError(422, 'input.invalid', resolvedLatency.error, { latency_class: workflowClass });
        let latencyClass = resolvedLatency.class;         // BA3 may move a batch-class run to the background class
        // A faster class than the workflow allows was asked for: it runs in its own class, and the run's options say so.
        if (resolvedLatency.clamped) options.latency_clamped = resolvedLatency.clamped;
        // The owner's economy row for this run's kind (chat, uncensored, embed, image, transcribe or
        // batch). One read, used by the answer cache and by the batch decision below.
        const runCapability = capabilityOfRun(wf, { contentPolicy, latencyClass });
        const runEconomy = economyConfig ? await economyConfig.economyFor(runCapability).catch(() => null) : null;
        const answerCacheOn = runCapability !== 'uncensored' && (!runEconomy || runEconomy.answer_cache !== false);
        // The adult tier is never put on a provider batch in this release: its floor and 18+ answer
        // checks run on the live path, and a batch answer would bypass them.
        const batchesOn = runCapability !== 'uncensored' && (!runEconomy || runEconomy.batches !== false);
        // Community capacity is opt-in per request: a person's machine sees the prompt, so only a caller that says so
        // may be placed there. The OpenAI and Messages routes set body.community from x-openvibe-community.
        let communityOptIn = body.community === true || options.community === true;
        // A person's own key (WS-O task 2): only the service that stored it, within its daily budget; never cached.
        // A person's own key: the default one, or the provider the run names (Codes C3: one credential per provider).
        const credentialSubject = body.credential && typeof body.credential === 'object' ? String(body.credential.subject || '') : null;
        const credentialProvider = body.credential && typeof body.credential === 'object' && body.credential.provider != null ? String(body.credential.provider) : null;
        if (credentialSubject !== null) {
            if (!credentials) throw new AiError(503, 'credentials.unavailable', 'person credentials are not configured on this service');
            if (requester.type !== 'service') throw new AiError(403, 'capability.denied', 'only the service that stored a credential runs with it');
            await credentials.admit(requester.id, credentialSubject, credentialProvider);
        }
        // An app's own provider (ADR-056 project secret): only on ai.complete, only for an app; its key spends the
        // project's money at its provider, so no tier budget holds it (the app's quotas still count it).
        const projectProvider = body.project_provider == null ? null : projectProviderOf(body.project_provider);
        // L37: the soft preference (a provider, and a model if the caller wants one). It is a wish, not a pin.
        const prefer = preferredTarget(body.prefer);
        // The routing preset the request named (server/exchange/presets.js): its policy rides the run into the
        // router, which filters the offers with it and refuses a hard max_price no offer fits. The policy is
        // normalised here, so a caller cannot smuggle a rule the presets store would never have written. A preset
        // named without a policy is resolved by name (the built-in ones, or the caller's own), so the Exchange can
        // ask for "private" and get the one definition of it. It is named top-level (`preset`) or in the run's
        // options (`options.preset`, the shape the Exchange's chat sends).
        let preset = body.preset && typeof body.preset === 'object' && !Array.isArray(body.preset)
            ? body.preset
            : (body.options && body.options.preset && typeof body.options.preset === 'object' && !Array.isArray(body.options.preset) ? body.options.preset : null);
        // A developer key's saved "default" preset (the strict-privacy switch on a key) holds on every route an app may
        // run, not only the Exchange's: /api/v1/{chat,generate,…}, research, batches and the rest name none, so the run
        // takes the key's own here. It is read now, at create, so a switch turned on a moment ago counts; a store that
        // cannot be read fails the run, never runs it unguarded.
        if (!preset && principal.kind === 'app' && presets) {
            const saved = await presets.find({ principal, name: DEFAULT_PRESET });
            if (saved) preset = { name: saved.name, scope: saved.scope || 'owner', policy: saved.policy || {} };
        }
        let presetPolicy = null;
        let presetName = null;
        if (preset) {
            const name = String(preset.name || '').trim();
            if (!name) throw new AiError(422, 'input.invalid', 'a preset must name itself');
            presetName = name;
            const inline = preset.policy && typeof preset.policy === 'object' && Object.keys(preset.policy).length;
            if (inline) {
                presetPolicy = presets ? presets.normalizePolicy(preset.policy) : preset.policy;
            } else if (presets) {
                const resolved = await presets.resolve({ principal, name });
                presetPolicy = presets.normalizePolicy(resolved.policy);
            } else {
                presetPolicy = {};
            }
        }
        // The caller's own data policy (2026-11-10): private means a person's private data, so no offer that
        // trains on or retains a prompt may answer it; anonymized (or community) marks work that is not
        // sensitive. The same rule a preset carries, so a caller can be strict without a saved preset.
        const askedDataPolicy = body.data_policy != null ? body.data_policy
            : (options && options.data_policy != null ? options.data_policy : null);
        if (askedDataPolicy != null) {
            // A key's default preset is the floor its owner set: the request may ask for stricter, never for less.
            const keyDefault = principal.kind === 'app' && presetName === DEFAULT_PRESET;
            presetPolicy = require('./exchange/presets').withCallerDataPolicy(presetPolicy, askedDataPolicy, { keyDefault });
            presetName = presetName || `caller data policy: ${presetPolicy.data_policy}`;
        }
        // `options.private: true` is the same ask as data_policy 'private' (README, Privacy labels), the strictest one, so
        // no data_policy beside it loosens it. It was read nowhere on a native run before routing, and a retaining offer
        // answered it. Anything but a boolean is refused rather than read as "not private".
        if (options.private != null && typeof options.private !== 'boolean') throw new AiError(422, 'input.invalid', 'options.private must be true or false');
        if (options.private === true && !(presetPolicy && presetPolicy.data_policy === 'private')) {
            presetPolicy = require('./exchange/presets').withCallerDataPolicy(presetPolicy, 'private');
            presetName = presetName || 'caller data policy: private';
        }
        if (presetPolicy && typeof presetPolicy.community === 'boolean') communityOptIn = presetPolicy.community;
        if (projectProvider) {
            if (!app) throw new AiError(403, 'capability.denied', 'only a developer app names its project\'s own provider');
            if (wf.key !== 'ai.complete') throw new AiError(422, 'input.invalid', 'a project provider is used for ai.complete only');
            if (!projectSecrets || !projectSecrets.available()) throw new AiError(503, 'project_secret.unavailable', 'project secrets are not configured on this service');
        }
        // L36 Y1: a run on behalf of a person tries that person's OWN keys first (owner `self`). When they hold one,
        // the run is uncached and no network budget or tier holds it: their own key is free to them, and a $0 balance
        // must never block it. If it falls back to the network, the usage is still recorded after the fact.
        const personSubject = body.on_behalf_of && body.on_behalf_of.type === 'user' && typeof body.on_behalf_of.id === 'string' ? body.on_behalf_of.id : null;
        // A person running with their own token: the run is theirs. They may only name themselves, and their own
        // allowance or Balance pays. A service naming a person (body, x_openvibe, or a run token claim) draws only
        // that person's free allowance and cache scope, never their Balance, until the person authorises the charge:
        // since 12-11 their own yes for that service (server/spend-consents.js, "you start it, your Vibes pay").
        const personOwnToken = principal.kind === 'user' && requester.type === 'user';
        if (personOwnToken && personSubject && personSubject !== requester.id) {
            throw new AiError(403, 'capability.denied', 'a person runs for themselves, never for someone else');
        }
        const runPerson = personOwnToken ? requester.id : personSubject;
        // "You start it, your Vibes pay" (12-11): a service the person said yes to may have them pay, never while Credits is
        // off for them (AI_CREDITS, or the owner's testers). It pays when the service asks for a paid run (pay: 'person',
        // e.g. a review on a paid model), or below, once their free allowance is spent; at most their cap a run.
        let spendConsent = null;
        if (!personOwnToken && runPerson && requester.type === 'service' && spendConsents && credits
            && (credits.enabled || (typeof credits.enabledFor === 'function' && credits.enabledFor(runPerson)))) {
            spendConsent = await spendConsents.get(runPerson, String(requester.id || '')).catch(() => null);
        }
        const askedPaid = body.pay === 'person' || (options && options.pay === 'person');
        // The cap is per task, what the yes has paid on it so far counted (12-11): every attempt of the task when its
        // budget names the task (12-12, task_ref), else this run token (one per Codes attempt). What runs still in flight
        // hold counts too (12-24); a run the yes pays is admitted again, under a lock, where it is stored (below).
        let spendLeft = null;
        if (spendConsent) {
            const taskSpent = principal.jti ? await spendConsents.taskSpent(principal.jti, runPerson).catch(() => strictCost ? spendConsent.task_cap_nano : 0n) : 0n;
            spendLeft = spendConsent.task_cap_nano - taskSpent;
            // 12-13: and at most the yes's daily cap, every task of today counted.
            if (spendLeft > 0n && spendConsent.day_cap_nano != null && typeof spendConsents.daySpent === 'function') {
                const dayLeft = spendConsent.day_cap_nano - await spendConsents.daySpent(runPerson, String(requester.id || '')).catch(() => spendConsent.day_cap_nano);
                if (dayLeft <= 0n) {
                    if (askedPaid) throw spendConsents.dayCapError(spendConsent);
                    spendLeft = 0n;
                } else if (dayLeft < spendLeft) spendLeft = dayLeft;
            }
            if (spendLeft <= 0n) {
                if (askedPaid) throw spendConsents.taskCapError(spendConsent);
                spendConsent = null;   // nothing left to pay with: the free path, as before
            }
        }
        let personPays = Boolean(runPerson) && (personOwnToken || Boolean(spendConsent && askedPaid));
        if (body.choice && !choices) throw new AiError(503, 'choice.unavailable', 'task choices are unavailable');
        if (body.choice && (pinned || body.credential || projectProvider)) throw new AiError(422, 'choice.invalid', 'choice cannot be combined with another routing control');
        const registeredTask = namedTask || await choices?.task(wf.key);
        if (pinned && runPerson && (await personPreferences?.get(runPerson))?.only_my_keys) {
            throw new AiError(422, 'ai.needs_key', 'only_my_keys is on; a pinned route uses OpenVibe supply');
        }
        const taskChoice = choices && !pinned && (registeredTask || body.choice)
            ? await choices.resolve(registeredTask?.name || wf.key, { subject: runPerson, choice: body.choice, workflow: wf.key }) : null;
        if (taskChoice && app && taskChoice.choice.source !== 'openvibe') throw new AiError(403, 'capability.denied', 'app runs use OpenVibe supply');

        // The calling service's own budget (a run token's registered budget): with it, a run for a named person may
        // use paid capacity, counted against that budget; without it, only free capacity serves the run.
        const tokenBudget = runBudgets && principal.jti ? await runBudgets.spent(principal.jti) : null;
        // BA2: a batch of the network's own is paid by the network: the batcher says so on the principal.
        const serviceBudgeted = Boolean(principal && principal.servicePaid) || Boolean(tokenBudget && (tokenBudget.budget_usd != null || tokenBudget.budget_tokens != null));
        // Spend safety (server/free-tier.js, server/providers/index.js): a run nobody pays for — the free
        // allowance (a service naming a person, without their own token) or the Exchange's anonymous Try it (its
        // service token, no person and no run-token budget, on ai.complete) — may use only offers from
        // AI_FREE_PROVIDERS and under the free-use output price ceiling. A person's own token (their Balance), a
        // project's run, a service's own run-token budget and a person's own key are paid by someone else, so
        // neither rule applies to them.
        const anonymousTryIt = principal.kind !== 'app' && requester.type === 'service' && requester.id === 'exchange';
        let freeUse = !personPays && !serviceBudgeted && !app && credentialSubject === null && !projectProvider
            && (Boolean(runPerson) || (anonymousTryIt && wf.key === 'ai.complete'));
        // The injected run record names the person a user runs for, so preferences and cache scope follow them.
        if (runPerson && !personSubject) body = { ...body, on_behalf_of: { type: 'user', id: runPerson } };
        // A service naming the person may use only the keys the person allowed that service (L55 C3); their own token, all.
        // A capped run uses managed supply only, so it never takes an own-key route or its exemption.
        const keyService = requester.type === 'user' && requester.id === runPerson ? null : String(requester.id || '') || 'unknown';
        const keyRoute = Boolean(!strictCost && (!taskChoice || taskChoice.choice.source !== 'openvibe') && credentials && runPerson && credentialSubject === null && !projectProvider && !pinned);
        const selfKeys = !strictCost && (taskChoice?.choice.source === 'machines' || Boolean(keyRoute && await credentials.hasSelf(runPerson, { service: keyService })));
        // Keys the person holds but did not allow this service: not used, and the run is not exempt as an own-key run,
        // yet their own preferences still bind it (only_my_keys: no network answer instead).
        const keysNotAllowed = !selfKeys && keyService !== null && keyRoute && await credentials.hasSelf(runPerson);
        // The budget a Codes run token carries (Codes C3): a run that is over its budget is refused before
        // any provider call. The budget lives here, not in the token, so the holder of the token cannot raise it.
        if (runBudgets && principal.jti) {
            const refusal = await runBudgets.refuse(principal.jti);
            if (refusal) throw refusal;
        }
        // AI Exchange F: the caller's optional liability cap on a Balance hold (`max_cost_usd`). It is a request
        // field on the OpenAI and Messages routes and an input/option field on the direct ones; parsed as an exact
        // decimal into integer nano-USD, never through a float (0.000000001 is one nano, 0.0000000011 rounds up).
        const rawMaxCost = body.max_cost_usd != null ? body.max_cost_usd : options.max_cost_usd != null ? options.max_cost_usd : input.max_cost_usd;
        // The ordinary compatibility option rounds finer decimals up. A hard ceiling must not.
        if (strictCost && !/^\d+(?:\.\d{1,9}0*)?$/.test(String(rawMaxCost ?? '').trim())) {
            throw new AiError(422, 'input.invalid', 'max_cost_usd for a capped request must be exact to the nano-USD');
        }
        let maxCostNano = rawMaxCost == null ? null : parseCostUsd(rawMaxCost);
        // The caller's own ceiling is kept on the run (options.max_cost_usd), so a retry or a fresh-input recovery
        // is bound by it again instead of silently running without it (AI#974). Task and consent caps are re-read.
        const askedMaxCostNano = maxCostNano;
        const taskCostCap = taskChoice?.max_cost_usd ?? (pinned ? taskDefaults?.max_cost_usd : null);
        if (taskCostCap != null) {
            const cap = parseCostUsd(taskCostCap);
            maxCostNano = maxCostNano == null || cap < maxCostNano ? cap : maxCostNano;
        }
        // The person's cap a run binds whenever their yes may pay (12-11): never more than they said, whatever the caller asks.
        if (spendConsent && spendLeft > 0n) maxCostNano = maxCostNano == null || spendLeft < maxCostNano ? spendLeft : maxCostNano;
        const ctx = {
            requesterType: requester.type, requesterId: requester.id,
            ...(principal.jti ? { runJti: principal.jti } : {}),
            actorKey: wf.key === 'live.media.transcribe'
                ? `${subjectKey(body.on_behalf_of) || '-'}|viewer:${viewer || '-'}`
                : subjectKey(body.on_behalf_of),
            ...(bindsMediaViewer(wf.key) ? { mediaViewer: viewer } : {}),
            targetKey: entityKey(body.target), attributionKey: entityKey(body.attribution), workflowKey: wf.key,
            ...(app ? { appRun: true, projectId: app.projectId, sandbox: app.sandbox, appId: principal.appId } : {}),
            // Who pays a Balance hold (D12): the app and its project, else the person a token acts for, else the service.
            onBehalfOf: runPerson || principal.onBehalfOf || null,
            // Only the person's own token may hold their Balance; a service naming them draws free capacity only
            // (or its own run-token budget). The run still records the person, so preferences and cache follow them.
            personSubject: runPerson || null, personPays, serviceBudgeted, freeUse,
            // An Exchange key's call to a free model of our own nodes (platform/router.js): it waits behind our sites' calls.
            ...(typeof principal.exchangeFree === 'string' ? { exchangeFree: principal.exchangeFree } : {}),
            // An Exchange key's run: its model list, so a refusal names only the free models this key may call (free-chat.js).
            ...(principal.exchangeKeyId ? { exchangeKey: { models: Array.isArray(principal.exchangeModels) ? principal.exchangeModels : [] } } : {}),
            ...(spendConsent && personPays ? { paidBy: 'consent' } : {}),
            ...(spendConsent ? { spendService: String(requester.id || '') } : {}),
            ...(spendConsent ? { spendConsentOn: true } : {}),
            ...(contentPolicy !== 'standard' ? { contentPolicy } : {}),
            // A credential or a project's own provider never reaches managed supply: no Balance hold for that run.
            ...(credentialSubject !== null || projectProvider ? { byok: true } : {}),
            ...(maxCostNano != null ? { maxCostNano: String(maxCostNano) } : {}),
            // The price this run is charged at: a batch's item is charged at half the retail rate.
            ...(discount ? { discount: String(discount) } : {}),
            // A batch's item runs on one chosen offer (the eligible route), and its settle is checked
            // against what that route really costs.
            ...(exact ? { exact } : {}),
            ...(costCheck ? { costCheck } : {}),
            // A batch item's community route (server/batch/service.js) opts in for the run, unless its preset (a key's
            // default among them) keeps community machines out: then the router places it as any other run.
            ...(communityOfferId && !(presetPolicy && presetPolicy.community === false) ? { communityOfferId, communityOptIn: true } : {}),
            ...(communityOptIn ? { communityOptIn: true } : {}),
            ...(pinned ? { routePin: pinned } : {}),
            // The preset's policy, and the name it was named by: the router filters the offers with the policy.
            ...(preset || presetPolicy ? { presetPolicy, presetName } : {}),
            // BA1: the class this run may wait in. The router reads it to pick the tier.
            latencyClass,
            // BA1: a caller that waits (?wait=) gets its answer inside the wait: a Flex attempt may use the wait
            // minus the 25 s a standard retry needs (at least 10 s); a caller that polls gives the tier all its room.
            ...(latencyClass === 'background' && Number(callerWaitMs) > 0 ? { flexBudgetMs: Math.max(config.runs.flexMinBudgetMs ?? 10000, Number(callerWaitMs) - 25000) } : {}),
            // POST /v1/chat/completions with stream: true: the upstream's deltas, as they arrive (kept in memory only).
            ...(typeof onDelta === 'function' ? { onDelta } : {}),
            // The offer the router picked, before the first token: the SSE disclosure's first comment (D3).
            ...(typeof onRoute === 'function' ? { onRoute } : {}),
        };
        const now = iso(clock.now());
        const id = newRunId();
        ctx.runId = id;
        // Plan E5: the free tier's allowance, device count, network signals and anomaly throttle. Paid runs only
        // teach the device table; a refusal here is a 402 (allowance spent) or a 429 (throttled) before any
        // provider or queue slot is touched.
        // Free speech has its own share (characters a day, server/speech-free.js), so the token allowance does not hold it.
        if (freeUse && runPerson && wf.key === 'ai.speak' && freeSpeech.enabled) ctx.speechFree = true;
        if (abuse && requestAbuse) {
            let admission = null;
            try {
                admission = await abuse.admit({ principal, ctx, request: requestAbuse, inputHash, free: freeUse, anonymous: freeUse && anonymousTryIt, selfKeys, noInference: noInference || Boolean(ctx.speechFree) });
            } catch (err) {
                // Their free allowance is spent and they said yes to this service: from here their Vibes pay (12-11).
                if (!(err instanceof AiError && err.code === 'ai.allowance_spent' && spendConsent && freeUse)) throw err;
                personPays = true; freeUse = false;
                ctx.personPays = true; ctx.freeUse = false; ctx.paidBy = 'consent';
            }
            if (admission) ctx.abuse = admission;
        }
        // Fresh-input recovery keeps the original no-retention guarantee even if the workflow metadata or the
        // debug-logging setting changed after the original run was created; a retain_input: false workflow keeps no
        // input and logs no raw prompt even with both debug flags on (keepsNoInput).
        const noRetention = forceNoRetention || keepsNoInput(wf);
        const kept = noRetention
            ? { value: { not_retained: 'passthrough prompt; see input_hash' }, full: false }
            : retainedInput(input, wf, Boolean(config.debugRawLog && options.debug));
        const base = {
            id, workflow_key: wf.key, workflow_version: wf.version, template_key: tpl ? tpl.key : null, template_version: tpl ? tpl.version : null,
            route_key: route && !route.disabled ? route.key : routeKey, route_version: route && !route.disabled ? route.version : null,
            requester_type: requester.type, requester_id: requester.id,
            on_behalf_of: body.on_behalf_of ? JSON.stringify(body.on_behalf_of) : null,
            attribution: body.attribution ? JSON.stringify(body.attribution) : null,
            source_service: requester.type === 'service' ? requester.id : null,
            target: body.target ? JSON.stringify(body.target) : null, target_key: ctx.targetKey,
            // The task the run is for (12-13): an image task's day budget is summed from its own runs.
            task_key: taskChoice?.task.name || registeredTask?.name || null,
            input: null, input_hash: inputHash, idempotency_key: idem, trace_id: trace, request_id: requestId, retry_of: retryOf,
            latency_class: latencyClass,
            options: JSON.stringify({ effort_policy: effortPolicy, ...(strictCost ? { strict_cost_cap_nano: String(maxCostNano) } : {}), ...(advisorPolicy.enabled ? { advisor_policy: advisorPolicy } : {}), ...(taskChoice ? { task_choice: taskChoice } : {}), cache: !strictCost && options.cache !== false && credentialSubject === null && !projectProvider && !pinned && !selfKeys && !communityOptIn && !advisorPolicy.enabled, debug: noRetention ? false : Boolean(options.debug), input_retained: kept.full,
                ...(!kept.full ? { input_binding: sha256(stableStringify(input)) } : {}),
                ...(options.latency_clamped ? { latency_clamped: options.latency_clamped } : {}),
                ...(askedMaxCostNano != null ? { max_cost_usd: usdOfNano(askedMaxCostNano) } : {}),
                ...(credentialSubject !== null ? { credential_subject: credentialSubject } : {}), ...(credentialProvider !== null ? { credential_provider: credentialProvider } : {}),
                ...((selfKeys || keysNotAllowed || (strictCost || taskChoice) && runPerson) ? { self_subject: runPerson } : {}),
                ...(runPerson ? { person_pays: personPays } : {}),
                ...(bindsMediaViewer(wf.key) ? { media_viewer: viewer } : {}),
                ...(projectProvider ? { project_provider: projectProvider } : {}),
                ...(pinned ? { pinned_offer: pinned, pinned_task_cap: taskCostCap } : {}),
                ...(communityOptIn ? { community: true } : {}), ...(prefer ? { prefer } : {}),
                ...(contentPolicy !== 'standard' ? { policy: contentPolicy } : {}),
                ...(taskParent ? { task_parent: taskParent } : {}),
                // The policy the run keeps is the one that is enforced: execute() reads it from here. A caller's own data_policy, without a
                // preset, was checked and then not kept (2026-11-10 to 2026-12-06), so "private" was answered by any offer.
                ...(preset || presetPolicy ? { preset: { name: presetName, scope: preset ? preset.scope || 'owner' : 'request', policy: presetPolicy } } : {}) }), created_at: now,
        };
        base.input = stableStringify(kept.value);

        // Cache (scoped; never crosses requester/actor/target/attribution)
        // A pinned run is never served from (or written to) the shared cache: the caller asked for THIS model,
        // and another model's answer under the same prompt would silently break the pin. A run that may use the
        // person's own key is never cached either: their key must be used, and the answer is theirs, not the scope's.
        // A community or adult-tier answer cannot be reused by a request without the same policy.
        // A Deals or Coupons version whose step does not run the unknowns check may have cached an unchecked draft
        // (the previous release made those entries): it is neither served from nor written to the cache.
        // A workflow may keep some runs out of its cache (hooks.js CACHE_KEEP: a guest's question asked with page text).
        // A run under a preset keys on its policy (cache.js keyFor), so a key's strict default never gets an answer an
        // offer outside it gave before the switch was turned on.
        const keep = CACHE_KEEP[wf.key] || null;
        const scope = strictCost || taskChoice || options.cache === false || uncheckedHook(wf) || credentialSubject !== null || projectProvider || pinned || selfKeys || communityOptIn || contentPolicy !== 'standard' || advisorPolicy.enabled || !answerCacheOn || (keep && !keep.input(input)) ? null : cache.scopeFor(wf.cache_mode, ctx);
        let cacheKey = null;
        if (scope) {
            // Some workflows key the cache on less than their whole input (hooks.js CACHE_INPUT: a signed URL's signature).
            const keyInput = CACHE_INPUT[wf.key] ? sha256({ input: CACHE_INPUT[wf.key](input), effortPolicy }) : inputHash;
            cacheKey = cache.keyFor({ scope, workflowKey: wf.key, workflowVersion: wf.version, templateVersion: base.template_version, routeKey: base.route_key, routeVersion: base.route_version, inputHash: keyInput, policy: presetPolicy });
            const stored = await cache.get(cacheKey, scope);
            const home = stored && wf.key === 'ai.embed' && !input.compat_routing ? await embeddingHome() : null;
            // A miss: the new answer takes its place (another embedding home, or a stored answer the workflow no longer lets out).
            const hit = (home && stored.model_key !== home) || (stored && keep && !keep.output(stored.output)) ? null : stored;
            if (hit) {
                if (typeof engine.authorizeCachedInput === 'function') await engine.authorizeCachedInput(wf, input, ctx);
                const cacheExplain = { objective: 'cache', reasons: ["the answer was already in this scope's cache; no provider was called"], paid_by: 'cache', selected: null, candidates: [], attempts: [] };
                await db.tx(async () => {
                    await db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, template_key, template_version, route_key, route_version, status, requester_type, requester_id, on_behalf_of, attribution,
                        source_service, target, target_key, task_key, input, input_hash, output, model_key, cache_key, cached_from, retry_of, idempotency_key, trace_id, request_id, options, explain, latency_class, created_at, started_at, finished_at, citations_count)
                        VALUES (@id, @workflow_key, @workflow_version, @template_key, @template_version, @route_key, @route_version, 'cached', @requester_type, @requester_id, @on_behalf_of, @attribution,
                        @source_service, @target, @target_key, @task_key, @input, @input_hash, @output, @model_key, @cache_key, @cached_from, @retry_of, @idempotency_key, @trace_id, @request_id, @options, @explain, @latency_class, @created_at, @created_at, @created_at, 0)`)
                        .run({ ...base, output: JSON.stringify(hit.output), model_key: hit.model_key, cache_key: cacheKey, cached_from: hit.run_id, explain: JSON.stringify(cacheExplain) });
                    const src = await citations(hit.run_id);
                    if (src.length) await addCitations(id, src.map(c => ({ ...c, provenance: { ...c.provenance, via_cache: hit.run_id } })), 'cache');
                    // The reused output carries the grounding it was produced with.
                    await db.prepare('UPDATE runs SET grounding = (SELECT grounding FROM runs WHERE id = ?) WHERE id = ?').run(hit.run_id, id);
                    // A cache hit is still a served run: its zero reading (no attempt, no tokens, no cost) goes to Billing with it.
                    await usageSamples.record(db, { runId: id, workflowKey: wf.key, requester: `${requester.type}:${requester.id}`, project: ctx.projectId || null, at: now, traceId: trace,
                        readings: [{ attempt: 0, kind: 'in', model: hit.model_key || null, quantity: 0, cost: 0, freeAllowanceUsed: 0 }] });
                    await events.runChanged(await getRow(id));
                });
                // A cache hit is still a run: its record says so (no tokens, no money).
                await publishUsage({ row: await getRow(id), outcome: 'cached', streamed: false, workflow: wf });
                // A reused answer carries a receipt too: the offer that produced it, and the fact that no
                // provider was called for this one.
                const cachedRow = await getRow(id);
                const source = hit.run_id ? await getRow(hit.run_id) : null;
                await writeReceipt({
                    row: cachedRow,
                    explain: { ...cacheExplain, reasons: [`the answer was reused from run ${hit.run_id}; no provider was called`] },
                    usage: {}, provider: (source && source.provider_key) || null, model: hit.model_key || (source && source.model_key) || null,
                    money: null, payer: { paid_by: 'cache', detail: `run ${hit.run_id}` },
                });
                await registry.audit(principal.sub, 'run.create', 'run', id, { trace, metadata: { workflow: wf.key, version: wf.version, status: 'cached', cached_from: hit.run_id } });
                return { run: await get(id), created: true, promise: null };
            }
        }

        // BA3: a run whose resolved class is 'batch' waits for a provider's own batch API whenever the
        // route has one whose real batch price fits the half-price card (the same money rule as capacity
        // route (d)). The run is created at once; the provider's answer finishes it on the ordinary path.
        // When no provider on the route can batch, the run runs in the background class at once and says so.
        // The owner's batches switch for this run's kind is the gate (server/owner-config.js): off means
        // the deferrable run still answers, at once, in the background class — it is never delayed.
        let autoBatch = null;
        let batchDeadline = null;
        if (!strictCost && latencyClass === 'batch' && !(principal && principal.deferBatch) && batchesOn) {
            batchDeadline = batchDeadlineHours(options.deadline_hours);
            // A run paid by somebody else's key or by a free allowance is not put on the network's batch
            // provider; a free-only app run cannot be placed on paid capacity either.
            const appFreeOnly = Boolean(ctx.appRun && (ctx.sandbox || !(tiers && tiers.enabled)));
            let prepared = null;
            // A recovery create (pending) runs inside its caller's transaction and must not hand work to the batch
            // queue before that commits: it answers in the background class at once instead.
            if (!noInference && batch && typeof batch.planRun === 'function' && engine.prepareBatch && !pending
                && credentialSubject === null && !projectProvider && !selfKeys && !freeUse && !communityOptIn && !appFreeOnly && !effortPolicy.role_default) {
                try {
                    prepared = await engine.prepareBatch(wf, { template_key: tpl ? tpl.key : null, template_version: tpl ? tpl.version : null }, input, { ...ctx, runId: id });
                } catch (err) {
                    log.warn(`[runs] ${id}: the batch request could not be prepared: ${(err && err.message) || err}`);
                }
            }
            if (prepared) prepared.effort = effortPolicy.effort_resolved;
            if (prepared && pool && typeof pool.offers === 'function') {
                let offers = await pool.offers(prepared.route, prepared.operation, ctx).catch(() => []);
                // A pinned run waits on the provider it pinned, never on another eligible one.
                if (pinned) offers = offers.filter((o) => o.provider === pinned.provider && (pinned.model == null || o.model === pinned.model));
                // A batch answer lands without the router's send-time preset check, so the preset chooses the batch
                // offer here: an offer its rules keep out (region, data policy, max_price, …) never takes the prompt.
                // A lookup that fails leaves no batch offer, and the run is routed (and checked) at once.
                if (offers.length && ctx.presetPolicy && Object.keys(ctx.presetPolicy).length) {
                    offers = typeof pool.constrainOffers === 'function'
                        ? await pool.constrainOffers(offers, ctx.presetPolicy).then((r) => r.order, () => [])
                        : [];
                }
                if (offers.length) autoBatch = await batch.planRun({ prepared, offers, principal, ctx, input, requestId: requestId || id, maxCostNano });
            }
            if (autoBatch) {
                ctx.discount = 'half';
                ctx.latencyClass = 'batch';
                options.deadline_hours = batchDeadline;
                options.batch = { provider: autoBatch.provider, model: autoBatch.model, deadline_hours: batchDeadline };
            } else {
                latencyClass = 'background';
                ctx.latencyClass = 'background';
                delete ctx.discount;
                options.latency_clamped = { asked: 'batch', used: 'background' };
            }
            base.latency_class = latencyClass;
            base.options = JSON.stringify({
                ...parseJson(base.options, {}),
                ...(options.latency_clamped ? { latency_clamped: options.latency_clamped } : {}),
                ...(autoBatch ? { deadline_hours: batchDeadline, batch: { provider: autoBatch.provider, model: autoBatch.model } } : {}),
            });
        } else if (latencyClass === 'batch' && !(principal && principal.deferBatch) && !batchesOn) {
            // The owner turned batches off for this kind: the run is not delayed and not queued. It
            // answers in the background class now, and its options say which switch clamped it.
            latencyClass = 'background';
            ctx.latencyClass = 'background';
            delete ctx.discount;
            options.latency_clamped = { asked: 'batch', used: 'background', economy: `batches off for ${runCapability}` };
            base.latency_class = latencyClass;
            base.options = JSON.stringify({ ...parseJson(base.options, {}), latency_clamped: options.latency_clamped });
        }

        // BA2: the batcher sends a held run's prompt to one provider's own batch API itself, past the router's
        // send-time preset check. So the preset (a key's strict-privacy default among them) must let that very offer
        // answer, here, before the run is stored or held: one it keeps out is refused, and so is a held run that names
        // no offer. A facts lookup that fails throws: the run is not made, never sent unchecked.
        if (principal && principal.deferBatch && presetPolicy && Object.keys(presetPolicy).length) {
            const target = deferTarget && deferTarget.provider
                ? [{ provider: String(deferTarget.provider), model: deferTarget.model == null ? null : String(deferTarget.model) }] : [];
            if (target.length && (!pool || typeof pool.constrainOffers !== 'function')) {
                throw new AiError(503, 'ai.preset_unavailable', 'the routing preset cannot be checked against the batch offer on this service');
            }
            const checked = target.length ? await pool.constrainOffers(target, presetPolicy) : { order: [], excluded: [] };
            if (!checked.order.length) {
                const refusal = exchangeConstraints.privacyRefusal({ policy: presetPolicy, excluded: checked.excluded });
                const privacyRule = Boolean(presetPolicy.data_policy) || presetPolicy.community === false;
                const reasons = checked.excluded.map((x) => x.reason).filter(Boolean).join('; ');
                throw privacyRule && (!reasons || /data_policy|community_not_allowed/.test(reasons))
                    ? new AiError(503, refusal.code, refusal.detail, { data_policy: refusal.data_policy, excluded: refusal.excluded })
                    : new AiError(422, 'policy.preset_excluded', `the routing preset ${presetName || ''} keeps this batch offer out${reasons ? `: ${reasons}` : ''}`.replace(/\s+/g, ' '), { excluded: checked.excluded });
            }
        }

        // Queue caps, then quota: both before any provider call (a refused run is not counted).
        const caller = `${requester.type}:${requester.id}`;
        // Kudos bought with volunteer service start this run earlier in the queue (never cash, never a bypass of limits).
        const priority = community && typeof community.queuePriority === 'function' ? await community.queuePriority(ctx.onBehalfOf).catch(() => 0) : 0;
        admit(caller);
        // A run with a person's own key spends their money, not the shared quotas (its own budget was checked above).
        // The tier budgets (server/govern.js, AI_GOVERN_TIERS) hold first, so a run they refuse is not counted by reserve().
        // L36 Y1: a run that may use the person's own key holds neither — their key is free to them, and a $0 balance
        // anywhere must never block it. If it falls back to the network, the usage is recorded after the run.
        // A deep dive's price is held as the run's estimate (the route computed it from the depth, never the caller).
        const holdAmount = PRICED_RUNS.has(wf.key) && body.options && body.options.hold && typeof body.options.hold === 'object'
            ? { usd: Math.max(0, Math.min(100, Number(body.options.hold.usd) || 0)), tokens: Math.max(0, Math.min(50000000, Number(body.options.hold.tokens) || 0)) }
            : null;
        const hold = noInference || credentialSubject !== null || projectProvider || selfKeys || !tiers ? null : await tiers.admit(ctx, id, holdAmount);
        // A recovery create (retry with fresh input) runs inside its caller's transaction. Its tier hold lives outside
        // the database, so the caller discards it when that transaction does not commit; the run itself is tracked in
        // memory (inflight, queue, with its input) only by start(), after the commit. Database counters roll back.
        const pendingRun = pending ? { id, start: null, started: false, discarded: false,
            discard: async () => { if (pendingRun.started || pendingRun.discarded) return; pendingRun.discarded = true; if (hold) await tiers.release(hold); } } : null;
        if (pendingRun) pending.push(pendingRun);
        let reserved;
        try {
            // BA2/BA3: a batch run reserves its quota when the answer is here, not while it waits.
            reserved = noInference ? await quotas.reserve(ctx, { requestsOnly: true })
                : credentialSubject !== null || selfKeys || (principal && principal.deferBatch) || autoBatch ? null : await quotas.reserve(ctx);
        } catch (err) { if (hold) await tiers.release(hold); throw err; }
        // Files on the turn (ai.file@1): the per-turn caps first, then the per-person quota's file limits
        // (server/quota.js chargeFiles). Both are checked before the run is stored or a provider is called;
        // the references only are counted here, never the bytes.
        const filesOnTurn = Array.isArray(input && input.files) ? input.files : [];
        let filesCharged = null;
        if (filesOnTurn.length) {
            try {
                require('./file-inputs').checkLimits(filesOnTurn);
                filesCharged = await quotas.chargeFiles(ctx, filesOnTurn);
            } catch (err) { if (hold) await tiers.release(hold); throw err; }
        }

        try {
            await db.tx(async () => {
                await db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, template_key, template_version, route_key, route_version, status, requester_type, requester_id, on_behalf_of, attribution,
                    source_service, target, target_key, task_key, input, input_hash, cache_key, retry_of, idempotency_key, trace_id, request_id, options, latency_class, created_at)
                    VALUES (@id, @workflow_key, @workflow_version, @template_key, @template_version, @route_key, @route_version, 'queued', @requester_type, @requester_id, @on_behalf_of, @attribution,
                    @source_service, @target, @target_key, @task_key, @input, @input_hash, @cache_key, @retry_of, @idempotency_key, @trace_id, @request_id, @options, @latency_class, @created_at)`)
                    .run({ ...base, cache_key: cacheKey });
                // A run the yes pays holds its limit now, with the task (and the person's day) locked (12-24): runs
                // started together share what is left of the cap, and the Balance hold is never above this limit.
                if (spendConsent && ctx.paidBy === 'consent') {
                    ctx.maxCostNano = String(await spendConsents.admit({ runId: id, jti: ctx.runJti || id, subject: runPerson, service: ctx.spendService,
                        wantNano: ctx.maxCostNano == null ? null : BigInt(ctx.maxCostNano) }));
                    // A capped physical run's attempts are bounded by its stored cap: it is the admitted limit, so runs
                    // started together never reserve more of the person's cap than their holds took.
                    if (strictCost) {
                        base.options = JSON.stringify({ ...parseJson(base.options, {}), strict_cost_cap_nano: ctx.maxCostNano });
                        await db.prepare('UPDATE runs SET options = ? WHERE id = ?').run(base.options, id);
                    }
                }
                if (shadowLineage && shadowIngress === true && base.on_behalf_of === null && !ctx.byok
                    && !selfKeys && !communityOptIn && !autoBatch && !principal.deferBatch && !onDelta
                    && shadowWorkflowMatches(wf)) {
                    await shadowLineage.record(id, retryOf);
                }
                await events.runChanged(await getRow(id));
            });
        } catch (err) {
            if (hold) await tiers.release(hold);
            // The run was not stored (its locked admission refused it, 12-24): what the quotas counted for it goes back.
            if ((reserved || filesCharged) && typeof quotas.unreserve === 'function') {
                await quotas.unreserve(reserved, filesCharged).catch((uerr) => log.warn(`[runs] ${id}: the refused run's quota count was not taken back: ${(uerr && uerr.message) || uerr}`));
            }
            throw err;
        }
        await registry.audit(principal.sub, retryOf ? 'run.retry' : 'run.create', 'run', id, { trace, metadata: { workflow: wf.key, version: wf.version, target: ctx.targetKey, retry_of: retryOf, ...(pinned ? { pinned_offer: pinned } : {}) } });
        // L55 C3: a service running on a person's own key (the person allowed it for that provider) is audited: who,
        // which service, which provider, which run. The key itself is never in the row.
        if (credentialSubject && requester.type === 'service' && credentials) {
            const consent = await credentials.consentUse(requester.id, credentialSubject, credentialProvider).catch(() => null);
            if (consent) {
                await registry.audit(principal.sub, 'credential.self.use', 'credential', `${consent.service}:${consent.subject}:${consent.provider}`, { trace, metadata: { service: consent.service, subject: consent.subject, provider: consent.provider, run_id: id } });
            }
        }

        // BA3: the run waits for the provider's own batch API. It is created now (its class says 'batch')
        // and takes no execution slot and no quota until the answer is here; the batcher then finishes it
        // on the ordinary path, with the ordinary settle, receipt and events. A caller that waits (?wait=)
        // is given the queued run at once (202 from the API), never held for hours.
        if (autoBatch) {
            const controller = new AbortController();
            let resolveDone;
            const done = new Promise((r) => { resolveDone = r; });
            try {
                deferred.set(id, { controller, scope, ctx, input, hold, resolveDone, runLevel: true });
                inflight.set(id, { controller, promise: done, release: () => {}, caller, priority });
                // The plan a restart rebuilds the run from carries the limit the run was admitted with (12-24).
                if (autoBatch.data && ctx.maxCostNano != null) {
                    autoBatch.data.maxCostNano = ctx.maxCostNano;
                    if (autoBatch.data.ctx) autoBatch.data.ctx.maxCostNano = ctx.maxCostNano;
                }
                await batch.enqueueRun({ runId: id, plan: autoBatch, deadlineHours: batchDeadline });
                return { run: await get(id), created: true, promise: null };
            } catch (err) {
                const mine = deferred.get(id);
                deferred.delete(id);
                inflight.delete(id);
                // The account the run belonged to was deleted before its prompt was queued (batcher.enqueueRun): the
                // run is gone and nothing of it may run, here or in the background class. What it held goes back,
                // unless the erase already let it go (dropDeferred), and nothing waits on it.
                if (err && err.runGone) {
                    if (mine) {
                        if (hold) await tiers.release(hold).catch(() => {});
                        mine.resolveDone();
                    }
                    if (spendConsents && ctx.paidBy === 'consent') await settleHeldHold(id).catch(() => {});
                    throw err;
                }
                // The queue could not take it (the provider's batch table is unreachable, say): run it in
                // the background class now rather than leave it queued for ever.
                log.warn(`[runs] ${id}: the provider's batch queue did not take the run (${(err && err.message) || err}); it runs in the background class`);
                latencyClass = 'background';
                ctx.latencyClass = 'background';
                delete ctx.discount;
                const opts = { ...parseJson(base.options, {}), latency_clamped: { asked: 'batch', used: 'background' } };
                delete opts.deadline_hours;
                delete opts.batch;
                base.latency_class = 'background';
                base.options = JSON.stringify(opts);
                await db.prepare("UPDATE runs SET latency_class = 'background', options = ? WHERE id = ?").run(base.options, id);
                try {
                    reserved = credentialSubject !== null || selfKeys ? null : await quotas.reserve(ctx);
                } catch (qerr) {
                    await db.prepare("UPDATE runs SET status = 'failed', error_code = ?, error_detail = ?, finished_at = ? WHERE id = ?")
                        .run(qerr.code || 'quota.refused', String(qerr.detail || qerr.message || 'quota refused').slice(0, 500), iso(clock.now()), id);
                    if (spendConsents && ctx.paidBy === 'consent') await settleHeldHold(id);   // it never ran: the hold goes back
                    await events.runChanged(await getRow(id));
                    if (hold) await tiers.release(hold);
                    throw qerr;
                }
            }
        }

        // BA2: a batch run waits for the provider's own batch API. It is created now (the customer sees
        // it, and its latency class says 'batch'), but it takes no execution slot and no quota until the
        // answer is here; then it finishes on the ordinary path, with the ordinary settle and receipt.
        if (principal && principal.deferBatch) {
            const controller = new AbortController();
            let resolveDone;
            const done = new Promise((r) => { resolveDone = r; });
            deferred.set(id, { controller, scope, ctx, input, hold, resolveDone });
            inflight.set(id, { controller, promise: done, release: () => {}, caller, priority });
            return { run: await get(id), created: true, promise: done };
        }

        const controller = new AbortController();
        let release;
        const gate = new Promise((r) => { release = r; });
        // Whatever the run's end, a tier hold it did not settle (accounted) goes back.
        const promise = gate.then(async () => { try { await execute(id, { controller, reserved, scope, ctx, input, hold }); } finally { if (hold) await tiers.release(hold); } }).catch((err) => { log.error(`[runs] ${id}: ${err.stack || err}`); });
        const track = () => { inflight.set(id, { controller, promise, release, caller, priority }); queue.push(id); pump(); };
        // A recovery create runs inside a transaction: other PostgreSQL connections cannot see the queued row until it
        // commits, and a rollback must leave nothing behind, so its caller starts it after the commit (retry()).
        if (pendingRun) {
            pendingRun.start = () => { if (pendingRun.started || pendingRun.discarded) return; pendingRun.started = true; track(); };
            return { run: await get(id), created: true, promise };
        }
        track();
        return { run: await get(id), created: true, promise };
    }

    /** Refuse a run that would wait in a full queue, globally or for this caller. */
    function admit(caller) {
        if (active < config.runs.maxConcurrent && !queue.length) return;      // starts at once
        const full = (detail, scope) => new AiError(429, 'queue.full', detail, { retry_after_seconds: QUEUE_RETRY_AFTER_S, queue: { scope, queued: queue.length } });
        if (queue.length >= config.runs.maxQueued) throw full(`the run queue is full (${config.runs.maxQueued} waiting); retry shortly`, 'global');
        let mine = 0;
        for (const qid of queue) { const h = inflight.get(qid); if (h && h.caller === caller) mine++; }
        if (mine >= config.runs.maxQueuedPerCaller) throw full(`${caller} already has ${mine} runs waiting (the per-caller limit); retry shortly`, 'caller');
    }

    function pump() {
        while (active < config.runs.maxConcurrent && queue.length) {
            // The highest kudos priority first; equal priorities keep their arrival order.
            let at = 0;
            for (let i = 1; i < queue.length; i++) {
                const have = inflight.get(queue[at]);
                const next = inflight.get(queue[i]);
                if (next && (!have || (next.priority || 0) > (have.priority || 0))) at = i;
            }
            const [id] = queue.splice(at, 1);
            const h = inflight.get(id);
            if (!h) continue;
            active++;
            h.promise.finally(() => { active--; pump(); });
            h.release();
        }
    }

    /**
     * The project's own provider as a run credential: the key is revealed by OpenVibe.Network for this one run, to the
     * provider's origin only (the project's grant of the secret to ai decides), and is never stored.
     */
    async function projectCredential(spec, ctx) {
        const environment = ctx.sandbox ? 'sandbox' : 'production';
        const { value } = await projectSecrets.reveal({ project_id: ctx.projectId, environment, name: spec.secret, origin: new URL(spec.base_url).origin });
        return {
            providerKey: `project:${ctx.projectId}`, provider: 'openai', base_url: spec.base_url, apiKey: value, models: { chat: spec.model },
            capabilities: ['chat', 'json', 'vision', 'tools'],
            explain: { objective: null, reasons: [`the project's own provider at ${new URL(spec.base_url).origin} (project secret ${spec.secret}, ${environment})`], paid_by: 'project', selected: `project:${ctx.projectId}`, candidates: [], attempts: [] },
        };
    }

    /**
     * Where the model ran, for the meter's `place` (ai.call.recorded@1 1.1.0): a person's own machine, a
     * signed-in plan, a community machine or endpoint, OpenVibe's own host (the local model), else a provider.
     */
    async function placeOf({ payer = null, provider = null, explain = null } = {}) {
        if (payer && payer.paid_by === 'own_machine') return 'machine';
        if (payer && payer.paid_by === 'plan') return 'plan';
        if (/^community[:-]/.test(String(provider || '')) || (explain && explain.community)) return 'community';
        if (provider) {
            const p = await registry.getProvider(provider).catch(() => null);
            if (p && p.metadata && p.metadata.local) return 'host';
            return 'provider';
        }
        return null;
    }

    /** The attempts that failed before the one that answered (or, when none answered, all the failed ones). */
    function fallbacksOf(requests) {
        const answered = requests.findIndex(r => r.status === 'ok');
        const before = answered >= 0 ? requests.slice(0, answered) : requests;
        return before.filter(r => r.status === 'error' || r.status === 'timeout').length;
    }

    /** The parent run when an advice call asked for this one (run_advisor_uses), else the run itself. */
    async function taskIdOf(row) {
        try {
            const parent = await db.prepare('SELECT run_id FROM run_advisor_uses WHERE advice_run_id = ? ORDER BY created_at DESC LIMIT 1').get(row.id);
            if (parent && parent.run_id) return parent.run_id;
        } catch { /* an older database without advisor uses: the run is its own task */ }
        return row.id;
    }

    /**
     * The record of a run (plan L40): the tokens (the cache read and the cache write counted apart), the money and
     * who paid. It is published as one ai.call.recorded@1 event; OpenVibe.Report keeps the ledger. The record never
     * carries the prompt or the answer.
     *
     * It answers the money it computed, so the receipt of the same run (server/exchange/receipts.js) carries the
     * same numbers and never a second, different price.
     */
    async function publishUsage({ row, outcome, usage = {}, provider = null, model = null, attempts = 0, latencyMs = null, ttftMs = null, streamed = false, firstDeltaAt = null, workflow = null, calls = null, strict = false, balanceCharge = undefined }) {
        try {
            const opts = parseJson(row.options, {});
            const explain = parseJson(row.explain, {}) || {};
            const payer = await payerOf({ row, providerKey: provider, opts });
            const tokens = {
                input: Math.max(0, (usage.input || 0) - (usage.cached || 0) - (usage.cache_write || 0)),
                output: Math.max(0, (usage.output || 0) - (usage.reasoning || 0)), reasoning: usage.reasoning || 0,
                cache_read: usage.cached || 0, cache_write: usage.cache_write || 0,
            };
            const cards = provider ? await pool.rateCardsFor(provider, model) : null;
            const prices = usageRecord.pricesOf(cards);
            // A capped physical run is charged exactly what its attempt ledger settled (row.cost_usd), never a
            // price worked out again from the tokens.
            const confirmedCharge = opts.strict_cost_cap_nano != null ? Number(row.cost_usd) : null;
            const feeRate = (config.usage && config.usage.feeRate) || 0;
            let money = usageRecord.moneyOf({ prices, tokens, paidBy: payer.paid_by, feeRate, confirmedCharge });
            // Measured calls on more than one model (a retry another model answered): the record carries what each
            // call actually cost, as the run and its receipt do, never the whole usage at the last model's price.
            const split = await perCallMoney({ calls, paidBy: payer.paid_by });
            if (split) money = confirmedCharge == null ? split
                : { ...split, charged_usd: money.charged_usd, fee_usd: money.fee_usd };
            // What the Balance settle charged (Billing's own answer), when this run settled one: the record carries that
            // amount, or none when Billing has not answered yet. Calls on more than one model keep each call's own, and a
            // capped physical run keeps its attempt ledger's exact charge.
            else if (confirmedCharge == null && balanceCharge !== undefined) money.charged_usd = balanceCharge != null && /^[0-9]+$/.test(String(balanceCharge))
                ? Number(balanceCharge) / 1e9 : null;
            // The attempt log is where the operation, the failed attempts and the error class come from. A run
            // served from the cache has no attempts; its workflow still names the operation.
            const requests = await db.prepare('SELECT operation, status, error_class, error FROM requests WHERE run_id = ? ORDER BY seq').all(row.id).catch(() => []);
            const answered = requests.find(r => r.status === 'ok');
            const lastAttempt = [...requests].reverse().find(r => r.status !== 'skipped');
            const operation = usageRecord.operationOf({ workflowKey: row.workflow_key, workflow, operation: (answered || lastAttempt || {}).operation || null });
            const failed = outcome === 'failed' ? [...requests].reverse().find(r => r.status === 'error' || r.status === 'timeout') : null;
            const errorClass = failed ? usageRecord.errorClassOf({ failureClass: failed.error_class, code: row.error_code, message: failed.error }) : null;
            const finishedAt = row.finished_at || new Date(clock.now()).toISOString();
            const taskId = opts.task_parent || await taskIdOf(row);
            const rec = usageRecord.recordOf({
                system: 'ai', run_id: row.id, subject: subjectOf(row), attribution: attributionOf(row), surface: row.workflow_key || '',
                provider: payer.provider || provider || null, model: model || null, effort: explain.effort_applied || opts.effort || null,
                paid_by: payer.paid_by, paid_by_detail: payer.detail,
                input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cache_read: tokens.cache_read,
                cache_write: tokens.cache_write, cache_write_ttl: usage.cache_write_ttl || null,
                images: usage.images || 0, audio_seconds: usage.audio_seconds || 0, video_seconds: usage.video_seconds || 0,
                list_cost_usd: money.list_cost_usd, charged_usd: money.charged_usd, fee_usd: money.fee_usd, cache_saved_usd: money.cache_saved_usd,
                price_source: prices.source, price_date: prices.date,
                latency_ms: latencyMs, ttft_ms: ttftMs, attempts, outcome,
                // ai.call.recorded@1 1.1.0 (ai-metrics.md): what ran, how fast, for which task, where, and what failed.
                operation, streamed: outcome === 'cached' ? false : Boolean(streamed),
                tps: usageRecord.tpsOf({ output: tokens.output, streamed, firstDeltaAt, finishedAt }),
                queue_ms: outcome === 'cached' ? null : require('./exchange/timing').durationMs(row.created_at, row.started_at),
                task: row.task_key || opts.task_choice?.task?.name || row.workflow_key || null,
                task_id: taskId,
                harness: 'openvibe',
                place: await placeOf({ payer, provider: payer.provider || provider, explain }),
                error_class: errorClass,
                fallbacks: fallbacksOf(requests),
                cache_hit: outcome === 'cached',
                at: finishedAt,
            });
            // The event (ai.call.recorded) is queued in its own transaction, like every other event here.
            await db.tx(async () => { await events.callRecorded(rec); });
            // Exchange webhooks (server/exchange/webhooks.js): the usage event, and the earnings event when a
            // community offer served the run. They are rows delivered after this write, never a reason to fail it.
            if (webhooks && typeof webhooks.usage === 'function') {
                try { await webhooks.usage({ row, record: rec, outcome }); }
                catch (err) { log.warn(`[runs] ${row.id}: the exchange webhook was not queued: ${err && err.message}`); }
            }
            return { payer, prices, money, tokens };
        } catch (err) {
            // strict: the record commits with the run it describes (a batch answer), or neither does.
            if (strict) throw err;
            log.warn(`[runs] ${row.id}: the usage record was not written: ${err && err.message}`);
            return null;
        }
    }

    /** The provider calls a run measured (tokens or money), for the totals of its record. */
    function measuredCalls(logged, { skipEstimated = false } = {}) {
        return (logged || []).filter((e) => e && e.provider_key && ['ok', 'error', 'timeout', 'cancelled'].includes(e.status)
            && !(skipEstimated && (e.tokens_estimated || e.synthetic))
            && (Number(e.cost_usd) > 0 || Number(e.tokens_in) > 0 || Number(e.tokens_out) > 0));
    }

    /**
     * The money of a run whose measured calls ran on more than one model, call by call: each call's own amount
     * (the customer's price it was charged at; the provider's own supply cost is Billing's, apart), and the cache
     * saving at its own model's prices. Null when one model ran them all: the usual record then holds.
     */
    async function perCallMoney({ calls, paidBy }) {
        const list = Array.isArray(calls) ? calls : [];
        if (new Set(list.map((e) => `${e.provider_key}\u0000${e.model_key || ''}`)).size < 2) return null;
        const round = (v) => Math.round((Number(v) || 0) * 1e6) / 1e6;
        let cost = 0;
        let saved = 0;
        for (const e of list) {
            const cached = Number(e.tokens_cached) || 0;
            const cacheWrite = Number(e.tokens_cache_write) || 0;
            const reasoning = Number(e.tokens_reasoning) || 0;
            const tokens = {
                input: Math.max(0, (Number(e.tokens_in) || 0) - cached - cacheWrite), output: Math.max(0, (Number(e.tokens_out) || 0) - reasoning),
                reasoning, cache_read: cached, cache_write: cacheWrite,
            };
            const cards = pool ? await pool.rateCardsFor(e.provider_key, e.model_key || null) : null;
            const own = usageRecord.moneyOf({ prices: usageRecord.pricesOf(cards), tokens, paidBy: 'openvibe_key' });
            cost += Number(e.cost_usd) > 0 ? Number(e.cost_usd) : own.list_cost_usd;
            saved += own.cache_saved_usd;
        }
        const pays = paidBy === 'openvibe_key' || paidBy === 'network_allowance';
        const charged = pays ? round(cost) : 0;
        const fee = paidBy === 'openvibe_key' ? round(charged * (Number((config.usage && config.usage.feeRate) || 0) || 0)) : 0;
        return { list_cost_usd: round(cost), charged_usd: charged, fee_usd: fee, cache_saved_usd: round(saved) };
    }

    /**
     * The provider of the person's key that answered: the attempt that succeeded. Their own keys are tried in turn
     * (providers/index.js), so the first attempt may be a key that failed or was skipped, whose house record is not
     * what answered. A run with one attempt (an explicit key) reads that one, as before.
     */
    function answeredKeyProvider(explain) {
        const attempts = explain && Array.isArray(explain.attempts) ? explain.attempts : [];
        const ok = [...attempts].reverse().find((a) => a && a.status === 'ok' && a.provider);
        const first = attempts[0] && attempts[0].provider ? attempts[0] : null;
        return (ok || first || {}).provider || null;
    }

    /**
     * The privacy label of an answer, from the offer that answered: the provider's declared policy, the person's
     * own machine, or the host's own deployment (server/exchange/privacy.js). The receipt and the run's explain
     * both carry it, so every surface that reads the run shows the same label.
     */
    async function privacyLabelFor({ provider = null, explain = null } = {}) {
        const byok = Boolean(provider && String(provider).startsWith('byo:'));
        const credentialProvider = byok ? answeredKeyProvider(explain) : null;
        const record = (provider ? await registry.getProvider(provider) : null)
            || (credentialProvider ? await registry.getProvider(credentialProvider) : null);
        // A community machine (`community:`) or a registered community endpoint (`community-endpoint:`) sees the prompt.
        const communityAnswer = Boolean(provider && /^community[:-]/.test(String(provider))) || Boolean(explain && explain.community);
        return communityAnswer
            ? privacy.labelFor({ record: { metadata: { data_policy: { trust: 'community' } } } })
            : privacy.labelFor({ record, credential: byok ? { provider: credentialProvider, gateway: Boolean(explain && explain.gateway === true) } : null });
    }

    /**
     * The receipt of a finished run (server/exchange/receipts.js): the offer, the price, the tokens, the cache,
     * the latency, why the router chose it, the fallbacks it would have used, who paid and the privacy label.
     * A receipt that cannot be written never fails the answer: it is written after it.
     */
    async function writeReceipt({ row, explain = null, usage = {}, provider = null, model = null, latencyMs = null, ttftMs = null, money = null, payer = null, strict = false }) {
        if (!receipts) return null;
        try {
            const answerProvider = provider || row.provider_key || null;
            const answerModel = model || row.model_key || null;
            // A person's own key is metered under byo:<owner>:<subject>: the offer that answered is their key's provider.
            const byok = Boolean(answerProvider && String(answerProvider).startsWith('byo:'));
            const credentialProvider = byok ? answeredKeyProvider(explain) : null;
            // Its price is the one the run's cost was worked out on (pool.ownKeyRunPrice: AI_PRICING_JSON as typed), not
            // the network's card for that provider, which carries the network's markup and the owner's override (12-24).
            // A model AI_PRICING_JSON does not price, and the person's own machine, cost the run 0: no price is shown.
            let prices = null;
            if (byok) {
                if (pool && typeof pool.ownKeyRunPrice === 'function' && credentialProvider !== 'link') prices = pool.ownKeyRunPrice(answerProvider, answerModel);
            } else {
                const cards = answerProvider && pool ? await pool.rateCardsFor(answerProvider, answerModel) : null;
                if (cards) prices = { in: cards.in.unit_price_usd, out: cards.out.unit_price_usd, cached: cards.cached.unit_price_usd, source: cards.in.source };
            }
            const label = await privacyLabelFor({ provider: answerProvider, explain });
            const paidBy = (payer && payer.paid_by) || 'openvibe_key';
            const feeRate = paidBy === 'openvibe_key' ? Number((config.usage && config.usage.feeRate) || 0) : 0;
            const opts = parseJson(row.options, {});
            if ((row.service_tier === 'batch' || row.status === 'failed') && opts.effort_policy && answerProvider && !Object.hasOwn(explain || {}, 'effort_applied')) {
                const record = await registry.getProvider(answerProvider);
                if (record) explain = { ...(explain || {}), effort_applied: require('./effort/providers').control({ ...record, model: answerModel }, opts.effort_policy.effort_resolved).applied };
            }
            // AL3: every advisor use this run made is on the receipt with its cost, whether it happened
            // while the run was open or after it finished.
            const advisorBlock = await advisorSummaryOf(row);
            if (advisorBlock) explain = { ...(explain || {}), advisor: advisorBlock };
            const receipt = buildReceipt({
                run: {
                    id: row.id, workflow_key: row.workflow_key, route_key: row.route_key, route_version: row.route_version,
                    provider_key: answerProvider, model_key: answerModel, cost_usd: row.cost_usd, options: row.options, status: row.status,
                },
                explain, usage, price: prices, privacy: privacy.view(label),
                payer: { paid_by: paidBy, detail: (payer && payer.detail) || null, fee_rate: feeRate, fee_usd: money ? money.fee_usd : 0 },
                preset: opts.preset || null,
                latencyMs: latencyMs ?? require('./exchange/timing').durationMs(row.started_at, row.finished_at), ttftMs,
                provider: answerProvider, model: answerModel,
                createdAt: row.finished_at || new Date(clock.now()).toISOString(),
            });
            const person = subjectOf(row);
            await receipts.record(receipt, {
                requester: { type: row.requester_type, id: row.requester_id },
                owner: person ? { type: 'user', id: person } : null,
            });
            return receipt;
        } catch (err) {
            // strict: the receipt commits with the run it describes (a batch answer), or neither does.
            if (strict) throw err;
            log.warn(`[runs] ${row.id}: the receipt was not written: ${err && err.message}`);
            return null;
        }
    }

    /** The person the run was for, when there is one (a run on behalf of a service has none). */
    const subjectOf = (row) => {
        const o = parseJson(row.on_behalf_of, null);
        return o && o.type === 'user' && o.id ? o.id : null;
    };

    /** The site or app the run came from, as '<type>:<id>' (empty when nothing is known). */
    const attributionOf = (row) => {
        const a = parseJson(row.attribution, null);
        if (!a) return '';
        if (typeof a === 'string') return a;
        const kind = a.service || a.type || '';
        return a.id ? `${kind}:${a.id}` : kind;
    };

    /**
     * Who paid for this run (L40): the person's own key, the OpenVibe key, their plan, their own machine, a free
     * tier, the network's allowance or an organisation's key. A person's own key is never charged here.
     */
    async function payerOf({ row, providerKey, opts }) {
        if (opts.credential_subject) {
            const cred = await credentials.get(row.requester_id, opts.credential_subject, opts.credential_provider || null).catch(() => null);
            if (cred && cred.provider === 'link') return { paid_by: 'own_machine', detail: cred.machine || 'link', provider: 'link' };
            const name = (cred && cred.provider) || 'own';
            const hint = cred && cred.key_hint ? String(cred.key_hint) : '';
            return { paid_by: 'own_key', detail: hint ? `${name} ...${hint}` : name, provider: name };
        }
        if (opts.project_provider) return { paid_by: 'org_key', detail: `project:${opts.project_provider.project_id || ''}`, provider: providerKey };
        const p = providerKey ? await registry.getProvider(providerKey) : null;
        const profile = (p && p.billing_profile) || 'metered';
        const name = providerKey || (p && p.key) || null;
        if (profile === 'subscription') return { paid_by: 'plan', detail: (p && (p.pool_key || p.key)) || name, provider: name };
        if (profile === 'free') return { paid_by: 'free_tier', detail: (p && (p.pool_key || p.key)) || name, provider: name };
        if (profile === 'byok') return { paid_by: 'own_key', detail: name, provider: name };
        if (p && p.metadata && p.metadata.allowance === 'network') return { paid_by: 'network_allowance', detail: name, provider: name };
        return { paid_by: 'openvibe_key', detail: name, provider: name };
    }
    /** The attempts a Balance settle reports, in billing.credit-hold-settle-request@1's exact attempt shape. */
    async function billingAttempts({ explain, logged, startedAt, endedAt }) {
        const source = explain && Array.isArray(explain.attempts) && explain.attempts.length ? explain.attempts : (logged || []);
        const out = [];
        for (const a of source) {
            if (!a) continue;
            const provider = a.provider || a.provider_key || null;
            if (!provider || a.status === 'skipped') continue;
            const model = a.model || a.model_key || null;
            let access = null;
            try { const p = await registry.getProvider(provider); access = p && credits ? credits.accessOf(p) : null; } catch { access = null; }
            const ok = a.status === 'ok' || a.status === 'succeeded';
            out.push({
                deployment_id: `${provider}:${model || ''}`,
                ...(access ? { provider_access: access } : {}),
                started_at: startedAt, ended_at: endedAt,
                error_code: ok ? null : String(a.error || a.error_code || a.status || 'error').slice(0, 120),
            });
        }
        return out;
    }

    /** The settle of the request's Balance hold: the usage, the supply cost Billing books and the attempts. */
    async function settleArgs(credit, { usage, costUsd, explain, logged = [], startedAt, endedAt }) {
        const attempts = await billingAttempts({ explain, logged, startedAt, endedAt });
        // The supply cost Billing books is what the answering provider charges OpenVibe: its own price, without
        // the margin or the owner's override (12-08: it was the marked-up price, the charge the bare one).
        let supplyCostUsd = costUsd;
        const answered = credit.answered;
        // Measured attempts on more than one model (an adapter asked again and another model answered, or a
        // blank answer before the next offer): each attempt's cost comes off at the model that ran it.
        const spent = (logged || []).filter((e) => e && e.provider_key && Number(e.cost_usd) > 0 && ['ok', 'error', 'timeout', 'cancelled'].includes(e.status));
        const spentCost = spent.reduce((sum, e) => sum + Number(e.cost_usd), 0);
        const models = new Set(spent.map((e) => `${e.provider_key}\u0000${e.model_key || ''}`));
        if (pool && models.size > 1 && Math.abs(spentCost - Number(costUsd)) <= 1e-12 + 1e-9 * Number(costUsd)) {
            try {
                let supply = 0;
                for (const e of spent) {
                    const u = { input: Number(e.tokens_in) || 0, output: Number(e.tokens_out) || 0, cached: Number(e.tokens_cached) || 0, cache_write: Number(e.tokens_cache_write) || 0 };
                    const own = await pool.costOf(e.provider_key, e.model_key || null, u, { supply: true });
                    const priced = await pool.costOf(e.provider_key, e.model_key || null, u);
                    supply += Number(priced) > 0 && Number.isFinite(Number(own)) ? Number(e.cost_usd) * (Number(own) / Number(priced)) : Number(e.cost_usd);
                }
                supplyCostUsd = supply;
            } catch { supplyCostUsd = costUsd; }
        } else if (pool && answered && answered.provider && Number(costUsd) > 0) {
            // The run's cost keeps whatever it was priced at (a batch at half); only the margin and the override come
            // off: cost × (the provider's own price ÷ the priced one) for the same usage.
            try {
                const own = await pool.costOf(answered.provider, answered.model, usage, { supply: true });
                const priced = await pool.costOf(answered.provider, answered.model, usage);
                if (Number(priced) > 0 && Number.isFinite(Number(own))) supplyCostUsd = Number(costUsd) * (Number(own) / Number(priced));
            } catch { supplyCostUsd = costUsd; }
        }
        return { usage, supplyCostUsd, attempts };
    }

    /**
     * The settle of the request's Balance hold, worked out before its terminal transaction: the exact body (with its
     * run binding and the seller earnings it pays), { exceeded } for a batch whose route cost more than the customer
     * was charged, or null. Preparing writes nothing and tells Billing nothing.
     */
    async function prepareCredits(credit, facts) {
        if (!credit || !credit.holdId) return null;
        return credit.prepareSettlement({ ...(await settleArgs(credit, facts)), acceptedOnly: Boolean(facts.acceptedOnly) });
    }

    /**
     * After the commit that staged it: tell Billing the settle. A failure never fails an answer already made: the
     * staged row stays queued for the outbox (a 409/422 is held for review), and Billing expires a hold never settled.
     * A batch whose route cost more than the customer was charged releases its hold here instead.
     */
    async function sendCredits(credit, prepared) {
        if (!credit || !prepared) return null;
        try { return await credit.deliverSettlement(prepared); }
        catch (err) {
            log.warn(`[credits] settle ${credit.holdId} deferred or held for review: ${err && err.message}`);
            return null;
        }
    }

    /**
     * What a prepared settle debits their Balance, in nano-USD: the charge of its frozen body on its own card (what
     * Billing recomputes, and what the receipt binding's total must match). No projection of streamed characters.
     * null when it cannot be worked out (the caller then counts high, never low).
     */
    function frozenChargeNano(prepared) {
        try {
            const body = prepared && prepared.body;
            if (body && body.retail && body.usage) {
                const u = body.usage;
                return retailChargeNano(body.retail, { input: u.input_tokens, cached: u.cached_read_tokens, cacheWrite: u.cache_write_tokens, output: u.output_tokens });
            }
            return 0n;
        } catch { return null; }
    }

    /**
     * What a failed run's settle charges their Balance, in nano-USD: Billing's own answer (the charge and any shortfall
     * they owe), else the charge of the prepared settle body on its own card (what Billing recomputes), never less than
     * the streamed output's projection.
     */
    function settleChargeNano(credit, prepared, reply) {
        if (reply && reply.charge_nano_usd != null) {
            try { return BigInt(String(reply.charge_nano_usd)) + BigInt(String(reply.shortfall_nano_usd || '0')); } catch { /* the computed charge below */ }
        }
        let charge = frozenChargeNano(prepared) ?? 0n;
        try { if (credit.chargedNano != null && BigInt(credit.chargedNano) > charge) charge = BigInt(credit.chargedNano); } catch { /* the computed charge */ }
        let projected = 0n;
        try { projected = BigInt(credit.projectedNano().charge || 0n); } catch { projected = 0n; }
        return charge > projected ? charge : projected;
    }

    async function execute(id, { controller, reserved, scope, ctx, input, hold = null }) {
        const row = await getRow(id);
        // BA2: a batch run cancelled after the provider took it: the provider still answered and charged. That
        // measured answer is settled on the cancelled run exactly once, and the run is never started again. The
        // claim (attempts 0 -> n) is written in the same transaction as the run's usage and its request rows
        // (below), so a failure before that commit leaves the answer to be settled again by the batcher's replay.
        const cancelledUnsettled = (r) => Boolean(r && r.status === 'cancelled' && ctx.settleCancelled && ctx.batchAnswer && Number(r.attempts) === 0);
        let settleCancelled = cancelledUnsettled(row);
        // BA2: the batcher's replay of a settle that stopped after the run was started (the worker died): the
        // batcher holds the item's claim again, the run's usage and request rows were never committed (they
        // commit with its terminal status), so the same receipt finishes it now.
        const takeover = Boolean(row && row.status === 'running' && ctx.batchTakeover && ctx.batchAnswer);
        // A batch run cancelled while the provider had its item kept its hold on the person's caps (cancel): an answer
        // that settles nothing on it (the provider failed it, or it was settled already) gives back what is left of it.
        const releaseCancelledHold = async () => {
            if (spendConsents && ctx.batchAnswer) await settleHeldHold(id).catch((err) => log.warn(`[runs] ${id}: the cancelled batch run's hold was not settled: ${(err && err.message) || err}`));
        };
        if (!row || (row.status !== 'queued' && !settleCancelled && !takeover)) {
            inflight.delete(id);
            if (row && row.status === 'cancelled') await releaseCancelledHold();
            return;
        }
        const startedAt = clock.now();
        if (!settleCancelled) {
            const started = takeover
                ? await db.prepare("UPDATE runs SET started_at = COALESCE(started_at, ?) WHERE id = ? AND status = 'running'").run(iso(startedAt), id)
                : await db.prepare("UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'").run(iso(startedAt), id);
            // A cancel that landed between the read above and this start: the provider's batch answer is still
            // charged, so it is settled on the cancelled run (once), as an earlier cancel's is.
            if (!started.changes) {
                const now = await getRow(id);
                settleCancelled = cancelledUnsettled(now);
                if (!settleCancelled) {
                    inflight.delete(id);
                    if (now && now.status === 'cancelled') await releaseCancelledHold();
                    return;
                }
            }
        }
        const wf = await registry.getWorkflow(row.workflow_key, row.workflow_version);
        const opts = parseJson(row.options, {});
        // Raw prompt/answer logging needs both debug flags, and never for a workflow that keeps no input (keepsNoInput).
        const debugRaw = Boolean(config.debugRawLog && opts.debug) && !keepsNoInput(wf);
        if (bindsMediaViewer(row.workflow_key)) ctx.mediaViewer = rowMediaViewer(row);
        // A taken-over run keeps any row an older release left, after it.
        let seq = takeover ? Number((await db.prepare('SELECT COALESCE(MAX(seq) + 1, 0) AS n FROM requests WHERE run_id = ?').get(id)).n) || 0 : 0;
        let attempts = 0;
        const logged = [];      // every attempt entry, for the provider rollup in quotas.account()
        // A batch answer's request rows commit with the run's terminal status (or a cancelled run's claim), in
        // one transaction: a settle that stops before that commit leaves nothing for its replay to count twice.
        let pendingRequests = settleCancelled ? [] : null;
        // The rows leave the list only once their transaction has committed: a transaction that rolls back (or
        // is retried) writes them again, never loses them.
        const flushRequests = async () => {
            if (!pendingRequests || !pendingRequests.length) return;
            const rows = pendingRequests.slice();
            for (const r of rows) await insReq.run(r);
            db.afterCommit(() => { pendingRequests.splice(0, rows.length); });
        };
        const logRequest = async (e) => {
            if (e.status !== 'skipped') attempts++;
            logged.push(e);
            const request = {
                run_id: id, seq: seq++, operation: e.operation, provider_key: e.provider_key, model_key: e.model_key || null, route_key: e.route_key || null, route_version: e.route_version || null,
                status: e.status, skip_reason: e.skip_reason || null, fallback: e.fallback || 0, prompt_hash: e.prompt_hash || null, input_hash: row.input_hash, output_hash: e.output_hash || null,
                tokens_in: e.tokens_in || 0, tokens_out: e.tokens_out || 0, tokens_cached: e.tokens_cached || 0, tokens_cache_write: e.tokens_cache_write || 0, tokens_estimated: e.tokens_estimated || 0, cost_usd: e.cost_usd || 0, cost_reported: e.cost_reported ? 1 : 0,
                latency_ms: e.latency_ms == null ? null : e.latency_ms, error: e.error || null, error_class: e.error_class || null,
                debug_prompt: debugRaw ? e.debug_prompt || null : null, debug_response: debugRaw ? e.debug_response || null : null,
                created_at: iso(clock.now()),
            };
            if (pendingRequests) pendingRequests.push(request);
            else await insReq.run(request);
        };
        let credit = null;
        // The settlement whose recovery row committed with the success state: a later failure delivers it, never restages it.
        let staged = null;
        let physicalBudget = null;
        let physicalBalance = null;
        let creditsOn = false;
        let billingDelta = null;
        let firstDeltaAt = null;
        let streamed = false;
        let onRoute = null;
        // Free speech's holds (server/speech-free.js): each line is held before its provider call, and settled once.
        let speechHold = null;
        let speechAnswered = false;
        // A provider's batch answer: its run's accounting (the owed settle, the receipt, the usage record, the
        // quota and budget counts) commits in the same transaction as the run's terminal status. A failure of
        // that transaction commits nothing and is thrown, so the batcher's replay settles the same answer again.
        let batchSettle = settleCancelled;
        // Whether this run's spend already went on the person's task and day totals (their yes to a service):
        // the success path counts it, and a step that throws after that must not count it again.
        let taskSpendCounted = false;
        try {
            // A run their yes pays waited in the queue after it was admitted: a yes taken back meanwhile stops it here,
            // before any Balance hold or provider call, and its hold goes back (the failure below settles it at nothing).
            // A provider's batch answer is not asked again: that work was already sent and done. A re-route is asked:
            // its batch was never answered, and the ordinary path now calls a provider afresh.
            const waitedFor = ctx.batchAnswer ? await ctx.batchAnswer : null;
            if (spendConsents && ctx.paidBy === 'consent' && !settleCancelled && !takeover && !(waitedFor && !waitedFor.reroute)
                && !await spendConsents.allows(ctx.personSubject, ctx.spendService)) {
                throw new AiError(402, 'ai.spend_not_allowed', 'They no longer let this service spend their Vibes. They can say yes again at openvibe.exchange/privacy/spending.');
            }
            // AI Exchange F: hold prepaid Balance before the first managed provider call (AI_CREDITS, off by
            // default). A run with no project to bill (a first-party service, a cache hit, BYOK) begins no session
            // and never touches Billing.
            // On for everyone, or the paying person is a tester (12-08: the owner tries the money path first).
            creditsOn = Boolean(credits && (credits.enabled || (typeof credits.enabledFor === 'function' && ctx.personPays !== false && !ctx.appId && credits.enabledFor(ctx.onBehalfOf))));
            if (opts.strict_cost_cap_nano != null) {
                // An attempt's request id is made here from the run's own id (<run>:physical:<n>), so it is already unique to
                // the run: its hold and settle keep that key (ai-settle:<run>:physical:<n>) and bind no run of their own.
                const begin = (id) => creditsOn ? credits.begin({ requestId: id, runId: null, ctx, input,
                    attribution: parseJson(row.attribution, null), onBehalfOf: ctx.onBehalfOf || null,
                    personPayer: ctx.personPays !== false }) : null;
                physicalBalance = begin(`${id}:physical:quote`);
                physicalBudget = require('./budget/physical-attempts').makePhysicalBudget({ db, runId: id, capNano: opts.strict_cost_cap_nano, clock, logRequest,
                    // Each settled attempt's exact charge moves from the run's hold (12-24) onto the task and day totals.
                    recordConsentSpend: spendConsents && ctx.paidBy === 'consent'
                        ? nano => spendConsents.spendFromHold(id, ctx.runJti || id, ctx.personSubject, ctx.spendService, nano) : null,
                    fund: physicalBalance ? async (ticket) => {
                        const session = begin(ticket.id);
                        if (!session) return null;
                        await session.holdPhysical({ amount: ticket.limits.bound, version: ticket.tariff.version,
                            provider: ticket.tariff.provider, model: ticket.tariff.model });
                        return session;
                    } : null,
                });
            } else if (creditsOn) {
                credit = credits.begin({ requestId: row.request_id || id, runId: id, ctx, input, attribution: parseJson(row.attribution, null), onBehalfOf: ctx.onBehalfOf || null, personPayer: ctx.personPays !== false });
                // No payer (or no project) on a run that is not BYOK: the pool must not serve a paid managed offer
                // with a versioned card, because nobody could be charged for it. The exception is a calling service's
                // own run-token budget: it pays for the run, counted against that budget, and the person's Balance is
                // never touched.
                ctx.creditsRequired = !credit && !ctx.byok && !ctx.serviceBudgeted;
            }
            billingDelta = typeof ctx.onDelta === 'function'
                ? (d) => {
                    streamed = true;
                    // OpenAI-shaped deltas carry `delta`; the Messages API's own stream carries `data.delta`.
                    const delta = d && (d.delta || (d.data && d.data.delta));
                    const kind = d && (d.event || d.type || (d.data && d.data.type)) || '';
                    if (firstDeltaAt === null && (delta?.content || delta?.text || delta?.reasoning_content || delta?.thinking
                        || delta?.tool_calls?.some((c) => c.function?.arguments)
                        || /content_block_delta|text_delta|input_json_delta/.test(String(kind)))) firstDeltaAt = clock.now();
                    if (credit) credit.observe(d);
                    ctx.onDelta(d);
                }
                : null;
            // A rank with no daily cap (the abuse admission's exempt 'rank') is held by the caps, not by the share.
            if (ctx.speechFree && ctx.freeUse) speechHold = freeSpeech.begin({ runId: id, subject: ctx.personSubject, unlimited: Boolean(ctx.abuse && ctx.abuse.exempt === 'rank') });
            // Free speech's hold and Balance holds first (a refusal must land before the provider), then the disclosure hook.
            onRoute = (credit || speechHold || typeof ctx.onRoute === 'function')
                ? async (facts, meta) => {
                    if (speechHold) await speechHold.reserve(meta);
                    const routed = credit ? await credit.onRoute(facts, meta) : null;
                    if (typeof ctx.onRoute === 'function') await ctx.onRoute(facts, meta);
                    return routed;
                }
                : null;
            // Only the Balance session can refuse an offer (the disclosure hook's answer is not read): the pool may cut a
            // slow model for a paid next one only when nothing here can refuse that one (server/providers/index.js).
            if (onRoute) onRoute.mayRefuse = Boolean(credit || speechHold);
            // A run on a person's behalf follows their ai.preferences (Network user module): style, length and
            // perspective shape the prompt; history: false keeps neither their input nor a cache entry. A run that read a
            // Media object keeps that object's id (null when it named none), so its stored output is still rechecked
            // against Media on every later read and in the account export (storedMediaInput).
            const preferences = userModules && row.on_behalf_of ? await userModules.preferencesFor(row.on_behalf_of) : {};
            if (preferences.history === false) {
                const keep = { input_retained: false, history: false };
                if (MEDIA_VIEWER_WORKFLOWS.has(row.workflow_key)) {
                    // A run executed again (a takeover, a replay) after its input was cleared still names its object.
                    const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
                    const named = [input, parseJson(row.input, null)].find((v) => isObj(v) && v.media_id != null);
                    if (named) keep.media_id = String(named.media_id);
                    else if (isObj(input) && !Object.prototype.hasOwnProperty.call(parseJson(row.options, {}) || {}, 'media_id')) keep.media_id = null;
                }
                await db.prepare("UPDATE runs SET input = 'null', cache_key = NULL, options = (COALESCE(options, '{}')::jsonb || ?::jsonb)::text WHERE id = ?").run(JSON.stringify(keep), id);
            }
            const credential = opts.credential_subject ? await credentials.forRun(row.requester_id, opts.credential_subject, opts.credential_provider || null)
                : opts.project_provider ? await projectCredential(opts.project_provider, ctx) : null;
            // L36 Y1/Y8: the person's own keys, and what their preferences say about the network fallback. A provider
            // refusing one (401/403) marks it failing and publishes ai.credential.failed, never the key.
            const selfSubject = opts.self_subject || null;
            // Read from the run's own requester columns, so a run queued before this rule follows it too, and a grant
            // taken back while the run waited is not used. A capped run reads none: it uses managed supply only.
            const selfService = row.requester_type === 'user' && row.requester_id === selfSubject ? null : String(row.requester_id || '') || 'unknown';
            const selfCredentials = !physicalBudget && selfSubject && credentials ? await credentials.selfForAllRuns(selfSubject, { service: selfService }) : null;
            const selfPreferences = selfSubject && personPreferences ? await personPreferences.get(selfSubject) : null;
            const onCredentialFailed = credentials ? async (failure) => {
                if (!failure || !failure.owner || !failure.subject || !failure.provider) return;
                const changed = await credentials.markFailed(failure.owner, failure.subject, failure.provider, failure.error);
                if (changed) await events.credentialFailed({ subject: failure.subject, provider: failure.provider, error: failure.error, owner: failure.owner });
            } : undefined;
            // With Credits off there is no Balance payer at all, so every run is the free tier for a new community machine;
            // with it on only a run that could not hold a paid offer is.
            const communityFree = !creditsOn || Boolean(ctx.creditsRequired);
            // BA2: a batch run's answer is the provider's own batch answer, not a provider call. The hold
            // for the customer's money is taken here, on the card the ordinary path would have used.
            const batchAnswer = ctx.batchAnswer ? await ctx.batchAnswer : null;
            // The provider's own batch answer, or its refusal of the item (not a re-route: that one asks a provider now).
            batchSettle = settleCancelled || Boolean(batchAnswer && typeof batchAnswer.ok === 'boolean');
            if (batchAnswer && batchAnswer.ok && !pendingRequests) pendingRequests = [];
            if (batchAnswer && batchAnswer.ok === false) {
                throw new AiError(502, String((batchAnswer.error && batchAnswer.error.code) || 'batch.item_failed'), String((batchAnswer.error && batchAnswer.error.detail) || 'the provider did not answer this request'));
            }
            // The provider's batch answer is this run's measured attempt: logged before anything can cancel the
            // run, so a cancel while it finishes still settles what the provider charged. A resumed workflow
            // step logs its own (engine.js); a cancelled run never resumes its workflow. A cancelled run's answer
            // is logged before its hold, so a refused hold still leaves the spend on the run.
            const logBatchAnswer = async () => {
                const u = batchAnswer.usage || {};
                await logRequest({ operation: batchAnswer.resume ? (batchAnswer.stepKind === 'complete' ? 'complete' : 'chat') : 'complete',
                    provider_key: batchAnswer.provider || null, model_key: batchAnswer.model || null, status: 'ok', cost_usd: Number(batchAnswer.cost) || 0,
                    tokens_in: Number(u.input) || 0, tokens_out: Number(u.output) || 0, tokens_reasoning: Number(u.reasoning) || 0,
                    tokens_cached: Number(u.cached) || 0, tokens_cache_write: Number(u.cache_write) || 0 });
            };
            if (settleCancelled && batchAnswer && batchAnswer.ok) await logBatchAnswer();
            if (batchAnswer && batchAnswer.ok && credit && typeof credit.holdRoute === 'function') {
                try {
                    await credit.holdRoute({ card: batchAnswer.holdRetail || null, provider: batchAnswer.provider || null, model: batchAnswer.model || null, access: batchAnswer.access || null, maxTokens: batchAnswer.maxTokens || 4096, usage: batchAnswer.usage || null });
                } catch (holdErr) {
                    // The provider has answered and charged already: a refused hold fails the run with that
                    // measured spend on it, never with none.
                    if (!settleCancelled) await logBatchAnswer();
                    throw holdErr;
                }
            }
            if (!settleCancelled && batchAnswer && batchAnswer.ok && !batchAnswer.resume) await logBatchAnswer();
            if (settleCancelled) throw new AiError(409, 'run.cancelled', 'cancelled before the provider\'s batch answer arrived');
            let r = null;
            // BA3: a run-level answer resumes the workflow's own step (engine.execute reads it); a customer
            // batch item's run is the ai.complete run the batcher created, finished by this shortcut.
            if (batchAnswer && batchAnswer.ok && !batchAnswer.resume) {
                // A truncated or refused answer keeps that status in the run's own output.
                const answered = batchAnswer.output || { text: '' };
                r = { output: batchAnswer.incomplete ? { ...answered, incomplete: true, stop_reason: String(batchAnswer.stopReason || 'the provider stopped before the answer was complete') } : answered, usage: batchAnswer.usage || { input: 0, output: 0, cached: 0, cache_write: 0 }, cost: Number(batchAnswer.cost) || 0, provider: batchAnswer.provider || null, model: batchAnswer.model || null, citations: [], explain: batchAnswer.explain || null, grounding: null, synthetic: false, fallbackUsed: false };
            }
            if (!r) r = await whileResting(() => engine.execute(wf, row, input, { effortPolicy: opts.effort_policy, signal: controller.signal, logRequest, debugRaw, inputHash: row.input_hash, preferences,
                // A developer app's run (ADR-014): the provider pool excludes a person's byok key, and the run is
                // limited to free and local capacity when it is a sandbox run or when no tier budget governs its
                // project (AI_GOVERN_TIERS off): metered capacity is only ever spent under a project budget.
                appRun: Boolean(ctx.appRun), freeOnly: Boolean(ctx.appRun && (ctx.sandbox || !(tiers && tiers.enabled))),
                ...(physicalBudget ? { physicalBudget, physicalBalance, physicalServiceBudgeted: Boolean(ctx.serviceBudgeted) } : {}),
                // Who asked, for a step that must not call the caller back (research: Search's own web ladder).
                runId: id, requesterType: ctx.requesterType, requesterId: ctx.requesterId,
                ...(ctx.projectId ? { projectId: ctx.projectId } : {}),
                ...(ctx.communityOfferId ? { communityOfferId: ctx.communityOfferId } : {}),
                // AI Exchange F: no payer on this run (and not BYOK): the pool skips paid offers with a card.
                creditsRequired: Boolean(ctx.creditsRequired),
                // The free allowance / anonymous Try it: the router may use only offers under the output price ceiling.
                freeUse: Boolean(ctx.freeUse),
                // Free speech: the voices' own providers may answer, each call held first (onRoute above).
                ...(speechHold ? { speechHeld: true } : {}),
                // An Exchange key's free model (12-28): it waits behind our own sites' calls on the node, or is told 429.
                ...(ctx.exchangeFree ? { exchangeFree: ctx.exchangeFree } : {}),
                // Opted in to community capacity: the pool may place this run on a person's machine.
                communityOptIn: Boolean(ctx.communityOptIn),
                communityFree,
                ...(ctx.routePin ? { routePin: ctx.routePin, pinnedTaskCap: opts.pinned_task_cap ?? opts.task_choice?.max_cost_usd } : {}),
                // An exact model (2026-11-14: the decisions model): the run may only run on these own deployments,
                // never on another model. The pool's exact path never re-ranks and never falls back to another offer.
                ...(ctx.exact ? { exact: ctx.exact } : {}),
                // L37: the soft preference the caller made (provider, and a model if it named one).
                taskChoice: opts.task_choice || null, choiceBudget: { used: 0 },
                // Images (12-13): whether OpenVibe's own money pays for a picture (only then do the images-wide and task
                // day budgets apply), and an image task's preference, per-picture ceiling and day budget.
                imageNetworkPays: opts.person_pays !== true && !ctx.appRun && !credential && !opts.project_provider,
                ...(opts.task_choice && opts.task_choice.task && opts.task_choice.task.kind === 'image' ? { imagePolicy: {
                    task: opts.task_choice.task.name, prefer: opts.task_choice.prefer || null,
                    max_usd_per_picture: opts.task_choice.max_cost_usd != null ? Number(opts.task_choice.max_cost_usd) : null,
                    budget_usd_per_day: opts.task_choice.budget_usd_per_day != null ? Number(opts.task_choice.budget_usd_per_day) : null,
                } } : {}),
                prefer: opts.prefer || null,
                // The routing preset's rules (server/exchange/constraints.js): the router filters the offers with
                // them, and a hard max_price no offer fits refuses the run before any provider is called.
                presetPolicy: opts.preset ? opts.preset.policy : null,
                presetName: opts.preset ? opts.preset.name : null,
                // The Exchange remake's content policy (standard, or uncensored for an 18+ account), and the person
                // the run is for: the pool asks Network whether that account confirmed it is 18+.
                ...(ctx.contentPolicy ? { contentPolicy: ctx.contentPolicy } : {}),
                ...(ctx.onBehalfOf ? { onBehalfOf: ctx.onBehalfOf } : {}),
                ...(bindsMediaViewer(row.workflow_key) ? { mediaViewer: ctx.mediaViewer ?? null } : {}),
                ...(onCredentialFailed ? { onCredentialFailed } : {}),
                ...(selfSubject ? { selfSubject, selfCredentials: selfCredentials || [], selfPreferences } : {}),
                ...(credential ? { credential, role: input && typeof input.role === 'string' ? input.role : null } : {}),
                ...(billingDelta ? { onDelta: billingDelta } : {}),
                ...(onRoute ? { onRoute } : {}),
                // BA3: a run-level batch answer resumes the workflow's own step.
                ...(batchAnswer ? { batchAnswer } : {}),
                // BA1: the class this run may wait in: the router picks the tier from it.
                latencyClass: ctx.latencyClass || latency.DEFAULT,
                ...(ctx.flexBudgetMs ? { flexBudgetMs: ctx.flexBudgetMs } : {}) }), { workflow: wf.key, signal: controller.signal, wait: clock.sleep });
            // The Exchange remake: an uncensored answer is labelled in the run's own output, whatever its shape, so
            // every surface that reads it (the API routes, the console, a product) shows what produced it.
            if (r.output && r.label) {
                r.output = { ...r.output, policy: r.contentPolicy || 'uncensored', label: r.label };
            }
            // The privacy label of the answer, in the run's own explain: the API routes, the Exchange's chat and every
            // product that reads a run show the same label the receipt carries.
            r.explain = { ...(r.explain || {}), privacy: privacy.view(await privacyLabelFor({ provider: r.provider, explain: r.explain })) };
            if (physicalBudget) {
                const physical = await physicalBudget.summary();
                r.cost = physical.cost;
                r.usage = physical.usage;
                attempts = physical.disclosure.attempts;
                r.explain.physical_cost = physical.disclosure;
            }
            if (controller.signal.aborted) throw new AiError(409, 'run.cancelled', 'cancelled');
            // The settle is worked out before the terminal transaction (preparing writes nothing and tells Billing nothing).
            // A batch answer whose settle cannot be worked out commits nothing: the batcher's replay settles it again.
            const prepared = await prepareCredits(credit, { usage: r.usage, costUsd: r.cost, explain: r.explain, logged,
                startedAt: row.started_at || iso(clock.now()), endedAt: iso(clock.now()) })
                .catch((perr) => { if (batchSettle && perr && typeof perr === 'object') perr.batchUncommitted = true; throw perr; });
            // The run's cost is each measured call at its own price; a max_cost_usd cap that clamped the charge is what it cost.
            if (prepared && !prepared.exceeded && credit.cappedNano != null) r.cost = Number(credit.cappedNano) / 1e9;
            // What their yes pays for this run goes on the task and day totals at what the settle debits their Balance,
            // never less: a paid community answer measures no provider cost (its price is the seller's card), so its
            // logged cost alone would count nothing and the next run of the task would get the whole cap again. That is
            // the frozen settle (the measured usage Billing charges), never the streamed characters' projection: a
            // stream that measured fewer tokens than its characters project would use up the cap early.
            const consentSpend = Math.max(Number(r.cost) || 0, prepared && !prepared.exceeded
                ? Number(frozenChargeNano(prepared) ?? settleChargeNano(credit, prepared, null)) / 1e9 : 0);
            // The status, its citations, the settle it owes (with the seller earnings that settle pays) and the
            // ai.run.succeeded event commit together (with a batch answer's accounting: accountAnswered below).
            const usedOwnKey = String(r.provider || '').startsWith('byo:self:');
            let afterCommit = null;
            let accounted = null;
            const accountAnswered = async () => {
                const quota = r.provider && (reserved || (opts.self_subject && !usedOwnKey))
                    ? await quotas.account(ctx, reserved, { provider: r.provider, model: r.model, tokensIn: r.usage.input, tokensOut: r.usage.output, tokensCached: r.usage.cached, cost: r.cost, attempts: logged, runId: id, traceId: row.trace_id, hold, deferTiers: true })
                    : null;
                const finishedRun = await getRow(id);
                const timing = { latencyMs: require('./exchange/timing').durationMs(finishedRun.started_at, finishedRun.finished_at), ttftMs: null };
                const published = await publishUsage({ row: finishedRun, outcome: 'succeeded', usage: r.usage, provider: r.provider, model: r.model, attempts, streamed, firstDeltaAt, workflow: wf, calls: measuredCalls(logged), ...timing, strict: true });
                await writeReceipt({ row: finishedRun, explain: r.explain, usage: r.usage, provider: r.provider, model: r.model, ...timing, money: published && published.money, payer: published && published.payer, strict: true });
                if (runBudgets && ctx.runJti) await runBudgets.add(ctx.runJti, { tokens: r.usage.input + r.usage.output, cost: r.cost });
                return async () => {
                    if (credit) await sendCredits(credit, prepared);
                    if (quota && quota.settleTiers) await quota.settleTiers();
                };
            };
            const done = await db.tx(async () => {
                const d = await db.prepare(`UPDATE runs SET status = 'succeeded', output = ?, grounding = ?, synthetic = ?, provider_key = ?, model_key = ?, fallback_used = ?, attempts = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?,
                    service_tier = ?, saved_usd = ?, route_key = COALESCE(?, route_key), route_version = COALESCE(?, route_version), explain = ?, finished_at = ? WHERE id = ? AND status = 'running'`)
                    .run(JSON.stringify(r.output), JSON.stringify(r.grounding || null), r.synthetic ? 1 : 0, r.provider, r.model, r.fallbackUsed ? 1 : 0, attempts, r.usage.input, r.usage.output, r.cost,
                        r.serviceTier || null, Number(r.savedUsd) || 0,
                        r.route ? r.route.key : null, r.route ? r.route.version : null, r.explain ? JSON.stringify(r.explain) : null, iso(clock.now()), id);
                if (!d.changes) return d;
                await flushRequests();
                // The run's hold on the person's cap becomes what it spent, in the same commit as its end (12-24). A capped
                // physical run's settled attempts already moved their charge from the hold: what is left goes back.
                if (spendConsents && ctx.paidBy === 'consent') await spendConsents.settle(id, ctx.runJti || id, ctx.personSubject, ctx.spendService, physicalBudget ? 0 : consentSpend, { held: false });
                if (r.citations.length) await addCitations(id, r.citations, 'workflow');
                // The owed settle commits with the run it pays for. A batch answer's must be kept: a service with no queue
                // refuses it, and nothing of the finish commits.
                if (prepared) await credit.stageSettlement(prepared, { durable: batchSettle });
                await events.runChanged(await getRow(id));
                if (batchSettle) {
                    try { afterCommit = await accountAnswered(); }
                    catch (aerr) { accounted = aerr; throw aerr; }
                }
                return d;
            }).catch((txErr) => {
                // Nothing of a batch answer's finish committed: the replay settles the same answer again.
                if (batchSettle) { const e = accounted || txErr; e.batchUncommitted = true; throw e; }
                throw txErr;
            });
            // Cancelled while finishing: Stop wrote the run's end first. The failure path below settles what the run
            // measured on the cancelled run, once, and turns its hold on the person's cap into that spend (12-24).
            if (!done.changes) throw new AiError(409, 'run.cancelled', 'cancelled while finishing');
            // Counted once: a step below that throws sends the run down the failure path, which must not count it again.
            if (spendConsents && ctx.paidBy === 'consent') taskSpendCounted = true;
            // The settle committed with the success state: a later failure delivers it, never stages another.
            staged = prepared && !prepared.exceeded ? prepared : null;
            if (afterCommit) await afterCommit();
            // One settle for the request, with the four token counts, the answering card, the supply cost and
            // every attempt, told to Billing now it has committed. A failure never turns the answer into an error:
            // the staged row stays queued for the outbox.
            const settled = credit && !batchSettle ? await sendCredits(credit, prepared) : null;
            // A self-key run has no reservation and no tier hold; if it fell back to the network, its usage is still
            // recorded (the fallback is named in explain). A run that used the person's own key spends nothing here.
            if (!batchSettle && r.provider && (reserved || (opts.self_subject && !usedOwnKey))) await quotas.account(ctx, reserved, { provider: r.provider, model: r.model, tokensIn: r.usage.input, tokensOut: r.usage.output, tokensCached: r.usage.cached, cost: r.cost, attempts: logged, runId: id, traceId: row.trace_id, hold });
            // Plan E5: the free tokens this run spent go on its allowance (or its shared device counter) and on the
            // per-minute velocity buckets. A failure here is logged, never allowed to fail an answer already made.
            // A free speech line is counted by its own share, not as tokens (server/speech-free.js).
            speechAnswered = true;
            if (abuse && ctx.abuse && !usedOwnKey && !String(r.provider || '').startsWith('byo:')) {
                try { await abuse.record({ admission: ctx.abuse, tokens: ctx.speechFree ? 0 : personTokens(input, r.usage), inputHash: row.input_hash }); }
                catch (err) { log.warn(`[runs] ${id}: the abuse counters were not written: ${err && err.message}`); }
            }
            // The record of the run (L40): the tokens with the cache apart, the money and who paid. A batch answer's
            // record, receipt and budget counts committed with its run (accountAnswered).
            if (!batchSettle) {
                const finishedRun = await getRow(id);
                const timing = { latencyMs: require('./exchange/timing').durationMs(finishedRun.started_at, finishedRun.finished_at),
                    ttftMs: firstDeltaAt === null ? null : Math.max(0, firstDeltaAt - startedAt) };
                const published = await publishUsage({ row: finishedRun, outcome: 'succeeded', usage: r.usage, provider: r.provider, model: r.model, attempts, streamed, firstDeltaAt, workflow: wf, calls: measuredCalls(logged), balanceCharge: prepared && !prepared.exceeded ? settled?.charge_nano_usd ?? null : undefined, ...timing });
                // The receipt of the answer (server/exchange/receipts.js): the offer, the price, the tokens, the cache,
                // the latency, why the router chose it, the fallbacks it would have used, the payer and the privacy label.
                await writeReceipt({
                    row: finishedRun, explain: r.explain, usage: r.usage, provider: r.provider, model: r.model,
                    ...timing, money: published && published.money, payer: published && published.payer,
                });
                // What the run spent goes on the budget of its run token (Codes C3): the same tokens and cost the
                // quota accounting counts, so the next request of a run over its budget is refused.
                if (runBudgets && ctx.runJti) await runBudgets.add(ctx.runJti, { tokens: r.usage.input + r.usage.output, cost: r.cost });
            }
            if (r.fallbackUsed) await registry.audit('system', 'run.fallback', 'run', id, { trace: row.trace_id, metadata: { workflow: row.workflow_key, provider: r.provider, route: r.route && r.route.key } });
            // Output shaped by someone's preferences, or kept for nobody (history off), is never cached for reuse.
            // A workflow's own rule may keep an answer out too (hooks.js CACHE_KEEP: a guest's refused or empty answer).
            const keepOut = CACHE_KEEP[wf.key] && !CACHE_KEEP[wf.key].output(r.output);
            if (scope && row.cache_key && !r.synthetic && wf.cache_mode !== 'none' && preferences.history !== false && !preferenceLines(preferences) && !keepOut) {
                await cache.put({ key: row.cache_key, scope, privacy: wf.cache_mode, workflowKey: wf.key, workflowVersion: wf.version, templateVersion: row.template_version, routeKey: row.route_key, routeVersion: row.route_version, model: r.model, inputHash: row.input_hash, output: r.output, runId: id, ttlSec: wf.cache_ttl_sec || config.runs.defaultCacheTtlSec });
            }
        } catch (err) {
            const interrupted = shuttingDown && controller.signal.aborted;
            const cancelled = !interrupted && (controller.signal.aborted || (err && err.code === 'run.cancelled'));
            let code = interrupted ? 'run.interrupted' : cancelled ? 'run.cancelled' : (err instanceof AiError ? err.code : 'run.internal');
            let detail = interrupted ? 'the service shut down while this run was in progress' : cancelled ? 'cancelled' : (err instanceof AiError ? err.detail : 'internal error');
            // A service naming a person may draw only their free allowance. When that is spent and the service has no
            // budget of its own, say so plainly (402) instead of "no provider could answer": the person's Balance is
            // never touched for a run they did not start themselves.
            const tried = err instanceof AiError && err.extra && Array.isArray(err.extra.tried) ? err.extra.tried : [];
            const payerSkipped = tried.some((t) => t && t.skipped === 'payer_required');
            // 11-17: when the free sources were skipped because none of them can do this run (it needs tools, say), the
            // person's allowance is not spent: say what is true, still a 402 so products offer the other ways.
            const freeIncapable = tried.some((t) => t && t.skipped === 'free_provider_not_allowed');
            // 12-13 (Codex's Gemma 4 26B check): a model outside the free providers answered "the allowance is spent" with
            // nothing spent, because that refusal arrives as billing.payer_required too. When every candidate was one the
            // free tier cannot use, no allowance was ever in play: it is the free tier that cannot take it. (With a free
            // candidate among them, billing.payer_required still means the allowance is spent.)
            // A pinned offer (a voice, an exact model) names its skip in the explain's candidates instead (12-28: every voice
            // line was answered "allowance spent" while nothing was spent).
            const exactSkips = err instanceof AiError && err.extra && err.extra.explain && err.extra.explain.objective === 'exact'
                ? (err.extra.explain.candidates || []) : [];
            const exactFreeIncapable = exactSkips.length > 0 && exactSkips.every((c) => String(c.excluded_reason || '').split(',').includes('free_provider_not_allowed'));
            const onlyFreeIncapable = exactFreeIncapable || (tried.length > 0 && tried.every((t) => t && t.skipped === 'free_provider_not_allowed'));
            if (ctx.personPays === false && ctx.personSubject && !ctx.serviceBudgeted && (freeIncapable || exactFreeIncapable) && !payerSkipped
                && (code === 'provider.unavailable' || (code === 'billing.payer_required' && onlyFreeIncapable))) {
                code = 'ai.free_unavailable';
                detail = 'No free model can take this run right now (the ones that can do what it needs are outside the free tier), and the calling service has no budget to cover it. Add a key for the person, use their own computer, or pick a model their Balance pays for.';
            } else if (ctx.personPays === false && ctx.personSubject && !ctx.serviceBudgeted
                && (code === 'billing.payer_required' || (code === 'provider.unavailable' && payerSkipped))) {
                code = 'ai.allowance_spent';
                detail = `The free AI allowance for ${ctx.personSubject} is spent, and the calling service has no budget to cover this run. Add a key for the person, or wait for the allowance to reset.`;
            }
            // They said yes to this service (12-11): the product asks again with pay: 'person' and their Vibes pay.
            if (ctx.spendConsentOn && ctx.personPays === false && (code === 'ai.allowance_spent' || code === 'ai.free_unavailable')) {
                detail = `${detail} They let this service spend their Vibes: ask again with pay: 'person'.`;
            }
            // 12-28: Balance could not pay (too low, no whole price, or not usable on this server): the one sentence names a
            // model our own nodes serve free for everyone, so the next call works (server/providers/free-chat.js). An Exchange
            // key's run while payments are closed is told so, with the free models it may call now and where the list is; a
            // Billing that is only slow or down for a moment keeps its own sentence (credits.js tokenRefused).
            if (!cancelled && !interrupted) detail = await withFreeModel(registry, code, detail, { key: ctx.exchangeKey || null, paymentsClosed: Boolean(err && err.paymentsClosed) });
            if (!(err instanceof AiError) && !cancelled) log.error(`[runs] ${id} crashed: ${err && err.stack || err}`);
            // ai.resting's detail is the one sentence products show; its tries and Retry-After live in the problem body
            // and the explain, never appended to that sentence. So is a Balance refusal's (12-28), and free speech's (its reset
            // and cheaper voice are in the explain, server/speech-free.js).
            const extra = err instanceof AiError && err.extra && err.code !== 'ai.resting' && !BALANCE_CANNOT_PAY.has(err.code) && !(err.extra.explain && err.extra.explain.speech_free) ? JSON.stringify(err.extra).slice(0, 2000) : null;
            // A capped physical run's spend, attempts and disclosure are its attempt ledger's.
            const physical = physicalBudget ? await physicalBudget.summary() : null;
            const failureExplain = err instanceof AiError && err.extra?.explain ? err.extra.explain : null;
            const explain = physical ? JSON.stringify({ ...failureExplain, physical_cost: physical.disclosure })
                : failureExplain ? JSON.stringify(failureExplain) : null;
            // logRequest captures each attempt before its asynchronous insert. The same snapshot backs
            // the terminal run, receipt and accounting even when workflow validation rejected the answer.
            const viewerReply = row.workflow_key === 'live.viewers.reply';
            const usage = { input: 0, output: 0, reasoning: 0, cached: 0, cache_write: 0 };
            let cost = 0;
            for (const attempt of physical ? [] : logged) {
                if (!['ok', 'error', 'timeout', 'cancelled'].includes(attempt.status)) continue;
                if (viewerReply && (attempt.tokens_estimated || attempt.synthetic)) continue;
                usage.input += Number(attempt.tokens_in) || 0;
                usage.output += Number(attempt.tokens_out) || 0;
                usage.reasoning += Number(attempt.tokens_reasoning) || 0;
                usage.cached += Number(attempt.tokens_cached) || 0;
                usage.cache_write += Number(attempt.tokens_cache_write) || 0;
                cost += Number(attempt.cost_usd) || 0;
            }
            if (physical) {
                Object.assign(usage, physical.usage);
                cost = physical.cost;
                attempts = physical.disclosure.attempts;
            }
            const measured = usage.input > 0 || usage.output > 0 || cost > 0;
            const lastAttempt = logged.filter(e => e.status !== 'skipped').at(-1);
            const provider = lastAttempt?.provider_key || null;
            const model = lastAttempt?.model_key || null;
            // A batch answer whose finish did not commit: nothing was written, and the batcher's replay settles the
            // same answer again.
            if (err && err.batchUncommitted) throw err;
            // A failure that may pass (Billing or the database unavailable) commits nothing: the batcher settles the
            // same answer again on its replay. A refusal (a 4xx) settles what was measured.
            if (settleCancelled && !(err instanceof AiError && err.status < 500)) throw err;
            const failExplain = failureExplain;
            // Balance: nothing reached a provider (or it failed before the first token) releases the hold; an abort or a
            // failure after tokens streamed settles the partial usage it did produce. The settle is worked out here,
            // before the terminal transaction (preparing writes nothing and tells Billing nothing), and staged in it.
            let prepared = null;
            let unstaged = null;
            let releaseHold = false;
            if (credit && credit.holdId && !credit.settled && !credit.released) {
                const streamedOut = Math.ceil(credit.streamedChars / 4);
                // A live viewer reply pays only for accepted answers (no synthetic or estimated one, as its usage above):
                // its finished steps count at their accepted part, so a reply nothing accepted gives its hold back.
                const planned = viewerReply ? credit.acceptedNano : credit.plannedNano;
                const spent = measured || streamedOut > 0 || (!viewerReply && logged.some(e => e.status === 'ok'))
                    || (planned != null && planned > 0n);
                if (spent) {
                    try {
                        prepared = await prepareCredits(credit, {
                            usage: viewerReply ? usage : { ...usage, input: Math.max(usage.input, credit.inputTokens), output: Math.max(usage.output, streamedOut) },
                            costUsd: cost, explain: failExplain, logged, acceptedOnly: viewerReply,
                            startedAt: row.started_at || iso(clock.now()), endedAt: iso(clock.now()),
                        });
                    } catch (perr) {
                        // Inside a batch answer's finish nothing commits without its settle: the replay settles it again.
                        if (batchSettle) throw perr;
                        unstaged = perr;
                    }
                } else releaseHold = true;
            }
            let owes = Boolean(prepared && !prepared.exceeded);
            // What a run that ended without an answer still owes and records: its receipt, the settle charge, its usage
            // record, the quota counts and its run token's budget. inTx: a batch answer's, inside the transaction of its
            // terminal write, strictly (a failure commits nothing); what reaches another service is returned, to run once
            // that transaction has committed. settled: Billing's answer to a settle told before (an ordinary run).
            const accountFailed = async (finished, inTx, settled = null) => {
                const money = settled && settled.charge_nano_usd != null ? { charged_usd: Number(settled.charge_nano_usd) / 1e9 } : null;
                await writeReceipt({ row: finished, explain: parseJson(explain, null), usage, money, strict: inTx });
                // What the settle charged their Balance: Billing's answer, else the charge of the staged body (Billing
                // hears of a batch answer's after the commit). None when the hold was released, or when the route cost
                // more than the customer was charged.
                const chargedNano = owes && !credit.released ? settleChargeNano(credit, prepared, settled) : 0n;
                // A failed or cancelled run their yes paid for goes on the task and day totals too (12-24), so the next
                // run of the task gets only what is left of the cap: the run's own cost, or what the settle charged for
                // the streamed output when the request log has no cost for it (counted with the cap's margin: high,
                // never low). That replaces the hold the run took when it was admitted, once, also when Stop wrote its
                // end first; until then the hold still counts (its run ended less than ten minutes ago), so the cap is
                // never short. A run that spent nothing gives its whole hold back. A cancelled batch run's answer is
                // counted however its hold went (its one claim makes it once). Inside a batch answer's transaction
                // the write is strict: a failure commits nothing.
                // A capped physical run adds nothing here: each settled attempt already moved its exact charge from the
                // hold onto both totals, so only what is left goes back.
                if (spendConsents && ctx.paidBy === 'consent' && !taskSpendCounted) {
                    const taskCost = physical ? 0 : Math.max(cost, Number(finished.cost_usd) || 0, Number(chargedNano) / 1e9);
                    const held = settleCancelled ? false : !ctx.runJti;
                    if (inTx) await spendConsents.settle(id, ctx.runJti || id, ctx.personSubject, ctx.spendService, taskCost, { held });
                    else {
                        try { await db.tx(() => spendConsents.settle(id, ctx.runJti || id, ctx.personSubject, ctx.spendService, taskCost, { held })); }
                        catch (e) { log.warn(`[runs] ${id}: the task spend was not written: ${e && e.message}`); }
                    }
                    taskSpendCounted = true;
                }
                // A run that broke still spent: its record says what it cost and who paid (L40), and what Billing charged
                // when it has answered.
                await publishUsage({ row: finished, outcome: finished.status,
                    usage, provider, model, attempts,
                    streamed, firstDeltaAt, workflow: wf, calls: measuredCalls(logged, { skipEstimated: viewerReply }), strict: inTx,
                    balanceCharge: owes && !inTx ? settled?.charge_nano_usd ?? null : undefined });
                // Account the spent tokens/cost as before, but always roll up the finished attempts (the failed
                // ones included) into provider_stats_daily/placement_state: a run that answered nothing still
                // tells the router a provider was unhealthy.
                // Ambiguous failures settle (10:56): attempts reached providers, so a zero spend
                // is not proof of no charge -- the hold settles at spent and stays reconcilable.
                // Confirmed non-dispatch never reaches here (all-skipped accounts nothing and
                // the finally above releases the hold).
                const quota = reserved && logged.some((e) => e.status !== 'skipped')
                    ? await quotas.account(ctx, reserved, { provider: 'mixed', model: '', tokensIn: usage.input, tokensOut: usage.output, tokensCached: usage.cached, cost, attempts: logged, writeUsage: measured, runId: id, traceId: row.trace_id, hold, ...(inTx ? { deferTiers: true } : {}) })
                    : null;
                // A run that broke still spent (a refused turn, a half-written answer): it goes on the budget too.
                if (runBudgets && ctx.runJti) await runBudgets.add(ctx.runJti, { tokens: usage.input + usage.output, cost });
                return async () => {
                    if (quota && quota.settleTiers) await quota.settleTiers();
                };
            };
            const releaseCredit = async () => {
                try { await credit.release(); }
                catch (cers) { log.warn(`[credits] ${id} ${cers && cers.code || 'release'}: ${cers && cers.message}`); }
            };
            if (batchSettle) {
                // The terminal write (or a cancelled run's one claim), its request rows, its owed settle and its
                // accounting commit together, or nothing does: the batcher's replay then settles the same answer again.
                // A run some other settle already finished, or claimed, is left alone and charged nothing more.
                let after = null;
                const finished = await db.tx(async () => {
                    let wrote = 0;
                    let changed = false;
                    if (settleCancelled) {
                        wrote = (await db.prepare(`UPDATE runs SET attempts = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?, provider_key = ?, model_key = ?
                            WHERE id = ? AND status = 'cancelled' AND attempts = 0`).run(Math.max(1, attempts), usage.input, usage.output, cost, provider, model, id)).changes;
                    } else {
                        const f = await db.prepare(`UPDATE runs SET status = ?, error_code = ?, error_detail = ?, attempts = ?, explain = COALESCE(?, explain),
                            tokens_in = ?, tokens_out = ?, cost_usd = ?, provider_key = ?, model_key = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')`)
                            .run(cancelled ? 'cancelled' : 'failed', code, extra ? `${detail} ${extra}` : detail, attempts, explain,
                                usage.input, usage.output, cost, provider, model, iso(clock.now()), id);
                        changed = Boolean(f.changes);
                        wrote = f.changes || (await db.prepare(`UPDATE runs SET attempts = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?, provider_key = ?, model_key = ?
                            WHERE id = ? AND status = 'cancelled' AND attempts = 0`).run(Math.max(1, attempts), usage.input, usage.output, cost, provider, model, id)).changes;
                    }
                    if (!wrote) return null;
                    await flushRequests();
                    if (owes) await credit.stageSettlement(prepared, { durable: true });
                    const terminal = await getRow(id);
                    if (changed) await events.runChanged(terminal);
                    after = await accountFailed(terminal, true);
                    return terminal;
                });
                if (finished) {
                    if (prepared) await sendCredits(credit, prepared);
                    else if (releaseHold) await releaseCredit();
                    if (after) await after();
                }
                return;
            }
            // The terminal state commits with its settle. When the settle cannot be staged (a repeat of the fault that
            // rolled back the success transaction), the savepoint drops only the settle: the run still ends, and its
            // hold is released below rather than left running with nothing durable to settle.
            const finished = await db.tx(async () => {
                const f = await db.prepare(`UPDATE runs SET status = ?, error_code = ?, error_detail = ?, attempts = ?, explain = COALESCE(?, explain),
                    tokens_in = ?, tokens_out = ?, cost_usd = ?, provider_key = ?, model_key = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')`)
                    .run(cancelled ? 'cancelled' : 'failed', code, extra ? `${detail} ${extra}` : detail, attempts, explain,
                        usage.input, usage.output, cost, provider, model, iso(clock.now()), id);
                let wrote = f.changes;
                if (!f.changes) {
                    wrote = (await db.prepare(`UPDATE runs SET attempts = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?, provider_key = ?, model_key = ?
                        WHERE id = ? AND status = 'cancelled'`).run(attempts, usage.input, usage.output, cost, provider, model, id)).changes;
                    // A cancellation committed first: it keeps its error and completion time, and a capped physical
                    // run's explain still discloses its attempt ledger.
                    if (wrote && physical) await db.prepare("UPDATE runs SET explain = ? WHERE id = ? AND status = 'cancelled'").run(explain, id);
                }
                if (wrote) {
                    await flushRequests();
                    if (owes) {
                        try { await db.tx(() => credit.stageSettlement(prepared)); }
                        catch (serr) { unstaged = serr; }
                    }
                    // A max_cost_usd cap that clamped the staged charge is what the run cost.
                    if (owes && !unstaged && credit.cappedNano != null) {
                        await db.prepare('UPDATE runs SET cost_usd = ? WHERE id = ?').run(Number(credit.cappedNano) / 1e9, id);
                    }
                }
                const terminal = await getRow(id);
                if (f.changes) await events.runChanged(terminal);
                return { terminal, wrote };
            });
            // A run that something else already ended is left alone and charged nothing here: a successful run is
            // never settled again by a later bookkeeping error (the settle its success staged is delivered, never a
            // second), and a run a restart marked run.interrupted (recoverInterrupted) is never charged, whatever its
            // old worker still received; a batch item sends its prompt again and that answer is the one charged. Only a
            // cancelled run settles what it measured.
            if (!finished.wrote) {
                if (staged) await sendCredits(credit, staged);
                return;
            }
            let settled = null;
            if (unstaged) {
                log.error(`[credits] ${id}: no durable settlement could be staged; releasing hold ${credit.holdId} uncharged: ${unstaged && unstaged.message}`);
                prepared = null;
                owes = false;
                await releaseCredit();
            } else if (prepared) settled = await sendCredits(credit, prepared);
            else if (releaseHold) await releaseCredit();
            const after = await accountFailed(finished.terminal, false, settled);
            if (after) await after();
        } finally {
            inflight.delete(id);
            // A line the provider answered is spent even when the run then failed (an empty audio, a late error): it was billed.
            if (speechHold) await speechHold.settle(speechAnswered || logged.some((e) => e && e.operation === 'speak' && e.status === 'ok'))
                .catch((e) => log.warn(`[runs] ${id}: the free speech hold was not settled: ${e && e.message}`));
        }
    }

    /** Wait for a run to reach a terminal state, up to ms. */
    async function wait(created, ms) {
        if (!created.promise || ms <= 0) return await get(created.run.id);
        let timer;
        await Promise.race([created.promise, new Promise((r) => { timer = setTimeout(r, Math.min(ms, config.runs.maxWaitMs)); timer.unref?.(); })]);
        clearTimeout(timer);
        return await get(created.run.id);
    }

    function assertOwner(row, principal, adminCap, principalHas) {
        const s = principal.subject;
        if (row.requester_type === s.type && row.requester_id === s.id) return;
        if (adminCap && principalHas && principalHas(adminCap)) return;
        throw new AiError(404, 'run.not_found', 'no such run');   // do not reveal other callers' runs
    }

    async function cancel(id, principal, { trace = null, principalHas } = {}) {
        const row = await getRow(id);
        if (!row) throw new AiError(404, 'run.not_found', 'no such run');
        assertOwner(row, principal, 'ai.workflow.manage', principalHas);
        if (TERMINAL.has(row.status)) throw new AiError(409, 'run.terminal', `run is already ${row.status}`);
        const h = inflight.get(id);
        // The active worker owns the measured attempts. Let it commit the status and usage
        // together before either the cancelling client or a poller sees the terminal result.
        if (row.status === 'running' && h) {
            if (h.controller.signal.aborted) throw new AiError(409, 'run.terminal', 'run cancellation is already in progress');
            h.controller.abort();
            await h.promise;
            const finished = await get(id);
            if (finished.status !== 'cancelled') throw new AiError(409, 'run.terminal', `run is already ${finished.status}`);
            await registry.audit(principal.sub, 'run.cancel', 'run', id, { trace, metadata: { from: row.status, changed: 1 } });
            return finished;
        }
        // BA3: a run that has not been handed to a provider yet leaves its batch queue first (one statement, so the
        // batcher cannot take it at the same moment): the provider is never given work for a run nobody will read,
        // and the cancel says it was not charged. An item that is being sent (it has its provider batch already) or
        // was sent stays: the provider may take it or has it, its answer is settled on the cancelled run and charged
        // (completeBatch), and the cancel says so. A lookup that fails is never read as "no batch item": nothing is
        // changed, so nobody is told work was not charged when it may be, and the caller may ask again.
        let unsent = [];
        let batched = null;
        try {
            unsent = await db.prepare("DELETE FROM batch_queue WHERE run_id = ? AND status = 'queued' AND job_id IS NULL RETURNING id").all(id) || [];
            if (!unsent.length) batched = await db.prepare("SELECT id FROM batch_queue WHERE run_id = ? AND status IN ('queued', 'submitted', 'settling') LIMIT 1").get(id);
        } catch (err) {
            log.warn(`[runs] ${id}: the cancel could not read the batch queue: ${(err && err.message) || err}`);
            throw new AiError(503, 'run.cancel_unavailable', 'Could not tell whether this run was already sent to the provider, so nothing was cancelled. Try again.', { retry_after_seconds: QUEUE_RETRY_AFTER_S });
        }
        const r = await markCancelled(id, unsent.length ? BATCH_UNSENT_DETAIL : 'cancelled by caller');
        const batch = unsent.length ? 'unsent' : (batched && r.changes ? await tellBatch(id) : null);
        await registry.audit(principal.sub, 'run.cancel', 'run', id, { trace, metadata: { from: row.status, changed: r.changes, ...(batch ? { batch } : {}) } });
        return await get(id);
    }

    /**
     * A batch run cancelled while its item was claimed for a send or was with the provider: the run is cancelled
     * first, so a send that fails from now on drops the item (the batcher's releaseDispatch) instead of sending it
     * again. What became of the item then says what the cancel tells: given back (removed here) or dropped is
     * unsent; still claimed is being sent; taken or answered is sent. Anything else (re-routed, failed uncharged) or a
     * read that fails leaves the plain detail.
     */
    async function tellBatch(id) {
        try {
            const back = await db.prepare("DELETE FROM batch_queue WHERE run_id = ? AND status = 'queued' AND job_id IS NULL RETURNING id").all(id) || [];
            const item = back.length ? null : await db.prepare('SELECT status, job_id FROM batch_queue WHERE run_id = ? ORDER BY created_at DESC LIMIT 1').get(id);
            const told = !item ? 'unsent'
                : item.status === 'queued' && item.job_id ? 'sending'
                : ['submitted', 'settling', 'succeeded'].includes(item.status) ? 'sent' : null;
            if (!told) return null;
            const detail = told === 'unsent' ? BATCH_UNSENT_DETAIL : told === 'sending' ? BATCH_SENDING_DETAIL : BATCH_SENT_DETAIL;
            await db.prepare("UPDATE runs SET error_detail = ? WHERE id = ? AND status = 'cancelled' AND error_code = 'run.cancelled'").run(detail, id);
            return told;
        } catch (err) {
            log.warn(`[runs] ${id}: the cancel could not tell whether the batch work was sent: ${(err && err.message) || err}`);
            return null;
        }
    }

    /** The run is cancelled: a batch wait ends (its tier hold goes back), a queued or running run stops. */
    async function markCancelled(id, detail) {
        const h = inflight.get(id);
        const r = await db.tx(async () => {
            // Claim the actual queued state, not the status read before the batch lookup. No worker will end a
            // queued run's own records, so that terminal write and its notice must commit with the run's end.
            const at = iso(clock.now());
            const queued = await db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'run.cancelled', error_detail = ?, finished_at = ? WHERE id = ? AND status = 'queued'").run(detail, at, id);
            if (queued.changes) {
                if (onQueuedCancelled) await onQueuedCancelled(await getRow(id));
                return queued;
            }
            return db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'run.cancelled', error_detail = ?, finished_at = ? WHERE id = ? AND status = 'running'").run(detail, at, id);
        });
        if (!r.changes && TERMINAL.has((await getRow(id))?.status))
            throw new AiError(409, 'run.terminal', 'the run already finished');
        // An item that is being sent (it has its provider batch already) stays: the provider may take it.
        await db.prepare("DELETE FROM batch_queue WHERE run_id = ? AND status = 'queued' AND job_id IS NULL").run(id).catch(() => null);
        // A customer batch item whose run this was is cancelled with it, uncharged, so its batch can close
        // (server/batch/service.js closeCancelledRuns; the batch worker's tick does it too if this fails).
        if (batch && typeof batch.runCancelled === 'function') {
            await batch.runCancelled(id).catch((err) => log.warn(`[batch] ${id}: the batch item was not closed yet: ${err && err.message}`));
        }
        // Whoever waits on a batch run is released now, so a shutdown never waits for it; a submitted one
        // is settled by completeBatch when the provider answers, and stays cancelled.
        const waiting = deferred.get(id);
        const waited = deferred.delete(id);
        // The run waited for a batch answer that will never come to it: its tier hold goes back too (a submitted
        // one that the provider still answers is finished by completeBatch's rebuild, which admits its own hold).
        if (waiting && waiting.hold && tiers && tiers.release) await tiers.release(waiting.hold).catch(() => {});
        if (waiting) { waiting.resolveDone(); inflight.delete(id); }
        let executing = false;
        if (h) {
            h.controller.abort();
            const i = queue.indexOf(id);
            if (i >= 0) { queue.splice(i, 1); h.release(); }
            else executing = !waited;
        }
        // A run that will not run on (it waited in the queue or for a batch answer) ends here, so its hold on the
        // person's caps becomes what it spent here too (12-24); a running one settles it at its own end. So does a
        // batch run whose item the provider already has: completeBatch settles its answer on it, and until then
        // (or ten minutes after this end, if no answer comes) the hold keeps the cap from being spent twice.
        // A settle that fails leaves the hold to lapse ten minutes after the run's end (it spent nothing it did not log).
        const sent = r.changes && spendConsents
            ? await db.prepare("SELECT 1 AS n FROM batch_queue WHERE run_id = ? AND job_id IS NOT NULL AND status IN ('queued', 'submitted', 'settling') LIMIT 1").get(id).catch(() => null)
            : null;
        if (r.changes && !executing && !sent && spendConsents) {
            await settleHeldHold(id).catch((err) => log.warn(`[runs] ${id}: the stopped run's hold was not settled: ${(err && err.message) || err}`));
        }
        return r;
    }

    async function retry(id, principal, { trace = null, requestId = null, principalHas, shadowIngress = false, input: freshInput, authorizeWorkflow = null } = {}) {
        const row = await getRow(id);
        if (!row) throw new AiError(404, 'run.not_found', 'no such run');
        assertOwner(row, principal, 'ai.workflow.manage', principalHas);
        if (!['failed', 'cancelled'].includes(row.status)) throw new AiError(409, 'run.not_retryable', `only failed or cancelled runs can be retried (this one is ${row.status})`);
        const opts = parseJson(row.options, {});
        if (opts.strict_cost_cap_nano != null) throw new AiError(409, 'run.not_retryable', 'a capped run cannot be replayed as a new provider request');
        if (opts.input_retained === false) {
            // Recheck the caller's current workflow permission before creating any recovery run: ownership of the old
            // run alone must not let a token whose namespace access was narrowed recover it.
            if (authorizeWorkflow) authorizeWorkflow(row.workflow_key);
            if (freshInput === undefined) throw new AiError(409, 'run.input_not_retained', 'this run did not keep its input (inline media or a passthrough prompt); submit it again with the input');
            // Fresh input must match the original run's input binding exactly (same revision/content), so a recovery
            // can never swap in unrelated text under the same no-retention run.
            const binding = sha256(stableStringify(freshInput));
            if (!opts.input_binding || opts.input_binding !== binding) {
                throw new AiError(409, 'run.input_mismatch', 'fresh input does not match the original run input');
            }
            const chain = await db.prepare(`WITH RECURSIVE chain(id, retry_of) AS (
                SELECT id, retry_of FROM runs WHERE id = ?
                UNION ALL
                SELECT r.id, r.retry_of FROM runs r JOIN chain c ON r.id = c.retry_of
            ) SELECT id, retry_of FROM chain`).all(id);
            const root = (chain || []).find((r) => !r.retry_of);
            // Retention removes the root run and its budget row together. A surviving descendant must not start a
            // fresh budget: refuse orphaned recovery instead, with a new run as the caller's ordinary path.
            if (!root) throw new AiError(409, 'run.recovery_orphaned', 'the original run of this recovery is no longer available; submit fresh input as a new run');
            const rootId = String(root.id);
            const recoveryKey = `retry:${sha256(`${id}\n${binding}`).slice(0, 48)}`;
            // One cumulative recovery budget per original run, enforced atomically under an advisory lock so
            // concurrent callers and retries across the lineage cannot exceed the cap or create two children.
            // Every create attempt inside the transaction (db.tx may run it again) is collected in `pending`: only the
            // committed one is started; any other, and all of them on a rollback, give their tier hold back.
            const pending = [];
            let created;
            try {
                created = await db.tx(async () => {
                    await db.prepare('SELECT pg_advisory_xact_lock(hashtext(?)) AS locked').get(`run-recovery:${rootId}`);
                    const existing = await db.prepare('SELECT 1 AS x FROM runs WHERE requester_type = ? AND requester_id = ? AND idempotency_key = ?')
                        .get(principal.subject.type, principal.subject.id, recoveryKey);
                    if (!existing) {
                        await db.prepare(`INSERT INTO run_recovery_budgets (root_id, input_binding, used)
                            VALUES (?, ?, 0) ON CONFLICT (root_id) DO NOTHING`).run(rootId, binding);
                        const budget = await db.prepare('SELECT input_binding, used FROM run_recovery_budgets WHERE root_id = ? FOR UPDATE').get(rootId);
                        if (!budget || budget.input_binding !== binding) throw new AiError(409, 'run.input_mismatch', 'fresh input does not match the original run input');
                        if (Number(budget.used) >= MAX_FRESH_INPUT_RETRIES) {
                            throw new AiError(409, 'run.retry_limit', `a run without retained input can be retried with fresh input at most ${MAX_FRESH_INPUT_RETRIES} times`);
                        }
                        await db.prepare('UPDATE run_recovery_budgets SET used = used + 1 WHERE root_id = ?').run(rootId);
                    }
                    return await create({
                        workflow: row.workflow_key, version: row.workflow_version, input: freshInput,
                        target: parseJson(row.target, null) || undefined,
                        attribution: parseJson(row.attribution, null) || undefined, on_behalf_of: parseJson(row.on_behalf_of, null) || undefined,
                        route: opts.pinned_offer || undefined, idempotency_key: recoveryKey,
                        ...((row.task_key || opts.task_choice?.task?.name) ? { task: row.task_key || opts.task_choice.task.name } : {}),
                        ...(!opts.pinned_offer && opts.task_choice ? { choice: opts.task_choice.choice } : {}),
                        // Recovery keeps the original no-retention guarantee even through workflow or debug-setting changes.
                        options: { ...opts, cache: false, debug: false },
                    }, principal, { trace, requestId, retryOf: id, shadowIngress, forceNoRetention: true, pending });
                });
            } catch (err) {
                for (const p of pending) await p.discard();
                throw err;
            }
            for (const p of pending) {
                if (created.created && created.run && p.id === created.run.id && p.start) p.start();
                else await p.discard();
            }
            return created;
        }
        const task = row.task_key || opts.task_choice?.task?.name;
        // Two taps are one retry: the key counts the retries that ended, so a tap while one is on its way gets that one, and a
        // tap after it failed starts another. It runs on the workflow as it is now, like any new run.
        const ended = await db.prepare("SELECT COUNT(*) AS n FROM runs WHERE retry_of = ? AND status IN ('succeeded', 'failed', 'cancelled', 'cached')").get(id);
        return await create({
            idempotency_key: `retry:${id}:${Number(ended.n)}`,
            workflow: row.workflow_key, input: parseJson(row.input, {}), target: parseJson(row.target, null) || undefined,
            attribution: parseJson(row.attribution, null) || undefined, on_behalf_of: parseJson(row.on_behalf_of, null) || undefined,
            route: opts.pinned_offer || undefined,
            ...(task ? { task } : {}),
            ...(!opts.pinned_offer && opts.task_choice ? { choice: opts.task_choice.choice } : {}),
            options: { ...opts, cache: false },
        }, principal, { trace, requestId, retryOf: id, shadowIngress });
    }

    /**
     * AL3: one advisor call for a run that asked for it. The executor sends its transcript and a question;
     * the advice is a run of workflow ai.chat on a stronger pinned offer, so it carries the ordinary receipt,
     * quota and usage. At most policy.max_uses calls per run; each use lands in run_advisor_uses, the run's
     * explain and the run's receipt with the advice run, the model, the tokens and the cost. The advice text
     * is answered to the caller and never kept: the transcript is the executor's own context, not ours to store.
     */
    async function advise(id, body = {}, principal, { trace = null, principalHas } = {}) {
        const row = await getRow(id);
        if (!row) throw new AiError(404, 'run.not_found', 'no such run');
        assertOwner(row, principal, 'ai.workflow.manage', principalHas);
        const opts = parseJson(row.options, {});
        const policy = opts.advisor_policy;
        if (!policy || !policy.enabled) throw new AiError(403, 'advisor.not_enabled', 'this run did not ask for an advisor; send advisor: true when it is created');
        if (opts.strict_cost_cap_nano != null) throw new AiError(409, 'advisor.not_enabled', 'a capped run cannot buy advice outside its max_cost_usd');
        const transcript = advisor.transcript(body.transcript);
        const question = body.question == null ? '' : String(body.question).trim();
        if (question.length > 4000) throw new AiError(422, 'input.invalid', 'question is at most 4000 characters');
        const maxWords = body.max_words == null ? policy.max_words : body.max_words;
        if (!Number.isInteger(maxWords) || maxWords < advisor.MIN_WORDS || maxWords > policy.max_words) throw new AiError(422, 'input.invalid', `max_words must be an integer from ${advisor.MIN_WORDS} to ${policy.max_words} for this run`);
        const effort = body.effort == null ? policy.effort : body.effort;
        if (!advisor.EFFORTS.includes(effort)) throw new AiError(422, 'input.invalid', 'effort must be low|medium|high|max');
        const used = await advisorUsesOf(id);
        if (used.length >= policy.max_uses) throw new AiError(409, 'advisor.exhausted', `this run has used its ${policy.max_uses} advisor calls`);
        if (!pool) throw new AiError(503, 'route.unavailable', 'routing is not available on this service');
        const routeKey = row.route_key || 'default.chat';
        const route = await registry.resolveRoute(routeKey);
        if (!route || route.disabled) throw new AiError(503, 'route.unavailable', `route ${routeKey} is not available, so the advisor cannot be selected`);
        const person = subjectOf(row);
        // A developer app's run may only use what its own run could use: a sandbox app (or any app run no tier
        // budget governs) is limited to free and local capacity, so the advisor is chosen from those offers too.
        const appRun = principal.kind === 'app';
        const freeOnly = appRun && (principal.env === 'sandbox' || !(tiers && tiers.enabled));
        // The run's routing preset (a private preset, or data_policy 'private') travels with the advice: the advisor is
        // chosen only from offers the preset allows, and a private run whose route has no private offer is refused.
        const preset = opts.preset && opts.preset.policy && typeof opts.preset.policy === 'object' && Object.keys(opts.preset.policy).length
            ? { name: opts.preset.name || 'run preset', policy: opts.preset.policy } : null;
        const ctx = { requesterType: row.requester_type, requesterId: row.requester_id, ...(person ? { onBehalfOf: person } : {}), ...(opts.policy ? { contentPolicy: opts.policy } : {}), ...(appRun ? { appRun: true, freeOnly } : {}), ...(preset ? { presetPolicy: preset.policy, presetName: preset.name } : {}) };
        let offers = await pool.offers(route, 'chat', ctx);
        if (preset) {
            // Every rule of the preset (data policy, max_price, ceiling, floor, region, quantization), read the way the
            // router reads it at send time: the advisor is never an offer the advice run would then be refused on.
            const { order: allowed, excluded } = await pool.constrainOffers(offers, preset.policy);
            if (!allowed.length && preset.policy.max_price != null) {
                const refusal = exchangeConstraints.refusal({ policy: preset.policy, excluded });
                throw new AiError(400, refusal.code, refusal.detail, { max_price: refusal.max_price, lowest_price: refusal.lowest_price });
            }
            if (!allowed.length && preset.policy.data_policy) {
                const refusal = exchangeConstraints.privacyRefusal({ policy: preset.policy, excluded });
                throw new AiError(503, refusal.code, refusal.detail, { data_policy: refusal.data_policy });
            }
            offers = allowed;
        }
        // The model may be named on the advice call or once on the run's advisor policy; the call wins.
        const asked = body.model == null ? (policy.model || null) : String(body.model).trim();
        if (asked != null && !/^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(asked)) throw new AiError(422, 'input.invalid', 'model must be provider/model from GET /api/v1/routes');
        let chosen = null;
        let why = null;
        if (asked) {
            chosen = offers.find((o) => `${o.provider}/${o.model}` === asked) || null;
            if (!chosen) throw new AiError(422, 'advisor.model_unavailable', `${asked} is not offered for chat on route ${routeKey}; GET /api/v1/routes?operation=chat lists the offers`);
            why = 'the model the caller named';
        } else {
            // The owner's reviewer role default is the stronger model by policy. When the route cannot serve it,
            // the dearest offer the route can serve is the fallback, never the executor's own model if another exists.
            const defaults = await agentDefaults.get();
            const candidates = defaults.reviewer ? (defaults.reviewer.model ? [defaults.reviewer.model] : (defaults.reviewer.choice_order || [])) : [];
            chosen = candidates.map((m) => offers.find((o) => `${o.provider}/${o.model}` === m)).find(Boolean) || null;
            if (chosen) why = 'the reviewer role default';
            else {
                const scored = [];
                for (const o of offers) {
                    const cards = await pool.rateCardsFor(o.provider, o.model);
                    scored.push({ offer: o, price: cards && cards.out ? Number(cards.out.unit_price_usd) || 0 : 0 });
                }
                const executorKey = row.provider_key && row.model_key ? `${row.provider_key}/${row.model_key}` : null;
                const notSame = scored.filter((s) => `${s.offer.provider}/${s.offer.model}` !== executorKey);
                const list = notSame.length ? notSame : scored;
                list.sort((a, b) => b.price - a.price);
                chosen = list[0] && list[0].offer;
                why = 'the strongest offer on the run\'s route';
            }
        }
        if (!chosen) throw new AiError(503, 'advisor.model_unavailable', `no chat offer on route ${routeKey} can advise this run`);
        const built = advisor.messagesFor(transcript, question, maxWords);
        // The use is reserved under the run's advisor lock before the advice run is made, so two calls at once never
        // both pay for advice when one use is left: the second is refused here, before anything is charged. The
        // reservation (words still NULL) is filled in when the advice comes back and removed when it does not; one left
        // by a process that stopped mid-call lapses after twice the longest wait, once its advice run is no longer working.
        const reservation = `adv_${ids.ulid()}`;
        const lapsed = iso(clock.now() - 2 * (Number(config.runs.maxWaitMs) || 60000) - 60000);
        await db.tx(async () => {
            // One advisor counter per run, so two concurrent calls cannot make a fourth use.
            await db.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(`advisor:${id}`);
            await db.prepare(`DELETE FROM run_advisor_uses u WHERE u.run_id = ? AND u.words IS NULL AND u.created_at COLLATE "C" < ?
                AND NOT EXISTS (SELECT 1 FROM runs a WHERE a.id = u.advice_run_id AND a.status IN ('queued', 'running'))`).run(id, lapsed);
            const taken = await db.prepare('SELECT COUNT(*)::int n, COALESCE(MAX(seq), 0)::int top FROM run_advisor_uses WHERE run_id = ?').get(id);
            if ((Number(taken.n) || 0) >= policy.max_uses) throw new AiError(409, 'advisor.exhausted', `this run has used its ${policy.max_uses} advisor calls`);
            await db.prepare('INSERT INTO run_advisor_uses (id, run_id, seq, model, effort, created_at) VALUES (?, ?, ?, ?, ?, ?)')
                .run(reservation, id, (Number(taken.top) || 0) + 1, `${chosen.provider}/${chosen.model || 'default'}`, effort, iso(clock.now()));
        });
        const giveBack = async () => {
            try { await db.prepare('DELETE FROM run_advisor_uses WHERE id = ? AND words IS NULL').run(reservation); }
            catch (e) { log.warn(`[runs] ${id}: the advisor reservation was not given back: ${e && e.message}`); }
        };
        // The advice that came back fills the reservation (or is recorded again when it lapsed), and lands on the run's
        // explain and, when the run already has one, its receipt.
        const recordUse = async (done, cut) => {
            const cost = Number(done.usage && done.usage.cost_usd) || 0;
            const tokensIn = Number(done.usage && done.usage.tokens_in) || 0;
            const tokensOut = Number(done.usage && done.usage.tokens_out) || 0;
            // The offer may name only its provider (a stub or the host's own model leaves model null): the run's
            // provenance names the artifact that actually answered.
            const answeredModel = chosen.model || (done.provenance && done.provenance.model) || 'default';
            const entry = {
                run_id: id, use: 0, advice_run_id: done.id, model: `${chosen.provider}/${answeredModel}`, effort,
                tokens_in: tokensIn, tokens_out: tokensOut, cost_usd: cost, words: cut.count, created_at: iso(clock.now()),
            };
            await db.tx(async () => {
                await db.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(`advisor:${id}`);
                const filled = await db.prepare('UPDATE run_advisor_uses SET advice_run_id = ?, model = ?, effort = ?, tokens_in = ?, tokens_out = ?, cost_usd = ?, words = ?, created_at = ? WHERE id = ?')
                    .run(entry.advice_run_id, entry.model, entry.effort, entry.tokens_in, entry.tokens_out, entry.cost_usd, entry.words, entry.created_at, reservation);
                if (!Number(filled && filled.changes)) {
                    // The reservation lapsed while the advice ran: the advice was paid for, so the use is recorded all the same.
                    const top = Number((await db.prepare('SELECT COALESCE(MAX(seq), 0)::int top FROM run_advisor_uses WHERE run_id = ?').get(id)).top) || 0;
                    await db.prepare(`INSERT INTO run_advisor_uses (id, run_id, seq, advice_run_id, model, effort, tokens_in, tokens_out, cost_usd, words, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
                        .run(reservation, id, top + 1, entry.advice_run_id, entry.model, entry.effort, entry.tokens_in, entry.tokens_out, entry.cost_usd, entry.words, entry.created_at);
                }
                const latest = await getRow(id);
                const uses = await advisorUsesOf(id);
                entry.use = uses.findIndex((u) => u.advice_run_id === entry.advice_run_id) + 1 || uses.length;
                const explain = { ...(parseJson(latest.explain, {}) || {}), advisor: advisor.summary(uses, advisorPolicyOf(latest.options)) };
                await db.prepare('UPDATE runs SET explain = ? WHERE id = ?').run(JSON.stringify(explain), id);
            });
            // The run may have finished before this call: its receipt is already written, so add the same block to it.
            // A run that finishes after this call picks the uses up in writeReceipt.
            try {
                if (receipts) {
                    const existing = await receipts.forRun(id);
                    if (existing) {
                        const uses = await advisorUsesOf(id);
                        await receipts.record({ ...existing, advisor: advisor.summary(uses, policy) }, {
                            requester: { type: row.requester_type, id: row.requester_id },
                            owner: person ? { type: 'user', id: person } : null,
                        });
                    }
                }
            } catch (err) {
                log.warn(`[runs] ${id}: the receipt did not take the advisor use: ${err && err.message}`);
            }
            return entry;
        };
        let created = null;
        let pending = false;
        let done;
        let cut;
        try {
            created = await create({
                workflow: 'ai.chat',
                input: { system: built.system, messages: built.messages },
                route: { provider: chosen.provider, model: chosen.model },
                effort,
                // The adult tier's floor travels with the advice: an uncensored run's transcript is only sent
                // to an uncensored offer, and the child run passes the same 18+ admission.
                ...(opts.policy ? { policy: opts.policy } : {}),
                // The same preset rides the child run, so the router checks the pinned offer against it again at send time.
                ...(preset ? { preset } : {}),
                ...(row.on_behalf_of ? { on_behalf_of: parseJson(row.on_behalf_of, null) } : {}),
                ...(row.attribution ? { attribution: parseJson(row.attribution, null) } : {}),
                options: { cache: false },
            }, principal, { trace, advisorInternal: true, taskParent: id });
            await db.prepare('UPDATE run_advisor_uses SET advice_run_id = ? WHERE id = ?').run(created.run.id, reservation);
            done = await wait(created, config.runs.maxWaitMs);
            if (done && !TERMINAL.has(done.status)) {
                // The wait ended before the advice run did. It is still working and is paid for when it answers, so the
                // use stays taken (the same call sent again is refused, never paid twice) and is recorded, or given back
                // when the advice run fails or is stopped, once it ends.
                const late = Promise.resolve(created.promise).then(async () => {
                    const end = await get(created.run.id);
                    if (end && !TERMINAL.has(end.status)) return;   // still working (a provider batch): it lapses once it ends
                    const lateCut = end && ['succeeded', 'cached'].includes(end.status) ? advisor.words(end.output && end.output.text, maxWords) : null;
                    if (lateCut && lateCut.text) await recordUse(end, lateCut);
                    else await giveBack();
                }).catch((e) => log.warn(`[runs] ${id}: the late advice was not recorded: ${e && e.message}`))
                    .finally(() => lateAdvice.delete(late));
                lateAdvice.add(late);
                pending = true;
                throw new AiError(504, 'advisor.timeout', 'the advice was not back in time; this use stays counted while its advice run works, and is given back if that run fails');
            }
            if (!done || ['failed', 'cancelled'].includes(done.status)) throw new AiError(502, 'advisor.failed', (done && done.error && done.error.detail) || 'the advisor run did not answer');
            cut = advisor.words(done.output && done.output.text, maxWords);
            if (!cut.text) throw new AiError(502, 'advisor.empty', 'the advisor answered with no advice');
        } catch (err) {
            // No advice came back: the use is given back, so the run can still ask.
            if (!pending) await giveBack();
            throw err;
        }
        const entry = await recordUse(done, cut);
        return {
            run_id: id, use: entry.use, max_uses: policy.max_uses, max_words: maxWords, advice: cut.text, why,
            model: entry.model, effort, usage: { tokens_in: entry.tokens_in, tokens_out: entry.tokens_out, cost_usd: entry.cost_usd },
            advice_run_id: entry.advice_run_id, receipt_id: `rcpt_${String(id).replace(/^run_/, '')}`,
        };
    }

    async function list(principal, { status, workflow, target, limit = 50, before, all = false, viewer = undefined, gate = true } = {}) {
        const where = [];
        const args = [];
        if (!all) { where.push('requester_type = ? AND requester_id = ?'); args.push(principal.subject.type, principal.subject.id); }
        if (status) { where.push('status = ?'); args.push(status); }
        if (workflow) { where.push('workflow_key = ?'); args.push(workflow); }
        if (target) { where.push('target_key = ?'); args.push(target); }
        if (before) { where.push('id < ?'); args.push(before); }
        const rows = await db.prepare(`SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(200, Number(limit) || 50));
        if (!gate) return rows.map(decode);
        return await Promise.all(rows.map(async (r) => await gateRun(decode(r), viewer !== undefined ? viewer : rowMediaViewer(r), r)));
    }

    // The person's Action Center and receipt never receive raw input, trace or idempotency identifiers.
    // The retained input hash is used internally to derive an opaque work identity.
    const PERSON_COLUMNS = `id, workflow_key, workflow_version, status, on_behalf_of, output, error_code, error_detail,
        provider_key, model_key, cost_usd, tokens_in, tokens_out, attempts, created_at, started_at, finished_at,
        synthetic, cached_from, retry_of, citations_count, requester_type, requester_id, input_hash, target_key`;

    /**
     * A person's runs for the Action Center: on_behalf_of is that user. Everything still queued/running, then the
     * terminal ones updated since `since`; newest updated first, before the hub groups and counts them.
     */
    async function listOnBehalfOf(subject, { since = null, limit = 50, exceptWorkflows = [] } = {}) {
        const where = ["on_behalf_of IS NOT NULL", "on_behalf_of::jsonb->>'type' = 'user'", "on_behalf_of::jsonb->>'id' = ?"];
        const args = [subject];
        where.push("NOT (requester_type = 'service' AND ((workflow_key = 'ai.speak' AND requester_id IN ('chat', 'network', 'svc:chat', 'svc:network')) OR (workflow_key = 'blog.draft_post' AND requester_id IN ('blog', 'svc:blog') AND COALESCE(COALESCE(input, '{}')::jsonb->>'tone', '') = 'Plain and specific. Say what changed and stop. First person plural.' AND COALESCE(COALESCE(input, '{}')::jsonb->>'audience', '') = 'OpenVibe members and contributors, many on a phone')))");
        const except = (Array.isArray(exceptWorkflows) ? exceptWorkflows : []).filter((k) => /^[a-z][a-z0-9_.-]{0,80}$/.test(k)).slice(0, 20);
        if (except.length) { where.push(`workflow_key NOT IN (${except.map(() => '?').join(', ')})`); args.push(...except); }
        if (since != null) {
            where.push("(status IN ('queued', 'running', 'waiting') OR COALESCE(finished_at, started_at, created_at) >= ?)");
            args.push(iso(since));
        }
        const rows = await db.prepare(`SELECT ${PERSON_COLUMNS} FROM runs WHERE ${where.join(' AND ')}
            ORDER BY COALESCE(finished_at, started_at, created_at) DESC LIMIT ?`).all(...args, Math.min(1000, Number(limit) || 50));
        return rows.map((r) => ({ ...stripProtectedOutput(decode(r)),
            work_key: sha256(stableStringify([subject, r.workflow_key, r.target_key, r.input_hash || r.retry_of || r.id])),
        }));
    }

    /** One run for its person's receipt page, without its input. The caller checks on_behalf_of. */
    async function getReceipt(id) {
        return stripProtectedOutput(decode(await db.prepare(`SELECT ${PERSON_COLUMNS} FROM runs WHERE id = ?`).get(id)));
    }

    /** The run with its Billing readings in explain.usage_readings (server/usage-samples.js readingsFor); unchanged when it has none. */
    async function explained(run) {
        if (!run) return run;
        const ids = run && run.usage ? run.usage.usage_sample_ids : null;
        const readings = ids && ids.length ? await usageSamples.readingsFor(db, ids) : [];
        // AL3: a run's advisor uses are part of its explain, so GET /runs/:id answers them beside the receipt.
        const row = run && run.id ? await getRow(run.id) : null;
        const advisorBlock = row ? await advisorSummaryOf(row) : null;
        const cap = row ? parseJson(row.options, {}).strict_cost_cap_nano : null;
        const physical = cap == null ? null : await require('./budget/physical-attempts').makePhysicalBudget({ db, runId: row.id, capNano: cap }).summary();
        const explain = {
            ...(run.explain || {}),
            ...(readings.length ? { usage_readings: readings } : {}),
            ...(advisorBlock ? { advisor: advisorBlock } : {}),
            ...(physical ? { physical_cost: physical.disclosure } : {}),
        };
        if (physical) {
            const usage = { ...run.usage, cost_usd: physical.cost, tokens_in: physical.usage.input, tokens_out: physical.usage.output, attempts: physical.disclosure.attempts };
            return { ...run, usage, explain };
        }
        return readings.length || advisorBlock ? { ...run, explain } : run;
    }

    async function requestsFor(runId) {
        return await db.prepare('SELECT id, seq, operation, provider_key, model_key, route_key, route_version, status, skip_reason, fallback, prompt_hash, input_hash, output_hash, tokens_in, tokens_out, tokens_cached, tokens_cache_write, tokens_estimated, cost_usd, latency_ms, error, error_class, created_at FROM requests WHERE run_id = ? ORDER BY seq').all(runId);
    }

    /** A paid run ended without its context at hand: what its answers cost replaces its hold (12-24, settleHeld). */
    async function settleHeldHold(id) {
        // A capped physical run's settled attempts already moved their charge from the hold onto the totals
        // (spendFromHold), and its request rows log those same attempts: only what is left of the hold goes back.
        const run = await db.prepare('SELECT options FROM runs WHERE id = ?').get(id);
        const physical = Boolean(run) && parseJson(run.options, {}).strict_cost_cap_nano != null;
        const used = physical ? null : await db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM requests WHERE run_id = ? AND status = 'ok'").get(id);
        await db.tx(() => spendConsents.settleHeld(id, Number(used && used.c) || 0));
    }

    /** Boot: runs interrupted by a restart are failed explicitly (retry is one call away). */
    async function recoverInterrupted() {
        return await db.tx(async () => {
            const open = await db.prepare("SELECT id FROM runs WHERE status IN ('queued', 'running')").all();
            // BA2: a run that waits for a provider's batch answer is not interrupted. It waits in the queue
            // (the database, not this process), the provider is still working on it, and the batcher finishes
            // it when the answer is there - after this restart too. Failing it here would lose the answer
            // the provider is already going to charge us for.
            const waiting = new Set();
            if (batchWaiting) {
                for (const { id } of open) {
                    if (await batchWaiting(id)) waiting.add(id);
                }
            }
            const interrupted = open.filter(({ id }) => !waiting.has(id));
            if (!interrupted.length) return 0;
            const placeholders = interrupted.map(() => '?').join(',');
            const r = await db.prepare(`UPDATE runs SET status = 'failed', error_code = 'run.interrupted', error_detail = 'the service restarted while this run was in progress', finished_at = ? WHERE status IN ('queued', 'running') AND id IN (${placeholders})`)
                .run(iso(clock.now()), ...interrupted.map(({ id }) => id));
            for (const { id } of interrupted) {
                // The run ended with the restart: its hold on the person's caps becomes what it spent (12-24).
                if (spendConsents) await settleHeldHold(id);
                const row = await getRow(id);
                await events.runChanged(row);
                // What the run's worker would have written ends with it too (a deep dive's row and its event), in this
                // transaction: no worker is left to do it (12-31).
                if (onInterrupted) await onInterrupted(row);
            }
            return r.changes;
        });
    }

    async function prune(days = config.runs.retentionDays) {
        const cutoff = iso(clock.now() - days * 86400000);
        const old = (await db.prepare('SELECT id FROM runs WHERE finished_at IS NOT NULL AND finished_at < ?').all(cutoff)).map(r => r.id);
        await db.tx(async () => {
            for (const id of old) {
                await db.prepare('DELETE FROM requests WHERE run_id = ?').run(id);
                await db.prepare('DELETE FROM run_advisor_uses WHERE run_id = ? OR advice_run_id = ?').run(id, id);
                await db.prepare('DELETE FROM citations WHERE run_id = ?').run(id);
                // A video analysis (its input, transcript, summary and named people) goes with its run.
                await db.prepare('DELETE FROM video_analyses WHERE run_id = ?').run(id);
                // A batch-class run's own provider-queue row (no customer batch) held its prompt, request and answer:
                // once it has ended they go with the run, so no copy outlives it with nothing left to find it by. What
                // the provider charged (usage, cost) stays on the row.
                await db.prepare(`UPDATE batch_queue SET prompt = '', request_body = '{}', plan = NULL, answer = NULL, receipt = NULL, error_detail = NULL
                    WHERE run_id = ? AND batch_id IS NULL AND status IN ('succeeded', 'failed', 'expired', 'rerouted')`).run(id);
                await db.prepare('DELETE FROM runs WHERE id = ?').run(id);
            }
            // An analysis whose run is already gone goes too: releases before this one pruned the runs and kept their
            // analyses. A row is written only while its run works (server/video-analysis/index.js), so it always has a run.
            await db.prepare('DELETE FROM video_analyses v WHERE NOT EXISTS (SELECT 1 FROM runs r WHERE r.id = v.run_id)').run();
        });
        // And the keyframes on disk of every analysis that no longer has a row (these, an erased account's, older ones).
        // A failure here is logged and the sweep runs again at the next prune; it never stops the rest of the retention.
        try { await removeOrphanFrames(db, config.videoAnalysis && config.videoAnalysis.workDir, log); }
        catch (err) { log.warn(`[runs] video frames not swept: ${err && err.message}`); }
        return old.length;
    }

    /** Shutdown: in-flight runs end as failed/run.interrupted (retryable), never as a silent loss. */
    async function drain() {
        shuttingDown = true;
        // BA2: a run that waits for a provider's batch answer is not interrupted by the shutdown: it stays
        // queued, the provider keeps working on it, and the batcher finishes it after the restart. It is
        // released here (its promise resolves, so the shutdown is not held by it) and never aborted.
        for (const [id, d] of deferred) {
            d.resolveDone();
            inflight.delete(id);
        }
        deferred.clear();
        for (const h of inflight.values()) { h.controller.abort(); h.release(); }
        await Promise.allSettled([...inflight.values()].map(h => h.promise));
    }

    /**
     * A batch run whose account was deleted (server/batch/erased.js): this process stops holding it. Its input leaves
     * memory, its tier hold goes back and whoever waits on it is released, so nothing waits for an answer that is never
     * written onto it. A run that is not waiting for a batch answer here is left alone. → whether one was dropped.
     */
    async function dropDeferred(id) {
        const key = String(id);
        const d = deferred.get(key);
        if (!d) return false;
        deferred.delete(key);
        inflight.delete(key);
        if (d.hold && tiers && tiers.release) await tiers.release(d.hold).catch(() => {});
        d.resolveDone();
        return true;
    }

    /**
     * BA2: finish a batch run. The answer is the provider's own batch answer; the run then finishes on the
     * ordinary path, so the settle, the receipt, the usage record and the events are the ordinary ones and
     * a customer watching the run sees nothing new.
     *
     * A run that is already finished (or was never a batch run) is left alone: two pollers can never
     * finish the same run twice. replay: the batcher settles a receipt an earlier settle wrote and did not
     * finish; a run that settle had started (and never committed) is finished from that receipt.
     */
    async function completeBatch(id, answer, { plan = null, costCheck = null, replay = false } = {}) {
        const key = String(id);
        const d = deferred.get(key);
        if (d) {
            deferred.delete(key);
            let baseCtx = d.ctx;
            if (answer && answer.reroute) {
                // The deadline passed: the batcher moved the run to the background class before this call.
                const row = await getRow(key);
                baseCtx = { ...baseCtx, latencyClass: (row && row.latency_class) || 'background' };
                // A run-level run re-routed to the background path is charged at the ordinary price, not half.
                if (d.runLevel) { const rest = { ...baseCtx }; delete rest.discount; baseCtx = rest; }
            }
            const ctx = { ...baseCtx, batchAnswer: Promise.resolve(answer), settleCancelled: Boolean(answer && answer.ok), ...(plan?.maxCostNano != null ? { maxCostNano: String(plan.maxCostNano) } : {}), ...(costCheck ? { costCheck } : {}) };
            try {
                const reserved = await quotas.reserve(ctx).catch(() => null);
                await execute(key, { controller: d.controller, reserved, scope: d.scope, ctx, input: d.input, hold: d.hold });
            } finally {
                if (d.hold && tiers && tiers.release) await tiers.release(d.hold).catch(() => {});
                d.resolveDone();
            }
            return get(key);
        }
        // The service restarted while the run waited: everything execute() needs is rebuilt from the
        // database - the run row, the run's input and the plan the batcher stored with the item.
        const row = await getRow(key);
        if (!row) return null;
        // It already finished. A cancelled run whose answer the provider still returned settles that measured
        // answer once (execute claims it) and stays cancelled; any other terminal run is left alone.
        if (TERMINAL.has(row.status) && !(row.status === 'cancelled' && answer && answer.ok)) return null;
        const batchTakeover = Boolean(replay && row.status === 'running' && answer && !answer.reroute && !inflight.has(key));
        // A run-level run re-routed to the background path is charged at the ordinary price, not half.
        const data = answer && answer.reroute && plan && plan.runLevel ? { ...plan, discount: null } : (plan || {});
        // The answer is the provider's own batch answer, exactly as in the fast path.
        const ctx = { ...(await rebuildCtx(row, data, costCheck)), batchAnswer: Promise.resolve(answer), settleCancelled: Boolean(answer && answer.ok), batchTakeover };
        const input = data.input && typeof data.input === 'object' ? data.input : parseJson(row.input, {});
        const controller = new AbortController();
        let hold = null;
        if (tiers) {
            try { hold = await tiers.admit(ctx, key); }
            catch (err) { log.warn(`[runs] ${key}: the tier budget refused the finished batch run: ${(err && err.message) || err}`); }
        }
        try {
            const reserved = await quotas.reserve(ctx).catch(() => null);
            await execute(key, { controller, reserved, scope: null, ctx, input, hold });
        } finally {
            if (hold && tiers && tiers.release) await tiers.release(hold).catch(() => {});
        }
        return get(key);
    }

    /**
     * BA2: the context a finished batch run needs, rebuilt from the run row and the plan the batcher
     * stored with the item. Only the fields the run's completion reads are here; the plan's principal
     * snapshot holds the fields create() reads, and never a token.
     */
    async function rebuildCtx(row, data, costCheck) {
        const opts = parseJson(row.options, {});
        const attribution = parseJson(row.attribution, null);
        const onBehalfOf = parseJson(row.on_behalf_of, null);
        const principal = data.principal || {};
        // BA3: a run-level batch stores the scalars its own completion needs (the app, person and policy
        // flags); a customer batch item has none and is rebuilt from its principal as before.
        const saved = data.ctx && typeof data.ctx === 'object' ? data.ctx : {};
        // The person the run was made for: the row names them, and the options say whether they pay.
        const personSubject = opts.person_pays !== undefined ? (onBehalfOf && onBehalfOf.id ? String(onBehalfOf.id) : null) : null;
        const tokenBudget = runBudgets && principal.jti ? await runBudgets.spent(principal.jti).catch(() => null) : null;
        const serviceBudgeted = Boolean(principal.servicePaid)
            || Boolean(tokenBudget && (tokenBudget.budget_usd != null || tokenBudget.budget_tokens != null));
        const isApp = principal.kind === 'app';
        return {
            ...saved,
            requesterType: row.requester_type,
            requesterId: row.requester_id,
            ...(principal.jti ? { runJti: principal.jti } : {}),
            actorKey: subjectKey(onBehalfOf),
            targetKey: row.target_key,
            attributionKey: entityKey(attribution),
            workflowKey: row.workflow_key,
            ...(isApp ? { appRun: true, projectId: principal.projectId, sandbox: principal.env === 'sandbox', appId: principal.appId } : {}),
            onBehalfOf: personSubject || principal.onBehalfOf || null,
            ...(bindsMediaViewer(row.workflow_key) ? { mediaViewer: rowMediaViewer(row) } : {}),
            personSubject,
            personPays: Boolean(opts.person_pays),
            // A service's run the person pays is one their yes pays (12-11; nothing else lets a service hold their
            // Balance): its end counts on their caps. Read from the row too, for a plan stored before it said so (12-24).
            ...(personSubject && opts.person_pays === true && row.requester_type === 'service' && row.requester_id
                ? { paidBy: 'consent', spendService: String(row.requester_id) } : {}),
            serviceBudgeted,
            freeUse: saved.freeUse === true,                        // a customer batch run is never the anonymous Try it
            ...(data.discount ? { discount: String(data.discount) } : {}),
            ...(data.maxCostNano != null ? { maxCostNano: String(data.maxCostNano) } : {}),
            ...(costCheck ? { costCheck } : {}),
            latencyClass: row.latency_class || 'batch',
            runId: row.id,
        };
    }

    /**
     * Whether this run is one the person's yes pays (a service's run they pay, as rebuildCtx reads it from the row, so a
     * run stored by an older release counts too) and that yes is gone now, read from the table, never the cache. The
     * batcher asks it right before it sends a waiting run to the provider or re-routes it. A failed read throws: the
     * caller never reads it as a yes.
     */
    async function consentWithdrawn(id) {
        if (!spendConsents) return false;
        const row = await getRow(String(id));
        if (!row) return false;
        const opts = parseJson(row.options, {});
        const onBehalfOf = parseJson(row.on_behalf_of, null);
        if (!(opts.person_pays === true && row.requester_type === 'service' && row.requester_id && onBehalfOf && onBehalfOf.id)) return false;
        return !await spendConsents.allows(String(onBehalfOf.id), String(row.requester_id));
    }

    /** Queue depth for /metrics and /api/ready: runs waiting for a slot, and runs holding one. */
    function stats() { return { queued: queue.length, running: active, inflight: inflight.size, max_concurrent: config.runs.maxConcurrent, max_queued: config.runs.maxQueued }; }

    // Resolves once every late advice has been recorded or given back (the tests, and a shutdown that wants them).
    const adviceSettled = () => Promise.allSettled([...lateAdvice]);
    return { create, wait, get, getReceipt, list, listOnBehalfOf, cancel, retry, advise, adviceSettled, citations, addCitations, requestsFor, explained, recoverInterrupted, prune, drain, stats, inflight, TERMINAL, decode, completeBatch, consentWithdrawn, dropDeferred, deferred, assertTranscriptOutput, mediaViewerOf, videoAnalysisReadable, outputReadable };
}

module.exports = { createRuns, entityKey, subjectKey, verifiedMediaViewer };
