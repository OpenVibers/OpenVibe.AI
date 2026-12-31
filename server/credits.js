'use strict';
/**
 * OpenVibe AI ↔ Billing Balance (AI Exchange F, P7; CHECKPOINT D2, D9, D10, D12), behind `AI_CREDITS` (off).
 *
 * A request on a PAID MANAGED route (the catalog's `provider_access` is OWN_DEPLOYMENT or AUTHORIZED_WHOLESALE)
 * reserves its worst case before any provider is called:
 *
 *     hold = ceil(input estimate × retail input) + ceil(max_tokens × retail output) + per-request
 *
 * capped by the caller's optional `max_cost_usd` (parsed as an exact decimal, at most 9 fractional digits, finer
 * digits rounded up to the next nano-USD; never a float). The hold is keyed by the immutable run and payer and
 * fingerprinted with the resolved model, token caps and rate version. Billing's 402
 * `billing.insufficient_funds` becomes AI's own 402 before the provider runs; any other Billing failure fails
 * closed (503 `billing.unavailable`) rather than serving unpaid capacity.
 *
 * Who pays (D12). An app's run holds against its PROJECT's Balance: the hold carries the app subject
 * ({ type: 'app', id }) and its project_id, and Billing needs no owner lookup. A person's own run holds against
 * their PERSONAL Balance: the user subject ({ type: 'user', id }) and no project_id. A first-party run with no
 * payer (no person and no app) has no account: the pool skips paid offers that carry a versioned retail card
 * (`payer_required`) rather than serve them free. A sandbox app is free-only (D10), so it never holds.
 *
 * When `max_cost_usd` binds, the affordable output is computed in BigInt from nano-USD per million tokens
 * (floor((cap - input charge - per-request) × 1e6 / output rate)); the provider receives that clamped
 * `max_tokens`. Fewer than one affordable token is a 402 before the provider. A later managed fallback whose
 * own worst case exceeds the hold extends the hold by the difference (capped by max_cost_usd, clamping its
 * output the same way); if Billing refuses the extension the attempt is skipped as `hold_not_extended`.
 *
 * Paid dispatches debit one run-wide budget at their own cards. A later free route cannot erase earlier spend.
 * At the end one settlement carries the paid token counts and exact retail total. Its immutable body is committed
 * with the run before Billing can charge; identical replays do not take money twice. An outage retries through the
 * outbox; a terminal refusal goes to review. An error before producing any managed usage releases its hold;
 * an abort settles the partial managed usage that did reach the caller.
 *
 * BYOK is never charged and never held: a run on a person's own key, their machine or a project's own provider
 * only produces CUSTOMER_BYOK attempts, so no hold is ever created for it (there is no hold to settle `byok` on;
 * Billing's settle needs one). A run that falls back from BYOK to managed supply holds and settles the managed
 * part normally.
 *
 * Money is integer nano-USD in BigInt here, never a float (D1).
 */
const { AiError, sha256, iso } = require('./util');
const { approxTokens } = require('./providers/common');
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const MANAGED_ACCESS = new Set(['OWN_DEPLOYMENT', 'AUTHORIZED_WHOLESALE', 'COMMUNITY', 'COMMUNITY_ENDPOINT']);
const PER_MILLION = 1000000n;
const NANO_PER_USD = 1000000000n;
const USR_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const PROJECT_RE = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
/** The four capabilities Billing names for AI (Contracts v0.289.1, one per operation). */
const CAPABILITIES = ['billing.credit.hold.create', 'billing.credit.hold.extend', 'billing.credit.hold.settle', 'billing.credit.hold.release'];
/** A prepaid answer has no retail charge; a settle still needs a card, and this says why the charge is zero. */
const ZERO_RETAIL = Object.freeze({ version: 'prepaid', nano_usd_per_m: Object.freeze({ input: '0', cached_read: '0', cache_write: '0', output: '0' }), per_request_nano_usd: '0' });

/**
 * `max_cost_usd` as an exact decimal amount: a JSON number is stringified first, exponent forms are refused
 * (422), up to 9 fractional digits are exact and any finer non-zero digit rounds up to the next nano-USD.
 * Returns BigInt nano-USD, or null when absent.
 */
function parseCostUsd(value, field = 'max_cost_usd') {
    if (value == null) return null;
    // A number has no spelling: JavaScript writes 0.0000001 as 1e-7. An exponent somebody typed as text is still refused.
    const raw = (typeof value === 'number' && value > 0 && value < 1e-6 ? value.toFixed(20) : String(value)).trim();
    if (!/^[0-9]+(?:\.[0-9]+)?$/.test(raw)) throw new AiError(422, 'input.invalid', `${field} must be a plain decimal amount with no exponent (for example 0.000000001)`);
    const [whole, frac = ''] = raw.split('.');
    let nano;
    try { nano = BigInt(whole) * NANO_PER_USD; } catch { throw new AiError(422, 'input.invalid', `${field} is too large`); }
    nano += BigInt((frac + '000000000').slice(0, 9));
    if (/[1-9]/.test(frac.slice(9))) nano += 1n;
    // Billing's money fields are 1-19 digits; a bigger amount is refused here rather than by Billing later.
    if (nano >= 10000000000000000000n) throw new AiError(422, 'input.invalid', `${field} is too large`);
    return nano;
}

/** ceil(tokens × nano-per-million / 1e6), the D1 rule, per component. */
function chargeNano(tokens, nanoPerM) {
    const t = BigInt(Math.max(0, Math.trunc(Number(tokens) || 0)));
    const rate = BigInt(String(nanoPerM == null ? '0' : nanoPerM));
    if (t === 0n || rate === 0n) return 0n;
    const num = t * rate;
    const div = num / PER_MILLION;
    return num % PER_MILLION === 0n ? div : div + 1n;
}

/** A model row's `retail_rate` (catalog) in the Billing settle shape, named by its version or its price's own fingerprint; null without a price.
 * A card named by its fingerprint was never written down as a whole: what its row leaves out about cached words costs what the meter counts for it
 * (rate-cards.js: a read a tenth of the input price, a write the input price), not nothing. */
function retailOf(rate) {
    if (!rate || typeof rate !== 'object') return null;
    const version = String(rate.version || rate.fingerprint || '').trim();
    if (!version) return null;
    const own = !rate.version, input = BigInt(String(rate.input_nano_usd_per_m == null ? '0' : rate.input_nano_usd_per_m));
    const perM = {
        input: String(rate.input_nano_usd_per_m == null ? '0' : rate.input_nano_usd_per_m),
        cached_read: String(rate.cached_read_nano_usd_per_m == null ? (own ? (input + 9n) / 10n : '0') : rate.cached_read_nano_usd_per_m),
        cache_write: String(rate.cache_write_nano_usd_per_m == null ? (own ? input : '0') : rate.cache_write_nano_usd_per_m),
        output: String(rate.output_nano_usd_per_m == null ? '0' : rate.output_nano_usd_per_m),
    };
    return { version, nano_usd_per_m: perM, per_request_nano_usd: String(rate.per_request_nano_usd == null ? '0' : rate.per_request_nano_usd) };
}

/**
 * The discounts a request may be charged at. A batch is charged at half the retail rate: every
 * component of the card is halved, and the card says so in its version.
 */
const DISCOUNTS = {
    half: { name: 'batch-half', num: 1n, den: 2n },
};

/**
 * The card a discount is charged on: the retail card with every rate halved (rounded down to the nano,
 * so the customer is never charged more than half), under a version that names the discount. Billing is
 * given this card at the hold and at the settle, so the ledger records the price actually charged.
 */
function applyDiscount(retail, discount) {
    if (!retail) return null;
    const d = DISCOUNTS[String(discount || '').toLowerCase()];
    if (!d) return retail;
    const half = (v) => {
        const n = BigInt(String(v == null ? '0' : v));
        return ((n * d.num) / d.den).toString();
    };
    const perM = retail.nano_usd_per_m || {};
    return {
        version: `${retail.version}:${d.name}`.slice(0, 200),
        nano_usd_per_m: {
            input: half(perM.input),
            cached_read: half(perM.cached_read),
            cache_write: half(perM.cache_write),
            output: half(perM.output),
        },
        per_request_nano_usd: half(retail.per_request_nano_usd),
    };
}

/** The retail charge for some usage, the same arithmetic Billing applies (used for the hold and the extension). */
function retailChargeNano(retail, { input = 0, cached = 0, cacheWrite = 0, output = 0 } = {}) {
    const perM = (retail && retail.nano_usd_per_m) || {};
    return BigInt(retail && retail.per_request_nano_usd ? retail.per_request_nano_usd : '0')
        + chargeNano(input, perM.input) + chargeNano(cached, perM.cached_read)
        + chargeNano(cacheWrite, perM.cache_write) + chargeNano(output, perM.output);
}

/**
 * The hold a request can afford: its own card, the input estimate and the requested output cap, clamped by
 * max_cost_usd. Returns { maxTokens, amount }; throws 402 when the cap cannot buy even one output token.
 */
function affordable(retail, { inputTokens, maxTokens, maxCostNano = null }) {
    const perM = retail.nano_usd_per_m || {};
    const base = BigInt(retail.per_request_nano_usd || '0') + chargeNano(inputTokens, perM.input);
    const requested = Math.max(1, Math.trunc(Number(maxTokens) || 1024));
    let tokens = requested;
    if (maxCostNano != null) {
        if (maxCostNano < base) throw new AiError(402, 'billing.insufficient_funds', 'max_cost_usd is below this request\'s minimum cost');
        const rate = BigInt(String(perM.output == null ? '0' : perM.output));
        if (rate > 0n) {
            // floor((cap - base) × 1e6 / rate-per-million), in BigInt: the review's D1 arithmetic.
            const can = ((maxCostNano - base) * PER_MILLION) / rate;
            if (can < 1n) throw new AiError(402, 'billing.insufficient_funds', 'max_cost_usd leaves no room for any output token');
            if (can < BigInt(tokens)) tokens = Number(can);
        }
    }
    const amount = base + chargeNano(tokens, perM.output);
    return { maxTokens: tokens, amount };
}

/** The text a streamed delta carries, for the output estimate (OpenAI and Anthropic event shapes). */
function deltaText(d) {
    if (!d) return '';
    const delta = d.delta || (d.data && d.data.delta) || null;
    if (!delta) return '';
    if (typeof delta.content === 'string') return delta.content;
    if (typeof delta.text === 'string') return delta.text;
    if (typeof delta.partial_json === 'string') return delta.partial_json;
    if (Array.isArray(delta.tool_calls)) return delta.tool_calls.map((t) => (t && t.function && t.function.arguments) || '').join('');
    return '';
}

/**
 * Who pays (D12): an app (subject { type: 'app', id }) holds against its project's Balance; otherwise a person
 * (the request's `on_behalf_of`, subject { type: 'user', id }) holds against their personal Balance. An app is
 * always the app, whatever claim a service set on its token. A first-party service with neither has no payer and
 * gets no session (the pool refuses it paid offers).
 */
function payerOf({ onBehalfOf = null, appId = null } = {}) {
    if (appId) return { type: 'app', id: String(appId) };
    if (onBehalfOf && USR_RE.test(String(onBehalfOf))) return { type: 'user', id: String(onBehalfOf) };
    return null;
}

/** The project whose Balance an app's hold spends: its own project, never a person's attribution. */
function projectOf({ projectId = null, attribution = null } = {}) {
    if (projectId && PROJECT_RE.test(String(projectId))) return String(projectId);
    const id = attribution && attribution.type === 'project' ? String(attribution.id || '') : '';
    return PROJECT_RE.test(id) ? id : null;
}

/** Billing could not be reached or used: the one sentence a person reads, never a path or an internal word. */
const UNUSABLE = 'Balance cannot be used on this server right now';

/** A Billing error -> the API's own error: 402 keeps its code, everything else fails closed as unavailable. */
function billingError(status, body, what) {
    const detail = (body && (body.detail || body.title || body.message)) || `Billing ${what} failed`;
    // The public word is Balance, never Credits: 402 keeps its code and says what is short.
    if (status === 402) return new AiError(402, 'billing.insufficient_funds', 'Not enough Vibes for this');
    if (status === 409) return new AiError(409, 'billing.conflict', String(detail).slice(0, 500));
    if (status === 422) return new AiError(422, 'billing.invalid_request', String(detail).slice(0, 500));
    return new AiError(503, 'billing.unavailable', UNUSABLE);
}

/**
 * The token service could not give AI a Billing token. Only when it answered and refused (a 4xx such as 400 invalid_scope)
 * are payments closed here (`paymentsClosed`, which an Exchange key's refusal says: providers/free-chat.js); a token
 * service that is slow, down or answers 5xx is Balance not usable for a moment, and the next call may pay.
 */
function tokenRefused(err) {
    const out = new AiError(503, 'billing.unavailable', UNUSABLE);
    const status = Number(err && err.status);
    if (status >= 400 && status < 500) out.paymentsClosed = true;
    return out;
}

function createBillingClient({ billingUrl, audience, tokens, fetchImpl = globalThis.fetch, timeoutMs = 5000 }) {
    const base = String(billingUrl || '').replace(/\/+$/, '');
    async function call(method, path, body, requestId) {
        let token;
        // The token service may refuse AI the Billing scopes (12-28: 400 invalid_scope): that is Balance not usable here,
        // said plainly (and a settle stays queued, 503), never a crash read as run.internal.
        try { token = await tokens.getToken({ audience }); } catch (err) { throw tokenRefused(err); }
        const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json' };
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (requestId) headers['X-OpenVibe-Request-Id'] = requestId;
        let res;
        try {
            res = await fetchImpl(`${base}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
        } catch (err) {
            throw new AiError(503, 'billing.unavailable', `${UNUSABLE} (${(err && err.name === 'TimeoutError') ? 'Billing did not answer in time' : 'Billing could not be reached'})`);
        }
        const json = await res.json().catch(() => null);
        if (!res.ok) throw billingError(res.status, json, path);
        return json || {};
    }
    return {
        hold: (body, requestId) => call('POST', '/internal/credits/holds', body, requestId),
        extend: (id, body, requestId) => call('POST', `/internal/credits/holds/${encodeURIComponent(id)}/extend`, body, requestId),
        settle: (id, body, requestId) => call('POST', `/internal/credits/holds/${encodeURIComponent(id)}/settle`, body, requestId),
        release: (id, requestId) => call('POST', `/internal/credits/holds/${encodeURIComponent(id)}/release`, {}, requestId),
        // A person's prices from Billing's price book (each item: the lower of today's and their lock day's).
        prices: (subject) => call('GET', `/internal/credits/prices/${encodeURIComponent(subject)}`),
    };
}

/**
 * The settlement evidence a community promotion may rely on, or null. Billing's settle answer names the
 * journal entry, the amount actually collected and any shortfall; a promotion needs all three to line up:
 * a journal id, a positive charge, and no shortfall. A zero charge (nothing was collected), a partial
 * collection (shortfall > 0), a missing journal, or a refused/absent answer never promotes. A replay of
 * the same settle answers the same journal, so the gate passes again and the promotion stays idempotent.
 */
function payerBinding(subject, project) {
    if (!subject || !subject.id || !['user', 'app'].includes(subject.type)) return null;
    return sha256({ type: subject.type, id: subject.id, project: project || null });
}

function boundSettlement({ settlement, holdId, runId, binding }) {
    if (!binding) return null; // legacy rows have no immutable payer evidence; review, never promote from a guessed run
    if (!runId || !holdId || !settlement || settlement.hold_id !== holdId
        || !binding.payer || payerBinding(settlement.subject, settlement.project_id) !== binding.payer
        || !/^[0-9]+$/.test(String(settlement.charge_nano_usd))
        || !/^[0-9]+$/.test(String(settlement.shortfall_nano_usd))
        || (binding.communityShares !== undefined ? !Array.isArray(binding.communityShares) || !/^[0-9]{1,19}$/.test(String(binding.totalNano))
            : !/^[0-9]+$/.test(String(binding.communityNano)))) {
        throw new AiError(409, 'billing.receipt_mismatch', 'Billing receipt does not match this run, hold and payer');
    }
    const paid = settlementPromotes(settlement);
    if (!paid) {
        if (BigInt(settlement.charge_nano_usd) > 0n && BigInt(settlement.shortfall_nano_usd) === 0n) {
            throw new AiError(409, 'billing.receipt_mismatch', 'a paid Billing receipt must name its journal');
        }
        return null;
    }
    const charge = BigInt(paid.chargeNanoUsd);
    if (!Array.isArray(binding.communityShares) || !binding.communityShares.length) return null;
    const seen = new Set();
    let total = 0n;
    for (const share of binding.communityShares) {
        if (!share || typeof share.step !== 'string' || !share.step.startsWith(holdId + ':') || seen.has(share.step)
            || typeof share.offerKey !== 'string' || !share.offerKey || !/^[0-9]{1,19}$/.test(String(share.nano))) {
            throw new AiError(409, 'billing.receipt_mismatch', 'Billing receipt does not have distinct bound seller steps');
        }
        seen.add(share.step);
        total += BigInt(share.nano);
    }
    if (charge !== BigInt(binding.totalNano) || total > charge) {
        throw new AiError(409, 'billing.receipt_mismatch', 'Billing receipt does not match the frozen charge');
    }
    return { ...paid, communityShares: binding.communityShares };
}

function settlementPromotes(settled) {
    if (!settled || typeof settled !== 'object') return null;
    const journalId = settled.journal_id ? String(settled.journal_id) : null;
    if (!journalId) return null;
    let charge = null, shortfall = null;
    try { charge = BigInt(String(settled.charge_nano_usd)); } catch { return null; }
    try { shortfall = BigInt(String(settled.shortfall_nano_usd == null ? '0' : settled.shortfall_nano_usd)); } catch { return null; }
    if (charge <= 0n || shortfall > 0n) return null;
    return { journalId, chargeNanoUsd: charge.toString(), shortfallNanoUsd: '0' };
}

/**
 * One request's Balance session. Created by `begin()`; the run drives it:
 *
 *   onRoute(facts, meta)   before each provider attempt; returns { maxTokens } to clamp the attempt,
 *                          { skip: 'hold_not_extended' | 'rate_unavailable' } to pass on that offer, or null (not a Balance offer)
 *   observe(delta)         each streamed delta; extends the hold when the output nears it
 *   settle({...})          once, after the answer (or after the partial usage of an abort/failure)
 *   release()              once, when no token was produced at all
 */
function createSession({ manager, requestId, runId = null, purpose = 'run', payer, projectId, credentialId = null, inputTokens, maxCostNano = null, startedAt, discount = null, costCheck = null, lockedMargin = null, memberPlan = null, forService = null }) {
    const s = {
        requestId: String(requestId),
        runId: runId ? String(runId) : null,
        payer, projectId, credentialId,
        // The OpenVibe service a person's yes paid for (spend consents): the hold names it and their wallet line shows it
        // (contracts 0.462.0 for_service: "Codes · claude-sonnet-5-5 · 3 requests").
        forService: /^[a-z][a-z0-9-]{0,39}$/.test(String(forService || '')) ? String(forService) : null,
        // A batch's settle is refused when the route really cost more than the customer was charged.
        costCheck: typeof costCheck === 'function' ? costCheck : null,
        subject: payer,
        inputTokens: Math.max(0, Math.trunc(inputTokens)),
        maxCostNano,
        holdId: null,
        heldNano: 0n,
        retail: null,
        streamedChars: 0,
        settled: false,
        released: false,
        extensionRefused: false,
        pending: null,
        startedAt,
    };
    // Client request ids are scoped and can be reused; only the immutable run, request and payer may replay its hold.
    const key = s.runId ? sha256({ run: s.runId, request: s.requestId, payer: s.payer, project: s.projectId, credential: s.credentialId }) : s.requestId;
    const holdKey = `ai-hold:${purpose === 'probe' ? 'probe:' : ''}${key}`;
    const settleKey = `ai-settle:${key}`;
    const finished = [];
    let nextCommunityStep = 0;
    let active = null;
    let tracked = false;
    let admission = Promise.resolve();

    // The existing workflow dispatches sequentially. Serialize admission/hold extension and refuse an overlapping
    // paid call against this session rather than guessing which call owns the streamed usage.
    function onRoute(facts, meta) {
        const admitted = admission.then(() => route(facts, meta));
        admission = admitted.catch(() => {});
        return admitted;
    }

    function setActive(retail, meta, inputTokens, maxTokens) {
        const entry = { retail, meta, inputTokens, maxTokens, chars: 0 };
        active = entry;
        // This is a local, server-created step of the immutable charged run, not a client request or trace id.
        const communityStep = purpose === 'run' && s.runId && meta.provider === 'community' && meta.communityOfferKey
            ? { runId: s.runId, step: `${s.holdId}:${++nextCommunityStep}`, offerKey: meta.communityOfferKey,
                payer: payerBinding(s.payer, s.projectId), projectId: s.projectId }
            : null;
        // unaccepted: the part of this usage a run that keeps only accepted answers never pays for (a live viewer
        // reply: a synthetic or estimated answer, runs.js); true for all of it.
        return { maxTokens, ...(communityStep ? { communityStep } : {}), finishUsage(usage, earning, { unaccepted = null } = {}) {
            if (active !== entry) return;
            active = null;
            const counted = usage || (entry.chars ? { input: entry.inputTokens, output: Math.ceil(entry.chars / 4) } : null);
            if (!counted) return; // confirmed no output: a fallback can reuse the reservation
            const u = usageOf(counted);
            const charged = retailChargeNano(retail, { input: u.input_tokens, cached: u.cached_read_tokens, cacheWrite: u.cache_write_tokens, output: u.output_tokens });
            const remaining = s.maxCostNano == null ? null : s.maxCostNano - spentNano();
            const nano = remaining != null && charged > remaining ? remaining : charged;
            let accepted = null;
            if (unaccepted) {
                const x = unaccepted === true ? u : usageOf(unaccepted);
                const au = {};
                for (const field of Object.keys(u)) au[field] = Math.max(0, u[field] - x[field]);
                const acharged = retailChargeNano(retail, { input: au.input_tokens, cached: au.cached_read_tokens, cacheWrite: au.cache_write_tokens, output: au.output_tokens });
                accepted = { usage: au, charged: acharged, nano: acharged < nano ? acharged : nano };
            }
            finished.push({ retail, usage: u, nano, charged, accepted, communityStep, earning: communityStep ? earning : null });
        } };
    }

    function spentNano() { return finished.reduce((sum, part) => sum + part.nano, 0n); }
    function acceptedNano() { return finished.reduce((sum, part) => sum + (part.accepted ? part.accepted.nano : part.nano), 0n); }

    function priceParts(rawUsage) {
        if (!tracked) return { usage: usageOf(rawUsage), retail: s.retail, communityNano: null };
        if (active) {
            const entry = active;
            active = null;
            if (entry.chars) {
                const u = usageOf({ input: entry.inputTokens, output: Math.ceil(entry.chars / 4) });
                const charged = retailChargeNano(entry.retail, { input: u.input_tokens, output: u.output_tokens });
                const room = s.maxCostNano == null ? null : s.maxCostNano - spentNano();
                finished.push({ retail: entry.retail, usage: u, nano: room != null && charged > room ? room : charged, charged });
            }
        }
        const usage = finished.reduce((total, part) => {
            for (const field of Object.keys(total)) total[field] += part.usage[field];
            return total;
        }, usageOf());
        const totalNano = spentNano();
        const eligible = finished.filter(part => part.communityStep && part.earning);
        const communityShares = eligible.filter(part => part.earning.eligible && part.nano > 0n)
            .map(({communityStep: step, nano}) => ({step: step.step, offerKey: step.offerKey, nano: String(nano)}));
        // Billing accepts one rate card and recomputes the amount. Preserve the actual single card when possible;
        // with multiple cards/fees (or provider over-reporting above the hard cap), use the exact precomputed charge.
        const retail = finished.length === 1 && finished[0].nano === finished[0].charged ? finished[0].retail
            : finished.length ? { ...ZERO_RETAIL, version: 'managed-run-total-v1', per_request_nano_usd: String(totalNano) } : ZERO_RETAIL;
        return { usage, retail, communityShares, earnings: eligible.map(part => part.earning), totalNano };
    }

    function acceptHold(created, amount) {
        if (!created || !created.hold_id || (created.subject && (created.subject.type !== s.payer.type || created.subject.id !== s.payer.id))
            || (Object.hasOwn(created, 'project_id') && (created.project_id || null) !== (s.projectId || null))) {
            throw new AiError(409, 'billing.hold_mismatch', 'Billing returned a hold for a different payer');
        }
        s.holdId = created.hold_id;
        s.heldNano = BigInt(String(created.held_nano_usd == null ? amount : created.held_nano_usd));
    }

    async function routeRate(facts, meta) {
        if (s.lockedMargin === undefined) s.lockedMargin = typeof lockedMargin === 'function' ? await lockedMargin(s.subject).catch(() => null) : null;
        if (s.plan === undefined) s.plan = typeof memberPlan === 'function' ? await memberPlan(s.subject).catch(() => null) : null;
        const margin = s.plan === 'pro' && facts && facts.provider_access === 'OWN_DEPLOYMENT' ? 0 : s.lockedMargin;
        return margin != null && typeof meta.retailFor === 'function' ? meta.retailFor(margin) : meta.retail;
    }

    /** One stable hold for one actual provider request. This never increases the caller's cap. */
    async function holdPhysical({ amount, version, provider, model }) {
        if (s.holdId || s.released || s.settled || amount <= 0n || s.maxCostNano != null && amount > s.maxCostNano) {
            throw new AiError(402, 'billing.physical_cap', 'the physical attempt hold does not fit this request');
        }
        const created = await manager.hold({
            idempotency_key: holdKey, subject: s.subject, ...(s.projectId ? { project_id: s.projectId } : {}),
            ...(s.credentialId ? { credential_id: s.credentialId } : {}),
            max_nano_usd: String(amount), rate_version: version,
            request_fingerprint: sha256({ provider, model, version, amount: String(amount), subject: s.subject, project_id: s.projectId }),
            service: 'ai', ...(s.forService ? { for_service: s.forService } : {}),
        }, s.requestId);
        s.holdId = created.hold_id;
        s.heldNano = BigInt(String(created.held_nano_usd ?? amount));
        if (!s.holdId || s.heldNano < amount) {
            if (s.holdId) await release().catch(() => {});
            throw new AiError(402, 'billing.physical_cap', 'Balance did not hold the entire attempt');
        }
    }

    /**
     * The first managed paid attempt holds its worst case. A later managed fallback with a bigger worst case
     * extends the hold by the difference (never above max_cost_usd); a refused extension skips that offer.
     */
    async function route(facts, meta) {
        if (s.settled || s.released || !meta) return null;
        const rate = await routeRate(facts, meta);
        // The card this request is charged on: the retail card, halved when the request is a batch.
        // A prepaid offer is only ever charged on a card its row names, never on its list price's fingerprint.
        const base = meta.paid === false && !(rate && rate.version) ? null : retailOf(rate);
        const card = applyDiscount(base, discount);
        // The answering offer's own price before the batch discount, and which offer answered: a batch's
        // settle check needs both to know what the route really cost.
        s.retailBase = base;
        s.answeredProvider = meta && meta.provider;
        s.answeredModel = meta && meta.model;
        // A prepaid offer (free, subscription, BYOK, the stub) never spends Balance. After an earlier managed
        // attempt it may still answer (a free fallback): the settle then uses its card, or zero.
        if (meta.paid === false) { if (s.holdId && !tracked) s.retail = card || ZERO_RETAIL; return null; }
        if (!MANAGED_ACCESS.has(facts && facts.provider_access)) return null;     // BYOK/unverified: no managed offer
        const retail = card;
        // A price nobody wrote down whole (no card): nobody can be charged for it, so the offer is passed over and the next one
        // answers (12-28: an input-only price ended openvibe/economy, balanced and fast as 503 for every Exchange key).
        if (!retail) return { skip: 'rate_unavailable' };
        if (active) return { skip: 'hold_not_extended' };
        if (s.pending) await s.pending;
        const requested = Math.max(1, Math.trunc(Number(meta.maxTokens) || 1024));
        const input = Math.max(s.inputTokens, Math.trunc(Number(meta.inputTokens) || 0));
        const already = spentNano();
        const remaining = s.maxCostNano == null ? null : s.maxCostNano - already;
        let plan;
        try {
            plan = affordable(retail, { inputTokens: input, maxTokens: requested, maxCostNano: remaining });
        } catch (err) {
            // The first offer cannot be bought at this cap: 402 before the provider. A fallback simply cannot be
            // covered, so it is skipped and a cheaper offer (or a later failure) decides the run.
            if (s.holdId) return { skip: 'hold_not_extended' };
            throw err;
        }
        s.retail = retail;
        if (meta.tracked) tracked = true;
        const required = already + plan.amount;
        if (!s.holdId) {
            const fingerprint = sha256({
                run_id: s.runId, resolved_model: (facts && facts.resolved_model) || null, revision: (facts && facts.revision) || null,
                input_tokens: input, output_tokens: plan.maxTokens, max_cost_usd: s.maxCostNano == null ? null : String(s.maxCostNano),
                rate_version: retail.version, subject: s.subject, project_id: s.projectId,
            });
            // D12: an app names its project's Balance; a person's hold is personal and carries no project_id.
            const created = await manager.hold({
                idempotency_key: holdKey, subject: s.subject, ...(s.projectId ? { project_id: s.projectId } : {}), ...(s.credentialId ? { credential_id: s.credentialId } : {}),
                max_nano_usd: String(plan.amount), rate_version: retail.version, request_fingerprint: fingerprint, service: 'ai',
                ...(s.forService ? { for_service: s.forService } : {}),
            }, s.requestId);
            acceptHold(created, required);
            return meta.tracked ? setActive(retail, meta, input, plan.maxTokens) : { maxTokens: plan.maxTokens };
        }
        if (required > s.heldNano) {
            const add = required - s.heldNano;
            try {
                await manager.extend(s.holdId, { add_nano_usd: String(add) }, s.requestId);
                s.heldNano = required;
            } catch (err) {
                if (err && (err.code === 'billing.insufficient_funds' || err.code === 'billing.conflict')) return { skip: 'hold_not_extended' };
                throw err;
            }
        }
        return meta.tracked ? setActive(retail, meta, input, plan.maxTokens) : { maxTokens: plan.maxTokens };
    }

    /**
     * BA2: the hold of a batch run. The provider's batch API answers later, so no provider attempt
     * happens before the answer and there is nothing for onRoute to hold on. The hold is taken here
     * instead, on the same card the ordinary path would have used: the retail card, halved when the
     * request is a batch. A provider the network has no managed access to is not held for (fail closed:
     * nobody is charged and the network carries the cost).
     */
    async function holdRoute({ card = null, provider = null, model = null, access = null, maxTokens = 4096, usage = null } = {}) {
        if (s.settled || s.released) return null;
        if (!card || !card.nano_usd_per_m) return null;
        const base = card;
        const retail = applyDiscount(base, discount);
        s.retailBase = base;
        s.answeredProvider = provider;
        s.answeredModel = model;
        if (!MANAGED_ACCESS.has(String(access || ''))) return null;    // not a managed paid offer: nobody is charged
        if (!retail) return null;
        const plan = affordable(retail, { inputTokens: s.inputTokens, maxTokens, maxCostNano: s.maxCostNano });
        s.retail = retail;
        if (!s.holdId) {
            s.heldNano = plan.amount;
            const fingerprint = sha256({
                run_id: s.runId, resolved_model: model || null, revision: null,
                input_tokens: s.inputTokens, output_tokens: plan.maxTokens, max_cost_usd: s.maxCostNano == null ? null : String(s.maxCostNano),
                rate_version: retail.version, subject: s.subject, project_id: s.projectId,
            });
            const created = await manager.hold({
                idempotency_key: holdKey, subject: s.subject, ...(s.projectId ? { project_id: s.projectId } : {}), ...(s.credentialId ? { credential_id: s.credentialId } : {}),
                max_nano_usd: String(plan.amount), rate_version: retail.version, request_fingerprint: fingerprint, service: 'ai',
                ...(s.forService ? { for_service: s.forService } : {}),
            }, s.requestId);
            acceptHold(created, plan.amount);
        }
        if (usage) {
            tracked = true;
            setActive(retail, { provider }, s.inputTokens, plan.maxTokens).finishUsage(usage);
        }
        return { maxTokens: plan.maxTokens };
    }

    /** The projected output charge of what has streamed so far. */
    function projectedNano() {
        const output = Math.ceil(s.streamedChars / 4);
        return { output, charge: s.retail ? retailChargeNano(s.retail, { output }) : 0n };
    }

    /** Extend once when the stream nears the hold; the step is another hold's worth, capped by max_cost_usd. */
    function maybeExtend() {
        if (!s.holdId || s.extensionRefused || s.settled || s.released || s.pending) return;
        const { charge } = projectedNano();
        const near = s.heldNano > 0n ? (charge * 5n >= s.heldNano * 4n) : charge > 0n;
        if (!near) return;
        let step = s.heldNano > 0n ? s.heldNano : charge;
        if (step <= 0n) step = 1n;
        if (s.maxCostNano != null) {
            const room = s.maxCostNano - s.heldNano;
            if (room <= 0n) { s.extensionRefused = true; return; }
            if (step > room) step = room;
        }
        s.heldNano += step;
        s.pending = manager.extend(s.holdId, { add_nano_usd: String(step) }, s.requestId).catch((err) => {
            s.heldNano -= step;
            // A short balance mid-stream stops the growth; settle records the overage as Billing's shortfall.
            if (err && (err.code === 'billing.insufficient_funds' || err.code === 'billing.conflict')) s.extensionRefused = true;
            else manager.log.warn(`[credits] extend ${s.holdId} failed: ${err && err.message}`);
        }).finally(() => { s.pending = null; });
    }

    function observe(delta) {
        if (!s.holdId || s.settled || s.released || s.extensionRefused) return;
        const text = deltaText(delta);
        if (!text) return;
        s.streamedChars += text.length;
        if (active) active.chars += text.length;
        else if (!tracked) maybeExtend();
    }

    function usageOf(usage = {}) {
        const cached = Math.max(0, Math.trunc(Number(usage.cached) || 0));
        const cacheWrite = Math.max(0, Math.trunc(Number(usage.cache_write) || 0));
        const whole = Math.max(0, Math.trunc(Number(usage.input) || 0));
        return { input_tokens: Math.max(0, whole - cached - cacheWrite), cached_read_tokens: cached, cache_write_tokens: cacheWrite, output_tokens: Math.max(0, Math.trunc(Number(usage.output) || 0)) };
    }

    /**
     * The settle this answer owes, worked out once without telling Billing (no writes and no remote call while a
     * terminal state is being prepared): null when there is nothing to settle, { exceeded } when a batch's route
     * cost more than the customer was charged (the hold is released at delivery instead), otherwise the body with
     * its run binding and the seller earnings it pays.
     */
    async function prepareSettlement({ usage = {}, supplyCostUsd = 0, attempts = [], acceptedOnly = false } = {}) {
        if (s.prepared) return s.prepared;
        if (!s.holdId || s.settled || s.released) return null;
        if (s.pending) await s.pending;
        // A run that pays only for accepted answers settles each step at its accepted part: an unaccepted step charges
        // nothing and pays its seller nothing.
        if (acceptedOnly) {
            for (const part of finished) {
                if (!part.accepted) continue;
                Object.assign(part, part.accepted, { accepted: null });
            }
        }
        if (s.costCheck) {
            const check = await s.costCheck({ usage: usageOf(usage), retail: s.retail, retailBase: s.retailBase, provider: s.answeredProvider, model: s.answeredModel, supplyCostUsd });
            if (check && check.ok === false) { s.prepared = { exceeded: check.reason || 'the route cost more than the customer was charged' }; return s.prepared; }
        }
        let supply = 0n;
        if (Number.isFinite(supplyCostUsd) && supplyCostUsd > 0) {
            try { supply = parseCostUsd(Number(supplyCostUsd).toFixed(9)) || 0n; } catch { supply = 0n; }
        }
        const parts = priceParts(usage);
        const body = {
            idempotency_key: settleKey,
            usage: parts.usage,
            retail: parts.retail,
            supply_cost_nano_usd: String(supply),
            byok: false,
            attempts: Array.isArray(attempts) ? attempts : [],
        };
        // The queue carries no extra raw person identifier; the binding is verified against Billing's own receipt.
        const binding = s.runId ? {
            payer: payerBinding(s.payer, s.projectId),
            ...(parts.communityShares && parts.communityShares.length
                ? { communityShares: parts.communityShares, totalNano: String(parts.totalNano) }
                : { communityShares: [], totalNano: String(retailChargeNano(parts.retail, {
                    input: parts.usage.input_tokens, cached: parts.usage.cached_read_tokens,
                    cacheWrite: parts.usage.cache_write_tokens, output: parts.usage.output_tokens })) }),
        } : null;
        s.prepared = { holdId: s.holdId, requestId: s.requestId, runId: s.runId, binding, body, earnings: parts.earnings || [] };
        return s.prepared;
    }

    /**
     * Write a prepared settle as owed, in the caller's transaction (a run calls it in the transaction of its terminal
     * state): the seller earnings it pays and the queued row commit with the run, so a worker that stops before
     * Billing hears of it (or Billing's answer is lost) leaves the same body and key for the outbox to deliver, never
     * a run that is finished and unpaid. Failure to persist is not success. durable: a batch answer's settle must be
     * kept, so a service with no queue refuses it.
     */
    async function stageSettlement(prepared, { durable = false } = {}) {
        if (!prepared || !prepared.body || !s.holdId || s.settled || s.released) return null;
        for (const earning of prepared.earnings || []) await earning.persist();
        if (manager.enqueueSettle) {
            const key = await manager.enqueueSettle(prepared);
            s.owed = key || prepared.body.idempotency_key;
            return s.owed;
        }
        if (durable) throw new AiError(503, 'billing.unavailable', 'Billing is not configured on this service, so a settle cannot be kept');
        if (prepared.earnings && prepared.earnings.length) throw new Error('seller settlement requires a durable queue');
        return null;
    }

    /** A batch answer's owed settle: staged, and kept (a service with no queue refuses it). */
    function owe(prepared) { return stageSettlement(prepared, { durable: true }); }

    /**
     * Tell Billing a prepared settle, after the transaction that staged it committed. A staged settle is delivered
     * through its queued row (the row is closed and the run's community earnings promoted together); an unstaged one
     * is sent directly. A batch whose route cost more than the customer was charged releases its hold instead.
     */
    async function deliverSettlement(prepared) {
        if (!prepared || s.settled || s.released) return null;
        if (prepared.exceeded) {
            await release();
            const err = new Error(prepared.exceeded);
            err.code = 'batch.cost_exceeded';
            err.status = 409;
            throw err;
        }
        s.settled = true;
        try {
            let receipt;
            if (s.owed && manager.deliverSettle) receipt = await manager.deliverSettle(s.owed);
            else {
                receipt = await manager.settle(s.holdId, prepared.body, s.requestId);
                // An owed settle Billing took at once: its queued row is closed (Billing's own key makes a second
                // delivery harmless; closing it saves one).
                if (s.owed && manager.settleSent) {
                    try { await manager.settleSent(s.owed); }
                    catch (merr) { manager.log.warn(`[credits] settle ${settleKey} was taken; its queued row stays for the outbox: ${merr && merr.message}`); }
                }
            }
            if (receipt && /^[0-9]+$/.test(String(receipt.charge_nano_usd))) s.chargedNano = BigInt(receipt.charge_nano_usd);
            return receipt;
        } catch (err) {
            s.settled = false;
            throw err;
        }
    }

    /** One settle, with the four token counts, the answering card, the supply cost and the attempts. */
    async function settle(args = {}, { prepared = null } = {}) {
        if (!s.holdId || s.settled || s.released) return null;
        const p = prepared || await prepareSettlement(args);
        if (!p) return null;
        if (!p.exceeded && !s.owed) await stageSettlement(p);
        return deliverSettlement(p);
    }

    /**
     * Preserve the settle with the same database commit as the physical usage record. Return the
     * immediate delivery step; after a crash or a lost reply the existing outbox uses the same key.
     */
    async function queuePhysical({ usage, supplyCostNano, retail, attempts }) {
        if (!s.holdId || !manager.enqueueSettle || !manager.settleSent)
            throw new AiError(503, 'billing.physical_unavailable', 'the physical settlement outbox is not available');
        const body = { idempotency_key: settleKey, usage: usageOf(usage), retail,
            supply_cost_nano_usd: String(supplyCostNano), byok: false, attempts };
        await manager.enqueueSettle({ holdId: s.holdId, requestId: s.requestId, body });
        const holdId = s.holdId;
        return async () => {
            await manager.settle(holdId, body, s.requestId);
            await manager.settleSent(settleKey);
        };
    }

    /** Release a hold whose request never produced a token; harmless when no hold was ever made. */
    async function release() {
        if (!s.holdId || s.settled || s.released) return null;
        s.released = true;
        try {
            return await manager.release(s.holdId, s.requestId);
        } catch (err) {
            s.released = false;
            throw err;
        }
    }

    return {
        onRoute, holdRoute, holdPhysical, routeRate, queuePhysical, observe, settle, prepareSettlement, prepareSettle: prepareSettlement, stageSettlement, owe, deliverSettlement, release, projectedNano, usageOf, requestId: s.requestId,
        get holdId() { return s.holdId; }, get heldNano() { return s.heldNano; }, get retail() { return s.retail; },
        get plannedNano() { return tracked ? spentNano() : null; },
        // What the finished steps charge when only accepted answers are paid for (a live viewer reply).
        get acceptedNano() { return tracked ? acceptedNano() : null; },
        // What the settle charges when max_cost_usd clamped a step's charge (null when nothing was clamped): the run then
        // reports that charged amount, not its measured price above the cap.
        get cappedNano() { return tracked && finished.some((part) => part.nano < part.charged) ? spentNano() : null; },
        get chargedNano() { return s.chargedNano ?? null; },
        get streamedChars() { return s.streamedChars; }, get settled() { return s.settled; }, get released() { return s.released; },
        get inputTokens() { return s.inputTokens; }, get payer() { return s.payer; },
        // Which offer answered: the supply cost Billing books is that offer's own price (runs.js settleCredits).
        get answered() { return { provider: s.answeredProvider || null, model: s.answeredModel || null }; },
    };
}

/**
 * The manager the service builds at boot (null when AI_CREDITS is off, so `runs` never touches Billing).
 * `tokens` is injectable for tests; production mints a service token for openvibe.billing (the four hold
 * capabilities). Network is reached only for the OAuth token, never to resolve a project's owner (D12).
 */
function createCredits({ config, db = null, registry = null, env = process.env, clock = { now: () => Date.now() }, fetchImpl = globalThis.fetch, log = console, tokens = null, networkUrl = '', settledHook = null, onSettled = null }) {
    const cfg = (config && config.credits) || {};
    // On for everyone, or the owner's testers try it first (12-08): the facade decides per person (server/index.js).
    if (!cfg.enabled && !(Array.isArray(cfg.testers) && cfg.testers.length)) return null;
    const billingUrl = String(cfg.billingUrl || '').replace(/\/+$/, '');
    const clientSecret = env.OV_OAUTH_CLIENT_SECRET;
    const network = String(networkUrl || cfg.networkUrl || 'http://127.0.0.1:4000').replace(/\/+$/, '');
    const clientId = (config.console && config.console.clientId) || env.OV_OAUTH_CLIENT_ID || 'ai';
    let tokenClient = tokens;
    if (!tokenClient && clientSecret) {
        tokenClient = createServiceTokenClient({
            tokenUrl: `${network}/oauth/token`, clientId, clientSecret,
            scope: { [cfg.audience || 'openvibe.billing']: CAPABILITIES }, fetch: fetchImpl,
        });
    }
    const available = Boolean(billingUrl && tokenClient);
    if (!available) log.warn('[credits] AI_CREDITS is on but Billing is not configured (OV_BILLING_INTERNAL_URL / OV_OAUTH_CLIENT_SECRET); paid managed requests will be refused');
    const billing = available ? createBillingClient({ billingUrl, audience: cfg.audience || 'openvibe.billing', tokens: tokenClient, fetchImpl, timeoutMs: cfg.timeoutMs || 5000 }) : null;

    const settlements = db && billing
        ? require('./credit-settlements').createCreditSettlements({
            db, clock, log, registry,
            send: (row) => billing.settle(row.hold_id, row.body, row.request_id),
            onSettled: settledHook ? (info) => settledHook(info) : null,
            onSent: onSettled,
            retryMs: cfg.settleRetryMs, maxRetryMs: cfg.settleMaxRetryMs,
        })
        : null;

    // A person's locked AI margin (Billing's price book, 12-08), cached five minutes per person. null when it cannot be
    // read or there is no row: the request is then charged today's card (the lock only ever lowers a price).
    const MARGIN_TTL_MS = 5 * 60 * 1000;
    const margins = new Map();
    // The person's whole price list is cached (ai.credits for a request, ai.gpu for a rented GPU, 12-08).
    async function lockedMargin(payer, item = 'ai.credits') {
        if (!billing || typeof billing.prices !== 'function' || !payer || payer.type !== 'user') return null;
        let list = null;
        const hit = margins.get(payer.id);
        if (hit && clock.now() - hit.at < MARGIN_TTL_MS) list = hit.list;
        else {
            try {
                const out = await billing.prices(payer.id);
                list = out && Array.isArray(out.prices) ? out.prices : [];
                // The person's membership rides along (Billing #419): Pro runs OpenVibe's own machines at cost (plan §2.6).
                list.membership = out && typeof out.membership === 'string' ? out.membership : null;
            } catch (err) {
                log.warn && log.warn(`[credits] the price lock of ${payer.id} could not be read; today's price applies: ${err && err.message}`);
                return null;   // not cached: the next request asks again
            }
            margins.set(payer.id, { list, at: clock.now() });
            if (margins.size > 5000) margins.delete(margins.keys().next().value);
        }
        const row = list.find((x) => x.item === item && x.kind === 'margin_percent');
        const n = row ? Number(row.value) : NaN;
        return Number.isFinite(n) && n >= 0 ? n : null;
    }
    /** The person's membership plan (plus, pro) from the same cached read, or null (unknown counts as none). */
    async function memberPlan(payer) {
        if (!payer || payer.type !== 'user') return null;
        await lockedMargin(payer).catch(() => null);
        const hit = margins.get(payer.id);
        return hit && hit.list && typeof hit.list.membership === 'string' ? hit.list.membership : null;
    }

    const manager = {
        enabled: true,
        log,
        lockedMargin,
        memberPlan,
        accessOf: accessOfProvider,
        async hold(body, requestId) {
            if (!billing) throw new AiError(503, 'billing.unavailable', 'Billing is not configured on this service, so Balance cannot be held');
            return billing.hold(body, requestId);
        },
        async extend(holdId, body, requestId) {
            if (!billing) throw new AiError(503, 'billing.unavailable', 'Billing is not configured on this service, so Balance cannot be held');
            return billing.extend(holdId, body, requestId);
        },
        async settle(holdId, body, requestId) {
            if (!billing) throw new AiError(503, 'billing.unavailable', 'Billing is not configured on this service, so Balance cannot be held');
            return billing.settle(holdId, body, requestId);
        },
        async release(holdId, requestId) {
            if (!billing) throw new AiError(503, 'billing.unavailable', 'Billing is not configured on this service, so Balance cannot be held');
            return billing.release(holdId, requestId);
        },
        enqueueSettle: settlements ? (row) => settlements.enqueue(row) : null,
        deliverSettle: settlements ? (id) => settlements.deliver(id) : null,
        settleSent: settlements ? (id) => settlements.markSent(id) : null,
        drainSettlements: settlements ? (opts) => settlements.runOnce(opts) : async () => ({ skipped: 'disabled' }),
        reconcileSettlements: settlements ? (opts) => settlements.reconcile(opts) : async () => ({ skipped: 'disabled' }),
        pendingSettlements: settlements ? () => settlements.pending() : async () => [],
        startSettlements: settlements ? () => settlements.start() : () => null,
        stopSettlements: settlements ? () => settlements.stop() : () => {},
        /**
         * BA2: can this payer cover a run of this size at this card?
         *
         * The check is a real hold (Billing answers 402 when the Balance is short) that is released at
         * once: nothing is reserved for a run that has not answered yet, and the money itself is taken
         * when the answer arrives. A batch asks this before the provider is given the work, so a customer
         * who cannot pay is refused before the network owes the provider anything.
         *
         * → { ok: true } when the payer can cover it, { ok: false, reason } when it cannot.
         */
        async probe({ requestId, ctx = {}, input = {}, card = null, provider = null, model = null, access = null, maxTokens = 4096 } = {}) {
            if (!card) return { ok: true, skipped: 'no card' };
            // The probe holds under its own key: the run's own hold (taken when the answer arrives) must
            // not find the key taken.
            const session = manager.begin({ requestId: `probe:${String(requestId || ctx.runId || '')}`, purpose: 'probe', ctx, input, attribution: ctx.attribution || null, onBehalfOf: ctx.onBehalfOf || null, personPayer: ctx.personPays !== false });
            if (!session) return { ok: true, skipped: 'no payer' };        // nobody pays: the network carries the run
            let routed;
            try {
                routed = await session.holdRoute({ card, provider, model, access, maxTokens });
            } catch (err) {
                if (err && (err.status === 402 || err.code === 'billing.insufficient_funds')) {
                    return { ok: false, reason: 'billing.insufficient_funds', detail: String((err && err.detail) || 'Not enough Vibes for this') };
                }
                throw err;
            }
            await session.release().catch(() => null);
            return { ok: true, ...(routed ? { maxTokens: routed.maxTokens } : {}) };
        },

        /**
         * Begin a request's Balance session, or null when there is no payer (the pool then refuses paid offers
         * that carry a versioned card), when an app names no project, or for a BYOK run (no managed route).
         */
        begin({ requestId, runId = undefined, purpose = 'run', ctx = {}, input = {}, attribution = null, onBehalfOf = null, credentialId = null, personPayer = true } = {}) {
            // personPayer false: a service named the person, and only their own session token (or a subject
            // assertion they authorised) may spend their Balance. The run gets no hold of theirs.
            const payer = payerOf({ onBehalfOf: personPayer ? (onBehalfOf || ctx.onBehalfOf || null) : null, appId: ctx.appId });
            if (!payer) return null;
            // D12: an app spends its project's Balance; a person's own run is personal, so an attribution is
            // never turned into a project_id on a user's hold.
            const projectId = payer.type === 'app' ? projectOf({ projectId: ctx.projectId, attribution }) : null;
            if (payer.type === 'app' && !projectId) return null;
            if (ctx.byok) return null;                           // a credential/project provider: no managed route in this run
            const requestKey = String(requestId || ctx.runId || '');
            // runId: the immutable run a client request id is scoped to (its hold and settle keys then hash the run,
            // request and payer). Unset: the context's run. null: none, for a request id the server made from its run.
            if (!requestKey) return null;                        // no stable key: never invent one from the clock
            const inputTokens = approxTokens(JSON.stringify(input || {})) + 16;
            let maxCostNano = null;
            if (ctx.maxCostNano != null) {
                try { maxCostNano = BigInt(String(ctx.maxCostNano)); } catch { throw new AiError(422, 'input.invalid', 'max_cost_usd is invalid'); }
            } else if (ctx.maxCostUsd != null) maxCostNano = parseCostUsd(ctx.maxCostUsd);
            return createSession({ manager, requestId: requestKey, runId: runId === undefined ? ctx.runId || null : runId || null, purpose, payer, projectId, credentialId, inputTokens, maxCostNano, startedAt: iso(clock.now()), forService: ctx.paidBy === 'consent' ? ctx.spendService : null, discount: ctx.discount || null, costCheck: ctx.costCheck || null, lockedMargin, memberPlan });
        },
    };
    return manager;
}

/** A provider record's commercial access (the catalog's rule), for the attempts a settle reports. */
function accessOfProvider(provider) {
    try { return require('./providers/model-catalog').accessOf(provider); } catch { return null; }
}

module.exports = {
    createCredits, createBillingClient, createSession, retailOf, applyDiscount, retailChargeNano, affordable, parseCostUsd,
    deltaText, payerOf, projectOf, accessOfProvider, CAPABILITIES, MANAGED_ACCESS, settlementPromotes, boundSettlement, payerBinding,
};
