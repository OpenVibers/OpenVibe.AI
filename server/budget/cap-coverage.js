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
 *     (providers/index.js applyOwner), and before each free speech line (a person's line without their own key; it is
 *     held there with the lines still running, server/speech-free.js). Any other run pinned to one exact offer skips it,
 *     and every speech run is pinned to its voice's offer (workflows/engine.js speakStep): a line a service, an app or a
 *     Balance pays for is not stopped by it. What such a run spends is still counted toward the cap.
 *   - a Setup cap per step (task_kind_caps; server/setup/caps.js) is checked on the route a run resolves to, and
 *     counts that route's whole task kind this month (setup/caps kindSpend): runs recorded under any route of the kind
 *     plus runs recorded under any key that ever was a direct alias of one, in any route version. One count per kind.
 *     An alias that is switched off, missing, or now leads to a route of another kind is not held by the cap; a key the
 *     kind counts that now leads elsewhere is still counted (and may be counted by another kind's cap too); spend
 *     recorded under a key the count does not read is not counted. It is checked only when a run is created (runs.js):
 *     AI's own model calls that create no run (a deep dive's, a search answer's, a video analysis's, memory's) use the
 *     same routes and are neither refused nor counted. Inside a run, check() runs once, on the run's own route, and the
 *     run's whole cost is counted under that route's kind, only when it succeeded or was cached: a call on a capped
 *     route in a run recorded under no route (a deep dive), under another kind's route (a later step) or in a run that
 *     failed is not counted by that cap, nor is a call made this month inside a run created before it (check() counts a run in
 *     the month it was created); the read names what those calls cost, by each call's own date (the request log, setup/caps
 *     attemptSpend).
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
const { kindOfRoute, routesOfKind, COUNTED_STATUSES } = require('../setup/caps');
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

/** The task kinds whose month a Setup cap counts (setup/caps kindSpend is read for each): capped, with a route of the kind. */
function countKinds({ routeCaps }) {
    if (!routeCaps) return [];
    return [...new Set(routeCaps.filter((c) => Number(c.monthly_cap_usd) > 0 && routesOfKind(c.task_kind).length).map((c) => c.task_kind))].sort();
}

/**
 * @param providers      registry.listProviders(), or null when that read failed
 * @param providerCaps   provider_spend_caps rows, or null when that read failed
 * @param providerSpend  { [provider]: { today, month } | null } from owner-config spendFor (null or missing: that read failed)
 * @param credentials    { [provider]: { own, sent } } from the runtime key lookup (yes/no only), or null when unknown
 * @param routeCaps      task_kind_caps rows ({ task_kind, monthly_cap_usd }), or null when that read failed
 * @param routes         registry.listRoutes() (latest version of each: key, status, capability, alias_of), or null
 * @param kindCounts     { [kind]: number | null } setup/caps kindSpend per countKinds() kind (null: that read failed)
 * @param routeSpend     setup/caps spendByRouteKey() ([{ route_key, cost_usd }] this month), or null
 * @param aliasHistory   setup/caps aliasPairs() ([{ key, alias_of }] over every version), or null
 * @param attempts       setup/caps attemptSpend() ([{ route_key, run_route_key, workflow_key, run_status, run_this_month, cost_usd }]: this
 *                       month's calls by their own date; a call whose run_this_month is not true is never taken by a count), or null
 */
function capCoverage({ providers = [], providerCaps = [], providerSpend = {}, credentials = {}, routeCaps = [], routes = [], kindCounts = {}, routeSpend = [], aliasHistory = [], attempts = [] } = {}) {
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
                // The router reads this cap while it chooses among offers (applyOwner), and free speech before each line
                // (server/speech-free.js); any other run pinned to one exact offer, as a paid speech run is, never meets it.
                out.exact_runs_held = false;
                const voices = VOICES_BY_PROVIDER.get(p.key) || 0;
                if (voices) out.free_speech_held = true;
                gaps.push({ kind: 'exact_runs_not_held', provider: p.key, voices,
                    text: voices
                        ? `The cap on ${p.key} is checked when the router chooses among offers and before each free speech line (a person's line without their own key): any other run pinned to one exact offer of ${p.key}, as a speech run in one of its ${voices} voices that a service, an app or a Balance pays for is, is never stopped by it, though what it spends still counts toward it.`
                        : `The cap on ${p.key} is checked only when the router chooses among offers: a run pinned to one exact offer of ${p.key}, such as a request that names its model, is never stopped by it, though what it spends still counts toward it.` });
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
        if (!attempts) failed('route_attempts', 'This month\'s provider calls per run could not be read, so spend on a capped route inside runs its cap does not count cannot be named.');
        const latest = new Map(routes.filter((r) => r && r.key).map((r) => [r.key, r]));
        const resolve = resolver(latest);
        const resolved = new Map([...latest.keys()].map((k) => [k, resolve(k)]));
        const spent = new Map((routeSpend || []).map((r) => [r.route_key, Number(r.cost_usd) || 0]));
        // check()'s alias subquery: every key that ever named one of the kind's routes as its alias_of, in any version.
        const everAlias = new Map();
        for (const a of aliasHistory || []) {
            if (!everAlias.has(a.alias_of)) everAlias.set(a.alias_of, new Set());
            everAlias.get(a.alias_of).add(a.key);
        }
        // Every key check() sums for a kind (setup/caps kindRunsWhere): the kind's own routes and every key that ever was
        // a direct alias of one. Without the alias pairs only the kind's own routes are known.
        const countedOf = (kind) => {
            const own = routesOfKind(kind);
            if (!aliasHistory) return null;
            return new Set([...own, ...own.flatMap((r) => [...(everAlias.get(r) || [])])]);
        };
        const kindOfResolved = (key) => { const res = resolved.get(key); return res && res.route ? kindOfRoute(res.route) : null; };
        const capped = routeCaps.filter((c) => Number(c.monthly_cap_usd) > 0).sort((a, b) => byText(a.task_kind, b.task_kind));
        const countedByKind = new Map(capped.map((c) => [c.task_kind, countedOf(c.task_kind)]));

        routeCapRows = capped.map((c) => {
            const kind = c.task_kind;
            const amount = Number(c.monthly_cap_usd);
            const own = new Set(routesOfKind(kind));
            const counted = countedByKind.get(kind);
            // Held now: a run on it resolves to a route of this kind, so check() refuses it once the kind's count reaches
            // the cap. Its own recorded key is counted only if it is one of the kind's routes or ever was a direct alias of one.
            const held = [];
            const notHeld = [];
            for (const [key, res] of resolved) {
                if (kindOfResolved(key) === kind) {
                    held.push({ route: key, hops: res.hops, leads_to: res.route, own_key_counted: own.has(key) ? true : counted ? counted.has(key) : null });
                } else if (own.has(key) || (latest.get(key).alias_of && own.has(latest.get(key).alias_of))) {
                    // One of this kind's routes, or an alias of one, yet a run on it is not checked against this cap.
                    const other = res.route ? kindOfRoute(res.route) : null;
                    const why = res.route ? `now leads to ${res.route}${other ? `, a ${other} route, held by the ${other} cap` : ', which no Setup cap holds'}`
                        : res.off ? `${res.off} is switched off` : res.missing ? `${res.missing} does not exist` : 'its aliases go round in a loop';
                    notHeld.push({ route: key, why });
                }
            }
            held.sort((a, b) => byText(a.route, b.route));
            const targets = [...new Set(held.map((h) => h.leads_to))].sort();
            // Counted: every key check() sums, why it is counted, and whether a run on it is still held here.
            const countedRows = counted ? [...counted].sort().map((k) => {
                const cur = latest.get(k);
                const res = resolved.get(k) || { missing: k };
                const link = own.has(k) ? 'kind_route' : cur && own.has(cur.alias_of) ? 'alias_now' : 'alias_before';
                const now = res.route ? (kindOfRoute(res.route) === kind ? 'leads_here' : 'leads_elsewhere') : res.off ? 'off' : res.loop ? 'loop' : 'missing';
                const also = [...countedByKind.entries()].filter(([k2, set]) => k2 !== kind && set && set.has(k)).map(([k2]) => k2).sort();
                return { route_key: k, link, now, leads_to: res.route || null, also_counted_by: also, recorded_usd: routeSpend ? (spent.get(k) || 0) : null };
            }) : null;
            for (const r of countedRows || []) if (r.now !== 'leads_here' && r.recorded_usd > 0) gaps.push({ kind: 'counted_not_held', task_kind: kind, route_key: r.route_key,
                text: `$${shown(r.recorded_usd)} recorded this month on ${r.route_key} counts against the ${kind} cap, though a run on ${r.route_key} is no longer held by it (${r.now === 'leads_elsewhere' ? `it now leads to ${r.leads_to}` : r.now === 'off' ? 'it is switched off' : r.now === 'loop' ? 'its aliases loop' : 'it no longer exists'})${r.also_counted_by.length ? `; the same spend is also counted by the ${list(r.also_counted_by)} cap` : ''}.` });
            const has = Object.prototype.hasOwnProperty.call(kindCounts || {}, kind);
            const used = kindCounts && has && kindCounts[kind] != null ? Number(kindCounts[kind]) : null;
            if (used == null && own.size) failed(`kind_count:${kind}`, `What the ${kind} cap has counted this month could not be read, so whether it is reached is unknown.`);
            const spentUsd = own.size ? used : 0;
            // Spend this month recorded under a key that resolves to this kind, yet that check() does not sum.
            const uncounted = routeSpend && counted ? [...spent.entries()].filter(([k, v]) => v > 0 && !counted.has(k) && kindOfResolved(k) === kind)
                .map(([k, v]) => ({ route_key: k, cost_usd: v })).sort((a, b) => byText(a.route_key, b.route_key)) : null;
            // Provider calls on a route of this kind, inside a run whose cost this kind's count does not take: the run
            // failed or was cancelled, it is recorded under no route or under another kind's route, or it was created before
            // this month (check() counts a run's cost in the month the run was created, never in a later one).
            const callKind = (k) => (resolved.get(k) && resolved.get(k).route ? kindOfRoute(resolved.get(k).route) : kindOfRoute(k));
            // A succeeded or cached run recorded under a key of this kind that the count does not read is named above, whole.
            const takes = (a) => a.run_this_month === true && COUNTED_STATUSES.includes(a.run_status) && Boolean(a.run_route_key)
                && (counted.has(a.run_route_key) || kindOfResolved(a.run_route_key) === kind);
            const countedElsewhere = (a) => (a.run_this_month === true && COUNTED_STATUSES.includes(a.run_status) && a.run_route_key
                ? [...countedByKind.entries()].filter(([k2, set]) => k2 !== kind && set && set.has(a.run_route_key)).map(([k2]) => k2).sort() : []);
            const outside = attempts && counted ? attempts.filter((a) => a && Number(a.cost_usd) > 0 && a.route_key && callKind(a.route_key) === kind && !takes(a))
                .map((a) => {
                    const elsewhere = countedElsewhere(a);
                    const why = !COUNTED_STATUSES.includes(a.run_status) ? `the run ${a.run_status === 'failed' ? 'failed' : `is ${a.run_status}`}, and a cap counts only succeeded and cached runs`
                        : !a.run_route_key ? 'the run is recorded under no route, so no cap checked it or counts it'
                            : a.run_this_month !== true ? 'the run was created before this month, so this month\'s count takes none of its cost'
                            : elsewhere.length ? `the run is recorded under ${a.run_route_key}, so the ${list(elsewhere)} cap checked it and counts it instead`
                                : `the run is recorded under ${a.run_route_key}, which no cap counts`;
                    return { route_key: a.route_key, run_route_key: a.run_route_key || null, workflow_key: a.workflow_key || null, run_status: a.run_status,
                        run_this_month: a.run_this_month === true, cost_usd: Number(a.cost_usd), counted_by: elsewhere, why };
                })
                .sort((a, b) => byText(`${a.route_key}|${a.workflow_key}|${a.run_route_key}|${a.run_status}|${a.run_this_month ? 1 : 0}`, `${b.route_key}|${b.workflow_key}|${b.run_route_key}|${b.run_status}|${b.run_this_month ? 1 : 0}`)) : null;
            const capabilities = new Set(targets.map((r) => latest.get(r).capability).filter(Boolean));
            const heldKeys = new Set(held.map((h) => h.route));
            const sameWork = [...latest.values()].filter((r) => !r.alias_of && r.status === 'active' && r.capability && capabilities.has(r.capability) && !heldKeys.has(r.key)).map((r) => r.key).sort();

            if (!held.length) gaps.push({ kind: 'cap_holds_nothing', task_kind: kind,
                text: `The ${kind} cap ($${amount} a month) holds no route that runs today, so it refuses nothing.` });
            if (uncounted && uncounted.length) gaps.push({ kind: 'spend_not_counted', task_kind: kind, route_keys: uncounted.map((u) => u.route_key),
                text: `$${shown(uncounted.reduce((n, u) => n + u.cost_usd, 0))} spent this month on ${list(uncounted.map((u) => u.route_key))} is not counted by the ${kind} cap.` });
            if (outside && outside.length) {
                const callRoutes = [...new Set(outside.map((o) => o.route_key))].sort();
                const workflows = [...new Set(outside.map((o) => o.workflow_key || 'no workflow'))].sort();
                gaps.push({ kind: 'calls_not_counted', task_kind: kind, route_keys: callRoutes, workflows,
                    text: `$${shown(outside.reduce((n, o) => n + o.cost_usd, 0))} spent this month on ${list(callRoutes)} inside runs the ${kind} cap does not count (${list(workflows)}).` });
            }
            if (sameWork.length) gaps.push({ kind: 'route_outside_cap', task_kind: kind, routes: sameWork,
                text: `The ${kind} cap ($${amount} a month) does not count ${list(sameWork)}, which ${sameWork.length > 1 ? 'do' : 'does'} the same work.` });
            // check() runs when a run is created (runs.js); AI's own calls that create no run never reach it or its count.
            if (targets.length) gaps.push({ kind: 'calls_outside_runs_not_held', task_kind: kind, routes: targets,
                text: `The ${kind} cap is checked, and counts spend, only for runs: AI's own model calls that create no run (a deep dive's, a search answer's, a video analysis's, memory's) may use ${list(targets)} too, and are neither stopped by it nor counted in it.` });
            // One count for the whole kind (setup/caps check()), compared unrounded with the cap.
            return { task_kind: kind, monthly_usd: amount, calls_outside_runs_held: false, routes: targets, held, counted: countedRows,
                spent_usd: spentUsd, reached: spentUsd == null ? null : spentUsd >= amount,
                not_held: notHeld.sort((a, b) => byText(a.route, b.route)), recorded_not_counted: uncounted, calls_not_counted: outside, same_work_not_counted: sameWork };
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

module.exports = { capCoverage, countKinds, vendorOf, classify, COMPANY_DOMAINS };
