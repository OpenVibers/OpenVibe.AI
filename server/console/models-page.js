'use strict';

/**
 * One page of the owner console's Models read, cut here rather than in Exchange (config-agent 12-05: the whole
 * catalogue, every model with its route, made the Models read time out before Exchange could page it). Pure: the
 * caller reads one provider's rows and the counts; nothing here reads or writes the registry.
 *
 * Bounded: the caller reads only the chosen provider's models, and the provider chips come from counts made in the
 * database, so a page never reads the rest of the catalogue. A page size that is not a whole number is refused
 * rather than taken as "no page", which would answer the whole catalogue.
 *
 * Order is the one Exchange shows: models with prices waiting for the owner first, then models not routed, then live
 * ones, each group in the registry's order. A name search narrows the provider's list before the page is cut.
 * Waiting counts are complete or unknown (null), never a capped list read as "nothing waiting".
 */

const { AiError } = require('../util');

const PER_PAGE_MAX = 100;

/** 0 waiting for the owner, 1 not routed, 2 live. An unknown waiting count (null) does not rank as waiting. */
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

/**
 * rows: the chosen provider's models in registry order. routeOf(row) → its route (offers.routeOf).
 * → { models: [{ model, route }] of the page, total, found, page, pages, per_page, q }
 */
function pageModels(rows, { q = '', page = 1, perPage, routeOf }) {
    const words = String(typeof q === 'string' ? q : '').trim().slice(0, 80);
    const needle = words.toLowerCase();
    const found = rows
        .filter((m) => !needle || [m.display_name, m.model_key].some((v) => String(v || '').toLowerCase().includes(needle)))
        .map((m, i) => ({ model: m, route: routeOf(m), i }))
        .sort((a, b) => rankOf(a.route) - rankOf(b.route) || a.i - b.i);
    const pages = Math.max(1, Math.ceil(found.length / perPage));
    const at = Math.min(pages, Math.max(1, parseInt(typeof page === 'string' ? page : '', 10) || 1));
    return {
        models: found.slice((at - 1) * perPage, at * perPage).map(({ model, route }) => ({ model, route })),
        total: rows.length, found: found.length, page: at, pages, per_page: perPage, q: words,
    };
}

module.exports = { pageModels, perPageOf, providerChips, pickProvider, rankOf, PER_PAGE_MAX };
