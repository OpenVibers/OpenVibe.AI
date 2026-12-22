'use strict';
/**
 * A hard limit on what one model call may cost, however many offers it tries (12-21, for /v1/find).
 *
 * The pool asks ctx.onRoute before every attempt (server/providers/index.js). This one prices the attempt on the offer's
 * own retail card with the same arithmetic as a Balance hold (credits.js affordable): the input as it can be at most, then
 * as many output tokens as the money left can buy. An offer that could not write at least half of what was asked is
 * skipped, for a cheaper one to answer; a free offer always may. What an earlier attempt cost, also a failed one
 * (ctx.onFailedSpend), is spent money.
 */
const { retailOf, affordable } = require('../credits');

const IMAGE_TOKENS = 2500;   // more than any provider here counts for a photo of 1280 px
/** At most how many tokens a text is: Latin letters about four a token, other scripts one or more a letter. */
function tokensAtMost(text) {
    const t = String(text || '');
    const other = (t.match(/[^\x00-\x7f]/g) || []).length;
    return Math.ceil((t.length - other) / 3 + other * 1.4);
}

/** createSpendCap(maxUsd, { inputTokens }) → { onRoute, failed(x), spent(), refused() }. Without a maxUsd it only counts. */
function createSpendCap(maxUsd, { inputTokens = 0 } = {}) {
    const max = maxUsd == null || !Number.isFinite(Number(maxUsd)) ? null : BigInt(Math.max(0, Math.floor(Number(maxUsd) * 1e9)));
    let spent = 0, skipped = 0, let_in = 0;
    return {
        spent: () => spent,
        failed: (x) => { spent += Math.max(0, Number(x && x.cost_usd) || 0); },
        /** Whether money alone kept every offer out. */
        refused: () => skipped > 0 && !let_in,
        capped: max != null,
        async onRoute(facts, meta) {
            if (max == null || !meta || meta.paid === false) { let_in++; return null; }
            // hard: the provider is asked for no more than this, thinking included (providers/openai.js, anthropic.js, gemini.js
            // add no room of their own on top, and ask nothing again with more).
            const card = retailOf(meta.retail && { ...meta.retail, version: meta.retail.version || 'cap' });
            if (!card) { skipped++; return { skip: 'over_budget' }; }   // a paid offer without a price cannot be kept inside a limit
            const asked = Math.max(1, Math.trunc(Number(meta.maxTokens) || 1024));
            try {
                const { maxTokens } = affordable(card, { inputTokens, maxTokens: asked, maxCostNano: max - BigInt(Math.ceil(spent * 1e9)) });
                if (maxTokens * 2 >= asked) { let_in++; return { maxTokens: Math.min(maxTokens, asked), hard: true }; }
            } catch { /* not even one word */ }
            skipped++;
            return { skip: 'over_budget' };
        },
    };
}

/** Two hooks before an attempt as one: the first skip wins, else the smaller output limit, hard when either is. */
function bothRoutes(first, second) {
    if (typeof first !== 'function') return second;
    return async (facts, meta) => {
        const a = await first(facts, meta);
        if (a && a.skip) return a;
        const b = await second(facts, a && a.maxTokens ? { ...meta, maxTokens: a.maxTokens } : meta);
        if (!a || !b || b.skip) return b || a;
        const limits = [a.maxTokens, b.maxTokens].filter((n) => Number.isSafeInteger(n) && n >= 1);
        return { ...a, ...b, ...(limits.length ? { maxTokens: Math.min(...limits) } : {}), ...(a.hard || b.hard ? { hard: true } : {}) };
    };
}

module.exports = { createSpendCap, bothRoutes, tokensAtMost, IMAGE_TOKENS };
