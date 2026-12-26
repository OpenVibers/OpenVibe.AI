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
 *     no Billing is configured. A newer book whose row is not a number keeps the last margin a book confirmed for that
 *     item (an unreadable row never lifts the bound); it throws when no book ever confirmed one (Billing never read, or
 *     only unreadable rows), so a person is not charged a margin that no book confirmed.
 *   margin('ai.gpu') → { read, value }: the same row, read fresh, with a book that could not be read told apart (the
 *     ai.gpus markup_percent guard in server/settings.js refuses a raise then; it does not fall back to bound()'s last
 *     book, since a stale book could allow a raise above a lower row now in force).
 */
const TTL_MS = 5 * 60 * 1000;

/**
 * A margin row's value as a number, or NaN when it is not one: only a finite number or a plain decimal string
 * ("3", "2.5") is read. Anything else (an array such as [7], a boolean, an object, "0x10", "1e2", "") is a row that
 * could not be read, since Number() would turn [7] into 7 and true into 1 and so lift a bound no book confirmed.
 */
function boundValue(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    if (typeof value === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(value)) return Number(value);
    return NaN;
}

function createPriceBook({ billingUrl, fetchImpl = globalThis.fetch, clock = { now: () => Date.now() }, log = console } = {}) {
    let cached = null;
    let at = 0;
    let last = null;   // the last book read well, kept past its five minutes for bound()
    const confirmed = new Map();   // item → the last margin bound() found readable (null: that book had no such row)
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
        const row = book.get(item);
        if (!row || row.kind !== 'margin_percent') {
            confirmed.set(item, null);
            return null;
        }
        const n = boundValue(row.value);
        if (Number.isFinite(n) && n >= 0) {
            confirmed.set(item, n);
            return n;
        }
        // A margin row whose value is not a number is a row that could not be read, not a book without the row: the
        // last margin a book confirmed stays the bound, and with none confirmed nothing is charged above an unread one.
        const kept = confirmed.get(item);
        if (kept != null) {
            log.warn && log.warn(`[price-book] Billing's ${item} margin is not a number; keeping the last one read, ${kept} %`);
            return kept;
        }
        throw new Error(`Billing's ${item} margin is not a number`);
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
    return { ceiling, bound, margin, configured: Boolean(billingUrl && typeof fetchImpl === 'function'), reset: () => { cached = null; at = 0; last = null; confirmed.clear(); } };
}

module.exports = { createPriceBook };
