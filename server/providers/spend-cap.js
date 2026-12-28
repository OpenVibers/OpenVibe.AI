'use strict';
/**
 * A hard limit on what one model call may cost, however many offers it tries (12-21, for /v1/find).
 *
 * The pool asks ctx.onRoute before every attempt (server/providers/index.js). This one prices the attempt on the offer's
 * own retail card with the same arithmetic as a Balance hold (credits.js affordable): the input as it can be at most, then
 * as many output tokens as the money left can buy. An offer that could not write at least half of what was asked is
 * skipped, for a cheaper one to answer; a free offer always may. What an earlier attempt cost, also a failed one
 * (ctx.onFailedSpend), is spent money.
 *
 * Every token that can be billed is in the bound, and none is guessed low (12-21, the reviews of 4c09aec7 and 60bf5fc9):
 *   - a text is at most one token a byte, whatever it is written in; the schema and a photo are counted beside it;
 *   - the prompt is priced at the dearer of the input and the cache-write rate, as a prompt marked for the cache (the model
 *     caller marks its system text) may be written to it whole;
 *   - the output limit is what the provider may bill as output, its reasoning included (the adapters send it as the whole
 *     allowance).
 * An attempt that ended without the provider's own count (it took too long, the line broke, the caller left) may still be
 * billed. Nobody knows what for, so the most it could cost stays spent, and unresolved() says how much of spent() that is.
 * writes: false is an embedding: it writes nothing, so its input alone must fit, and no output limit is set.
 */
const { retailOf, affordable } = require('../credits');

/** The most tokens a text can be: one a byte. (About a quarter of that is usual in English: tokensAbout.) */
const tokensAtMost = (text) => Buffer.byteLength(String(text == null ? '' : text), 'utf8');
/** What a text usually is, for an estimate nobody is held to: Latin letters three a token, other scripts one or more a letter. */
function tokensAbout(text) {
    const t = String(text || ''), other = (t.match(/[^\x00-\x7f]/g) || []).length;
    return Math.ceil((t.length - other) / 3 + other * 1.4);
}
/**
 * The most a photo of up to 1280 px counts as input (the providers' own pages, 2026-12-21): gpt-4o-mini 2833 + 4 × 5667;
 * of the others gpt-4.1-nano is the dearest (1600 patches × 2.46 = 3936), then Claude (46 × 46 = 2116).
 */
const imageTokensAtMost = (model) => (/(?:^|\/)gpt-4o-mini/i.test(String(model || '')) ? 26000 : 5000);

/** The card an estimate is made on: the prompt at the dearer of the input and the cache-write rate. */
function worstInput(card) {
    const perM = card.nano_usd_per_m || {};
    const rate = (x) => { try { return BigInt(String(x == null ? '0' : x)); } catch { return 0n; } };
    const input = rate(perM.input), write = rate(perM.cache_write);
    return write > input ? { ...card, nano_usd_per_m: { ...perM, input: String(write) } } : card;
}

/**
 * createSpendCap(maxUsd, { inputTokens, images, writes }) → { reads(n), onRoute, failed(x), spent(), unresolved(), refused() }.
 * Without a maxUsd it only counts. reads(n) is the input bound of the next ask (one that says what was wrong is longer).
 */
function createSpendCap(maxUsd, { inputTokens = 0, images = 0, writes = true } = {}) {
    const max = maxUsd == null || !Number.isFinite(Number(maxUsd)) ? null : BigInt(Math.max(0, Math.floor(Number(maxUsd) * 1e9)));
    let spent = 0, open = 0, booked = null, skipped = 0, let_in = 0;
    const allow = (amount, answer) => { booked = Number(amount) / 1e9; let_in++; return answer; };
    const refuse = () => { skipped++; return { skip: 'over_budget' }; };
    const cap = {
        reads: (n) => { inputTokens = n; },
        spent: () => spent,
        /** The part of spent() no provider confirmed: the most those attempts could cost. */
        unresolved: () => open,
        /** What an attempt cost: x.cost_usd, or, x.unresolved, the most it could cost (what was booked for it, inside a limit). */
        failed(x) {
            const told = Math.max(0, Number(x && x.cost_usd) || 0);
            const cost = x && x.unresolved && booked != null ? booked : told;
            spent += cost;
            if (x && x.unresolved) open += cost;
            booked = null;
        },
        /** Whether money alone kept every offer out. */
        refused: () => skipped > 0 && !let_in,
        capped: max != null,
        async onRoute(facts, meta) {
            booked = null;
            if (max == null || !meta || meta.paid === false) { let_in++; return null; }
            // hard: the provider is asked for no more than this, thinking included (providers/openai.js, anthropic.js, gemini.js
            // add no room of their own on top, and ask nothing again with more).
            const retail = retailOf(meta.retail && { ...meta.retail, version: meta.retail.version || 'cap' });
            if (!retail) return refuse();   // a paid offer without a price cannot be kept inside a limit
            const card = worstInput(retail), left = max - BigInt(Math.ceil(spent * 1e9));
            const input = inputTokens + images * imageTokensAtMost(meta.model || (facts && facts.resolved_model));
            if (!writes) {
                const { amount } = affordable({ ...card, nano_usd_per_m: { ...card.nano_usd_per_m, output: '0' } }, { inputTokens: input, maxTokens: 1 });
                return amount <= left ? allow(amount, null) : refuse();
            }
            const asked = Math.max(1, Math.trunc(Number(meta.maxTokens) || 1024));
            try {
                const { maxTokens, amount } = affordable(card, { inputTokens: input, maxTokens: asked, maxCostNano: left });
                if (maxTokens * 2 >= asked) return allow(amount, { maxTokens: Math.min(maxTokens, asked), hard: true });
            } catch { /* not even one word */ }
            return refuse();
        },
    };
    // Without a limit it refuses nothing (server/providers/index.js reads this before it cuts a slow model).
    cap.onRoute.mayRefuse = max != null;
    return cap;
}

/** Two hooks before an attempt as one: the first skip wins, else the smaller output limit, hard when either is. */
function bothRoutes(first, second) {
    if (typeof first !== 'function') return second;
    const both = async (facts, meta) => {
        const a = await first(facts, meta);
        if (a && a.skip) return a;
        const b = await second(facts, a && a.maxTokens ? { ...meta, maxTokens: a.maxTokens } : meta);
        if (!a || !b || b.skip) return b || a;
        const limits = [a.maxTokens, b.maxTokens].filter((n) => Number.isSafeInteger(n) && n >= 1);
        return { ...a, ...b, ...(limits.length ? { maxTokens: Math.min(...limits) } : {}), ...(a.hard || b.hard ? { hard: true } : {}) };
    };
    both.mayRefuse = first.mayRefuse !== false || (typeof second === 'function' && second.mayRefuse !== false);
    return both;
}

module.exports = { createSpendCap, bothRoutes, tokensAtMost, tokensAbout, imageTokensAtMost, worstInput };
