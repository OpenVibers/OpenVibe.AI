'use strict';
/**
 * The native batcher: the providers' own batch APIs, behind one queue (BA2).
 *
 * What it does:
 *
 *   - An item whose run has latency_class 'batch' waits here, in the batch_queue table. The run itself
 *     is created at once (the customer can see it, and its class says 'batch'), but it holds no execution
 *     slot and no quota until the provider answers.
 *   - Items are grouped by provider + model. A group is submitted to the provider's own batch API when it
 *     reaches a size limit (config.batches.native.maxItemsPerGroup) or an age limit (maxAgeMs): a small
 *     group waits, so the provider's file is worth sending.
 *   - One worker polls the batches the provider is working on. The claim is taken from the database and
 *     expires on its own, so several workers are safe and a dead worker blocks nothing.
 *   - When the answers arrive, each one is written onto its own run (the status, the output, the tokens and
 *     the cost at the provider's batch price) and the run finishes on the ordinary path: the same settle,
 *     the same receipt, the same events. A customer watching the run sees nothing new.
 *   - A deadline the provider cannot meet re-routes the item: the run goes back to the ordinary
 *     (background or standard) path, and the item says so.
 *
 * The money rule: the cost written on the run is what the provider really charges for the tier it really
 * ran on, which is its own list price multiplied by its own batch discount (server/batch/providers). When a
 * provider's batch price is not known, the item never runs there: the network never claims a saving it
 * cannot see. This queue is not a ledger: the money is the ordinary runs' money, held and settled by
 * Billing.
 */
const crypto = require('crypto');
const { createBackgroundBackoff, retryAfterMs } = require('../background-backoff');
const { AiError, providerSecret } = require('../util');
const { retailRate, accessOf } = require('../providers/model-catalog');
const { retailChargeNano, parseCostUsd } = require('../credits');
const { providerConfig, batchProviderFor } = require('./providers');
const { NOT_ERASED, ERASED_CODE, ERASED_REASON } = require('./erased');
const { createOpenAiCompatibleAdapter } = require('./providers/openai-compatible');
const { createAnthropicAdapter } = require('./providers/anthropic');
const { createGeminiAdapter } = require('./providers/gemini');

const ADAPTERS = {
    'openai-compatible': createOpenAiCompatibleAdapter,
    anthropic: createAnthropicAdapter,
    gemini: createGeminiAdapter,
};

/** The nano-USD a decimal amount of dollars is, without a float anywhere near the money. */
const NANO_PER_USD = 1000000000n;

/**
 * The provider's own price for its batch tier: the list price (the registry's card) with every rate
 * multiplied by the provider's batch discount. The discount is a fixed fraction of a million, so the
 * multiplication is exact in BigInt and never a float.
 */
function scaleCard(card, discount) {
    if (!card) return null;
    const d = BigInt(Math.round(Number(discount) * 1000000));
    const scale = (v) => (v == null ? null : (BigInt(String(v)) * d / 1000000n).toString());
    const perM = card.nano_usd_per_m || {};
    return {
        version: `${card.version || 'retail'}:batch-${String(discount)}`,
        nano_usd_per_m: {
            input: scale(perM.input),
            cached_read: scale(perM.cached_read),
            cache_write: scale(perM.cache_write),
            output: scale(perM.output),
        },
        per_request_nano_usd: scale(card.per_request_nano_usd == null ? '0' : card.per_request_nano_usd),
    };
}

/** The retail card in the shape the Balance ledger counts (the shape retailOf() produces). */
function toCard(rate) {
    if (!rate) return null;
    const put = (v) => (v == null ? null : String(v));
    return {
        version: String(rate.version || 'retail'),
        nano_usd_per_m: {
            input: put(rate.input_nano_usd_per_m),
            cached_read: put(rate.cached_read_nano_usd_per_m),
            cache_write: put(rate.cache_write_nano_usd_per_m),
            output: put(rate.output_nano_usd_per_m),
        },
        per_request_nano_usd: put(rate.per_request_nano_usd == null ? '0' : rate.per_request_nano_usd),
    };
}

/** Why a run the person's yes paid ends when that yes was taken back while it waited (runs.js refuses it the same way). */
const WITHDRAWN = Object.freeze({ code: 'ai.spend_not_allowed', detail: 'They no longer let this service spend their Vibes. They can say yes again at openvibe.exchange/privacy/spending.' });

function createBatcher({ db, runs, registry, credits = null, config = {}, clock = { now: () => Date.now() }, log = console, env = process.env, fetchImpl = globalThis.fetch, batches = null, random = Math.random } = {}) {
    // The batch service is attached after the batcher is built (the service needs the batcher too).
    const native = (config.batches && config.batches.native) || {};
    const settings = {
        enabled: !(config.batches && config.batches.enabled === false),
        // How many requests one provider batch carries (the provider's own limit is the ceiling; this is
        // the network's own, so a file is never bigger than it needs to be).
        maxItemsPerGroup: 1000,
        // How long a group waits before it is submitted anyway: a small group still has to go out.
        maxAgeMs: 5 * 60 * 1000,
        // How often the worker submits and polls.
        submitMs: 15000,
        pollMs: 60000,
        // How long a claimed provider batch stays claimed (a dead worker must block nothing).
        claimTtlMs: 5 * 60 * 1000,
        // The provider's own timeout for one call.
        timeoutMs: 60000,
        // The deadline a customer batch item gets when it names none.
        deadlineHours: 24,
        ...native,
    };
    const iso = () => new Date(clock.now()).toISOString();
    const who = `batcher:${crypto.randomBytes(4).toString('hex')}`;
    const adapters = new Map();
    const submissions = createBackgroundBackoff({ clock, random, log, label: '[batch] submission' });
    const polls = createBackgroundBackoff({ clock, random, log, label: '[batch] poll' });
    // An explicit Retry-After is honored across this provider's batch endpoints, not just
    // the operation that received it. Other providers and the local settlement work stay independent.
    const providerRetry = new Map();
    function noteRetryAfter(provider, err) {
        const now = clock.now();
        const wait = retryAfterMs(err && err.retryAfter, now);
        if (wait > 0) providerRetry.set(provider, Math.max(providerRetry.get(provider) || 0, now + wait));
    }
    function providerResting(provider) {
        const until = providerRetry.get(provider);
        if (until != null && until > clock.now()) return true;
        providerRetry.delete(provider);
        return false;
    }
    const submissionRefused = (err) => [400, 404].includes(Number(err && err.upstreamStatus));
    const refusal = (err) => ({ code: 'batch.provider_rejected', detail: `the provider refused the batch (HTTP ${Number(err.upstreamStatus)}); it will not be submitted again` });
    // Never log or store an upstream response body as the reason for these retry pauses.
    const safeReason = (err) => Number.isInteger(err && err.upstreamStatus)
        ? `the provider's batch API returned HTTP ${err.upstreamStatus}` : 'the provider could not accept the batch request';
    let service = null;
    let running = false;
    let timer = null;

    /** The provider's adapter, built once and kept. */
    async function adapterFor(providerKey) {
        if (adapters.has(providerKey)) return adapters.get(providerKey);
        const row = await registry.getProvider(providerKey);
        if (!row || row.status !== 'active') throw new AiError(422, 'batch.provider_inactive', 'this provider is not active');
        const cfg = batchProviderFor(providerKey, row, env);
        if (!cfg) throw new AiError(422, 'batch.no_native_api', 'this provider has no configured batch API');
        const factory = ADAPTERS[cfg.adapter];
        if (!factory) throw new AiError(422, 'batch.no_native_api', 'this provider has no adapter for its batch API');
        const adapter = factory({
            baseUrl: row.base_url,
            apiKey: providerSecret(row, env),
            fetchImpl,
            limits: cfg.limits,
            timeoutMs: settings.timeoutMs,
        });
        adapters.set(providerKey, adapter);
        return adapter;
    }

    /**
     * The provider's own prices for one model: the list price (the registry's card), the batch price (the
     * list price times the provider's own discount) and the access the provider has (which decides
     * whether a customer's money may be held for it at all).
     */
    async function cardsFor(providerKey, modelKey) {
        const cfg = providerConfig(providerKey);
        const rows = await registry.listModels();
        const row = (rows || []).find((r) => String(r.provider_key) === providerKey && String(r.model_key) === modelKey);
        if (!row) return null;
        const retail = toCard(retailRate(row));
        if (!retail) return null;
        const provider = await registry.getProvider(providerKey);
        return {
            row,
            retail,
            batch: scaleCard(retail, cfg ? cfg.discount : 1),
            discount: cfg ? cfg.discount : 1,
            access: provider ? accessOf(provider) : 'UNVERIFIED',
        };
    }

    /**
     * The plan of a waiting run: what a restarted service needs to finish it. It holds the principal
     * snapshot (only the fields create() reads, never a token), the run's input, the card the run is
     * charged at, and the route it went to.
     */
    function planOf({ principal, input, card, maxTokens, discount, maxCostNano, requestId, route, charge, servicePaid }) {
        return {
            principal: {
                kind: principal.kind || null,
                sub: principal.sub || null,
                subject: principal.subject || null,
                onBehalfOf: principal.onBehalfOf || null,
                jti: principal.jti || null,
                appId: principal.appId || null,
                projectId: principal.projectId || null,
                projectKey: principal.projectKey || null,
                env: principal.env || null,
                cap: Array.isArray(principal.cap) ? principal.cap : null,
                ns: Array.isArray(principal.ns) ? principal.ns : null,
                servicePaid: Boolean(servicePaid),
            },
            input: input || null,
            card: card || null,
            maxTokens: Number(maxTokens) || 4096,
            discount: discount || null,
            maxCostNano: maxCostNano == null ? null : String(maxCostNano),
            requestId: requestId || null,
            route: route || null,
            charge: charge || null,
        };
    }

    /** Who pays for the run, and at what discount: the payer's own view of it. */
    function payerCtx(principal, { discount, maxCostNano, runId = null, run = null }) {
        const app = principal.kind === 'app';
        // A run their yes pays (12-24): a service asked, and the person's Balance pays the run's own hold when the answer
        // lands, so the probe holds theirs too (never the service's nobody, which would skip the check).
        const consent = !app && run && run.paidBy === 'consent' && run.personPays && run.onBehalfOf ? String(run.onBehalfOf) : null;
        const person = consent || (!app && principal.subject && principal.subject.type === 'user' ? String(principal.subject.id) : null);
        return {
            ...(app ? { appId: principal.appId || null, projectId: principal.projectId || null } : {}),
            ...(consent ? { paidBy: 'consent', spendService: run.spendService || null } : {}),
            onBehalfOf: person,
            personPays: Boolean(person),
            discount: discount || null,
            maxCostNano: maxCostNano == null ? null : String(maxCostNano),
            runId,
        };
    }

    /** What a restarted service needs of the run's context: scalars only, never a function or a token. */
    function ctxSnapshot(ctx) {
        const out = {};
        for (const k of ['appRun', 'projectId', 'sandbox', 'appId', 'onBehalfOf', 'personSubject', 'personPays', 'serviceBudgeted',
            'freeUse', 'byok', 'maxCostNano', 'communityOptIn', 'communityOfferId', 'contentPolicy', 'presetPolicy', 'presetName',
            // A run the person's yes pays (12-24): its end turns the hold on their caps into what it spent.
            'paidBy', 'spendService', 'spendConsentOn']) {
            if (ctx && ctx[k] !== undefined) out[k] = ctx[k];
        }
        return out;
    }

    /**
     * BA3: where a batch-class run waits. The run's own workflow has one provider step (the engine built its
     * request); the route's offers are tried in order, and the first provider whose own batch API is enabled
     * and whose real batch price fits inside the half of the retail card the customer is charged takes it.
     * A payer whose Balance cannot cover the run is refused here, before the provider is given the work.
     *
     * → { provider, model, body, prompt, stepKind, operation, maxTokens, holdCard, data } or null (no
     *   eligible provider: the run runs in the background class and says it was clamped).
     */
    async function planRun({ prepared = null, offers = [], principal = {}, ctx = {}, input = null, requestId = null, maxCostNano = null } = {}) {
        if (!settings.enabled || !prepared || typeof prepared.bodyFor !== 'function' || !prepared.route) return null;
        const capacity = require('./capacity');                     // lazy: capacity requires this module for its cards
        for (const offer of offers || []) {
            if (!offer || !offer.provider || !offer.model) continue;
            const provider = await registry.getProvider(offer.provider);
            const cfg = batchProviderFor(offer.provider, provider, env);
            // Only a provider whose batch API is configured for this record.
            if (!cfg) continue;
            if (!provider || provider.status !== 'active') continue;
            const cards = await cardsFor(offer.provider, offer.model);
            if (!cards || !cards.batch) continue;
            // The same money rule as capacity route (d): the provider's real batch price fits inside the
            // retail card the run is charged at.
            const charge = capacity.chargeOf(cards.row);
            if (!charge || !capacity.within(cards.batch.nano_usd_per_m, charge)) continue;
            let body;
            try {
                body = prepared.bodyFor(offer.model);
                if (prepared.effort) require('../effort/providers').apply(body, { model: offer.model, effort: prepared.effort }, provider);
            } catch { continue; }
            if (!body || !Array.isArray(body.messages) || !body.messages.length) continue;
            body.model = offer.model;
            let maxTokens = prepared.maxTokens;
            // BA2's probe: a real hold, released at once. A payer who cannot cover the run is refused now,
            // so the network never owes a provider for an answer nobody can pay for.
            if (credits && typeof credits.probe === 'function') {
                const verdict = await credits.probe({
                    requestId: requestId || String(ctx.runId || ''),
                    ctx: payerCtx(principal, { discount: 'half', maxCostNano, runId: ctx.runId || null, run: ctx }),
                    input, card: cards.retail, provider: offer.provider, model: offer.model, access: cards.access,
                    maxTokens: prepared.maxTokens,
                });
                if (!verdict.ok) throw new AiError(402, String(verdict.reason || 'billing.insufficient_funds'), String(verdict.detail || 'Not enough Balance'));
                if (Number.isSafeInteger(verdict.maxTokens) && verdict.maxTokens > 0 && verdict.maxTokens < maxTokens) {
                    maxTokens = verdict.maxTokens;
                    // Reasoning-family adapters use max_completion_tokens; never add a conflicting field.
                    const key = body.max_completion_tokens == null ? 'max_tokens' : 'max_completion_tokens';
                    body[key] = Math.min(Number(body[key]) || maxTokens, maxTokens);
                }
            }
            return {
                provider: offer.provider, model: offer.model, body, prompt: prepared.prompt || '',
                stepKind: prepared.stepKind, operation: prepared.operation, maxTokens,
                holdCard: cards.retail,
                data: {
                    principal: planOf({ principal, input, card: cards.retail, maxTokens, discount: 'half', maxCostNano, requestId, servicePaid: Boolean(ctx.serviceBudgeted) }).principal,
                    input: input || null, card: cards.retail, maxTokens: Number(maxTokens) || 4096,
                    discount: 'half', maxCostNano: maxCostNano == null ? null : String(maxCostNano),
                    requestId: requestId || null, route: null, charge: null,
                    runLevel: true, stepKind: prepared.stepKind, ctx: ctxSnapshot(ctx),
                },
            };
        }
        return null;
    }

    /**
     * BA3: put a run that already exists (created by runs.create) into the queue, with the deadline its
     * caller asked for. The run itself is never created here: the API saw it at once, and the answer is
     * written onto that same run when the provider answers.
     */
    async function enqueueRun({ runId, plan, deadlineHours = null } = {}) {
        if (!runId || !plan || !plan.body) throw new AiError(500, 'batch.no_run', 'a batch-class run needs its own run');
        const hours = Number(deadlineHours) > 0 ? Math.max(1, Math.min(72, Math.trunc(Number(deadlineHours)))) : Number(settings.deadlineHours) || 24;
        const deadline = new Date(clock.now() + hours * 3600 * 1000).toISOString();
        const id = `bni_${crypto.randomBytes(10).toString('hex')}`;
        const data = { ...(plan.data || {}), deadlineHours: hours };
        // Only while the run is still there: an account erase that took it (server/account-data.js locks the person's
        // runs before it looks at the queue) leaves nothing to queue, and the prompt is never stored or sent. The lock
        // holds the run until the row is in, so an erase that comes after it finds the row and ends it.
        await db.tx(async () => {
            const run = await db.prepare('SELECT id FROM runs WHERE id = ? FOR SHARE').get(String(runId));
            if (!run) throw Object.assign(new AiError(404, 'run.not_found', 'the run is gone: the account it belonged to was deleted'), { runGone: true });
            await db.prepare(`INSERT INTO batch_queue (id, run_id, kind, batch_id, idx, provider, model, prompt, request_body, hold_card, plan, status, deadline_at, created_at, updated_at)
                VALUES (?, ?, 'service', NULL, NULL, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`)
                .run(id, runId, plan.provider, plan.model, plan.prompt || '', JSON.stringify(plan.body),
                    plan.holdCard ? JSON.stringify(plan.holdCard) : null, JSON.stringify(data), deadline, iso(), iso());
        });
        return { id, runId };
    }

    /**
     * Put one item in the queue. The run is created at once (so the customer sees it, and its latency
     * class says 'batch'), but it waits for the provider instead of running.
     */
    async function enqueue({ principal, provider, model, prompt, kind = 'service', customer = null, deadlineHours = null, discount = null, prefer = null, costCheck = null, requestId = null, maxTokens = 4096, holdCard = null, route = null, charge = null, servicePaid = false, maxCostNano = null }) {
        if (settings.enabled === false) throw new AiError(503, 'batch.disabled', 'native batches are not open on this service');
        const providerRow = await registry.getProvider(provider);
        const cfg = batchProviderFor(provider, providerRow, env);
        if (!cfg) throw new AiError(422, 'batch.no_native_api', 'this provider has no configured batch API');
        const cards = await cardsFor(provider, model);
        if (!cards) throw new AiError(422, 'batch.no_price_card', 'this provider has no price card for that model');
        const body = { workflow: 'ai.complete', options: { latency: 'batch' }, input: { messages: [{ role: 'user', content: prompt }] } };
        const input = body.input;
        // The money check, before the provider is given the work: a customer whose Balance cannot cover
        // the run at the card it will be charged is refused here, so the network never owes a provider
        // for a run nobody can pay for. The money itself is taken when the answer arrives.
        if (credits && holdCard) {
            const verdict = await credits.probe({
                requestId,
                ctx: payerCtx(principal, { discount, maxCostNano }),
                input,
                card: holdCard,
                provider,
                model,
                access: cards.access,
                maxTokens,
            });
            if (!verdict.ok) throw new AiError(402, String(verdict.reason || 'billing.insufficient_funds'), String(verdict.detail || 'Not enough Balance'));
            if (Number.isSafeInteger(verdict.maxTokens) && verdict.maxTokens > 0) maxTokens = Math.min(maxTokens, verdict.maxTokens);
        }
        // The principal carries the flag: only the batcher sets it, so no caller can hold a run open.
        const created = await runs.create(body, { ...principal, deferBatch: true, servicePaid: Boolean(servicePaid) }, { requestId, discount, prefer, costCheck, deferTarget: { provider, model } });
        const id = `bni_${crypto.randomBytes(10).toString('hex')}`;
        const hours = Number(deadlineHours) > 0 ? Number(deadlineHours) : Number(settings.deadlineHours) || 24;
        const deadline = new Date(clock.now() + hours * 3600 * 1000).toISOString();
        const providerBody = { model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens };
        const plan = planOf({ principal, input, card: holdCard, maxTokens, discount, maxCostNano, requestId, route, charge, servicePaid });
        await db.prepare(`INSERT INTO batch_queue (id, run_id, kind, batch_id, idx, provider, model, prompt, request_body, hold_card, plan, status, deadline_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`)
            .run(id, created.run.id, kind, customer ? customer.batchId : null, customer ? customer.idx : null,
                provider, model, prompt, JSON.stringify(providerBody),
                holdCard ? JSON.stringify(holdCard) : null, JSON.stringify(plan), deadline, iso(), iso());
        return { id, runId: created.run.id, cards };
    }

    /** The groups that are ready to be sent: a full group, or an old one. */
    async function submitOnce() {
        if (running) return { skipped: 'running' };
        running = true;
        try {
            // A queued row whose run was cancelled (while the provider refused its group, say) is never sent
            // nor re-routed: the batch service closes its customer item, uncharged (closeCancelledRuns).
            // A row that is being sent (it has its provider batch, job_id) stays: the provider may take it.
            await db.prepare(`DELETE FROM batch_queue WHERE status = 'queued' AND job_id IS NULL
                AND run_id IN (SELECT id FROM runs WHERE status = 'cancelled')`).run();
            // BA3: an item whose deadline passed before the provider took it is never sent: it re-routes
            // to the ordinary (background) path now, exactly once.
            const rerouted = await reroutePending('the deadline passed before the provider took the batch');
            await releaseLostDispatches();
            const groups = await db.prepare(`SELECT provider, model, COUNT(*) AS n, MIN(created_at) AS oldest
                FROM batch_queue WHERE status = 'queued' AND job_id IS NULL AND deadline_at > ?::timestamptz GROUP BY provider, model`).all(iso());
            const sent = [];
            for (const group of groups || []) {
                const age = clock.now() - new Date(group.oldest).getTime();
                if (Number(group.n) < Number(settings.maxItemsPerGroup) && age < Number(settings.maxAgeMs)) continue;
                if (providerResting(group.provider)) { submissions.due(group.provider); continue; }
                if (!submissions.begin(group.provider)) continue;
                let job;
                try { job = await submitGroup(group.provider, group.model); }
                finally { submissions.end(group.provider); }
                if (job) sent.push(job);
            }
            return { sent: sent.length, jobs: sent, ...(rerouted ? { rerouted } : {}) };
        } catch (err) {
            log.warn('[batch] the submitter stopped early: ' + String((err && err.message) || err));
            return { error: String((err && err.code) || 'error') };
        } finally {
            running = false;
        }
    }

    /**
     * Send one group to the provider's own batch API, as one file and one batch.
     *
     * The items belong to the provider batch (job_id) before the provider is called, in the order they are
     * sent: a cancel while the provider takes the batch leaves its item there (the provider still answers
     * and charges it), and a keyless answer is still read at its own place (sentOrder).
     *
     * The dispatch is this worker's claim (claimed_by, claimed_until), renewed while the provider takes the
     * file: another worker releases the items only once that claim has expired, so a slow upload is never
     * sent twice. The provider's acknowledgement is written only under a current claim, with its items, in
     * one transaction.
     */
    async function submitGroup(providerKey, modelKey) {
        const candidates = await db.prepare(`SELECT * FROM batch_queue WHERE provider = ? AND model = ? AND status = 'queued' AND job_id IS NULL
            AND deadline_at > ?::timestamptz ORDER BY created_at, id LIMIT ?`).all(providerKey, modelKey, iso(), Number(settings.maxItemsPerGroup));
        if (!candidates || !candidates.length) return null;
        let adapter;
        try { adapter = await adapterFor(providerKey); }
        catch (err) { submissions.failed(providerKey, err); return null; }
        const cfg = batchProviderFor(providerKey, await registry.getProvider(providerKey), env);
        const jobId = `pb_${crypto.randomBytes(10).toString('hex')}`;
        await db.prepare(`INSERT INTO provider_batches (id, provider, model, adapter, status, item_count, discount, claimed_until, claimed_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'submitting', ?, ?, ?, ?, ?, ?)`)
            .run(jobId, providerKey, modelKey, cfg.adapter, candidates.length, cfg.discount, claimUntil(), who, iso(), iso());
        // The claim is kept current from the moment it is taken, through the reads below (a person's yes is read for each
        // item) and the upload: a slow read must never let the claim lapse while this worker still means to send.
        const renew = keepClaim('provider_batches', jobId, "status = 'submitting'");
        try {
            return await dispatch(providerKey, modelKey, adapter, jobId, candidates);
        } finally {
            renew.stop();
        }
    }

    /** submitGroup's work under its claim: own the items, leave out the ones nobody may pay for, send the rest once. */
    async function dispatch(providerKey, modelKey, adapter, jobId, candidates) {
        // Ownership first: only an item still waiting (not cancelled, not taken by another worker) is sent.
        const placeholders = candidates.map(() => '?').join(',');
        const owned = await db.prepare(`UPDATE batch_queue SET job_id = ?, updated_at = ? WHERE id IN (${placeholders}) AND status = 'queued' AND job_id IS NULL RETURNING id`)
            .all(jobId, iso(), ...candidates.map((i) => i.id));
        const ownedIds = new Set((owned || []).map((r) => String(r.id)));
        const items = candidates.filter((i) => ownedIds.has(String(i.id)));
        if (!items.length) {
            await db.prepare(`UPDATE provider_batches SET status = 'failed', item_count = 0, error_code = 'batch.nothing_to_send', finished_at = ?, updated_at = ? WHERE id = ?`).run(iso(), iso(), jobId);
            return null;
        }
        // A run the person's yes pays is sent only while that yes is still there, read now: one taken back while it
        // waited leaves the batch and ends uncharged (endWithdrawn). One whose yes cannot be read is not sent now; it
        // goes back to the queue and is asked again on the next pass.
        for (const i of items.slice()) {
            let gone;
            try { gone = await withdrawn(i); }
            catch (err) { gone = null; log.warn(`[batch] ${i.id}: the yes of the person who pays it was not read (${String((err && err.message) || err)}); not sent now`); }
            if (gone === false) continue;
            items.splice(items.indexOf(i), 1);
            await db.prepare(`UPDATE batch_queue SET job_id = NULL, updated_at = ? WHERE id = ? AND job_id = ? AND status = 'queued'`).run(iso(), i.id, jobId);
            if (gone) await endWithdrawn(i);
        }
        if (!items.length) {
            await db.prepare(`UPDATE provider_batches SET status = 'failed', item_count = 0, error_code = 'batch.nothing_to_send', finished_at = ?, updated_at = ? WHERE id = ?`).run(iso(), iso(), jobId);
            return null;
        }
        if (items.length !== candidates.length) await db.prepare('UPDATE provider_batches SET item_count = ? WHERE id = ?').run(items.length, jobId);
        // Right before the upload: this worker still holds an unexpired claim, and the items are still this batch's. A claim
        // that lapsed meanwhile may have been released (releaseLostDispatches) and its items sent by another worker: this one
        // sends nothing, so one item is never given to the provider twice.
        const held = await db.prepare(`UPDATE provider_batches SET claimed_until = ? WHERE id = ? AND status = 'submitting' AND claimed_by = ?
            AND claimed_until > ?::timestamptz RETURNING id`).get(claimUntil(), jobId, who, iso()).catch(() => null);
        const still = held ? await db.prepare(`SELECT id FROM batch_queue WHERE job_id = ? AND status = 'queued'`).all(jobId).catch(() => null) : null;
        const stillIds = new Set((still || []).map((r) => String(r.id)));
        if (!held || !still || items.some((i) => !stillIds.has(String(i.id)))) {
            log.warn(`[batch] ${jobId}: the claim of this worker lapsed before the upload (or its items moved); not sent`);
            return null;
        }
        const payload = items.map((i) => ({ customId: i.id, body: JSON.parse(i.request_body || '{}') }));
        let submitted;
        try {
            submitted = await adapter.submit({ items: payload, metadata: { display_name: jobId } });
        } catch (err) {
            noteRetryAfter(providerKey, err);
            submissions.failed(providerKey, err);
            if (submissionRefused(err)) {
                // A definite rejection is a failed answer, not a reason to send the same work
                // again (or to route a refusal through a different provider).
                await rejectSubmission(jobId, refusal(err));
            } else {
                const failed = await db.prepare(`UPDATE provider_batches SET status = 'failed', error_code = ?, error_detail = ?, finished_at = ?, updated_at = ?, claimed_until = NULL, claimed_by = NULL
                    WHERE id = ? AND status = 'submitting' AND claimed_by = ?`)
                    .run(String((err && err.code) || 'batch.provider_error').slice(0, 80), safeReason(err), iso(), iso(), jobId, who);
                if (failed.changes) await releaseDispatch(jobId);
            }
            return null;
        }
        submissions.succeeded(providerKey);
        // The acknowledgement and its items commit together, and only under this worker's current claim: a
        // crash between them can no longer leave a provider batch whose items nobody settles.
        const acked = await db.tx(async () => {
            const a = await db.prepare(`UPDATE provider_batches SET status = 'submitted', provider_batch_id = ?, bytes = ?, completion_window = ?, submitted_at = ?, updated_at = ?, claimed_until = NULL, claimed_by = NULL
                WHERE id = ? AND status = 'submitting' AND claimed_by = ?`)
                .run(String(submitted.batchId), String(submitted.bytes || 0), adapter.completionWindow || '24h', iso(), iso(), jobId, who);
            if (!a.changes) return false;
            // Every item that was sent is the provider's now, a cancelled one included: its answer is charged.
            await db.prepare(`UPDATE batch_queue SET status = 'submitted', updated_at = ? WHERE job_id = ? AND status = 'queued'`).run(iso(), jobId);
            return true;
        });
        if (!acked) {
            // The claim expired while the provider took the file, and another worker released the items. The
            // batch is never revived over that release: it keeps the provider's id, so the charge can be
            // reconciled, and says why.
            await db.prepare(`UPDATE provider_batches SET provider_batch_id = COALESCE(provider_batch_id, ?), error_code = 'batch.ack_lost',
                error_detail = 'the provider took the batch after the claim of its worker had expired and its items were released', updated_at = ? WHERE id = ?`)
                .run(String(submitted.batchId), iso(), jobId);
            log.warn(`[batch] ${jobId}: the provider took the batch after its claim expired (${String(submitted.batchId)}); not acknowledged`);
            return null;
        }
        return { job: jobId, provider: providerKey, model: modelKey, items: items.length };
    }

    /** When a claim taken now expires. */
    function claimUntil() {
        return new Date(clock.now() + Math.max(10, Number(settings.claimTtlMs) || 0)).toISOString();
    }

    /**
     * Keep this worker's claim on one row current while it works (a provider upload, a run's completion):
     * renewed at a third of its lifetime, only while this worker still holds it. A worker that stops
     * renews nothing, and its claim expires.
     */
    function keepClaim(table, id, where) {
        const every = Math.max(10, Math.floor((Number(settings.claimTtlMs) || 0) / 3));
        const t = setInterval(() => {
            db.prepare(`UPDATE ${table} SET claimed_until = ? WHERE id = ? AND claimed_by = ? AND ${where}`).run(claimUntil(), id, who).catch(() => {});
        }, every);
        t.unref?.();
        return { stop: () => clearInterval(t) };
    }

    /**
     * Items of a batch the provider never took go back to the queue; an item whose run was cancelled
     * meanwhile leaves it (nobody reads its answer, and nothing was charged for it).
     */
    async function releaseDispatch(jobId) {
        await db.prepare(`DELETE FROM batch_queue WHERE job_id = ? AND status = 'queued'
            AND run_id IN (SELECT id FROM runs WHERE status = 'cancelled')`).run(jobId);
        await db.prepare(`UPDATE batch_queue SET job_id = NULL, updated_at = ? WHERE job_id = ? AND status = 'queued'`).run(iso(), jobId);
    }

    /** Only a definite rejection while submitting is an uncharged, replayable failure.
     * A batch the provider already named is not eligible, even if a later read is refused.
     * The batch and item states commit together, so a restart cannot requeue rejected items. */
    async function rejectSubmission(jobId, error) {
        const receipt = JSON.stringify({ ok: false, error });
        const rows = await db.tx(async () => {
            const marked = await db.prepare(`UPDATE provider_batches SET status = 'failed', error_code = ?, error_detail = ?, finished_at = ?, updated_at = ?, claimed_until = NULL, claimed_by = NULL
                WHERE id = ? AND status = 'submitting' AND claimed_by = ?`)
                .run(error.code, error.detail, iso(), iso(), jobId, who);
            if (!marked.changes) return [];
            await db.prepare(`DELETE FROM batch_queue WHERE job_id = ? AND status = 'queued'
                AND run_id IN (SELECT id FROM runs WHERE status = 'cancelled')`).run(jobId);
            return db.prepare(`UPDATE batch_queue SET status = 'settling', receipt = COALESCE(receipt, ?),
                claimed_by = NULL, claimed_until = ?, updated_at = ? WHERE job_id = ? AND status = 'queued' RETURNING *`)
                .all(receipt, iso(), iso(), jobId);
        });
        for (const item of rows || []) await settleItem(item, null);
    }

    /**
     * A worker that stopped while the provider took a batch never learnt the provider's batch id, so no
     * answer can be read for it: once its claim has expired (a live worker keeps renewing it), its items go
     * back to the queue (as a refused batch's do) and the batch says why. A dispatch from before claims
     * were kept expires a claim lifetime after its last write.
     */
    async function releaseLostDispatches() {
        const now = iso();
        const before = new Date(clock.now() - Math.max(10, Number(settings.claimTtlMs) || 0)).toISOString();
        const expired = `status = 'submitting' AND (claimed_until <= ?::timestamptz OR (claimed_until IS NULL AND updated_at <= ?::timestamptz))`;
        const lost = await db.prepare(`SELECT id FROM provider_batches WHERE ${expired}`).all(now, before).catch(() => []);
        for (const job of lost || []) {
            const marked = await db.prepare(`UPDATE provider_batches SET status = 'failed', error_code = 'batch.dispatch_lost', error_detail = 'the worker stopped before the provider named the batch',
                finished_at = ?, updated_at = ?, claimed_until = NULL, claimed_by = NULL WHERE id = ? AND ${expired}`).run(iso(), iso(), job.id, now, before);
            if (marked.changes) await releaseDispatch(job.id);
        }
        // A dispatch marked failed before the provider named it (refused, or lost above) whose release was cut off
        // (a stop, a database error between the two statements), or items claimed for a batch row that is gone:
        // nothing else picks them up, and the run would wait for ever. They are released as a refused batch's are.
        const stranded = await db.prepare(`SELECT DISTINCT job_id FROM batch_queue q WHERE q.status = 'queued' AND q.job_id IS NOT NULL
            AND (NOT EXISTS (SELECT 1 FROM provider_batches pb WHERE pb.id = q.job_id)
              OR EXISTS (SELECT 1 FROM provider_batches pb WHERE pb.id = q.job_id AND pb.status = 'failed' AND pb.provider_batch_id IS NULL))`).all().catch(() => []);
        for (const row of stranded || []) await releaseDispatch(row.job_id);
    }

    /**
     * Claim one submitted provider batch: the claim is the database's, so two workers never share one. The batch
     * looked at longest ago goes first (every claim and release sets updated_at), so with several batches at the
     * provider each one is polled in turn, not only the oldest.
     */
    async function claimJob() {
        const until = new Date(clock.now() + Math.max(10, Number(settings.claimTtlMs) || 0)).toISOString();
        const at = iso();
        const paused = [...new Set([...polls.paused(), ...[...providerRetry.keys()].filter(providerResting)])];
        const excluding = paused.length ? ` AND provider NOT IN (${paused.map(() => '?').join(',')})` : '';
        const row = await db.prepare(`UPDATE provider_batches SET claimed_until = ?, claimed_by = ?, updated_at = ?
            WHERE id = (
                SELECT id FROM provider_batches
                WHERE status = 'submitted' AND (claimed_until IS NULL OR claimed_until <= ?::timestamptz)${excluding}
                ORDER BY updated_at, submitted_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
            RETURNING *`).get(until, who, at, at, ...paused).catch(() => null);
        return row || null;
    }

    /** Give the claim back, so another worker (or this one later) may poll this batch. */
    async function releaseJob(job) {
        await db.prepare('UPDATE provider_batches SET claimed_until = NULL, claimed_by = NULL, updated_at = ? WHERE id = ?').run(iso(), job.id);
    }

    /** One pass of the poller: take one submitted batch, ask the provider about it, settle what is ready. */
    async function pollOnce() {
        if (running) return { skipped: 'running' };
        running = true;
        try {
            // An item whose settle claim expired (the worker stopped while it settled) is finished from its
            // receipt: the provider's measured answer was written before its run was touched, so the replay
            // settles that same answer, even when the provider's file is gone. Without a receipt it goes back
            // into the queue: the provider's answer is still there, and the run must not wait for ever. An item
            // with no provider batch (a re-route that was interrupted) goes back to 'queued', so the deadline
            // is looked at again instead of waiting for a job that does not exist.
            await replayExpiredSettles();
            const job = await claimJob();
            if (!job) return { skipped: 'no batch' };
            if (!polls.begin(job.provider)) { await releaseJob(job); return { skipped: 'provider paused' }; }
            const renew = keepClaim('provider_batches', job.id, "status = 'submitted'");
            try {
                const adapter = await adapterFor(job.provider);
                const state = await adapter.poll({ batchId: job.provider_batch_id });
                if (state.status === 'completed') {
                    await finishJob(job, adapter, state);
                    polls.succeeded(job.provider);
                    return { job: job.id, status: 'completed' };
                }
                if (state.status === 'failed' || state.status === 'expired' || state.status === 'cancelled') {
                    await failJob(job, state, adapter);
                    polls.succeeded(job.provider);
                    return { job: job.id, status: state.status };
                }
                // The provider is still working. When the deadline of the items has passed, the provider cannot
                // meet it: the items go back to the ordinary path, and say so.
                if (await overdue(job)) {
                    await rerouteJob(job, 'the provider could not meet the deadline');
                    polls.succeeded(job.provider);
                    return { job: job.id, status: 'rerouted' };
                }
                await releaseJob(job);
                polls.succeeded(job.provider);
                return { job: job.id, status: state.status };
            } catch (err) {
                // Do not hide database/settlement failures behind the provider's retry policy.
                if (!err || !String(err.code || '').startsWith('batch.provider_')) throw err;
                noteRetryAfter(job.provider, err);
                polls.failed(job.provider, err);
                // Status and answer-file reads can fail even after the provider accepted the
                // batch. A 400/404 here tells us nothing definitive about its items or charges.
                // Keep the accepted job and retry the read with backoff, never resubmit it.
                await releaseJob(job);
                return { error: String(err.code) };
            } finally {
                polls.end(job.provider);
                renew.stop();
            }
        } catch (err) {
            log.warn('[batch] the poller stopped early: ' + String((err && err.message) || err));
            return { error: String((err && err.code) || 'error') };
        } finally {
            running = false;
        }
    }

    /** An item settle claim that has expired: its worker stopped (a live one keeps renewing it). */
    function settleExpired() {
        const before = new Date(clock.now() - Math.max(10, Number(settings.claimTtlMs) || 0)).toISOString();
        return { sql: "status = 'settling' AND ((claimed_until IS NULL AND updated_at <= ?::timestamptz) OR claimed_until <= ?::timestamptz)", args: [before, iso()] };
    }

    async function replayExpiredSettles() {
        // Without a receipt (or without a provider batch: an interrupted re-route) the item goes back.
        const expired = settleExpired();
        await db.prepare(`UPDATE batch_queue SET status = CASE WHEN job_id IS NULL THEN 'queued' ELSE 'submitted' END, claimed_until = NULL, claimed_by = NULL, updated_at = ?
            WHERE ${expired.sql} AND (receipt IS NULL OR job_id IS NULL)`).run(iso(), ...expired.args);
        // With one, the replay settles that receipt.
        const again = settleExpired();
        const rows = await db.prepare(`SELECT * FROM batch_queue WHERE ${again.sql} ORDER BY created_at, id`).all(...again.args);
        for (const item of rows || []) {
            try { await settleItem(item, null); }
            catch (err) { log.warn(`[batch] ${item.id}: the replayed settle stopped early: ${String((err && err.message) || err)}`); }
        }
    }

    /** The items of a batch whose deadline has passed while the provider was still working. */
    async function overdue(job) {
        const row = await db.prepare(`SELECT COUNT(*) AS n FROM batch_queue
            WHERE job_id = ? AND status = 'submitted' AND deadline_at <= ?::timestamptz`).get(job.id, iso());
        return Boolean(row && Number(row.n) > 0);
    }

    /** The provider answered: every item is written onto its run and the run finishes on the ordinary path. */
    async function finishJob(job, adapter, state) {
        const items = await db.prepare(`SELECT * FROM batch_queue WHERE job_id = ? AND status = 'submitted' ORDER BY created_at`).all(job.id);
        const byId = await resultsOf(adapter, state, await sentOrder(job));
        for (const item of items || []) {
            const res = byId.get(String(item.id)) || null;
            await settleItem(item, res);
        }
        await keepErasedCosts(job, byId);
        await db.prepare(`UPDATE provider_batches SET status = 'completed', finished_at = ?, updated_at = ?, claimed_until = NULL, claimed_by = NULL WHERE id = ?`)
            .run(iso(), iso(), job.id);
    }

    /**
     * Every item of a provider batch, in the order it was sent (submitGroup's order), settled or not: an
     * adapter whose inline answers carry no key matches them by this order.
     */
    async function sentOrder(job) {
        const rows = await db.prepare('SELECT id FROM batch_queue WHERE job_id = ? ORDER BY created_at, id').all(job.id);
        return (rows || []).map((r) => String(r.id));
    }

    /** The provider's answers by item id: its output file (or inline answers) and its error file. */
    async function resultsOf(adapter, state, order = null) {
        const results = [];
        if (state.outputFileId) {
            const text = await adapter.download({ fileId: state.outputFileId });
            for (const row of adapter.parseResults(text, { raw: state.raw, order })) results.push(row);
        }
        // The provider's error file: the requests it refused. A partial failure is a failure of that one
        // item only: the other answers are still written onto their runs.
        if (state.errorFileId) {
            const text = await adapter.download({ fileId: state.errorFileId });
            for (const row of adapter.parseResults(text, { order })) results.push(row);
        }
        const byId = new Map();
        for (const row of results) if (row && row.custom_id != null) byId.set(String(row.custom_id), row);
        return byId;
    }

    /**
     * The provider gave up on the batch (failed, cancelled, expired). An answer it still returned was
     * charged by the provider, so it is settled on its own item at its measured usage; every other item
     * fails, and is charged nothing.
     */
    async function failJob(job, state, adapter = null) {
        const items = await db.prepare(`SELECT * FROM batch_queue WHERE job_id = ? AND status = 'submitted' ORDER BY created_at`).all(job.id);
        const byId = adapter && (state.outputFileId || state.errorFileId) ? await resultsOf(adapter, state, await sentOrder(job)) : new Map();
        for (const item of items || []) {
            await settleItem(item, byId.get(String(item.id)) || { ok: false, error: { code: 'batch.provider_failed', detail: 'the provider did not answer this request' } });
        }
        await keepErasedCosts(job, byId);
        await db.prepare(`UPDATE provider_batches SET status = 'failed', error_code = ?, error_detail = ?, finished_at = ?, updated_at = ?, claimed_until = NULL, claimed_by = NULL WHERE id = ?`)
            .run(String(state.status || 'failed').slice(0, 40), 'the provider did not finish the batch', iso(), iso(), job.id);
    }

    /**
     * Write one answer onto its run and fire the run's normal completion.
     *
     * The cost written on the run is the provider's BATCH price (its list price times its own batch
     * discount), because that is what the provider really charged for the tier it really ran on.
     *
     * The order is what makes a replay safe: the claim (this worker, until when; renewed while it works),
     * then the receipt (the provider's measured answer and its price, written once: a replay reads the
     * receipt, never a second answer), then the run's completion (idempotent on the run), and last the
     * item's outcome, only while this worker still holds the claim.
     */
    async function settleItem(item, res) {
        // Only an item that is still waiting, or whose settle claim expired, is settled: two pollers can never
        // settle the same one.
        const expired = settleExpired();
        const claimed = await db.prepare(`UPDATE batch_queue SET status = 'settling', claimed_by = ?, claimed_until = ?, updated_at = ?
            WHERE id = ? AND (status = 'submitted' OR (${expired.sql})) RETURNING id, receipt`)
            .get(who, claimUntil(), iso(), item.id, ...expired.args).catch(() => null);
        if (!claimed) return false;
        const renew = keepClaim('batch_queue', item.id, "status = 'settling'");
        try {
            let receipt = claimed.receipt ? JSON.parse(claimed.receipt) : null;
            const replay = Boolean(receipt);
            if (!receipt) {
                receipt = await receiptOf(item, res);
                // Only while the row is still being settled: a deleted account's row has ended (server/batch/erased.js).
                const wrote = await db.prepare("UPDATE batch_queue SET receipt = ? WHERE id = ? AND claimed_by = ? AND status = 'settling' AND receipt IS NULL")
                    .run(JSON.stringify(receipt), item.id, who);
                if (!wrote.changes) { await keepErasedCost(item, receipt); return false; }
            }
            // The plan the item was queued with: what a restarted service needs to finish this run.
            const plan = item.plan ? JSON.parse(item.plan) : {};
            if (receipt.ok) {
                await runs.completeBatch(item.run_id, {
                    ok: true,
                    output: receipt.output || { text: '' },
                    usage: receipt.usage,
                    cost: Number(BigInt(receipt.nano)) / Number(NANO_PER_USD),
                    provider: item.provider,
                    model: item.model,
                    holdRetail: receipt.holdRetail,
                    access: receipt.access,
                    explain: { objective: 'batch', reasons: [`answered by the provider's own batch API (${item.provider})`], selected: `batch:${item.provider}`, candidates: [], attempts: [] },
                    serviceTier: 'batch',
                    maxTokens: plan.maxTokens || 4096,
                    // BA3: a run-level item resumes its own workflow step with this answer; a customer batch
                    // item's run is the ai.complete run the batcher created, which the shortcut finishes.
                    ...(receipt.incomplete ? { incomplete: true, stopReason: receipt.stopped } : {}),
                    ...(plan.runLevel ? { resume: true, stepKind: plan.stepKind || null } : {}),
                }, { plan, costCheck: await checkFor(item, plan), replay });
                const done = await db.prepare(`UPDATE batch_queue SET status = 'succeeded', answer = ?, usage = ?, cost_nano_usd = ?, error_code = ?, error_detail = ?, claimed_by = NULL, claimed_until = NULL, updated_at = ?
                    WHERE id = ? AND claimed_by = ? AND status = 'settling'`)
                    .run(String((receipt.output && receipt.output.text) || '').slice(0, 20000), JSON.stringify(receipt.rawUsage), String(receipt.nano),
                        receipt.incomplete ? 'batch.incomplete' : null, receipt.stopped, iso(), item.id, who);
                // The account was deleted while this settled: what the provider charged is still kept, its answer is not.
                if (!done.changes) { await keepErasedCost(item, receipt); return false; }
            } else {
                const err = receipt.error;
                await runs.completeBatch(item.run_id, { ok: false, error: err }, { plan, replay });
                const done = await db.prepare(`UPDATE batch_queue SET status = 'failed', error_code = ?, error_detail = ?, claimed_by = NULL, claimed_until = NULL, updated_at = ?
                    WHERE id = ? AND claimed_by = ? AND status = 'settling'`)
                    .run(err.code, err.detail, iso(), item.id, who);
                if (!done.changes) return false;
            }
        } finally {
            renew.stop();
        }
        await writeBack(item);
        return true;
    }

    /**
     * The rows of this provider batch that a deleted account's erase ended (server/batch/erased.js): the provider still
     * answered them and charged for them, so what each cost is kept (keepErasedCost). Nothing else is done with them.
     */
    async function keepErasedCosts(job, byId) {
        const erased = await db.prepare('SELECT * FROM batch_queue WHERE job_id = ? AND status = ? AND error_code = ? AND usage IS NULL ORDER BY created_at, id')
            .all(job.id, 'failed', ERASED_CODE);
        for (const item of erased || []) {
            const res = byId.get(String(item.id)) || null;
            if (!(res && res.ok)) continue;
            await keepErasedCost(item, await receiptOf(item, res));
        }
    }

    /**
     * A deleted account's row the provider answered: the provider's measured usage and the batch price of it are kept
     * on the row, and the cost on its customer item, as the money record of what the network paid. The answer is never
     * written, no run is finished with it, the item's charge is not touched and its updated_at (the loss budget's day)
     * never moves. Only a row the erase ended, once. The row's usage and the item's cost are one write: the row's
     * usage is what says "kept", so a stop between the two would leave the item's cost at zero for good, and a retry
     * finds both still to do. → whether it was kept.
     */
    async function keepErasedCost(item, receipt) {
        if (!receipt || !receipt.ok) return false;
        return db.tx(async () => {
            const kept = await db.prepare(`UPDATE batch_queue SET usage = ?, cost_nano_usd = ?, updated_at = ?
                WHERE id = ? AND status = 'failed' AND error_code = ? AND usage IS NULL`)
                .run(JSON.stringify(receipt.rawUsage || {}), String(receipt.nano), iso(), item.id, ERASED_CODE);
            if (!kept.changes) return false;
            if (item.batch_id != null && item.idx != null) {
                await db.prepare('UPDATE batch_items SET cost_nano_usd = ? WHERE batch_id = ? AND idx = ? AND reason = ?')
                    .run(String(receipt.nano), item.batch_id, item.idx, ERASED_REASON);
            }
            return true;
        });
    }

    /**
     * The receipt of one answer: what the provider answered, its measured usage and the batch price of that
     * usage. It is computed once, from the provider's answer, and kept on the item.
     */
    async function receiptOf(item, res) {
        if (!(res && res.ok)) {
            const err = (res && res.error) || { code: 'batch.no_answer', detail: 'the provider did not answer this request' };
            return { ok: false, error: { code: String(err.code || 'batch.item_failed').slice(0, 80), detail: String(err.detail || '').slice(0, 400) } };
        }
        const cards = await cardsFor(item.provider, item.model);
        const usage = res.usage || { input: 0, output: 0, cached: 0, cache_write: 0 };
        const net = Math.max(0, Number(usage.input || 0) - Number(usage.cached || 0) - Number(usage.cache_write || 0));
        const nano = cards && cards.batch
            ? retailChargeNano(cards.batch, { input: net, cached: Number(usage.cached || 0), cacheWrite: Number(usage.cache_write || 0), output: Number(usage.output || 0) })
            : 0n;
        // A truncated or refused answer is still the provider's answer, and still charged: it says so on
        // its run, its queue row and the customer's item, so nobody reads it as a finished one.
        const incomplete = res.incomplete === true;
        return {
            ok: true,
            output: res.output || { text: '' },
            rawUsage: usage,
            usage: { input: Number(usage.input || 0), output: Number(usage.output || 0), reasoning: Number(usage.reasoning || 0), cached: Number(usage.cached || 0), cache_write: Number(usage.cache_write || 0) },
            nano: String(nano),
            holdRetail: item.hold_card ? JSON.parse(item.hold_card) : (cards ? cards.retail : null),
            access: cards ? cards.access : 'UNVERIFIED',
            incomplete,
            stopped: incomplete ? `the provider stopped before the answer was complete: ${String(res.stop_reason || 'truncated or refused').slice(0, 80)}` : null,
        };
    }

    /**
     * The deadline passed and the provider cannot meet it: the item goes back to the ordinary path. The
     * run answers through the pool as any other run does, and the item says it was re-routed. A run-level
     * run (BA3) re-routes into the background class, exactly once: the item is then no longer queued, and
     * the run itself never asks for a batch again. It answers true when it re-routed, 'withdrawn' when the run ended because
     * the person who pays it took their yes back, and false when the item was not its to take.
     */
    async function rerouteItem(item, reason, from = 'submitted') {
        // A queued item that is being sent belongs to its provider batch, not to the deadline.
        const claimed = await db.prepare(`UPDATE batch_queue SET status = 'settling', claimed_by = ?, claimed_until = ?, updated_at = ? WHERE id = ? AND status = ?${from === 'queued' ? ' AND job_id IS NULL' : ''} RETURNING id`)
            .get(who, claimUntil(), iso(), item.id, from).catch(() => null);
        if (!claimed) return false;
        // The ordinary path calls a provider: the claim stays current while it does.
        const renew = keepClaim('batch_queue', item.id, "status = 'settling'");
        try {
            const plan = item.plan ? JSON.parse(item.plan) : {};
            // A run the person's yes pays whose yes was taken back while it waited is never re-routed: it ends uncharged.
            // A yes that cannot be read here is read again by the run itself before it starts (runs.js), which fails it.
            if (await withdrawn(item).catch(() => false)) {
                await failWithdrawn(item, plan);
                return 'withdrawn';
            }
            if (plan.runLevel && item.run_id) {
                const row = await db.prepare('SELECT options FROM runs WHERE id = ?').get(item.run_id).catch(() => null);
                const opts = row && row.options ? (JSON.parse(row.options) || {}) : {};
                opts.latency_clamped = { asked: 'batch', used: 'background' };
                await db.prepare("UPDATE runs SET latency_class = 'background', options = ? WHERE id = ?")
                    .run(JSON.stringify(opts), item.run_id).catch(() => null);
            }
            const done = await runs.completeBatch(item.run_id, { reroute: true }, { plan });
            // The yes was there when read above, but taken back before the run started: the run itself refused to spend
            // (runs.js), so the item did not re-route either. It ends as a yes taken back before the read does.
            if (done && done.status === 'failed' && done.error && done.error.code === 'ai.spend_not_allowed') {
                await markWithdrawn(item);
                return 'withdrawn';
            }
            // A row a deleted account's erase ended while it re-routed stays ended (server/batch/erased.js).
            await db.prepare(`UPDATE batch_queue SET status = 'rerouted', error_code = 'batch.rerouted', error_detail = ?, claimed_by = NULL, claimed_until = NULL, updated_at = ?
                WHERE id = ? AND error_code IS DISTINCT FROM 'account.erased'`)
                .run(String(reason || '').slice(0, 300), iso(), item.id);
        } finally {
            renew.stop();
        }
        await writeBack(item);
        return true;
    }

    /** Whether the item's run is one the person's yes pays and that yes is gone now (runs.js reads it). A failed read throws. */
    async function withdrawn(item) {
        if (!item || !item.run_id || typeof runs.consentWithdrawn !== 'function') return false;
        return runs.consentWithdrawn(item.run_id);
    }

    /** A waiting item taken out of the send (submitGroup) because the yes that pays it is gone: it ends here, once. */
    async function endWithdrawn(item) {
        const claimed = await db.prepare(`UPDATE batch_queue SET status = 'settling', claimed_by = ?, claimed_until = ?, updated_at = ? WHERE id = ? AND status = 'queued' AND job_id IS NULL RETURNING id`)
            .get(who, claimUntil(), iso(), item.id).catch(() => null);
        if (!claimed) return false;
        const renew = keepClaim('batch_queue', item.id, "status = 'settling'");
        try { await failWithdrawn(item, item.plan ? JSON.parse(item.plan) : {}); }
        finally { renew.stop(); }
        return true;
    }

    /**
     * The item's run fails with ai.spend_not_allowed on the ordinary failure path (nothing was asked of a provider, so its
     * hold on the person's caps goes back at nothing), and the claimed item says why. Its customer item is written too.
     */
    async function failWithdrawn(item, plan) {
        await runs.completeBatch(item.run_id, { ok: false, error: WITHDRAWN }, { plan });
        await markWithdrawn(item);
    }

    /** The claimed item of a run that ended with ai.spend_not_allowed says so, and so does its customer item. */
    async function markWithdrawn(item) {
        await db.prepare(`UPDATE batch_queue SET status = 'failed', error_code = ?, error_detail = ?, claimed_by = NULL, claimed_until = NULL, updated_at = ?
            WHERE id = ? AND claimed_by = ? AND status = 'settling'`).run(WITHDRAWN.code, WITHDRAWN.detail, iso(), item.id, who);
        await writeBack(item);
    }

    /** The items whose deadline passed before the provider ever took them. */
    async function reroutePending(reason) {
        const rows = await db.prepare(`SELECT * FROM batch_queue WHERE status = 'queued' AND job_id IS NULL AND deadline_at <= ?::timestamptz`).all(iso()).catch(() => []);
        let n = 0;
        // Only an item that re-routed counts; one whose payer took their yes back ended instead.
        for (const item of rows || []) if (await rerouteItem(item, reason, 'queued') === true) n++;
        return n;
    }

    async function rerouteJob(job, reason) {
        const items = await db.prepare(`SELECT * FROM batch_queue WHERE job_id = ? AND status = 'submitted'`).all(job.id);
        for (const item of items || []) await rerouteItem(item, reason, 'submitted');
        await db.prepare(`UPDATE provider_batches SET status = 'expired', error_code = 'batch.rerouted', error_detail = ?, finished_at = ?, updated_at = ?, claimed_until = NULL, claimed_by = NULL WHERE id = ?`)
            .run(String(reason || '').slice(0, 300), iso(), iso(), job.id);
    }

    /**
     * The settle check of a customer item, rebuilt after a restart: the batch service knows the rule (the
     * route's own price against what the customer paid, and the loss budget), and the item's row and the
     * plan carry what the rule needs.
     */
    async function checkFor(item, plan) {
        if (!service || !plan.route || !plan.charge || !item.batch_id) return null;
        const batch = await db.prepare('SELECT * FROM batches WHERE id = ?').get(item.batch_id).catch(() => null);
        if (!batch) return null;
        const row = await db.prepare('SELECT * FROM batch_items WHERE batch_id = ? AND idx = ?').get(item.batch_id, item.idx).catch(() => null);
        if (!row) return null;
        return service.settleCheckFor({ item: row, route: plan.route, charge: plan.charge, batch });
    }

    /** Write the item's outcome back onto the customer's batch item, and close the batch when it is done. */
    async function writeBack(item) {
        if (!item.batch_id || item.idx == null) return;
        const row = await db.prepare(`SELECT status, answer, usage, cost_nano_usd, error_code, error_detail FROM batch_queue WHERE id = ?`).get(item.id);
        if (!row) return;
        if (row.status === 'rerouted') await writeRunOnto({ batchId: item.batch_id, idx: item.idx, runId: item.run_id, detail: row.error_detail });
        else await writeAnswer(item, row);
        if (service && typeof service.finishBatch === 'function') {
            const batch = await db.prepare('SELECT * FROM batches WHERE id = ?').get(item.batch_id).catch(() => null);
            if (batch) await service.finishBatch(batch);
        }
    }

    /** The provider's own batch answer (or its failure), written onto the customer's item (never onto a deleted account's). */
    async function writeAnswer(item, row) {
        const status = row.status === 'succeeded' ? 'succeeded' : 'failed';
        await db.prepare(`UPDATE batch_items SET status = ?, run_id = ?, answer = ?, cost_nano_usd = ?, charged_nano_usd = ?, error_code = ?, error_detail = ?,
            claimed_until = NULL, claimed_by = NULL, updated_at = ?
            WHERE batch_id = ? AND idx = ? AND ${NOT_ERASED}`)
            .run(status, item.run_id || null, row.answer || null, row.cost_nano_usd || '0', row.cost_nano_usd || '0',
                row.error_code || null, row.error_detail || null, iso(), item.batch_id, item.idx);
    }

    /**
     * A re-routed item: its own run answered it on the ordinary path and settled the customer's money there.
     * The item is written from that run: succeeded with the run's answer and charge, or failed (or cancelled)
     * with the run's error. It never goes back to waiting while it has a run, because the batch worker would
     * run it a second time, or expire it as "not charged" after the run was charged.
     *
     * A run that has not finished, or a run or item that cannot be read now, leaves the item running with that
     * run: it is never claimed again, and never told it was charged or not charged. An item whose account was
     * deleted is never written (server/batch/erased.js).
     */
    async function writeRunOnto({ batchId, idx, runId, detail = null }) {
        const run = runId
            ? await db.prepare('SELECT status, output, cost_usd, provider_key, model_key, error_code, error_detail FROM runs WHERE id = ?').get(String(runId)).catch(() => null)
            : null;
        // The settle check refused the route (it cost more than the customer paid): the hold was released and
        // nothing was charged. The answer is the customer's all the same; the network paid for it.
        const mark = await db.prepare('SELECT error_code, error_detail FROM batch_items WHERE batch_id = ? AND idx = ?').get(batchId, idx).catch(() => undefined);
        const done = run && mark !== undefined && ['succeeded', 'failed', 'cancelled'].includes(run.status);
        if (!done) {
            if (!runId) return;
            log.warn(`[batch] ${batchId}/${idx}: the re-routed run ${runId} has not finished (or could not be read); the item keeps it`);
            await db.prepare(`UPDATE batch_items SET status = 'running', run_id = ?, error_code = 'batch.rerouted', error_detail = ?, capacity = 'rerouted',
                claimed_until = NULL, claimed_by = NULL, updated_at = ? WHERE batch_id = ? AND idx = ? AND ${NOT_ERASED}`)
                .run(String(runId), String(detail || '').slice(0, 300) || null, iso(), batchId, idx);
            return;
        }
        const refused = Boolean(mark && mark.error_code === 'batch.cost_exceeded');
        let cost = 0n;
        try { cost = parseCostUsd(Number(run.cost_usd || 0).toFixed(9)) || 0n; } catch { cost = 0n; }
        if (run.status === 'succeeded') {
            const answer = service && typeof service.textOf === 'function' ? service.textOf(run) : null;
            await db.prepare(`UPDATE batch_items SET status = 'succeeded', run_id = ?, answer = ?, cost_nano_usd = ?, charged_nano_usd = ?, error_code = ?, error_detail = ?,
                capacity = 'rerouted', route_provider = COALESCE(?, route_provider), route_model = COALESCE(?, route_model), waiting_reason = NULL,
                claimed_until = NULL, claimed_by = NULL, updated_at = ? WHERE batch_id = ? AND idx = ? AND ${NOT_ERASED}`)
                .run(String(runId), answer, String(cost), refused ? '0' : String(cost),
                    refused ? mark.error_code : null, refused ? mark.error_detail : null,
                    run.provider_key || null, run.model_key || null, iso(), batchId, idx);
            return;
        }
        await db.prepare(`UPDATE batch_items SET status = ?, run_id = ?, answer = NULL, cost_nano_usd = ?, charged_nano_usd = 0, error_code = ?, error_detail = ?,
            capacity = 'rerouted', waiting_reason = NULL, claimed_until = NULL, claimed_by = NULL, updated_at = ? WHERE batch_id = ? AND idx = ? AND ${NOT_ERASED}`)
            .run(run.status, String(runId), String(cost), String(run.error_code || (run.status === 'cancelled' ? 'run.cancelled' : 'run_failed')).slice(0, 80),
                String(run.error_detail || 'the re-routed run did not succeed').slice(0, 500), iso(), batchId, idx);
    }

    /** One pass of the whole worker: submit what is ready, then settle what the provider answered. */
    async function runOnce() {
        const submitted = await submitOnce();
        const polled = await pollOnce();
        return { submitted, polled };
    }

    function start() {
        if (timer) return timer;
        const every = Math.max(10, Number(settings.pollMs) || 60000);   // the production floor lives in config.js (batch.native.pollMs)
        timer = setInterval(() => { runOnce().catch(() => {}); }, every);
        timer.unref?.();
        return timer;
    }

    function stop() {
        if (timer) { clearInterval(timer); timer = null; }
    }

    /** The batch service, so that a customer's batch is closed when its items are done. */
    function attach(theService) { service = theService; return api; }

    const api = { enqueue, enqueueRun, planRun, submitOnce, pollOnce, runOnce, start, stop, settings, cardsFor, scaleCard, attach, writeRunOnto };
    return api;
}

module.exports = { createBatcher, scaleCard, toCard, ADAPTERS };
