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
 *   bound('ai.gpu') → the margin a charge to a person may not pass: the book's row in force now, or the last book read
 *     well when a newer read fails (a stale book only ever lowers a price here); null when the book has no such row or
 *     no Billing is configured; it throws when Billing has never been read, so a person is not charged a margin that
 *     no book confirmed.
 *   margin('ai.gpu') → { read, value }: the same row, read fresh, with a book that could not be read told apart (the
 *     ai.gpus markup_percent guard in server/settings.js refuses a raise then; it does not fall back to bound()'s last
 *     book, since a stale book could allow a raise above a lower row now in force).
 */
const TTL_MS = 5 * 60 * 1000;

function createPriceBook({ billingUrl, fetchImpl = globalThis.fetch, clock = { now: () => Date.now() }, log = console } = {}) {
    let cached = null;
    let at = 0;
    let last = null;   // the last book read well, kept past its five minutes for bound()
    async function current({ fresh = false } = {}) {
        if (!billingUrl || typeof fetchImpl !== 'function') return null;
        if (!fresh && cached && clock.now() - at < TTL_MS) return cached;
        try {
            const res = await fetchImpl(`${String(billingUrl).replace(/\/+$/, '')}/api/v1/prices`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(3000) });
            if (!res.ok) throw new Error(`Billing answered ${res.status}`);
            const body = await res.json();
            // An answer without the book's list is not an empty book: it is a book that could not be read.
            if (!body || !Array.isArray(body.current)) throw new Error('Billing answered without a price list');
            cached = new Map(body.current.filter((p) => p && typeof p === 'object').map((p) => [p.item, p]));
            at = clock.now();
            last = cached;
            return cached;
        } catch (err) {
            log.warn && log.warn('[price-book] Billing\'s price list could not be read: ' + String(err && err.message));
            return null;
        }
    }
    function rowMargin(book, item) {
        const row = book && book.get(item);
        if (!row || row.kind !== 'margin_percent') return null;
        const n = Number(row.value);
        return Number.isFinite(n) ? n : null;
    }
    async function ceiling(item) {
        return rowMargin(await current(), item);
    }
    async function bound(item) {
        if (!billingUrl || typeof fetchImpl !== 'function') return null;
        const book = (await current()) || last;
        if (!book) throw new Error('Billing\'s price list could not be read');
        return rowMargin(book, item);
    }
    /**
     * The book's margin for one item, an unreadable book told apart from one without the row (a guard that must not
     * read a failed lookup as "no limit"): { read: false } when Billing could not be read (or no Billing is set),
     * { read: true, value: null } when the book has no such margin row, { read: true, value: n } otherwise. Always a
     * fresh read: the guard runs only when the owner raises the margin.
     */
    async function margin(item) {
        // Read now, not from the 5-minute copy: a row that took effect since (a lower margin) is the limit at once.
        const book = await current({ fresh: true });
        if (!book) return { read: false, value: null };
        return { read: true, value: rowMargin(book, item) };
    }
    return { ceiling, bound, margin, configured: Boolean(billingUrl && typeof fetchImpl === 'function'), reset: () => { cached = null; at = 0; last = null; } };
}

module.exports = { createPriceBook };
