'use strict';
/**
 * What each spend cap really holds (plan item 36, "Set and verify provider spending limits"). Read only: it
 * sets, raises or lowers no cap, and spends nothing.
 *
 * Two kinds of cap exist today, and each holds less than its name suggests:
 *
 *   - a provider cap (provider_spend_caps, migration 0072) skips ONE provider key over its day/month amount.
 *     Two providers on the same credential (gemini and gemini-tts both use vault:gemini) charge the same key,
 *     yet a cap on one never skips the other.
 *   - a Setup cap per step (task_kind_caps, migration 0082; server/setup/caps.js) refuses runs on ONE route and
 *     the routes that are its aliases. Another route of the same capability (a product's own speech route, say)
 *     is not counted and is never refused by it.
 *
 * Keys of one company may sit in one billing project (two Google keys in one Cloud project): AI cannot see
 * that, so it says "may", never "does", and claims no protection wider than the cap's own provider or route.
 * Only names are read here (secret_ref is a reference such as env:NAME or vault:key), never a secret value.
 */
const { KIND_BY_ROUTE, KIND_BY_ALIAS } = require('../setup/caps');

/** Billing profiles where a request costs OpenVibe money per call. Subscriptions, free and BYOK keys are left out. */
const PAID = new Set(['metered', 'payg', 'prepaid']);

/** The company behind an address, as its last two host labels (texttospeech.googleapis.com → googleapis.com). */
function vendorOf(baseUrl) {
    let host = '';
    try { host = new URL(String(baseUrl || '')).hostname.toLowerCase(); } catch { return null; }
    if (!host || /^[\d.]+$/.test(host) || host === 'localhost' || !host.includes('.')) return null;
    return host.split('.').slice(-2).join('.');
}

const paid = (p) => p && p.status === 'active' && p.auth_mode !== 'none' && !['stub', 'whisper'].includes(p.kind)
    && PAID.has(String(p.billing_profile || 'metered'));
const capOf = (row) => (row && (row.daily_usd != null || row.monthly_usd != null)
    ? { daily_usd: row.daily_usd == null ? null : Number(row.daily_usd), monthly_usd: row.monthly_usd == null ? null : Number(row.monthly_usd) } : null);
const list = (keys) => keys.join(', ');

/**
 * @param providers     registry.listProviders()
 * @param providerCaps  provider_spend_caps rows
 * @param routeCaps     task_kind_caps rows ({ task_kind, monthly_cap_usd })
 * @param routes        registry.listRoutes() (key, capability, alias_of)
 */
function capCoverage({ providers = [], providerCaps = [], routeCaps = [], routes = [] } = {}) {
    const caps = new Map(providerCaps.map((c) => [c.provider_key, capOf(c)]));
    const gaps = [];

    // ── Provider caps, grouped by the key each provider spends on ──
    const byKey = new Map();
    for (const p of providers.filter(paid)) {
        const credential = p.secret_ref || `own:${p.key}`;
        if (!byKey.has(credential)) byKey.set(credential, []);
        byKey.get(credential).push(p);
    }
    const accounts = [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([credential, members]) => {
        const rows = members.sort((a, b) => (a.key < b.key ? -1 : 1)).map((p) => ({ provider: p.key, display_name: p.display_name || p.key, cap: caps.get(p.key) || null }));
        const capped = rows.filter((r) => r.cap).map((r) => r.provider);
        const open = rows.filter((r) => !r.cap).map((r) => r.provider);
        const state = !capped.length ? 'uncapped' : open.length ? 'partly_capped' : 'capped';
        if (state === 'partly_capped') gaps.push({ kind: 'shared_key', credential, capped, uncapped: open,
            text: `${list(open)} ${open.length > 1 ? 'spend' : 'spends'} on the same key as ${list(capped)} (${credential}) with no cap: the cap on ${list(capped)} does not stop ${open.length > 1 ? 'them' : 'it'}.` });
        else if (state === 'uncapped') gaps.push({ kind: 'no_cap', credential, uncapped: open,
            text: `${list(open)} ${open.length > 1 ? 'have' : 'has'} no spend cap (${credential}).` });
        return { credential, vendor: vendorOf(members[0].base_url), providers: rows, state };
    });

    // Keys of one company: they may share one billing project, which AI cannot see.
    const vendors = new Map();
    for (const a of accounts) if (a.vendor) { if (!vendors.has(a.vendor)) vendors.set(a.vendor, []); vendors.get(a.vendor).push(a); }
    for (const [vendor, group] of [...vendors.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (group.length < 2 || !group.some((a) => a.state !== 'uncapped')) continue;
        const names = group.flatMap((a) => a.providers.map((r) => r.provider));
        gaps.push({ kind: 'same_company', vendor, providers: names, credentials: group.map((a) => a.credential), verified: false,
            text: `${list(names)} use ${group.length} different keys at ${vendor}. If those keys bill one project, each cap still holds only its own provider; check that project's own budget at the company.` });
    }

    // ── Setup caps per step: the routes each one counts, and the routes it leaves out ──
    const routeRows = routes.filter((r) => r && r.key);
    const byRoute = new Map(routeRows.map((r) => [r.key, r]));
    // A run on an alias is checked against the route the alias leads to (registry.resolveRoute, at most 3 hops).
    const finalOf = (key) => { let k = key; for (let hop = 0; hop < 4; hop++) { const r = byRoute.get(k); if (!r || !r.alias_of) return k; k = r.alias_of; } return k; };
    const routeCapRows = routeCaps.filter((c) => Number(c.monthly_cap_usd) > 0).sort((a, b) => (a.task_kind < b.task_kind ? -1 : 1)).map((c) => {
        const kind = c.task_kind;
        const own = Object.keys(KIND_BY_ROUTE).filter((k) => KIND_BY_ROUTE[k] === kind);
        const held = new Set([...own, ...Object.keys(KIND_BY_ALIAS).filter((k) => KIND_BY_ALIAS[k] === kind && !KIND_BY_ROUTE[k] && byRoute.has(k))]);
        for (const r of routeRows) if (r.alias_of && held.has(finalOf(r.key))) held.add(r.key);
        const capabilities = new Set(routeRows.filter((r) => own.includes(r.key) && r.capability).map((r) => r.capability));
        const notHeld = routeRows.filter((r) => !held.has(r.key) && !r.alias_of && r.capability && capabilities.has(r.capability)).map((r) => r.key).sort();
        if (notHeld.length) gaps.push({ kind: 'route_outside_cap', task_kind: kind, routes: notHeld,
            text: `The ${kind} cap ($${Number(c.monthly_cap_usd)} a month) counts ${list([...held].sort())} only; ${list(notHeld)} ${notHeld.length > 1 ? 'do' : 'does'} the same work and ${notHeld.length > 1 ? 'are' : 'is'} not counted.` });
        return { task_kind: kind, monthly_usd: Number(c.monthly_cap_usd), routes: [...held].sort(), same_work_not_counted: notHeld };
    });

    return {
        accounts, route_caps: routeCapRows, gaps,
        summary: {
            paid_providers: accounts.reduce((n, a) => n + a.providers.length, 0),
            capped_providers: accounts.reduce((n, a) => n + a.providers.filter((r) => r.cap).length, 0),
            route_caps: routeCapRows.length, gaps: gaps.length,
        },
    };
}

module.exports = { capCoverage, vendorOf };
