'use strict';

/**
 * One page of the owner console's Models read, cut here rather than in Exchange (config-agent 12-05: the whole
 * catalogue, every model with its route, made the Models read time out before Exchange could page it). Pure: the
 * request's size, provider and search, and the provider chips; the caller reads the page itself.
 *
 * Bounded: the page is ranked and cut in the database (registry.modelPage), so only its rows are read, however many
 * models the chosen provider has, and the provider chips come from counts made in the database. A page size that is
 * not a whole number is refused rather than taken as "no page", which would answer the whole catalogue.
 *
 * Order is the one Exchange shows: models with prices waiting for the owner first, then models not routed, then live
 * ones, ties in model_key order (stable from page to page). A name search narrows the provider's list before the page
 * is cut. Waiting counts are complete or unknown (null), never a capped list read as "nothing waiting".
 */

const { AiError } = require('../util');

const PER_PAGE_MAX = 100;

/**
 * 0 waiting for the owner, 1 not routed, 2 live, from a route (offers.routeOf). An unknown waiting count (null) does
 * not rank as waiting. registry.modelPage ranks the same way in SQL; this is the reference its test compares against.
 */
const rankOf = (route) => (route && (route.pending_prices || 0) > 0 ? 0 : route && !route.live ? 1 : 2);

/**
 * The page size a request asked for, or null when it did not ask for a page (the full list, as before). Anything
 * other than a whole number from 1 up is refused; above the cap it is the cap.
 */
function perPageOf(value) {
    if (value === undefined) return null;
    if (typeof value !== 'string' || !/^[0-9]{1,6}$/.test(value) || Number(value) < 1) {
        throw new AiError(422, 'ai.invalid', `per_page must be a whole number from 1 to ${PER_PAGE_MAX}`);
    }
    return Math.min(PER_PAGE_MAX, Number(value));
}

/**
 * The provider chips: every registered provider, even one with no model yet, and any provider key that still has
 * models, in key order. counts: [{ provider_key, count }] from the database. waitingBy: Map provider → how many of its
 * models have prices waiting, or null when that is unknown (then `waiting` is null, not false).
 */
function providerChips({ registered = [], counts = [], waitingBy = new Map() } = {}) {
    const count = new Map(counts.map((c) => [c.provider_key, Number(c.count) || 0]));
    const keys = [...new Set([...registered, ...count.keys()])].filter(Boolean).sort();
    return keys.map((key) => ({ key, count: count.get(key) || 0, waiting: waitingBy ? (waitingBy.get(key) || 0) > 0 : null }));
}

/**
 * The provider a page shows: the one asked for when it is registered or has models, even with none (an exact
 * selection); else the first with prices waiting, else the first with models, else the first, else none.
 */
function pickProvider(chips, asked) {
    if (asked && chips.some((c) => c.key === asked)) return asked;
    const chip = chips.find((c) => c.waiting === true) || chips.find((c) => c.count > 0) || chips[0];
    return chip ? chip.key : null;
}

/** The name search a page narrows by: trimmed, at most 80 characters, '' for none or for a non-string (a repeated q). */
const searchOf = (q) => String(typeof q === 'string' ? q : '').trim().slice(0, 80);

/** The page asked for: a whole number from 1, else 1. The registry clamps it to the last page. */
const pageOf = (page) => Math.max(1, parseInt(typeof page === 'string' ? page : '', 10) || 1);

module.exports = { perPageOf, providerChips, pickProvider, searchOf, pageOf, rankOf, PER_PAGE_MAX };
