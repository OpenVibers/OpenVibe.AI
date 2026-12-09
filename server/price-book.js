'use strict';
/**
 * Billing's price book (OpenVibe.Billing migrations/0019, GET /api/v1/prices; the owner, 2026-12-08: locked prices,
 * "transparent and straight forward"). The book is the one authority on OpenVibe's margins: AI's own settings may
 * charge less than it, never more, so no margin rises without an owner's row in the book first (and people who joined
 * before that row keep the lower price, once AI reads each person's price from Billing).
 *
 *   createPriceBook({ billingUrl, fetchImpl, clock }) → { ceiling(item) }
 *     ceiling('ai.credits') → the book's margin in force now (a number), or null when Billing has no such row or
 *     cannot be read (then the setting is not limited here, and the refusal would only stop the owner's own work).
 */
const TTL_MS = 5 * 60 * 1000;

function createPriceBook({ billingUrl, fetchImpl = globalThis.fetch, clock = { now: () => Date.now() }, log = console } = {}) {
    let cached = null;
    let at = 0;
    async function current() {
        if (!billingUrl || typeof fetchImpl !== 'function') return null;
        if (cached && clock.now() - at < TTL_MS) return cached;
        try {
            const res = await fetchImpl(`${String(billingUrl).replace(/\/+$/, '')}/api/v1/prices`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(3000) });
            if (!res.ok) throw new Error(`Billing answered ${res.status}`);
            const body = await res.json();
            cached = new Map((Array.isArray(body.current) ? body.current : []).map((p) => [p.item, p]));
            at = clock.now();
            return cached;
        } catch (err) {
            log.warn && log.warn('[price-book] Billing\'s price list could not be read: ' + String(err && err.message));
            return null;
        }
    }
    async function ceiling(item) {
        const book = await current();
        const row = book && book.get(item);
        if (!row || row.kind !== 'margin_percent') return null;
        const n = Number(row.value);
        return Number.isFinite(n) ? n : null;
    }
    return { ceiling, reset: () => { cached = null; at = 0; } };
}

module.exports = { createPriceBook };
