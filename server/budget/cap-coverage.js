'use strict';
/**
 * What each spend cap really holds (plan item 36, "Set and verify provider spending limits"). Read only: it
 * sets, raises or lowers no cap, and spends nothing.
 *
 * Two kinds of cap exist today, and each holds less than its name suggests:
 *
 *   - a provider cap (provider_spend_caps, migration 0072) skips ONE provider over its day/month amount, counted
 *     from usage_daily for that provider (owner-config capHit). Two providers on the same key reference charge
 *     the same key, yet a cap on one never skips the other.
 *   - a Setup cap per step (task_kind_caps; server/setup/caps.js) is checked on the route a run resolves to, and
 *     counts that route's own month: its runs plus runs recorded under any key that ever was its alias. Every
 *     route of the kind is its own count, each allowed the whole amount. An alias that is switched off, missing,
 *     or now leads to a route of another kind is not held by the cap, and spend recorded under a key the count
 *     does not read is not counted.
 *
 * Nothing here claims a billing account. A key reference (env:NAME, vault:key) is the key a provider sends, as
 * util.providerSecret picks it (the provider's own vault entry first); whether two keys bill one account or
 * project is something AI cannot see, so it says "may" and marks it unverified. A failed lookup is reported as
 * unavailable, never as an empty, healthy answer. Only names are read here, never a secret value.
 */
const { kindOfRoute } = require('../setup/caps');

/** Billing profiles where a request costs OpenVibe money per call. */
const PAID = new Set(['metered', 'payg', 'prepaid']);
/** The other known profiles, each its own class: flat-rate, free, or the person's own key. */
const NOT_PER_CALL = { subscription: 'subscription', free: 'free', byok: 'byok' };
/** Kinds that run on this host or a person's own machine and are never billed by a provider. */
const LOCAL_KINDS = new Set(['stub', 'whisper', 'machine-embed']);

/**
 * Domains one company owns outright, so two hosts under one of them belong to that company. A shared hosting
 * domain (amazonaws.com, azure.com, workers.dev, a public suffix such as co.uk) is never listed: its hosts belong
 * to many unrelated customers. A host outside this list has no known company and is grouped with nothing.
 */
const COMPANY_DOMAINS = Object.freeze({
    'googleapis.com': 'Google', 'openai.com': 'OpenAI', 'anthropic.com': 'Anthropic', 'deepseek.com': 'DeepSeek',
    'mistral.ai': 'Mistral', 'elevenlabs.io': 'ElevenLabs', 'deepgram.com': 'Deepgram', 'voyageai.com': 'Voyage AI',
    'x.ai': 'xAI', 'groq.com': 'Groq', 'cohere.com': 'Cohere', 'replicate.com': 'Replicate', 'stability.ai': 'Stability AI',
    'recraft.ai': 'Recraft', 'ideogram.ai': 'Ideogram', 'bfl.ai': 'Black Forest Labs', 'minimax.io': 'MiniMax',
});

function hostOf(baseUrl) {
    try { return new URL(String(baseUrl || '')).hostname.toLowerCase().replace(/^\[|\]$/g, ''); } catch { return null; }
}

/** True for an address on this host or a private network (no provider bills it). */
function isLocalHost(host) {
    if (!host) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || !host.includes('.') && !host.includes(':')) return true;
    if (host === '::1' || /^f[cd][0-9a-f]{2}:/.test(host)) return true;
    const m = host.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
    if (!m) return false;
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** The company domain behind an address (texttospeech.googleapis.com → googleapis.com), or null when unknown. */
function vendorOf(baseUrl) {
    const host = hostOf(baseUrl);
    if (!host) return null;
    for (const domain of Object.keys(COMPANY_DOMAINS)) if (host === domain || host.endsWith(`.${domain}`)) return domain;
    return null;
}

/**
 * How a provider is billed, from its own record: paid (per call, on a named key), keyless (per call, no key named:
 * who pays is unknown), unknown (a profile or key this read cannot place), local, free, subscription, byok, off.
 */
function classify(p) {
    if (!p || p.status !== 'active') return { class: 'off' };
    const profile = p.billing_profile == null || p.billing_profile === '' ? null : String(p.billing_profile);
    if (LOCAL_KINDS.has(p.kind) || isLocalHost(hostOf(p.base_url))) return { class: 'local' };
    if (profile && NOT_PER_CALL[profile]) return { class: NOT_PER_CALL[profile] };
    if (!profile || !PAID.has(profile)) return { class: 'unknown', why: profile ? `billing profile ${profile} is not one this read knows` : 'no billing profile is recorded' };
    if (p.auth_mode === 'none') return { class: 'keyless', why: 'billed per call but sends no key, so who pays is unknown' };
    return { class: 'paid' };
}

const capOf = (row) => (row && (row.daily_usd != null || row.monthly_usd != null)
    ? { daily_usd: row.daily_usd == null ? null : Number(row.daily_usd), monthly_usd: row.monthly_usd == null ? null : Number(row.monthly_usd) } : null);
const list = (keys) => keys.join(', ');
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const money = (n) => Math.round(Number(n) * 1e6) / 1e6;

/**
 * @param providers      registry.listProviders(), or null when that read failed
 * @param providerCaps   provider_spend_caps rows, or null when that read failed
 * @param providerSpend  { [provider]: { today, month } | null } from owner-config spendFor (null: that read failed)
 * @param ownKeys        provider keys that have their own vault entry (vault.hints()), or null when unknown
 * @param routeCaps      task_kind_caps rows ({ task_kind, monthly_cap_usd }), or null when that read failed
 * @param routes         registry.listRoutes() (latest version of each: key, status, capability, alias_of), or null
 * @param routeSpend     setup/caps ledgerInputs().routeSpend ([{ route_key, cost_usd }] this month), or null
 * @param aliasHistory   setup/caps ledgerInputs().aliasHistory ([{ key, alias_of }] over every version), or null
 */
function capCoverage({ providers = [], providerCaps = [], providerSpend = {}, ownKeys = new Set(), routeCaps = [], routes = [], routeSpend = [], aliasHistory = [] } = {}) {
    const gaps = [];
    const unavailable = [];
    const failed = (part, text) => { unavailable.push(part); gaps.push({ kind: 'lookup_failed', part, text }); };

    // ── Provider caps, grouped by the key each provider really sends ──
    let keys = null;
    let others = null;
    if (!providers) failed('providers', 'The provider list could not be read, so no provider cap can be judged.');
    else if (!providerCaps) failed('provider_caps', 'The provider caps could not be read: whether any provider is capped is unknown.');
    if (providers && !ownKeys) failed('provider_keys', 'Which providers have their own stored key could not be read, so which providers share a key is not verified.');
    if (providers && providerCaps) {
        const caps = new Map(providerCaps.map((c) => [c.provider_key, capOf(c)]));
        const spendOf = (key) => {
            if (!caps.get(key)) return undefined;
            const s = providerSpend ? providerSpend[key] : null;
            return s ? { today_usd: money(s.today), month_usd: money(s.month) } : null;
        };
        const byKey = new Map();
        others = [];
        for (const p of providers) {
            const c = classify(p);
            if (c.class !== 'paid') {
                if (c.class !== 'off') others.push({ provider: p.key, class: c.class, cap: caps.get(p.key) || null, ...(c.why ? { why: c.why } : {}) });
                continue;
            }
            // util.providerSecret: the provider's own vault entry wins over its secret_ref.
            const own = ownKeys && ownKeys.has(p.key);
            const ref = own ? `vault:${p.key}` : (p.secret_ref || null);
            if (!ref) { others.push({ provider: p.key, class: 'unknown', cap: caps.get(p.key) || null, why: 'billed per call but names no key' }); continue; }
            if (!byKey.has(ref)) byKey.set(ref, []);
            byKey.get(ref).push(p);
        }
        others.sort((a, b) => byText(a.provider, b.provider));
        keys = [...byKey.entries()].sort(([a], [b]) => byText(a, b)).map(([ref, members]) => {
            const rows = members.sort((a, b) => byText(a.key, b.key)).map((p) => {
                const cap = caps.get(p.key) || null;
                const spent = spendOf(p.key);
                const over = cap && spent ? (cap.daily_usd != null && spent.today_usd >= cap.daily_usd) || (cap.monthly_usd != null && spent.month_usd >= cap.monthly_usd) : null;
                return { provider: p.key, display_name: p.display_name || p.key, vendor: vendorOf(p.base_url), cap, ...(cap ? { spent, over } : {}) };
            });
            const capped = rows.filter((r) => r.cap).map((r) => r.provider);
            const open = rows.filter((r) => !r.cap).map((r) => r.provider);
            const state = !capped.length ? 'uncapped' : open.length ? 'partly_capped' : 'capped';
            // The same reference is the same key only when no member could have its own vault entry unseen.
            const verified = Boolean(ownKeys);
            if (state === 'partly_capped') gaps.push({ kind: 'shared_key', key_ref: ref, capped, uncapped: open, verified,
                text: `${list(open)} ${verified ? (open.length > 1 ? 'spend' : 'spends') : 'may spend'} on the same key as ${list(capped)} (${ref}) with no cap: the cap on ${list(capped)} does not stop ${open.length > 1 ? 'them' : 'it'}.` });
            else if (state === 'uncapped') gaps.push({ kind: 'no_cap', key_ref: ref, uncapped: open,
                text: `${list(open)} ${open.length > 1 ? 'have' : 'has'} no spend cap (${ref}).` });
            for (const r of rows) if (r.cap && r.spent === null) gaps.push({ kind: 'spend_unknown', provider: r.provider,
                text: `What ${r.provider} spent could not be read, so whether its cap is reached is unknown.` });
            // A key reference, never a billing account: AI cannot see accounts or projects.
            return { key_ref: ref, key_verified: verified, billing_account: null, providers: rows, state };
        });
        for (const o of others) if (o.class === 'keyless' || o.class === 'unknown') gaps.push({ kind: 'cost_unknown', provider: o.provider, capped: Boolean(o.cap),
            text: `${o.provider} ${o.why}${o.cap ? '; its own cap still applies' : ' and it has no spend cap'}.` });

        // Keys at one company: they may share one billing project, which AI cannot see. Grouped per provider's own
        // address, and only for a domain that one company owns.
        const vendors = new Map();
        for (const k of keys) for (const r of k.providers) if (r.vendor) {
            if (!vendors.has(r.vendor)) vendors.set(r.vendor, new Map());
            const g = vendors.get(r.vendor);
            if (!g.has(k.key_ref)) g.set(k.key_ref, { key: k, names: [] });
            g.get(k.key_ref).names.push(r.provider);
        }
        for (const [vendor, group] of [...vendors.entries()].sort(([a], [b]) => byText(a, b))) {
            const members = [...group.values()];
            if (members.length < 2 || !members.some((m) => m.key.providers.some((r) => m.names.includes(r.provider) && r.cap))) continue;
            const names = members.flatMap((m) => m.names).sort();
            gaps.push({ kind: 'same_company', vendor, company: COMPANY_DOMAINS[vendor], providers: names, key_refs: members.map((m) => m.key.key_ref), verified: false,
                text: `${list(names)} use ${members.length} different keys at ${COMPANY_DOMAINS[vendor]} (${vendor}). Those keys may bill one project; AI cannot see that, and each cap still holds only its own provider; check that project's own budget at ${COMPANY_DOMAINS[vendor]}.` });
        }
    }

    // ── Setup caps per step: what server/setup/caps.js check() really refuses and counts ──
    let routeCapRows = null;
    if (!routeCaps) failed('route_caps', 'The Setup caps could not be read: whether any step is capped is unknown.');
    else if (!routes) failed('routes', 'The routes could not be read, so what each Setup cap holds is unknown.');
    const ledger = Boolean(routeSpend && aliasHistory);
    if (routeCaps && routes && !ledger) failed('route_spend', 'This month\'s spend per route could not be read, so how much of each Setup cap is used is unknown.');
    if (routeCaps && routes) {
        const latest = new Map(routes.filter((r) => r && r.key).map((r) => [r.key, r]));
        // registry.resolveRoute: at most 4 records, the first one not active stops it, a missing one fails it.
        const resolve = (key) => {
            let k = key;
            for (let hop = 0; hop < 4; hop++) {
                const r = latest.get(k);
                if (!r) return { missing: k };
                if (r.status && r.status !== 'active') return { off: k };
                if (!r.alias_of) return { route: k };
                k = r.alias_of;
            }
            return { loop: true };
        };
        const resolved = new Map([...latest.keys()].map((k) => [k, resolve(k)]));
        const spent = new Map((routeSpend || []).map((r) => [r.route_key, Number(r.cost_usd) || 0]));
        const everAlias = new Map();
        for (const a of aliasHistory || []) { if (!everAlias.has(a.alias_of)) everAlias.set(a.alias_of, new Set()); everAlias.get(a.alias_of).add(a.key); }
        // check()'s count for a route: route_key = it, or any key that ever was its alias.
        const countedKeys = (route) => new Set([route, ...(everAlias.get(route) || [])]);

        routeCapRows = routeCaps.filter((c) => Number(c.monthly_cap_usd) > 0).sort((a, b) => byText(a.task_kind, b.task_kind)).map((c) => {
            const kind = c.task_kind;
            const amount = Number(c.monthly_cap_usd);
            const buckets = new Map();
            const notHeld = [];
            for (const [key, res] of resolved) {
                if (res.route && kindOfRoute(res.route) === kind) {
                    if (!buckets.has(res.route)) buckets.set(res.route, []);
                    buckets.get(res.route).push(key);
                } else if (kindOfRoute(key) === kind || (latest.get(key).alias_of && kindOfRoute(latest.get(key).alias_of) === kind)) {
                    // Named for this kind, or an alias of a route of it, yet a run on it is not checked against this cap.
                    const why = res.route ? `now leads to ${res.route}${kindOfRoute(res.route) ? `, counted under the ${kindOfRoute(res.route)} cap` : ', which no Setup cap counts'}`
                        : res.off ? `${res.off} is switched off` : res.missing ? `${res.missing} does not exist` : 'its aliases go round in a loop';
                    notHeld.push({ route: key, why });
                }
            }
            const counted = new Set();
            const bucketRows = [...buckets.entries()].sort(([a], [b]) => byText(a, b)).map(([route, keysIn]) => {
                const ks = countedKeys(route);
                for (const k of ks) counted.add(k);
                const used = ledger ? money([...ks].reduce((n, k) => n + (spent.get(k) || 0), 0)) : null;
                return { route, routes: keysIn.sort(), counted_route_keys: [...ks].sort(), spent_usd: used, reached: used == null ? null : used >= amount };
            });
            // Spend this month recorded under a key of this kind that no count of this cap reads.
            const uncounted = ledger ? [...spent.entries()].filter(([k, v]) => v > 0 && !counted.has(k)
                && (kindOfRoute(k) === kind || (resolved.get(k) && resolved.get(k).route && kindOfRoute(resolved.get(k).route) === kind)))
                .map(([k, v]) => ({ route_key: k, cost_usd: money(v) })).sort((a, b) => byText(a.route_key, b.route_key)) : null;
            const capabilities = new Set(bucketRows.map((b) => latest.get(b.route).capability).filter(Boolean));
            const sameWork = [...latest.values()].filter((r) => !r.alias_of && (!r.status || r.status === 'active') && r.capability && capabilities.has(r.capability) && !buckets.has(r.key)).map((r) => r.key).sort();

            if (!bucketRows.length) gaps.push({ kind: 'cap_holds_nothing', task_kind: kind,
                text: `The ${kind} cap ($${amount} a month) holds no route that runs today, so it refuses nothing.` });
            if (bucketRows.length > 1) gaps.push({ kind: 'separate_counts', task_kind: kind, routes: bucketRows.map((b) => b.route),
                text: `The ${kind} cap ($${amount} a month) is counted separately on ${list(bucketRows.map((b) => b.route))}: each may spend $${amount}, so together up to $${money(amount * bucketRows.length)} a month.` });
            if (uncounted && uncounted.length) gaps.push({ kind: 'spend_not_counted', task_kind: kind, route_keys: uncounted.map((u) => u.route_key),
                text: `$${money(uncounted.reduce((n, u) => n + u.cost_usd, 0))} spent this month on ${list(uncounted.map((u) => u.route_key))} is not counted by the ${kind} cap.` });
            if (sameWork.length) gaps.push({ kind: 'route_outside_cap', task_kind: kind, routes: sameWork,
                text: `The ${kind} cap ($${amount} a month) does not count ${list(sameWork)}, which ${sameWork.length > 1 ? 'do' : 'does'} the same work.` });
            return { task_kind: kind, monthly_usd: amount, counts: bucketRows, not_held: notHeld.sort((a, b) => byText(a.route, b.route)),
                recorded_not_counted: uncounted, same_work_not_counted: sameWork };
        });
    }

    return {
        complete: unavailable.length === 0, unavailable,
        keys, not_paid_per_key: others, route_caps: routeCapRows, gaps,
        summary: {
            paid_providers: keys ? keys.reduce((n, k) => n + k.providers.length, 0) : null,
            capped_providers: keys ? keys.reduce((n, k) => n + k.providers.filter((r) => r.cap).length, 0) : null,
            route_caps: routeCapRows ? routeCapRows.length : null, gaps: gaps.length,
        },
    };
}

module.exports = { capCoverage, vendorOf, classify, COMPANY_DOMAINS };
