'use strict';

/**
 * One page of the owner console's Models read, cut here rather than in Exchange (config-agent 12-05: the whole
 * catalogue, every model with its route, made the Models read time out before Exchange could page it). Pure: the
 * caller hands in the model views it already built; nothing here reads or writes the registry.
 *
 * Order is the one Exchange shows: models with prices waiting for the owner first, then models not routed, then live
 * ones, each group in the registry's order. A name search narrows the provider's list before the page is cut.
 */

const PER_PAGE_MAX = 100;

const waiting = (m) => Boolean(m.route && (m.route.pending_prices || 0) > 0);
const rank = (m) => (waiting(m) ? 0 : m.route && !m.route.live ? 1 : 2);

/** The page size a request asked for, or null when it did not ask for a page (the full list, as before). */
function perPageOf(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n < 1) return null;
    return Math.min(PER_PAGE_MAX, n);
}

/**
 * views: every model view ({ provider_key, model_key, display_name, route, … }) in registry order.
 * → { models, provider, providers: [{ key, count, waiting }], total, found, page, pages, per_page, q }
 */
function pageModels(views, { provider = '', q = '', page = 1, perPage } = {}) {
    const byProvider = new Map();
    for (const m of views) {
        if (!byProvider.has(m.provider_key)) byProvider.set(m.provider_key, []);
        byProvider.get(m.provider_key).push(m);
    }
    const keys = [...byProvider.keys()];
    const providers = keys.map((key) => ({ key, count: byProvider.get(key).length, waiting: byProvider.get(key).some(waiting) }));
    // The provider asked for, else the first with prices waiting for the owner, else the first.
    const pick = byProvider.has(provider) ? provider : (providers.find((p) => p.waiting) || providers[0] || { key: null }).key;
    const list = pick ? byProvider.get(pick) : [];
    const words = String(q || '').trim().slice(0, 80);
    const needle = words.toLowerCase();
    const found = list
        .filter((m) => !needle || [m.display_name, m.model_key].some((v) => String(v || '').toLowerCase().includes(needle)))
        .map((m, i) => [m, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([m]) => m);
    const pages = Math.max(1, Math.ceil(found.length / perPage));
    const at = Math.min(pages, Math.max(1, parseInt(page, 10) || 1));
    return {
        models: found.slice((at - 1) * perPage, at * perPage), provider: pick, providers,
        total: list.length, found: found.length, page: at, pages, per_page: perPage, q: words,
    };
}

module.exports = { pageModels, perPageOf, PER_PAGE_MAX };
