'use strict';
/**
 * What each spend cap really holds (plan item 36, "Set and verify provider spending limits"). Read only: it
 * sets, raises or lowers no cap, and spends nothing.
 *
 * Two kinds of cap exist today, and each holds less than its name suggests:
 *
 *   - a provider cap (provider_spend_caps, migration 0072) skips ONE provider over its day/month amount, counted
 *     from usage_daily for that provider (owner-config capHit). Two providers that send the same key charge the
 *     same key, yet a cap on one never skips the other. It is checked only where the router chooses among offers
 *     (providers/index.js applyOwner): a run pinned to one exact offer skips it, and every speech run is pinned to
 *     its voice's offer (workflows/engine.js speakStep). What such a run spends is still counted toward the cap.
 *   - a Setup cap per step (task_kind_caps; server/setup/caps.js) is checked on the route a run resolves to, and
 *     counts that route's own month (setup/caps monthSpend): its runs plus runs recorded under any key that ever was
 *     its direct alias, in any route version. Every route of the kind is its own count, each allowed the whole
 *     amount. An alias that is switched off, missing, or now leads to a route of another kind is not held by the
 *     cap; a key that was an alias before and now leads elsewhere is still counted; spend recorded under a key the
 *     count does not read is not counted. It is checked only when a run is created (runs.js): AI's own model calls
 *     that create no run (a deep dive's, a search answer's, a video analysis's, memory's) use the same routes and are
 *     neither refused nor counted.
 *
 * A provider is judged the way the router judges it (server/providers/index.js): its class from billingProfile()
 * (a missing profile is metered), isLocalProvider() and metadata.paid; whether it can run at all from the key it
 * would really send (util.providerSecret: its own vault entry if that is open in this process, else secret_ref),
 * as skipReason's no_credentials does. Locked or missing keys are not keys. When that cannot be read, availability
 * is "unknown", never "no key".
 *
 * Nothing here claims a billing account. Whether two keys bill one account or project is something AI cannot see,
 * so it says "may" and marks it unverified. A failed lookup is reported as unavailable for exactly the part it
 * holds, never as an empty, healthy answer. Amounts compared with a cap are the unrounded ones enforcement
 * compares. Only names and yes/no are read here, never a secret value.
 */
const { kindOfRoute } = require('../setup/caps');
const { VOICES } = require('../providers/speech');

/** How many speech voices each provider serves: speakStep pins every voice to its provider's exact offer. */
const VOICES_BY_PROVIDER = Object.values(VOICES).reduce((m, v) => m.set(v.provider, (m.get(v.provider) || 0) + 1), new Map());

/** The registry's per-call profiles (registry BILLING_PROFILES minus the prepaid ones). */
const PAID = new Set(['metered', 'payg']);
/** The router's PREPAID_PROFILES: never metered, each its own class. */
const NOT_PER_CALL = { subscription: 'subscription', free: 'free', byok: 'byok' };
/** Classes the router prices per call: a provider of one of these, able to run, can spend on its key. */
const PER_CALL = new Set(['paid', 'unknown']);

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

/** The company domain behind an address (texttospeech.googleapis.com → googleapis.com), or null when unknown. */
function vendorOf(baseUrl) {
    const host = hostOf(baseUrl);
    if (!host) return null;
    for (const domain of Object.keys(COMPANY_DOMAINS)) if (host === domain || host.endsWith(`.${domain}`)) return domain;
    return null;
}

/**
 * How the router bills a provider and whether it can run now.
 *   class: local (stub, whisper, metadata.local), free (metadata.paid false, or the free profile), subscription,
 *          byok, keyless (billed per call, sends no key: who pays is unknown), paid (metered/payg), unknown (a
 *          profile this read does not know; the router still prices it per call), off.
 *   availability: available, no_key (the router skips it: no_credentials, it spends nothing until a key is set),
 *          unknown (whether its key is there could not be read), off.
 * @param cred { own, sent } from the runtime key lookup, or null when that lookup failed
 */
function classify(p, cred) {
    if (!p || p.status !== 'active') return { class: 'off', availability: 'off' };
    const meta = (p.metadata && typeof p.metadata === 'object') ? p.metadata : {};
    const profile = p.billing_profile ? String(p.billing_profile) : 'metered';      // the router's billingProfile()
    let cls; let why;
    if (p.kind === 'stub' || p.kind === 'whisper' || meta.local) cls = 'local';
    else if (meta.paid === false) cls = 'free';
    else if (NOT_PER_CALL[profile]) cls = NOT_PER_CALL[profile];
    else if (p.auth_mode === 'none') { cls = 'keyless'; why = 'is billed per call but sends no key, so who pays is unknown'; }
    else if (PAID.has(profile)) cls = 'paid';
    else { cls = 'unknown'; why = `has billing profile ${profile}, which this read does not know; the router still prices it per call`; }
    // The router's skipReason: a provider that needs a key and sends none is never called.
    const needsKey = p.auth_mode !== 'none' && !(profile === 'free' || (profile === 'subscription' && !p.secret_ref));
    const availability = !needsKey ? 'available' : !cred ? 'unknown' : cred.sent ? 'available' : 'no_key';
    return { class: cls, availability, ...(why ? { why } : {}) };
}

const capOf = (row) => (row && (row.daily_usd != null || row.monthly_usd != null)
    ? { daily_usd: row.daily_usd == null ? null : Number(row.daily_usd), monthly_usd: row.monthly_usd == null ? null : Number(row.monthly_usd) } : null);
const list = (keys) => keys.join(', ');
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** For text only: an amount is never rounded before it is compared with a cap. */
const shown = (n) => Math.round(Number(n) * 1e6) / 1e6;

/** registry.resolveRoute over the latest versions: at most 4 records, the first not active stops it, a missing one fails it. */
function resolver(latest) {
    return (key) => {
        let k = key;
        for (let hop = 0; hop < 4; hop++) {
            const r = latest.get(k);
            if (!r) return { missing: k };
            if (r.status !== 'active') return { off: k };
            if (!r.alias_of) return { route: k, hops: hop };
            k = r.alias_of;
        }
        return { loop: true };
    };
}

/** The routes whose month a Setup cap counts (setup/caps monthSpend is read for each): active, not an alias, of a capped kind. */
function countRoutes({ routeCaps, routes }) {
    if (!routeCaps || !routes) return [];
    const kinds = new Set(routeCaps.filter((c) => Number(c.monthly_cap_usd) > 0).map((c) => c.task_kind));
    return routes.filter((r) => r && r.key && r.status === 'active' && !r.alias_of && kinds.has(kindOfRoute(r.key))).map((r) => r.key).sort();
}

/**
 * @param providers      registry.listProviders(), or null when that read failed
 * @param providerCaps   provider_spend_caps rows, or null when that read failed
 * @param providerSpend  { [provider]: { today, month } | null } from owner-config spendFor (null or missing: that read failed)
 * @param credentials    { [provider]: { own, sent } } from the runtime key lookup (yes/no only), or null when unknown
 * @param routeCaps      task_kind_caps rows ({ task_kind, monthly_cap_usd }), or null when that read failed
 * @param routes         registry.listRoutes() (latest version of each: key, status, capability, alias_of), or null
 * @param routeCounts    { [route]: number | null } setup/caps monthSpend per countRoutes() route (null: that read failed)
 * @param routeSpend     setup/caps spendByRouteKey() ([{ route_key, cost_usd }] this month), or null
 * @param aliasHistory   setup/caps aliasPairs() ([{ key, alias_of }] over every version), or null
 */
function capCoverage({ providers = [], providerCaps = [], providerSpend = {}, credentials = {}, routeCaps = [], routes = [], routeCounts = {}, routeSpend = [], aliasHistory = [] } = {}) {
    const gaps = [];
    const unavailable = [];
    const failed = (part, text) => { unavailable.push(part); gaps.push({ kind: 'lookup_failed', part, text }); };

    // ── Provider caps, grouped by the key each provider really sends ──
    let keys = null;
    let others = null;
    if (!providers) failed('providers', 'The provider list could not be read, so no provider cap can be judged.');
    else if (!providerCaps) failed('provider_caps', 'The provider caps could not be read: whether any provider is capped is unknown.');
    if (providers && !credentials) failed('provider_keys', 'Which key each provider sends, and whether it has one, could not be read: which providers share a key and which can run is not verified.');
    if (providers && providerCaps) {
        const caps = new Map(providerCaps.map((c) => [c.provider_key, capOf(c)]));
        // A provider the lookup did not answer for is unknown, never "no key".
        const credOf = (key) => (credentials && credentials[key] ? credentials[key] : null);
        const byKey = new Map();
        others = [];
        for (const p of providers) {
            const cred = credOf(p.key);
            const c = classify(p, cred);
            if (c.class === 'off') continue;
            const row = { provider: p.key, class: c.class, availability: c.availability, cap: caps.get(p.key) || null, ...(c.why ? { why: c.why } : {}) };
            if (!PER_CALL.has(c.class) || c.availability === 'no_key') { others.push(row); continue; }
            // util.providerSecret: the provider's own vault entry, when it is open in this process, wins over secret_ref.
            const ref = cred && cred.own ? `vault:${p.key}` : (p.secret_ref || null);
            if (!ref) { others.push({ ...row, class: 'unknown', why: 'is billed per call but which key it sends could not be read' }); continue; }
            if (!byKey.has(ref)) byKey.set(ref, []);
            byKey.get(ref).push({ p, row });
        }
        others.sort((a, b) => byText(a.provider, b.provider));
        const verified = Boolean(credentials);
        keys = [...byKey.entries()].sort(([a], [b]) => byText(a, b)).map(([ref, members]) => {
            const rows = members.sort((a, b) => byText(a.p.key, b.p.key)).map(({ p, row }) => {
                const out = { provider: p.key, display_name: p.display_name || p.key, class: row.class, availability: row.availability, vendor: vendorOf(p.base_url), cap: row.cap, ...(row.why ? { why: row.why } : {}) };
                if (!row.cap) return out;
                // The router reads this cap only while it chooses among offers (applyOwner); a run pinned to one exact
                // offer, which every speech run is, never meets it.
                out.exact_runs_held = false;
                const voices = VOICES_BY_PROVIDER.get(p.key) || 0;
                gaps.push({ kind: 'exact_runs_not_held', provider: p.key, voices,
                    text: `The cap on ${p.key} is checked only when the router chooses among offers: a run pinned to one exact offer of ${p.key}${voices ? `, as every speech run in one of its ${voices} voices is,` : ', such as a request that names its model,'} is never stopped by it, though what it spends still counts toward it.` });
                const s = providerSpend ? providerSpend[p.key] : null;
                if (!s) {
                    failed(`provider_spend:${p.key}`, `What ${p.key} spent could not be read, so whether its cap is reached is unknown.`);
                    return { ...out, spent: null, over: null };
                }
                // capHit's own comparison, on the unrounded amounts.
                const today = Number(s.today); const month = Number(s.month);
                const over = (row.cap.daily_usd != null && today >= row.cap.daily_usd) || (row.cap.monthly_usd != null && month >= row.cap.monthly_usd);
                return { ...out, spent: { today_usd: today, month_usd: month }, over };
            });
            const capped = rows.filter((r) => r.cap).map((r) => r.provider);
            const open = rows.filter((r) => !r.cap).map((r) => r.provider);
            const state = !capped.length ? 'uncapped' : open.length ? 'partly_capped' : 'capped';
            if (state === 'partly_capped') gaps.push({ kind: 'shared_key', key_ref: ref, capped, uncapped: open, verified,
                text: `${list(open)} ${verified ? (open.length > 1 ? 'spend' : 'spends') : 'may spend'} on the same key as ${list(capped)} (${ref}) with no cap: the cap on ${list(capped)} does not stop ${open.length > 1 ? 'them' : 'it'}.` });
            else if (state === 'uncapped') gaps.push({ kind: 'no_cap', key_ref: ref, uncapped: open,
                text: `${list(open)} ${open.length > 1 ? 'have' : 'has'} no spend cap (${ref}).` });
            // A key reference, never a billing account: AI cannot see accounts or projects.
            return { key_ref: ref, key_verified: verified, billing_account: null, providers: rows, state };
        });
        for (const k of keys) for (const r of k.providers) if (r.class === 'unknown') gaps.push({ kind: 'cost_unknown', provider: r.provider, capped: Boolean(r.cap),
            text: `${r.provider} ${r.why}${r.cap ? '; its own cap still applies' : ' and it has no spend cap'}.` });
        for (const o of others) if (o.class === 'keyless' || (o.class === 'unknown' && o.availability !== 'no_key')) gaps.push({ kind: 'cost_unknown', provider: o.provider, capped: Boolean(o.cap),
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
    if (routeCaps && routes) {
        if (!aliasHistory) failed('route_aliases', 'Which keys were ever an alias of each route could not be read, so which recorded keys each Setup cap counts is unknown.');
        if (!routeSpend) failed('route_spend', 'This month\'s spend per recorded route could not be read, so spend no Setup cap counts cannot be named.');
        const latest = new Map(routes.filter((r) => r && r.key).map((r) => [r.key, r]));
        const resolve = resolver(latest);
        const resolved = new Map([...latest.keys()].map((k) => [k, resolve(k)]));
        const spent = new Map((routeSpend || []).map((r) => [r.route_key, Number(r.cost_usd) || 0]));
        // check()'s alias subquery: every key that ever named R as its alias_of, in any version (one hop).
        const everAlias = new Map();
        const everAliasOf = new Map();
        for (const a of aliasHistory || []) {
            if (!everAlias.has(a.alias_of)) everAlias.set(a.alias_of, new Set());
            everAlias.get(a.alias_of).add(a.key);
            if (!everAliasOf.has(a.key)) everAliasOf.set(a.key, new Set());
            everAliasOf.get(a.key).add(a.alias_of);
        }
        const countedKeys = (route) => (aliasHistory ? new Set([route, ...(everAlias.get(route) || [])]) : null);
        const cappedKinds = new Set(routeCaps.filter((c) => Number(c.monthly_cap_usd) > 0).map((c) => c.task_kind));

        routeCapRows = routeCaps.filter((c) => Number(c.monthly_cap_usd) > 0).sort((a, b) => byText(a.task_kind, b.task_kind)).map((c) => {
            const kind = c.task_kind;
            const amount = Number(c.monthly_cap_usd);
            const buckets = new Map();
            const notHeld = [];
            for (const [key, res] of resolved) {
                if (res.route && kindOfRoute(res.route) === kind) {
                    if (!buckets.has(res.route)) buckets.set(res.route, []);
                    buckets.get(res.route).push({ key, hops: res.hops });
                } else if (kindOfRoute(key) === kind || (latest.get(key).alias_of && kindOfRoute(latest.get(key).alias_of) === kind)) {
                    // Named for this kind, or an alias of a route of it, yet a run on it is not checked against this cap.
                    const why = res.route ? `now leads to ${res.route}${kindOfRoute(res.route) ? `, counted under the ${kindOfRoute(res.route)} cap` : ', which no Setup cap counts'}`
                        : res.off ? `${res.off} is switched off` : res.missing ? `${res.missing} does not exist` : 'its aliases go round in a loop';
                    notHeld.push({ route: key, why });
                }
            }
            const counted = new Set();
            const bucketRows = [...buckets.entries()].sort(([a], [b]) => byText(a, b)).map(([route, held]) => {
                const ks = countedKeys(route);
                if (ks) for (const k of ks) counted.add(k);
                // Held now: a run on it resolves here and is refused once this count reaches the cap. Its own recorded
                // key is counted only if it is the route or ever was its direct alias.
                const heldRows = held.sort((a, b) => byText(a.key, b.key)).map((h) => ({ route: h.key, hops: h.hops, own_key_counted: ks ? ks.has(h.key) : null }));
                // Counted: every key check() sums, and whether it still leads here (current) or was an alias before.
                const countedRows = ks ? [...ks].sort().map((k) => {
                    const cur = latest.get(k);
                    const res = resolved.get(k) || { missing: k };
                    const link = k === route ? 'self' : cur && cur.alias_of === route ? 'alias_now' : 'alias_before';
                    const now = res.route ? (res.route === route ? 'leads_here' : 'leads_elsewhere') : res.off ? 'off' : res.loop ? 'loop' : 'missing';
                    const also = [...(everAliasOf.get(k) || [])].filter((z) => z !== route && cappedKinds.has(kindOfRoute(z))).sort();
                    return { route_key: k, link, now, leads_to: res.route || null, also_counted_on: also, recorded_usd: routeSpend ? (spent.get(k) || 0) : null };
                }) : null;
                for (const r of countedRows || []) if (r.link === 'alias_before' && r.now !== 'leads_here' && r.recorded_usd > 0) gaps.push({ kind: 'former_alias_counted', task_kind: kind, route, route_key: r.route_key,
                    text: `$${shown(r.recorded_usd)} recorded this month on ${r.route_key} counts against the ${kind} cap on ${route}, though ${r.route_key} no longer leads there (${r.now === 'leads_elsewhere' ? `it now leads to ${r.leads_to}` : r.now === 'off' ? 'it is switched off' : r.now === 'loop' ? 'its aliases loop' : 'it no longer exists'})${r.also_counted_on.length ? `; the same spend is also counted on ${list(r.also_counted_on)}` : ''}.` });
                const has = Object.prototype.hasOwnProperty.call(routeCounts || {}, route);
                const used = routeCounts && has && routeCounts[route] != null ? Number(routeCounts[route]) : null;
                if (used == null) failed(`route_count:${route}`, `What the ${kind} cap has counted on ${route} this month could not be read, so whether it is reached is unknown.`);
                // check()'s own comparison, on its own unrounded sum.
                return { route, held: heldRows, counted: countedRows, spent_usd: used, reached: used == null ? null : used >= amount };
            });
            // Spend this month recorded under a key of this kind that no count of this cap reads.
            const uncounted = routeSpend && aliasHistory ? [...spent.entries()].filter(([k, v]) => v > 0 && !counted.has(k)
                && (kindOfRoute(k) === kind || (resolved.get(k) && resolved.get(k).route && kindOfRoute(resolved.get(k).route) === kind)))
                .map(([k, v]) => ({ route_key: k, cost_usd: v })).sort((a, b) => byText(a.route_key, b.route_key)) : null;
            const capabilities = new Set(bucketRows.map((b) => latest.get(b.route).capability).filter(Boolean));
            const sameWork = [...latest.values()].filter((r) => !r.alias_of && r.status === 'active' && r.capability && capabilities.has(r.capability) && !buckets.has(r.key)).map((r) => r.key).sort();

            if (!bucketRows.length) gaps.push({ kind: 'cap_holds_nothing', task_kind: kind,
                text: `The ${kind} cap ($${amount} a month) holds no route that runs today, so it refuses nothing.` });
            if (bucketRows.length > 1) gaps.push({ kind: 'separate_counts', task_kind: kind, routes: bucketRows.map((b) => b.route),
                text: `The ${kind} cap ($${amount} a month) is counted separately on ${list(bucketRows.map((b) => b.route))}: each may spend $${amount}, so together up to $${shown(amount * bucketRows.length)} a month.` });
            if (uncounted && uncounted.length) gaps.push({ kind: 'spend_not_counted', task_kind: kind, route_keys: uncounted.map((u) => u.route_key),
                text: `$${shown(uncounted.reduce((n, u) => n + u.cost_usd, 0))} spent this month on ${list(uncounted.map((u) => u.route_key))} is not counted by the ${kind} cap.` });
            if (sameWork.length) gaps.push({ kind: 'route_outside_cap', task_kind: kind, routes: sameWork,
                text: `The ${kind} cap ($${amount} a month) does not count ${list(sameWork)}, which ${sameWork.length > 1 ? 'do' : 'does'} the same work.` });
            // check() runs when a run is created (runs.js); AI's own calls that create no run never reach it or its count.
            if (bucketRows.length) gaps.push({ kind: 'calls_outside_runs_not_held', task_kind: kind, routes: bucketRows.map((b) => b.route),
                text: `The ${kind} cap is checked, and counts spend, only for runs: AI's own model calls that create no run (a deep dive's, a search answer's, a video analysis's, memory's) may use ${list(bucketRows.map((b) => b.route))} too, and are neither stopped by it nor counted in it.` });
            return { task_kind: kind, monthly_usd: amount, calls_outside_runs_held: false, counts: bucketRows, not_held: notHeld.sort((a, b) => byText(a.route, b.route)),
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

module.exports = { capCoverage, countRoutes, vendorOf, classify, COMPANY_DOMAINS };
