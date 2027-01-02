'use strict';
const { approxTokens } = require('../providers/common');
/**
 * Community AI offers (the design's "Offer to the network"; plan E4): a person's Node runs a local model server and
 * advertises models, hours, concurrency, a price in credits per million tokens and who may use it. OpenVibe.Network's
 * resource registry holds the offer (a user-owned provider offer whose detail.kind is `ai`); this module reads that
 * internal list, checks trust before traffic, places only requests that opt in to community capacity, and records what
 * the machine served.
 *
 * Trust before traffic (plan §3):
 *   - canaries: known-answer prompts; any wrong answer marks the offer failed and stops traffic;
 *   - a model fingerprint: the model id the machine's own server reports must be the one the owner declared;
 *   - spot re-runs: about 1% of answers are re-run on a trusted machine serving the same model and compared;
 *   - reputation: canaries, spot runs and observed uptime, 0-100.
 * A new machine serves only the free tier (a run with no Balance payer, ctx.creditsRequired) until verified. The answer
 * always carries `openvibe.community`, so a caller can see it came from a person's machine (its `label` is "Community", or
 * "Community pool (N machines)" for a pool). The prompt is visible to that machine, which is why only opted-in requests
 * ever go there.
 *
 * Pools (ai.offer-pool@1, server/community/pools.js): several of one owner's machines on one local network serving one
 * model through llama.cpp RPC. Network names the pool on the head's offer; requests go to the head (which sees the
 * prompt; the others see tensors), and the same checks as one machine run on the pool's answers, keyed on its exact
 * membership. A new pool, and one that failed verification, serves the free tier only and earns nothing there.
 *
 * Money: a self-served run (the requester is the owner, or merged into it) earns 0. Verified credits are `pending`
 * until the requester's own Balance charge exists in the same request (`spendable`), so none are spendable yet. A
 * seller is capped daily until 7 days of verified service, and a canary/spot failure rate over 10% resets reputation.
 * A volunteer (price 0) earns kudos in an append-only ledger; they never expire, buy queue priority and a bigger free
 * output allowance, and are never cash.
 *
 *   createCommunity({ db, config, env, machines, endpoints, clock, fetchImpl, log, tokens, random })
 *     .enabled
 *     .offers()                         the live offers (refreshed from Network at most refreshMs)
 *     .choose({ ctx, operation })       one eligible {offer, model, key}, or null
 *     .execute({ route, operation, req, ctx })  one answer from a community machine, or null when none is eligible
 *     .sell(owner)                      the /sell dashboard: tokens served, credits, verification and reputation
 *     .publicOffers()                   what Exchange may show (never the owner subject)
 *     .verify(offer, model)             run a canary round now (execute does it when the last one is stale)
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { AiError, sha256 } = require('../util');
const pools = require('./pools');
const { createSlowOffers, firstAnswerCut } = require('../providers/slow-offers');

const TEXT_OPS = new Set(['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'complete', 'messages']);
const USR = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const CANARY_PROMPTS = [
    { messages: [{ role: 'user', content: 'Reply with exactly this and nothing else: OPENVIBE-CANARY-7F3A' }], expect: 'OPENVIBE-CANARY-7F3A' },
    { messages: [{ role: 'user', content: 'What is 17 + 25? Reply with just the number.' }], expect: '42' },
    { messages: [{ role: 'user', content: 'Repeat this exact word: canary-ok' }], expect: 'canary-ok' },
];
const MAX_MESSAGES = 200;
const MAX_CONTENT = 65536;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/\s+/g, ' ').trim();
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => String(p.text || '')).join('\n') : '').slice(0, MAX_CONTENT);
const nowIso = (clock) => new Date(clock.now()).toISOString();

/** A conversation as the machine's ai command takes it; text only, first two and newest kept when long. */
function messagesOf(req, operation) {
    let list;
    if (operation === 'complete' && req.openai && Array.isArray(req.openai.messages)) list = req.openai.messages;
    else {
        const system = typeof req.system === 'string' ? [{ role: 'system', content: req.system }]
            : Array.isArray(req.system) ? req.system.map((x) => ({ role: 'system', content: typeof x === 'string' ? x : textOf(x && (x.text != null ? x.text : x.content)) })) : [];
        list = [...system, ...(req.messages || [])];
    }
    const out = list.filter((m) => m && typeof m === 'object').map((m) => {
        const role = ['system', 'user', 'assistant', 'tool'].includes(m.role) ? m.role : m.role === 'developer' ? 'system' : 'user';
        const one = { role, content: textOf(m.content) };
        if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
            one.tool_calls = m.tool_calls.slice(0, 32).map((c, i) => ({ id: String((c && c.id) || `call_${i + 1}`).slice(0, 200), type: 'function',
                function: { name: String((c && c.function && c.function.name) || ''), arguments: typeof (c && c.function && c.function.arguments) === 'string' ? c.function.arguments.slice(0, MAX_CONTENT) : JSON.stringify((c && c.function && c.function.arguments) || {}) } }));
        }
        if (role === 'tool') one.tool_call_id = String(m.tool_call_id || 'call_1').slice(0, 200);
        return one;
    });
    if (out.length <= MAX_MESSAGES) return out;
    let tail = out.slice(-(MAX_MESSAGES - 2));
    while (tail.length && tail[0].role === 'tool') tail = tail.slice(1);
    return [...out.slice(0, 2), ...tail];
}

/** The functions a completion may ask for, in the machine's shape (the plugin passes them through, runs none). */
function toolsOf(req) {
    const tools = req.openai && Array.isArray(req.openai.tools) ? req.openai.tools : null;
    if (!tools) return null;
    const out = tools.filter((t) => t && t.type === 'function' && t.function && /^[A-Za-z0-9_.-]{1,64}$/.test(String(t.function.name || '')))
        .slice(0, 64).map((t) => ({ type: 'function', function: { name: t.function.name,
            ...(typeof t.function.description === 'string' ? { description: t.function.description.slice(0, 4096) } : {}),
            ...(t.function.parameters && typeof t.function.parameters === 'object' ? { parameters: t.function.parameters } : {}) } }));
    return out.length ? out : null;
}

/** Is an offer open now, in its own time zone? start == end is all day; an overnight window wraps. */
function withinHours(offer, now = Date.now()) {
    const h = offer && offer.hours;
    if (!h || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(String(h.start)) || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(String(h.end))) return false;
    let clock;
    try {
        clock = new Intl.DateTimeFormat('en-GB', { timeZone: h.tz || 'UTC', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(now));
    } catch { return false; }
    const minute = Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3, 5));
    const start = Number(h.start.slice(0, 2)) * 60 + Number(h.start.slice(3, 5));
    // 23:59 is the end of the day: "00:00 to 23:59" is open all day, its last minute included.
    const end = h.end === '23:59' ? 1440 : Number(h.end.slice(0, 2)) * 60 + Number(h.end.slice(3, 5));
    if (start === end || (start === 0 && end === 1440)) return true;
    return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** The model id a server reports matches the declared one, allowing a quantization suffix the server adds.
 *  When BOTH sides declare a quantization and they differ, that is a contradiction, not a match: an owner
 *  who declared q8_0 served by a q4 machine is not serving the declared model. A suffix on only one side
 *  stays allowed (the server adds one, or reports the bare id) — unverifiable, never silently equal. */
function fingerprintMatches(reported, declared) {
    const a = fingerprintOf(reported), b = fingerprintOf(declared);
    if (!a || !b) return false;
    if (a.base !== b.base) return false;
    if (a.format && b.format && a.format !== b.format) return false;
    return !(a.quant && b.quant && a.quant !== b.quant);
}

// A format claim (gguf vs awq is a contradiction), a mere variant suffix (stripped, never compared), and
// the pieces a GGUF quantization label is spelled with after its head (q4 _k _m, q8 _0, iq4 _xs).
const FORMAT_CLAIM = /^(gguf|awq|gptq)$/;
const VARIANT = /^(instruct|chat)$/;
const QUANT_PIECE = /^(0|1|k|s|m|l|xs|xxs|xl|nl)$/;
const QUANT_HEAD = /^i?q[1-8][a-z0-9]*$/;
const FLOAT_TYPE = /^(fp|f|bf)(8|16|32)$/;

/** One model id as a fingerprint: { base, quant, format }, or null for nothing. Every spelling a model
 *  server or a GGUF file name uses for the same claim parses the same: a path or publisher prefix is
 *  dropped (llama.cpp reports the file it loaded), a trailing .gguf is the format, any of ':' '.' '-' '_'
 *  separates tags, and the quantization is canonicalised without separators, so q4_k_m, Q4_K_M, q4-k-m and
 *  q4km are one claim, as are fp16 and f16. The base keeps only letters and digits: separators are
 *  spelling, not identity. */
function fingerprintOf(raw) {
    let s = norm(raw);
    if (!s) return null;
    s = s.split(/[\\/]/).filter(Boolean).pop() || '';
    const tokens = s.split(/[:._\-\s]+/).filter(Boolean);
    let quant = null, format = null;
    for (;;) {
        const last = tokens[tokens.length - 1];
        if (!last || tokens.length < 2) break;
        if (VARIANT.test(last)) { tokens.pop(); continue; }
        if (FORMAT_CLAIM.test(last) && !format) { format = last; tokens.pop(); continue; }
        if (quant) break;
        const fl = last.match(FLOAT_TYPE);
        if (fl) { quant = `${fl[1] === 'bf' ? 'bf' : 'f'}${fl[2]}`; tokens.pop(); continue; }
        // A quantization ends the id: its head (q4, iq4, q4km) then up to three pieces (_k _m, _0, _xs).
        let head = tokens.length - 1;
        while (head > 0 && tokens.length - 1 - head < 3 && QUANT_PIECE.test(tokens[head])) head--;
        if (head > 0 && QUANT_HEAD.test(tokens[head])) { quant = tokens.splice(head).join(''); continue; }
        break;
    }
    const base = tokens.join('').replace(/[^a-z0-9]/g, '');
    return base ? { base, quant, format } : null;
}

/** The reputation latency penalty (0-10): how far an offer's measured average latency sits above the cohort
 *  median, on a curve that asymptotes at 10 (2x the median costs 5, 3x costs 7). No samples, no penalty. */
function latencyPenalty(avgMs, cohortMedianMs) {
    if (!(avgMs > 0) || !(cohortMedianMs > 0)) return 0;
    const ratio = avgMs / cohortMedianMs;
    if (ratio <= 1) return 0;
    return Math.min(10, Math.round(10 * (1 - 1 / ratio)));
}

/** Token-overlap similarity for a spot re-run: a different sampling of the same model still shares most words. */
function similar(a, b) {
    const words = (s) => new Set(norm(s).split(/[^a-z0-9]+/).filter(Boolean));
    const x = words(a), y = words(b);
    if (!x.size || !y.size) return false;
    let same = 0;
    for (const w of x) if (y.has(w)) same++;
    return same / Math.max(x.size, y.size) >= 0.5;
}

function createCommunity({ db, config, env = process.env, machines = null, endpoints = null, clock = { now: () => Date.now() }, fetchImpl = globalThis.fetch, log = console, tokens = null, random = Math.random, defer = (fn) => setImmediate(fn) }) {
    const cfg = (config && config.community) || {};
    const network = String((config && config.networkInternalUrl) || '').replace(/\/+$/, '');
    const secret = env.OV_OAUTH_CLIENT_SECRET || '';
    const clientId = (config && config.console && config.console.clientId) || env.OV_OAUTH_CLIENT_ID || 'ai';
    let registryTokens = tokens;
    if (!registryTokens && secret && network) {
        registryTokens = createServiceTokenClient({ tokenUrl: `${network}/oauth/token`, clientId, clientSecret: secret, scope: { 'openvibe.network': 'network.registry.read' }, fetch: fetchImpl });
    }
    let followTokens = tokens;
    if (!followTokens && secret && network) {
        followTokens = createServiceTokenClient({ tokenUrl: `${network}/oauth/token`, clientId, clientSecret: secret, scope: { 'openvibe.network': 'network.follows.read' }, fetch: fetchImpl });
    }
    let identityTokens = tokens;
    if (!identityTokens && secret && network) {
        identityTokens = createServiceTokenClient({ tokenUrl: `${network}/oauth/token`, clientId, clientSecret: secret, scope: { 'openvibe.network': 'identity.subject.resolve' }, fetch: fetchImpl });
    }
    // A Link offer comes from Network and is reached through Bot; a community endpoint is registered here and reached
    // through its own https address. Each works without the other.
    const registryEnabled = Boolean(cfg.enabled && db && machines && network && registryTokens);
    const endpointsEnabled = Boolean(cfg.enabled && db && endpoints && endpoints.enabled);
    const enabled = registryEnabled || endpointsEnabled;
    let cache = { at: 0, offers: [] };
    let refreshing = null;
    const followersCache = new Map();
    const aliasCache = new Map();       // subject -> survivor subject (account merges, 5 minutes)
    // How long each offer took to answer, in memory per process as the router keeps it for network offers
    // (server/providers/slow-offers.js): one measured slow gets only AI_FIRST_ANSWER_MS while a person waits.
    const slowOffers = createSlowOffers({ clock, limitMs: () => config && config.routing && config.routing.firstAnswerMs });

    const keyOf = (offer, model) => `${offer.offer_id}|${model}${pools.identity(offer.pool)}`;

    /** One Network offer doc as this module uses it. Null for anything that is not a complete AI offer. */
    function normalize(doc) {
        if (!doc || typeof doc !== 'object') return null;
        // Network's /internal/ai/offers returns the offer whole; accept a platform.resource-offer@1 wrapper too, for a
        // reader of the older shape (the doc's detail.kind identifies it).
        const d = doc.detail && doc.detail.kind === 'ai' ? doc.detail : doc;
        if (d.kind && d.kind !== 'ai') return null;
        const owner = doc.owner || d.owner;
        if (typeof d.machine_id !== 'string' || typeof owner !== 'string' || !USR.test(owner)) return null;
        if (!Array.isArray(d.models) || !d.models.length || !d.hours || !d.price) return null;
        const pool = d.pool === undefined ? null : pools.poolOf(d.pool, d.machine_id);
        if (d.pool !== undefined && !pool) return null;
        const price = d.price;
        return {
            offer_id: String(doc.offer_id || d.offer_id), machine_id: d.machine_id, owner,
            ...(pool ? { pool } : {}),
            models: d.models.filter((m) => typeof m === 'string' && m).slice(0, 40),
            hours: { start: String(d.hours.start || ''), end: String(d.hours.end || ''), tz: String(d.hours.tz || 'UTC') },
            concurrency: Number(d.concurrency) || 1,
            price: { in_per_million: Number(price.in_per_million) || 0, out_per_million: Number(price.out_per_million) || 0 },
            audience: d.audience, group: d.group || null, ready: d.ready === true,
            health: (doc.health && doc.health.status) || 'down',
        };
    }

    async function fetchOffers() {
        if (!enabled) return [];
        let offers = [];
        if (registryEnabled) {
            try {
                const token = await registryTokens.getToken({ audience: 'openvibe.network' });
                let res;
                try {
                    res = await fetchImpl(`${network}/internal/ai/offers`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
                } catch (err) {
                    throw new AiError(503, 'community.unavailable', `Network did not answer for community offers: ${String(err && err.message || err).slice(0, 200)}`);
                }
                const body = await res.json().catch(() => null);
                if (!res.ok) throw new AiError(503, 'community.unavailable', `Network answered ${res.status} for community offers`);
                offers = ((body && body.offers) || []).map(normalize).filter(Boolean);
            } catch (err) {
                // With endpoints registered here, Network being away must not take them down.
                if (!endpointsEnabled) throw err;
                log.warn(`[community] ${err.message}`);
            }
        }
        if (endpointsEnabled) {
            try { offers = offers.concat(await endpoints.liveOffers()); } catch (err) { log.warn(`[community] endpoints: ${err.message}`); }
        }
        await noteHealth(offers);
        return offers;
    }

    /** Keep a simple uptime denominator: each refresh is one observation of each Node offer and model. A community
     *  endpoint has no reporter, so its observations are its own calls (noteDispatch). */
    async function noteHealth(offers) {
        for (const offer of offers) {
            if (offer.kind === 'endpoint') continue;
            for (const model of offer.models) {
                try {
                    const key = keyOf(offer, model);
                    await db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, checks, up_checks, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', 1, ?, ?, ?)
                        ON CONFLICT (offer_key) DO UPDATE SET models = excluded.models, price_in = excluded.price_in, price_out = excluded.price_out,
                            checks = community_offers.checks + 1, up_checks = community_offers.up_checks + excluded.up_checks, updated_at = excluded.updated_at`)
                        .run(key, offer.offer_id, offer.machine_id, offer.owner, model, JSON.stringify(offer.models), offer.price.in_per_million, offer.price.out_per_million,
                            offer.health === 'up' ? 1 : 0, nowIso(clock), nowIso(clock));
                    scheduleReputation(key);   // the offers refresh is on the answer path: never wait on reputation here
                } catch (err) { log.warn(`[community] health ${keyOf(offer, model)}: ${err.message}`); }
            }
        }
    }

    /** The live community offers, from the last Network read (no more than refreshMs old). */
    async function offers({ force = false } = {}) {
        if (!enabled) return [];
        if (!force && cache.offers.length && clock.now() - cache.at < (cfg.refreshMs || 30000)) return cache.offers;
        if (!refreshing) {
            refreshing = fetchOffers().then((list) => { cache = { at: clock.now(), offers: list }; return list; })
                .catch((err) => { log.warn(`[community] ${err.message}`); return cache.offers; })
                .finally(() => { refreshing = null; });
        }
        return await refreshing;
    }

    /** One observation of a community endpoint: its answer arrived or it did not. Machines report their own health. */
    async function noteDispatch(offer, model, ok) {
        if (!offer || offer.kind !== 'endpoint') return;
        const key = keyOf(offer, model);
        const at = nowIso(clock);
        try {
            await db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, checks, up_checks, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', 1, ?, ?, ?)
                ON CONFLICT (offer_key) DO UPDATE SET models = excluded.models, price_in = excluded.price_in, price_out = excluded.price_out,
                    checks = community_offers.checks + 1, up_checks = community_offers.up_checks + excluded.up_checks, updated_at = excluded.updated_at`)
                .run(key, offer.offer_id, offer.machine_id, offer.owner, model, JSON.stringify(offer.models), offer.price.in_per_million, offer.price.out_per_million,
                    ok ? 1 : 0, at, at);
            scheduleReputation(key);   // bookkeeping after the health write: never delays the answer
        } catch (err) { log.warn(`[community] endpoint health ${key}: ${err.message}`); }
    }

    async function stateOf(key) {
        return await db.prepare('SELECT * FROM community_offers WHERE offer_key = ?').get(key);
    }

    // The latency cohort is comparable dispatches only: the same model, recent (trailing window), verified,
    // paid and not self-served. Paid means the requester's own Balance was charged in that request (a
    // charge id, spendable or capped credits above zero): a pending row nobody was charged for, a zero-credit
    // volunteer row, and stale, free, self-served and other-model rows never enter it.
    const LATENCY_WINDOW_MS = 7 * 86400000;
    const LATENCY_MIN_SAMPLES = 3;
    async function latencyStats(model) {
        const since = new Date(clock.now() - LATENCY_WINDOW_MS).toISOString();
        const rows = await db.prepare(`SELECT offer_key, AVG(latency_ms) AS avg_ms, COUNT(*)::int AS samples FROM (
            SELECT offer_key, latency_ms FROM community_usage
            WHERE latency_ms IS NOT NULL AND model = ? AND verified = true AND self_served = false
              AND earning_status IN ('spendable', 'capped') AND charge_id IS NOT NULL AND credits_micro > 0 AND created_at >= ?
            ORDER BY created_at DESC LIMIT 500
        ) grouped GROUP BY offer_key`).all(model, since);
        const byKey = new Map();
        const avgs = [];
        for (const r of rows || []) {
            const avg = Number(r.avg_ms) || 0, samples = Number(r.samples) || 0;
            byKey.set(r.offer_key, { avg_ms: avg, samples });
            if (samples >= LATENCY_MIN_SAMPLES && avg > 0) avgs.push(avg);
        }
        avgs.sort((x, y) => x - y);
        // The median: the middle average, averaging the two middle values on an even count (never the upper one).
        const median = !avgs.length ? null
            : avgs.length % 2 ? avgs[(avgs.length - 1) / 2]
            : (avgs[avgs.length / 2 - 1] + avgs[avgs.length / 2]) / 2;
        return { byKey, median };
    }

    // Reputation is bookkeeping, never part of an answer's or a canary round's wait: a change only queues its
    // key, and one background drain per process (after the current work, through `defer`) recomputes each
    // queued key once, so the latency cohort query never sits between a machine's answer and the caller.
    const reputationQueue = new Set();
    let reputationRun = null;
    function scheduleReputation(key) {
        if (key) reputationQueue.add(key);
        if (reputationRun || !reputationQueue.size) return;
        reputationRun = new Promise((resolve) => defer(resolve))
            .then(async () => {
                while (reputationQueue.size) {
                    const [next] = reputationQueue;
                    reputationQueue.delete(next);
                    await refreshReputation(next);
                }
            })
            .catch((err) => log.warn(`[community] reputation: ${err.message}`))
            .finally(() => { reputationRun = null; scheduleReputation(null); });
    }
    /** Resolves when no reputation work is queued or running (tests; a clean shutdown). */
    async function reputationIdle() {
        while (reputationRun) await reputationRun;
    }

    /**
     * The reputation: canaries 40, spot re-runs 40, observed uptime 20. A failed offer is 0, and a canary/spot failure
     * rate over 10% resets it to 0 even if the offer is still up: a machine that fails often is not trusted.
     */
    async function refreshReputation(key) {
        // Reputation is bookkeeping, never part of a serving path: a failure here (a latency read gone wrong,
        // a write race) is logged and swallowed, so a valid answer already dispatched and ledgered can never
        // be aborted — and a failed latency read keeps the stored reputation instead of erasing the factor.
        try {
            const s = await stateOf(key);
            if (!s) return;
            const failures = (Number(s.canary_failures) || 0) + (Number(s.spot_failures) || 0);
            const attempts = (Number(s.canary_passes) || 0) + failures + (Number(s.spot_runs) || 0);
            const failureRate = attempts ? failures / attempts : 0;
            let score = 0;
            if (s.status !== 'failed' && failureRate <= 0.10) {
                score += s.status === 'verified' ? 40 : 10;
                const spots = Number(s.spot_runs) || 0;
                score += spots ? Math.round(40 * (1 - (Number(s.spot_failures) || 0) / spots)) : 20;
                const checks = Number(s.checks) || 0;
                score += checks ? Math.round(20 * (Number(s.up_checks) || 0) / checks) : 0;
            }
            // The latency factor this score carries, stored in the same write so the dashboard shows the
            // penalty that is actually in the number (never a fresh recompute beside a stored score).
            let latUsed = null;
            if (score > 0) {
                let lat;
                try { lat = await latencyStats(s.model); }
                catch (err) { log.warn(`[community] reputation ${key}: latency cohort unreadable, keeping stored score: ${err.message}`); return; }
                const mine = lat.byKey.get(key);
                // Both sides need sufficient samples: this offer's own average and the cohort each need
                // LATENCY_MIN_SAMPLES comparable dispatches before any penalty is taken.
                if (mine && mine.samples >= LATENCY_MIN_SAMPLES && lat.median) {
                    const penalty = latencyPenalty(mine.avg_ms, lat.median);
                    score -= penalty;
                    latUsed = { penalty, avg_ms: Math.round(mine.avg_ms), median_ms: Math.round(lat.median), samples: mine.samples };
                }
            }
            score = clamp(score, 0, 100);
            // Optimistic guard on every input of the score: write only if the status and each counter are still
            // the ones read. A canary, spot or health write that landed meanwhile (even within the same
            // millisecond, where updated_at cannot tell) makes this refresh stale, so it writes nothing; that
            // write queued its own refresh, which reads the new counters.
            await db.prepare(`UPDATE community_offers SET reputation = ?, latency_penalty = ?, latency_avg_ms = ?, latency_median_ms = ?, latency_samples = ?, updated_at = ?
                WHERE offer_key = ? AND status = ? AND canary_passes = ? AND canary_failures = ? AND spot_runs = ? AND spot_failures = ? AND checks = ? AND up_checks = ?`)
                .run(score, latUsed ? latUsed.penalty : null, latUsed ? latUsed.avg_ms : null, latUsed ? latUsed.median_ms : null, latUsed ? latUsed.samples : null,
                    nowIso(clock), key, s.status, Number(s.canary_passes) || 0, Number(s.canary_failures) || 0, Number(s.spot_runs) || 0, Number(s.spot_failures) || 0,
                    Number(s.checks) || 0, Number(s.up_checks) || 0);
        } catch (err) { log.warn(`[community] reputation ${key}: ${err.message}`); }
    }

    /** Record one canary round. Successful: verified; a wrong answer: failed, traffic stops. */
    async function markCanary(key, { ok, reason = null }) {
        const at = nowIso(clock);
        if (ok) {
            await db.prepare(`UPDATE community_offers SET canary_passes = canary_passes + 1, last_canary_at = ?, first_verified_at = COALESCE(first_verified_at, ?),
                status = CASE WHEN status = 'failed' THEN status ELSE 'verified' END, failure_reason = NULL, updated_at = ? WHERE offer_key = ?`).run(at, at, at, key);
        } else {
            // The score is reset here, so the latency factor it carried goes with it: a 0 never stands beside an
            // old penalty on the dashboard.
            await db.prepare(`UPDATE community_offers SET canary_failures = canary_failures + 1, last_canary_at = ?, status = 'failed', reputation = 0,
                latency_penalty = NULL, latency_avg_ms = NULL, latency_median_ms = NULL, latency_samples = NULL, failure_reason = ?, updated_at = ?
                WHERE offer_key = ?`).run(at, String(reason || 'canary_failed').slice(0, 300), at, key);
        }
        scheduleReputation(key);   // the canary round never waits on reputation
    }

    /** A canary round whose answers were right but carried no model the machine reported itself: nothing is proven
     *  wrong, so the offer is not failed (it is tried again after canaryMaxAgeMs), but it is not verified either: it
     *  is (back to) new, free tier only, and earns nothing until a round brings its own model evidence. */
    const UNVERIFIED = 'unverified:';
    async function markUnverified(key, reason) {
        const at = nowIso(clock);
        await db.prepare(`UPDATE community_offers SET last_canary_at = ?, status = CASE WHEN status = 'failed' THEN status ELSE 'new' END, failure_reason = ?, updated_at = ?
            WHERE offer_key = ?`).run(at, `${UNVERIFIED} ${String(reason).slice(0, 280)}`, at, key);
        scheduleReputation(key);
    }

    /** Low-level: one chat completion on the person's machine (through Bot), or on a registered endpoint (through the
     *  egress guard), as its owner. */
    async function dispatch(offer, model, messages, { maxTokens = 512, temperature = null, tools = null, timeoutMs = 60000, requestId = null, signal = null } = {}) {
        // The caller's own signal (the run's Stop, and the first-answer cut) ends the call too, beside its timeout.
        const ends = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(5000, timeoutMs) + 10000)]) : AbortSignal.timeout(Math.max(5000, timeoutMs) + 10000));
        if (offer.kind === 'endpoint') {
            try {
                return await endpoints.chat(offer, {
                    model, messages, maxTokens, temperature, tools,
                    timeoutMs: Math.max(5000, Math.min(300000, timeoutMs)), signal: ends(),
                });
            } catch (err) {
                if (err && err.code === 'community.busy') throw new AiError(503, 'community.busy', String(err.message || 'the endpoint is busy'));
                throw err;
            }
        }
        if (!machines || !machines.enabled) throw new AiError(503, 'community.unavailable', 'OpenVibe.Bot is not configured, so a community machine cannot be reached');
        try {
            return await machines.chat({
                machine: offer.machine_id, subject: offer.owner, model, messages, maxTokens, temperature, tools,
                toolChoice: tools ? 'auto' : null, community: true,
                timeoutMs: Math.max(5000, Math.min(300000, timeoutMs)), signal: ends(),
            });
        } catch (err) {
            const code = err && err.code;
            if (code === 'not_ready' || code === 'machine.busy') throw new AiError(503, 'community.busy', String(err.message || 'the machine is busy'));
            if (code === 'not_allowed') throw new AiError(409, 'community.not_open', String(err.message || 'the machine is not offering its models now'));
            throw err;
        }
    }

    /** A canary round and the model fingerprint: the model the machine's server reports must be the one declared. */
    async function verify(offer, model, signal = null) {
        signal?.throwIfAborted();
        const key = keyOf(offer, model);
        await db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?) ON CONFLICT (offer_key) DO NOTHING`)
            .run(key, offer.offer_id, offer.machine_id, offer.owner, model, JSON.stringify(offer.models), offer.price.in_per_million, offer.price.out_per_million, nowIso(clock), nowIso(clock));
        let missing = 0;
        for (const canary of CANARY_PROMPTS) {
            signal?.throwIfAborted();
            let answer;
            try {
                answer = await dispatch(offer, model, canary.messages, { maxTokens: 64, temperature: 0, timeoutMs: cfg.canaryTimeoutMs || 30000, requestId: `canary-${key}`, signal });
                signal?.throwIfAborted();
                await noteDispatch(offer, model, true);
            } catch (err) {
                // An intentional cancellation is not evidence that verification failed.
                signal?.throwIfAborted();
                if (err && (err.code === 'community.busy' || err.code === 'community.not_open')) throw err;
                await noteDispatch(offer, model, false);
                await markCanary(key, { ok: false, reason: `canary_call: ${String(err && err.message || err).slice(0, 200)}` });
                throw new AiError(502, 'community.verification_failed', `community machine ${offer.machine_id} failed its canary: ${String(err && err.message || err).slice(0, 200)}`);
            }
            signal?.throwIfAborted();
            // Every canary answer must carry the model its server reported itself (machines.js and endpoints.js never
            // fill it from the request), and each must fingerprint-match — not only the last one's.
            if (!answer.model) missing++;
            else if (!fingerprintMatches(answer.model, model)) {
                await markCanary(key, { ok: false, reason: `fingerprint: ${String(answer.model).slice(0, 100)} is not ${model}` });
                throw new AiError(502, 'community.verification_failed', `community machine ${offer.machine_id} answers as ${String(answer.model).slice(0, 100)}, not ${model}`);
            }
            if (!norm(answer.text).includes(norm(canary.expect))) {
                await markCanary(key, { ok: false, reason: `canary_answer: expected ${canary.expect}` });
                throw new AiError(502, 'community.verification_failed', `community machine ${offer.machine_id} failed its canary prompt`);
            }
        }
        signal?.throwIfAborted();
        if (missing) {
            await markUnverified(key, `fingerprint: ${missing} of ${CANARY_PROMPTS.length} canary answers carried no model reported by the machine's own server`);
            throw new AiError(502, 'community.verification_failed', `community machine ${offer.machine_id} reported no model of its own to verify (an echo of the request is not evidence)`);
        }
        await markCanary(key, { ok: true });
        return true;
    }

    /** Verify when there is no recent successful canary; a failed offer is never retried by traffic. */
    async function ensure(offer, model, signal = null) {
        signal?.throwIfAborted();
        const key = keyOf(offer, model);
        const s = await stateOf(key);
        signal?.throwIfAborted();
        if (s && s.status === 'failed') throw new AiError(503, 'community.verification_failed', `community machine ${offer.machine_id} failed verification: ${s.failure_reason || 'no reason recorded'}`);
        const recent = s && s.last_canary_at && clock.now() - Date.parse(s.last_canary_at) < (cfg.canaryMaxAgeMs || 6 * 60 * 60 * 1000);
        if (s && s.status === 'verified' && recent) return;
        // A recent round without model evidence is not repeated by every request: the machine is asked again
        // after canaryMaxAgeMs, as a verified one is.
        if (recent && s.status === 'new' && String(s.failure_reason || '').startsWith(UNVERIFIED)) {
            throw new AiError(502, 'community.verification_failed', `community machine ${offer.machine_id} is not verified: ${s.failure_reason}`);
        }
        await verify(offer, model, signal);
    }

    async function followers(owner) {
        const hit = followersCache.get(owner);
        if (hit && clock.now() - hit.at < 60000) return hit.subjects;
        if (!followTokens) return new Set();
        const token = await followTokens.getToken({ audience: 'openvibe.network' });
        const subjects = new Set();
        let cursor = null;
        for (let page = 0; page < 20; page++) {
            const url = `${network}/api/v1/follows/channel/${encodeURIComponent(owner)}/followers?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
            let res;
            try { res = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(5000) }); } catch { break; }
            if (!res.ok) break;
            const body = await res.json().catch(() => null);
            for (const f of (body && body.follows) || []) if (f && f.follower) subjects.add(String(f.follower));
            cursor = (body && body.next_cursor) || null;
            if (!cursor) break;
        }
        followersCache.set(owner, { at: clock.now(), subjects });
        return subjects;
    }

    /** The survivor a subject was merged into (ADR-029), or the subject itself; Network is the authority. */
    async function survivor(subject) {
        if (!subject || !USR.test(String(subject))) return subject || null;
        const hit = aliasCache.get(subject);
        if (hit && clock.now() - hit.at < 300000) return hit.subject;
        let resolved = null;
        if (identityTokens) {
            try {
                const token = await identityTokens.getToken({ audience: 'openvibe.network' });
                const res = await fetchImpl(`${network}/internal/identity/resolve?subject_id=${encodeURIComponent(subject)}`, {
                    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(5000),
                });
                if (res.ok) {
                    const body = await res.json().catch(() => null);
                    const id = body && body.subject && body.subject.id;
                    if (id && USR.test(String(id))) resolved = String(id);
                }
            } catch { /* unresolved: a raw comparison could mistake a folded account for a different person */ }
        }
        if (resolved) aliasCache.set(subject, { at: clock.now(), subject: resolved });
        return resolved;
    }

    /** The person a run is for: the on-behalf-of subject, else a user requester. A service/app has none. */
    function requesterOf(ctx = {}) {
        if (ctx.onBehalfOf && USR.test(String(ctx.onBehalfOf))) return String(ctx.onBehalfOf);
        if (ctx.requesterType === 'user' && ctx.requesterId && USR.test(String(ctx.requesterId))) return String(ctx.requesterId);
        return null;
    }

    /** Who may use this offer: everyone, the owner's followers, or the caller's group. */
    async function audienceAllows(offer, ctx = {}) {
        if (offer.audience === 'everyone') return true;
        if (offer.audience === 'group') return Boolean(ctx.communityGroup && String(ctx.communityGroup) === String(offer.group));
        const person = ctx.onBehalfOf || null;
        if (!person || !USR.test(String(person))) return false;
        return (await followers(offer.owner)).has(String(person));
    }

    /** The free tier: a run no Balance payer holds (a first-party service, a guest-free run). New machines serve only it. */
    const freeTier = (ctx = {}) => Boolean(ctx.creditsRequired || ctx.communityFree === true);

    /** The eligible offers for one request, cheapest first within the objective, new machines only for the free tier. */
    async function eligible({ ctx = {}, operation = 'chat', route = null } = {}) {
        if (!enabled || !ctx.communityOptIn) return [];
        if (!TEXT_OPS.has(operation)) return [];
        if (ctx.exact) return [];
        const list = await offers();
        // A batch's item runs on one chosen community offer (server/batch/capacity.js): the offer the
        // capacity rules named, not whichever one happens to be cheapest today.
        const wanted = ctx.communityOfferId ? String(ctx.communityOfferId) : null;
        const out = [];
        for (const offer of list) {
            // The Link's own ready flag may be a few minutes stale (status is sent on changes); the hours are read here
            // too, so a request outside the owner's window never reaches the machine.
            if (offer.health === 'down' || offer.ready !== true || !withinHours(offer, clock.now())) continue;
            if (wanted && String(offer.offer_id) !== wanted) continue;
            for (const model of offer.models) {
                const key = keyOf(offer, model);
                const s = await stateOf(key);
                if (s && s.status === 'failed' && !(offer.pool && freeTier(ctx))) continue;
                if ((!s || s.status === 'new') && !freeTier(ctx)) continue;
                if (ctx.communityModel && String(ctx.communityModel) !== model) continue;
                if (!(await audienceAllows(offer, ctx))) continue;
                if (ctx.communityMaxPriceIn != null && offer.price.in_per_million > Number(ctx.communityMaxPriceIn)) continue;
                if (ctx.communityMaxPriceOut != null && offer.price.out_per_million > Number(ctx.communityMaxPriceOut)) continue;
                out.push({ offer, model, key, status: (s && s.status) || 'new', reputation: s ? Number(s.reputation) || 0 : 0 });
            }
        }
        const objective = ((route || ctx.route) && (route || ctx.route).constraints && (route || ctx.route).constraints.objective) || 'balanced';
        out.sort((a, b) => {
            if (objective === 'lowest-latency') return b.reputation - a.reputation;
            const pa = a.offer.price.in_per_million + a.offer.price.out_per_million;
            const pb = b.offer.price.in_per_million + b.offer.price.out_per_million;
            return pa - pb || b.reputation - a.reputation;
        });
        return out;
    }

    async function choose(args) {
        const list = await eligible(args);
        return list.length ? list[0] : null;
    }

    /** About 1%: the same prompt on a trusted machine with the same model, compared. No trusted peer, no spot.
     *  The chosen offer's OWN reported model is required and checked on every answer (cheap, local, its own fault
     *  when missing or wrong). A peer is evidence only when it answers with its own reported model matching the
     *  chosen one: a peer that does not (no model, a wrong one) proves nothing about this answer, so it is never
     *  held against the primary — the next eligible peer is asked instead (at most MAX_SPOT_PEERS). Only a peer
     *  that passed its own check is compared, and its disagreement drops this answer and fails the offer, as a
     *  wrong canary does (for a pool as for one machine; a failed pool then serves the free tier only): a
     *  reputation of 0 alone would still leave it serving and earning on the 99% of answers never re-run. */
    const MAX_SPOT_PEERS = 3;
    async function spotCheck(chosen, messages, answer) {
        const recordSpot = async (failed, reason) => {
            const at = nowIso(clock);
            if (failed) await db.prepare('UPDATE community_offers SET spot_runs = spot_runs + 1, spot_failures = spot_failures + 1, last_spot_at = ?, failure_reason = ?, updated_at = ? WHERE offer_key = ?')
                .run(at, reason, at, chosen.key);
            else await db.prepare('UPDATE community_offers SET spot_runs = spot_runs + 1, last_spot_at = ?, updated_at = ? WHERE offer_key = ?').run(at, at, chosen.key);
            scheduleReputation(chosen.key);
        };
        if (!answer.model || !fingerprintMatches(answer.model, chosen.model)) {
            const said = answer.model ? String(answer.model).slice(0, 100) : null;
            await recordSpot(true, said ? `spot fingerprint: ${said} is not ${chosen.model}` : 'spot fingerprint: the answer carried no model reported by the machine');
            throw new AiError(502, 'community.verification_failed', said ? `community machine ${chosen.offer.machine_id} answers as ${said}, not ${chosen.model}`
                : `community machine ${chosen.offer.machine_id} answered without a model of its own to verify`);
        }
        if (!(cfg.spotRate > 0) || random() >= cfg.spotRate) return;
        const peers = (await offers()).filter((o) => o.offer_id !== chosen.offer.offer_id
            // A second registration of the same endpoint is not an independent machine.
            && !(o.endpoint && chosen.offer.endpoint && o.endpoint.base_url === chosen.offer.endpoint.base_url)
            && o.health === 'up' && o.ready && withinHours(o, clock.now()) && o.models.includes(chosen.model));
        let asked = 0;
        for (const peer of peers) {
            if (asked >= MAX_SPOT_PEERS) return;
            const s = await stateOf(keyOf(peer, chosen.model));
            if (!s || s.status !== 'verified') continue;
            asked++;
            let again;
            try { again = await dispatch(peer, chosen.model, messages, { maxTokens: 512, temperature: 0, timeoutMs: cfg.canaryTimeoutMs || 30000, requestId: `spot-${chosen.key}-${clock.now()}` }); }
            catch { return; }
            // The peer failed its own verification on this run: not evidence either way; try another peer.
            if (!again.model || !fingerprintMatches(again.model, chosen.model)) {
                log.warn(`[community] spot peer ${peer.machine_id} for ${chosen.key}: ${again.model ? `answers as ${String(again.model).slice(0, 100)}` : 'reported no model'}, not ${chosen.model}; asking another`);
                continue;
            }
            if (!similar(answer.text, again.text)) {
                const at = nowIso(clock);
                await db.prepare(`UPDATE community_offers SET spot_runs = spot_runs + 1, spot_failures = spot_failures + 1, last_spot_at = ?, status = 'failed', reputation = 0,
                    latency_penalty = NULL, latency_avg_ms = NULL, latency_median_ms = NULL, latency_samples = NULL, failure_reason = ?, updated_at = ? WHERE offer_key = ?`)
                    .run(at, `spot_mismatch against ${peer.machine_id}`, at, chosen.key);
                scheduleReputation(chosen.key);
                throw new AiError(502, 'community.verification_failed', `community machine ${chosen.offer.machine_id} disagreed with a trusted machine on the spot re-run`);
            }
            await recordSpot(false);
            return;
        }
    }

    /**
     * The seller ledger for one served request. Credits are recorded in integer micro-credits (1 credit = 1,000,000).
     *   - a run whose requester is the offer's owner, or an account merged into it, is self-served: 0 credits, labelled;
     *   - a new/free-tier machine's tokens are `free`;
     *   - verified tokens are `pending` until the requester's own Balance charge settles in the same request (then
     *     `spendable`, with the charge id — see markSpendable);
     *   - until the machine has `trustDays` of verified service a seller earns at most the daily cap;
     *   - a volunteer (price 0) earns kudos instead, never cash.
     */
    async function recordUsage(chosen, { requestId, usage, verified, owner, person = null, selfServed, freeUse = false, latencyMs = null, step = null }) {
        const tin = Math.max(0, Math.trunc(Number(usage && usage.input) || 0));
        const tout = Math.max(0, Math.trunc(Number(usage && usage.output) || 0));
        const priced = verified && !selfServed && !freeUse ? Math.round(tin * chosen.offer.price.in_per_million + tout * chosen.offer.price.out_per_million) : 0;
        const offered = selfServed ? 'self' : !verified || freeUse ? 'free' : 'pending';
        const state = await stateOf(chosen.key);
        const first = state && state.first_verified_at ? Date.parse(state.first_verified_at) : NaN;
        const trusting = priced > 0 && Number.isFinite(first) && clock.now() < first + (cfg.trustDays || 7) * 86400000;
        const capMicro = Number(cfg.dailyEarningCapMicro == null ? 100000000 : cfg.dailyEarningCapMicro);
        const dayStart = new Date(clock.now());
        dayStart.setUTCHours(0, 0, 0, 0);
        const request = String(requestId || `usage-${clock.now()}`);
        const stepKey = step ? step.step : '';
        const usageKey = step ? `settle-step:${step.step}` : request;
        const id = `cu_${sha256(JSON.stringify([chosen.key, usageKey])).slice(0, 26)}`;
        const createdAt = nowIso(clock);
        const latency = latencyMs == null ? null : Math.max(0, Math.round(latencyMs));
        // The daily-cap check and the accrual are one serialized operation per seller: the seller's earning lock is
        // held from reading today's subtotal until this transaction (or the run's terminal one) commits, so two paid
        // runs cannot both spend the same remaining allowance, and the settlement-staging retry recomputes the
        // remaining allowance instead of reusing an amount calculated before other rows landed (AI#960 review).
        const persist = () => db.tx(async () => {
            let credits = priced, earning = offered, capped = false, kudos = 0;
            if (priced > 0) await db.prepare("SELECT pg_advisory_xact_lock(hashtext('ai.community-earning'), hashtext(?))").get(String(owner));
            if (step) {
                // An immutable settled step is written once; its replay answers what was recorded.
                const had = await db.prepare('SELECT credits_micro, earning_status FROM community_usage WHERE offer_key = ? AND request_id = ?').get(chosen.key, usageKey);
                if (had) return { credits: Number(had.credits_micro), earning: had.earning_status, capped: had.earning_status === 'capped', kudos };
            }
            if (trusting) {
                const row = await db.prepare(`SELECT COALESCE(SUM(credits_micro), 0)::bigint AS earned FROM community_usage
                    WHERE owner_subject = ? AND created_at >= ? AND earning_status IN ('pending', 'spendable', 'capped')`)
                    .get(owner, dayStart.toISOString());
                const remaining = Math.max(0, capMicro - Number(row.earned));
                if (credits > remaining) { credits = remaining; capped = true; earning = 'capped'; }
            }
            await db.prepare(`INSERT INTO community_usage (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, requester_subject,
                tokens_in, tokens_out, latency_ms, credits_micro, verified, self_served, earning_status, charge_id, created_at, settle_run_id, settle_step, settle_payer)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (offer_key, request_id)
                DO UPDATE SET tokens_in = community_usage.tokens_in + EXCLUDED.tokens_in,
                    tokens_out = community_usage.tokens_out + EXCLUDED.tokens_out,
                    credits_micro = community_usage.credits_micro + EXCLUDED.credits_micro,
                    latency_ms = ? WHERE community_usage.earning_status = 'pending' AND EXCLUDED.earning_status = 'pending' AND EXCLUDED.settle_step = ''`)
                .run(id, chosen.key, chosen.offer.offer_id, chosen.offer.machine_id, owner, chosen.model, usageKey, person,
                    tin, tout, latency, credits, Boolean(verified), selfServed, earning, null, createdAt,
                    step ? request : null, stepKey, step?.payer || null, latency);
            if (verified && !selfServed && chosen.offer.price.in_per_million === 0 && chosen.offer.price.out_per_million === 0 && tin + tout > 0) {
                kudos = Math.max(1, Math.floor((tin + tout) / 1000)) * (cfg.kudosPerThousandTokens || 1);
                const balance = await db.prepare(`SELECT COALESCE(SUM(delta), 0) AS balance FROM community_kudos_ledger WHERE owner_subject = ?`).get(owner);
                const after = Number(balance.balance) + kudos;
                const kid = `ku_${sha256(`${chosen.key}|${request}|kudos`).slice(0, 26)}`;
                await db.prepare(`INSERT INTO community_kudos_ledger (id, owner_subject, delta, reason, offer_key, offer_id, request_id, balance_after, created_at)
                    VALUES (?, ?, ?, 'served', ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
                    .run(kid, owner, kudos, chosen.key, chosen.offer.offer_id, request, after, nowIso(clock));
            }
            return { credits, earning, capped, kudos };
        });
        let recorded = null;
        try { recorded = await persist(); } catch (err) { log.warn(`[community] usage ${chosen.key}: ${err.message}`); }
        // After the ledger commit, reputation is queued bookkeeping (scheduleReputation): never awaited here,
        // so a slow reputation read can never delay (or abort) an answer already dispatched and ledgered.
        if (latencyMs != null) scheduleReputation(chosen.key);
        // Not yet recorded: the offered amount is provisional. Billing cannot send until stageSettlement records this
        // exact row (re-checking the cap then); promotion reads the recorded row, never this provisional answer.
        const credits = recorded ? recorded.credits : priced;
        const earning = recorded ? recorded.earning : offered;
        return { tokens_in: tin, tokens_out: tout, credits_micro: credits, earning_status: earning, self_served: selfServed,
            capped: Boolean(recorded && recorded.capped), kudos: recorded ? recorded.kudos : 0,
            ...(step ? { settlement: { eligible: earning === 'pending' && credits > 0, persist } } : {}) };
    }

    /**
     * One opted-in answer from a community machine: canaries first (unless recently verified), then the request, then
     * the spot check, then the seller's ledger. → the provider-pool result, or null when no offer is eligible.
     */
    async function execute({ route = null, operation = 'chat', req = {}, ctx = {}, measure = false, elseAnswers = null } = {}) {
        const chosen = await choose({ ctx, operation, route });
        if (!chosen) return null;
        const stop = ctx.signal || null;
        const cancelled = () => new AiError(409, 'run.cancelled', 'run was cancelled');
        // Bound the complete verification round too when someone waits and another answer is available.
        // An interrupted round never supplies verification evidence or permits the person's prompt.
        const verificationLimit = typeof elseAnswers === 'function' ? slowOffers.limit() : 0;
        const verificationCut = verificationLimit ? firstAnswerCut(verificationLimit, stop, elseAnswers) : null;
        const verificationTimedOut = () => new AiError(504, 'community.first_answer', 'verification exceeded the first-answer limit while a person waits');
        try {
            if (stop && stop.aborted) throw cancelled();
            // The same checks as one machine: a canary round when there is no recent one, keyed on the pool's exact
            // membership (pools.identity), so another member or head starts unverified.
            await ensure(chosen.offer, chosen.model, verificationCut ? verificationCut.signal : stop);
            if (stop && stop.aborted) throw cancelled();
            if (verificationCut && verificationCut.fired) throw verificationTimedOut();
        } catch (err) {
            if (stop && stop.aborted) throw cancelled();
            if (verificationCut && verificationCut.fired) throw verificationTimedOut();
            // A pool that failed verification is free tier only (the pooled machines design): it may still answer a
            // free-tier request, earns nothing for it, and says `verification: failed`. A single machine that fails
            // is not used at all, as before.
            if (!(chosen.offer.pool && freeTier(ctx) && err && err.code === 'community.verification_failed')) throw err;
        } finally {
            verificationCut?.clear();
        }
        // The canary round may just have verified it: this first answer already earns and is no longer free-tier only.
        const fresh = await stateOf(chosen.key);
        if (fresh) { chosen.status = fresh.status; chosen.reputation = Number(fresh.reputation) || 0; }
        const messages = messagesOf(req, operation);
        if (!messages.length) return null;
        const tools = operation === 'complete' ? toolsOf(req) : null;
        const timeoutMs = Math.max(5000, Math.min(Number(req.timeoutMs) || 60000, 300000));
        const requestId = String(ctx.runId || `community-${clock.now()}`);
        const requester = requesterOf(ctx);
        const [owner, person] = await Promise.all([survivor(chosen.offer.owner), requester ? survivor(requester) : null]);
        const selfServed = Boolean((requester && (requester === chosen.offer.owner || (owner && person === owner)))
            || (ctx.projectId && chosen.offer.projectId && String(ctx.projectId) === String(chosen.offer.projectId)));
        const identityKnown = Boolean(owner && (!requester || person));
        const isEndpoint = chosen.offer.kind === 'endpoint';
        const source = isEndpoint ? `community-endpoint:${chosen.offer.endpoint.id}` : `community:${chosen.offer.machine_id}`;
        const facts = {
            resolved_model: `community/${chosen.model}`, revision: null, deployment: source,
            provider_access: isEndpoint ? 'COMMUNITY_ENDPOINT' : 'COMMUNITY', rate_version: 'community', policy: 'community',
            community: { label: pools.label(chosen.offer.pool), ...(chosen.offer.pool ? { pool: chosen.offer.pool } : {}), kind: chosen.offer.pool ? 'pool' : isEndpoint ? 'endpoint' : 'machine',
                machine_id: chosen.offer.machine_id, offer_id: chosen.offer.offer_id, project_id: chosen.offer.projectId || null,
                owner: chosen.offer.owner, model: chosen.model, price: chosen.offer.price,
                verification: chosen.status, reputation: chosen.reputation, free_tier: freeTier(ctx), self_served: selfServed },
        };
        // A paid-intended answer (verified, priced, third-party) opens the requester's Billing hold like any
        // managed route, on the offer's own price card (convert credits to Billing nanos per million);
        // genuinely free (unverified), volunteer (price 0)
        // and self-served work declares paid:false and never holds. The settle then promotes the earnings.
        const wantsPaid = Number(chosen.offer.price.in_per_million) > 0 || Number(chosen.offer.price.out_per_million) > 0;
        const freeUse = wantsPaid && Boolean(ctx.freeOnly || ctx.freeUse || ctx.communityFree);
        const paidIntended = chosen.status === 'verified' && !selfServed && wantsPaid && !freeUse;
        // A verified priced answer cannot be allocated when seller or paying-person alias resolution failed.
        if (paidIntended && !identityKnown) return null;
        let routed = null;
        if (typeof ctx.onRoute === 'function') {
            routed = await ctx.onRoute(facts, paidIntended
                ? { tracked: true, provider: 'community', communityOfferKey: chosen.key, model: chosen.model, maxTokens: Math.max(1, Math.min(Number(req.maxTokens) || 1024, 32768)), inputTokens: approxTokens(JSON.stringify(messages)), paid: true, retail: {
                    version: 'community',
                    input_nano_usd_per_m: String(Math.round(Number(chosen.offer.price.in_per_million || 0) * 1e9)),
                    cached_read_nano_usd_per_m: '0', cache_write_nano_usd_per_m: '0',
                    output_nano_usd_per_m: String(Math.round(Number(chosen.offer.price.out_per_million || 0) * 1e9)),
                    per_request_nano_usd: '0' } }
                : { tracked: true, model: chosen.model, maxTokens: req.maxTokens, paid: false, retail: null });
            if (routed && routed.skip) return null;
        }
        const step = routed?.communityStep || null;
        if (step && (step.runId !== ctx.runId || step.offerKey !== chosen.key
            || (step.projectId && step.projectId !== ctx.projectId))) {
            routed.finishUsage(null);
            return null;
        }
        const t0 = clock.now();
        let answer;
        let latencyMs;
        // A person who waits is not kept on a machine measured slow while the network can still take the run (the router
        // passes elseAnswers only then, and it is asked again when the limit is reached; unknown is no). The machine's
        // answer comes whole, not streamed, so the limit bounds the answer itself. `measure` is the router's quick route.
        const limit = typeof elseAnswers === 'function' && slowOffers.slow('community', chosen.key) && slowOffers.limit() < timeoutMs ? slowOffers.limit() : 0;
        // The run's own Stop (ctx.signal) ends the call too, and is never read as the cut: cut.fired is our timer alone.
        const cut = limit ? firstAnswerCut(limit, stop, elseAnswers) : null;
        try {
            if (stop && stop.aborted) throw cancelled();
            // The hold prices an affordable output cap (session onRoute); dispatching past it would spend
            // tokens the requester never held for (AI#960 review). The route's own cap wins when present.
            const affordable = routed && Number(routed.maxTokens) > 0 ? Math.trunc(Number(routed.maxTokens)) : null;
            answer = await dispatch(chosen.offer, chosen.model, messages, {
                maxTokens: Math.max(1, Math.min(Number(req.maxTokens) || 1024, 32768, affordable == null ? Infinity : affordable)),
                temperature: req.temperature == null ? null : Number(req.temperature),
                tools, timeoutMs, requestId, signal: cut ? cut.signal : stop,
            });
            cut?.clear();
            // An answer that arrives after Stop is dropped: nothing measured, marked, earned or charged.
            if (stop && stop.aborted) throw cancelled();
            // An answer that arrives after our cut fired (a machine that answers whatever its signal says) is the cut
            // too: the network answers, and this one is never measured as an answer, marked, earned or charged.
            if (cut && cut.fired) throw new AiError(504, 'community.first_answer', 'answered after the first-answer limit');
            // The machine's latency is its answer's arrival, measured before any of AI's own bookkeeping: the
            // endpoint health write below and the spot re-run on a peer are never billed into its samples.
            latencyMs = clock.now() - t0;
            if (measure) slowOffers.note('community', chosen.key, latencyMs);
            await noteDispatch(chosen.offer, chosen.model, true);
        } catch (err) {
            cut?.clear();
            routed?.finishUsage?.(null);
            // Stop, whatever the call ended with: no health mark and no sample, and the router asks no one after it.
            if (stop && stop.aborted) throw cancelled();
            // Our own cut, not the machine failing: no health mark, nothing earned or charged, and the network answers.
            // It counts as "never" in the measure, as a timeout does.
            if (cut && cut.fired) {
                slowOffers.note('community', chosen.key, Infinity);
                throw new AiError(504, 'community.first_answer', `no answer within ${Math.round(limit / 1000)} s while a person waits; the network answers`);
            }
            if (err && (err.code === 'community.busy' || err.code === 'community.not_open')) return null;
            if (measure && (err?.code === 'community.endpoint_timeout' || clock.now() - t0 >= timeoutMs)) slowOffers.note('community', chosen.key, Infinity);
            await noteDispatch(chosen.offer, chosen.model, false);
            throw err;
        }
        const usage = answer.usage || { input: 0, output: 0, cached: 0 };
        try { await spotCheck(chosen, messages, answer); }
        catch (err) { routed?.finishUsage?.(null); throw err; }
        const recorded = await recordUsage(chosen, { requestId, usage, verified: chosen.status === 'verified', owner: owner || chosen.offer.owner,
            person, selfServed, freeUse, latencyMs, step });
        routed?.finishUsage?.(usage, recorded.settlement);
        const text = answer.text || '';
        const message = answer.message || { role: 'assistant', content: text };
        const result = operation === 'complete'
            ? { completion: { choices: [{ index: 0, message, finish_reason: answer.finish || (message.tool_calls ? 'tool_calls' : 'stop') }], system_fingerprint: null }, text, json: null, model: answer.model || chosen.model, usage }
            : operation === 'messages'
                ? { message: { role: 'assistant', content: [{ type: 'text', text }], model: answer.model || chosen.model, usage }, model: answer.model || chosen.model, usage }
                : { incomplete: answer.incomplete, text, json: null, model: answer.model || chosen.model, usage };
        const community = { ...facts.community, verification: chosen.status, reputation: chosen.reputation,
            credits_micro: recorded.credits_micro, earning_status: recorded.earning_status, self_served: recorded.self_served, kudos: recorded.kudos };
        const explain = {
            objective: 'community', reasons: [recorded.self_served
                ? 'self-served: the requester owns this offer, so the answer earns no credits'
                : `${isEndpoint ? 'a community endpoint' : chosen.offer.pool ? `a community pool of ${chosen.offer.pool.machines.length} machines` : 'a community machine'} offered ${chosen.model}${chosen.offer.price.in_per_million || chosen.offer.price.out_per_million ? ` at ${chosen.offer.price.in_per_million}/${chosen.offer.price.out_per_million} credits per million` : ' for free'}`],
            selected: `${source}/${chosen.model}`, paid_by: 'community', candidates: [],
            attempts: [{ key: 'community', provider: source, model: chosen.model, why: isEndpoint ? 'an opted-in request placed on a verified community endpoint'
                : chosen.offer.pool ? `an opted-in request placed on a community pool through its head (${chosen.status === 'verified' ? 'verified' : 'free tier only'})`
                    : 'an opted-in request placed on a verified community machine', status: 'ok', error: null }],
            community, openvibe: facts,
        };
        return {
            result, provider: source, providerKind: 'community', model: answer.model || chosen.model,
            fallbackUsed: false, usage, cost: 0, latencyMs, ttftMs: null, synthetic: false, tried: [], startedAt: t0, explain,
        };
    }

    /** A volunteer's kudos and what they buy: queue priority now, a bigger free limit, never cash or expiry. */
    async function kudosBenefits(subject) {
        const id = String(subject || '').replace(/^user:/, '');
        if (!USR.test(id)) return { balance: 0, queue_priority: 0, free_allowance_bonus_tokens: 0 };
        const row = await db.prepare('SELECT COALESCE(SUM(delta), 0) AS balance FROM community_kudos_ledger WHERE owner_subject = ?').get(id);
        const balance = Math.max(0, Number(row.balance) || 0);
        return { balance, queue_priority: Math.min(10, Math.floor(Math.sqrt(balance))), free_allowance_bonus_tokens: Math.min(1000000, balance * 10) };
    }

    /** The free-limit bonus for a subject (the free allowance asks for this when it claims a card's free share). */
    async function kudosBonus(subject) {
        return (await kudosBenefits(subject)).free_allowance_bonus_tokens;
    }

    /** Queue priority a run's person bought with kudos; 0 for a service/app or someone with none. */
    async function queuePriority(subject) {
        return (await kudosBenefits(subject)).queue_priority;
    }

    /** Apply only the paid share of the specific, durably recorded seller step. */
    async function markSpendable({ queueId, runId, holdId, settlement } = {}) {
        if (!queueId || !runId || !holdId || !settlement) return 0;
        const promoted = new Set();
        const count = await db.tx(async () => {
            const queued = await db.prepare(`SELECT receipt_binding FROM credit_settle_queue
                WHERE id = ? AND run_id = ? AND hold_id = ? AND status IN ('queued','sent')`).get(queueId, runId, holdId);
            if (!queued?.receipt_binding) return 0;
            const binding = typeof queued.receipt_binding === 'string' ? JSON.parse(queued.receipt_binding) : queued.receipt_binding;
            const receipt = require('../credits').boundSettlement({ runId, holdId, binding, settlement });
            if (!receipt) return 0;
            const shares = receipt.communityShares.filter(share => BigInt(share.nano) >= 1000n);
            if (!shares.length) return 0;
            const budget = shares.reduce((sum, share) => sum + BigInt(share.nano) / 1000n, 0n);
            const claim = await db.prepare(`INSERT INTO community_paid_allocations (charge_id, hold_id, run_id, budget_micro)
                VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING charge_id`).get(receipt.journalId, holdId, runId, String(budget));
            if (!claim) return 0;
            let flipped = 0;
            for (const share of shares) {
                const row = await db.prepare(`SELECT id, credits_micro, earning_status, verified, self_served FROM community_usage
                    WHERE settle_run_id = ? AND settle_step = ? AND offer_key = ? AND settle_payer = ? FOR UPDATE`)
                    .get(runId, share.step, share.offerKey, binding.payer);
                // Roll back the claim as well as any first seller's update; the outbox can then recover.
                if (!row) throw new Error('recorded seller step is not yet available');
                if (!row.verified || row.self_served || row.earning_status !== 'pending') continue;
                const earned = BigInt(row.credits_micro);
                const paid = BigInt(share.nano) / 1000n;
                const credits = earned < paid ? earned : paid;
                if (credits <= 0n) continue;
                const changed = await db.prepare(`UPDATE community_usage SET earning_status = 'spendable', charge_id = ?, credits_micro = ?
                    WHERE id = ? AND earning_status = 'pending'`).run(receipt.journalId, String(credits), row.id);
                flipped += changed.changes;
                if (changed.changes) promoted.add(share.offerKey);
            }
            return flipped;
        });
        // A promoted row is now a charged dispatch, so it enters its model's latency cohort (latencyStats): the
        // offer's reputation is refreshed after the commit, as queued bookkeeping that never delays the settle.
        for (const key of promoted) scheduleReputation(key);
        return count;
    }

    /** The /sell dashboard: this owner's offers, what they served, what they earned (credits, never cash). */
    async function sell(owner) {
        if (!USR.test(String(owner))) throw new AiError(422, 'input.invalid', 'owner must be a usr_ subject');
        const list = (await offers({ force: true })).filter((o) => o.owner === owner);
        const rows = await db.prepare(`SELECT offer_key, offer_id, machine_id, model, models, price_in, price_out, status, canary_passes, canary_failures, spot_runs, spot_failures, latency_penalty, latency_avg_ms, latency_median_ms, latency_samples,
            reputation, first_verified_at, last_canary_at, last_spot_at, failure_reason, checks, up_checks
            FROM community_offers WHERE owner_subject = ? ORDER BY updated_at DESC`).all(owner);
        const byKey = new Map(rows.map((r) => [r.offer_key, r]));
        // The dashboard keeps answering from the ledger when Network is unreachable: an offer with state but no live
        // doc is shown from its last recorded settings, marked unknown health.
        const seen = new Set(list.map((o) => o.offer_id));
        for (const r of rows) {
            if (seen.has(r.offer_id)) continue;
            seen.add(r.offer_id);
            const models = Array.isArray(r.models) ? r.models : (() => { try { return JSON.parse(r.models); } catch { return []; } })();
            list.push({ offer_id: r.offer_id, machine_id: r.machine_id, models, hours: null, concurrency: null,
                price: { in_per_million: Number(r.price_in), out_per_million: Number(r.price_out) }, audience: null, group: null, health: 'unknown', ready: false });
        }
        const usage = await db.prepare(`SELECT offer_key, model, COUNT(*)::int AS requests,
            COALESCE(SUM(tokens_in),0)::bigint AS tokens_in, COALESCE(SUM(tokens_out),0)::bigint AS tokens_out,
            COALESCE(SUM(latency_ms),0)::bigint AS latency_ms,
            COALESCE(SUM(credits_micro) FILTER (WHERE earning_status IN ('pending','capped')),0)::bigint AS pending_micro,
            COALESCE(SUM(credits_micro) FILTER (WHERE earning_status = 'spendable'),0)::bigint AS spendable_micro,
            COUNT(*) FILTER (WHERE self_served)::int AS self_requests
            FROM community_usage WHERE owner_subject = ? GROUP BY offer_key, model ORDER BY offer_key`).all(owner);
        const totals = { requests: 0, tokens_in: 0, tokens_out: 0, pending_credits_micro: 0, spendable_credits_micro: 0, self_served_requests: 0 };
        const served = usage.map((u) => {
            const tokensIn = Number(u.tokens_in), tokensOut = Number(u.tokens_out);
            const pending = Number(u.pending_micro), spendable = Number(u.spendable_micro);
            const latency = Number(u.latency_ms);
            totals.requests += Number(u.requests); totals.tokens_in += tokensIn; totals.tokens_out += tokensOut;
            totals.pending_credits_micro += pending; totals.spendable_credits_micro += spendable; totals.self_served_requests += Number(u.self_requests);
            return { offer_key: u.offer_key, model: u.model, requests: Number(u.requests), tokens_in: tokensIn, tokens_out: tokensOut,
                tokens_per_s: latency > 0 ? Math.round((tokensOut / (latency / 1000)) * 10) / 10 : null,
                pending_credits_micro: pending, spendable_credits_micro: spendable, self_served_requests: Number(u.self_requests) };
        });
        const dayStart = new Date(clock.now()); dayStart.setUTCHours(0, 0, 0, 0);
        const kudosRow = await db.prepare('SELECT COALESCE(SUM(delta),0) AS balance FROM community_kudos_ledger WHERE owner_subject = ?').get(owner);
        const kudos = Math.max(0, Number(kudosRow.balance) || 0);
        const offerViews = await Promise.all(list.map(async (o) => {
            const openNow = o.hours ? withinHours(o, clock.now()) : null;
            const out = { offer_id: o.offer_id, kind: o.pool ? 'pool' : o.kind || 'machine', label: pools.label(o.pool), ...(o.pool ? { pool: o.pool } : {}), machine_id: o.machine_id, models: o.models, hours: o.hours, concurrency: o.concurrency,
                price: o.price, audience: o.audience, group: o.group, health: o.health, open_now: openNow, ready: o.ready && openNow !== false,
                verification: null, reputation: 0, free_only: true, verified: false,
                tokens_per_s: Math.max(0, ...served.filter((x) => x.offer_key.startsWith(`${o.offer_id}|`)).map((x) => x.tokens_per_s || 0)) || null };
            const verified = o.models.map((m) => byKey.get(keyOf(o, m))).filter(Boolean);
            if (verified.length) {
                const s = verified.find((x) => x.status === 'verified') || verified[0];
                const canaries = verified.reduce((n, x) => n + Number(x.canary_passes), 0);
                const failures = verified.reduce((n, x) => n + Number(x.canary_failures), 0);
                const spots = verified.reduce((n, x) => n + Number(x.spot_runs), 0);
                const spotFails = verified.reduce((n, x) => n + Number(x.spot_failures), 0);
                const checks = verified.reduce((n, x) => n + Number(x.checks), 0);
                const up = verified.reduce((n, x) => n + Number(x.up_checks), 0);
                const attempts = canaries + failures + spots + spotFails;
                out.verification = { status: s.status, canary_passes: canaries, canary_failures: failures, spot_runs: spots, spot_failures: spotFails,
                    failure_rate: attempts ? Math.round((failures + spotFails) / attempts * 1000) / 10 : 0,
                    last_canary_at: s.last_canary_at, last_spot_at: s.last_spot_at, first_verified_at: s.first_verified_at, failure_reason: s.failure_reason };
                out.reputation = Number(s.reputation) || 0;
                out.free_only = s.status !== 'verified';
                out.verified = s.status === 'verified';
                out.uptime_pct = checks ? Math.round((up / checks) * 1000) / 10 : null;
                // The latency beside this reputation is the factor stored WITH that score on the same model
                // row (s) — never a fresh recompute, and never another model's average beside this score.
                out.latency = s.latency_avg_ms != null && s.latency_penalty != null ? { avg_ms: s.latency_avg_ms, samples: s.latency_samples,
                    cohort_median_ms: s.latency_median_ms, penalty: s.latency_penalty } : null;
                // The daily cap holds until the machine has trustDays of verified service.
                const first = s.first_verified_at ? Date.parse(s.first_verified_at) : NaN;
                if (Number.isFinite(first) && clock.now() < first + (cfg.trustDays || 7) * 86400000) {
                    const today = await db.prepare(`SELECT COALESCE(SUM(credits_micro),0)::bigint AS earned FROM community_usage
                        WHERE owner_subject = ? AND created_at >= ? AND earning_status IN ('pending','spendable','capped')`).get(owner, dayStart.toISOString());
                    out.daily_cap = { credits_micro: cfg.dailyEarningCapMicro == null ? 100000000 : cfg.dailyEarningCapMicro,
                        earned_today_micro: Number(today.earned), trust_ends_at: new Date(first + (cfg.trustDays || 7) * 86400000).toISOString() };
                }
            }
            return out;
        }));
        const paid = (x) => (x.price.in_per_million || x.price.out_per_million) > 0;
        return {
            owner, generated_at: nowIso(clock), offers: offerViews, served,
            totals: { ...totals, pending_credits: totals.pending_credits_micro / 1e6, spendable_credits: totals.spendable_credits_micro / 1e6 },
            kudos: { balance: kudos, never_expires: true, never_cash: true,
                benefits: { queue_priority: Math.min(10, Math.floor(Math.sqrt(kudos))), free_allowance_bonus_tokens: Math.min(1000000, kudos * 10) } },
            seller_card: { tokens_per_s: Math.max(0, ...served.map((x) => x.tokens_per_s || 0)) || null,
                uptime_pct: offerViews.find((o) => o.uptime_pct != null)?.uptime_pct ?? null,
                verified: offerViews.some((o) => o.verified),
                volunteer: offerViews.some((o) => !paid(o)) },
            note: 'Credits are pending, not spendable, until the requester was charged in the same request; credits earned by the offer owner are self-served and 0. Cash payouts come when the owner turns money on; nothing here moves money. Kudos for volunteers never expire and are never cash: they buy queue priority and a bigger free limit.',
        };
    }


    /** What Exchange may show about community capacity: no owner subject, no machine id, no prompt. */
    async function publicOffers() {
        const list = await offers();
        return Promise.all(list.map(async (o) => {
            const openNow = withinHours(o, clock.now());
            const states = o.pool ? await Promise.all(o.models.map((model) => stateOf(keyOf(o, model)))) : [];
            return {
                // The public id is a stable hash: Exchange can list and link an offer without publishing which machine it is.
                offer_id: `community_${sha256(o.offer_id).slice(0, 16)}`, kind: o.pool ? 'pool' : o.kind || 'machine', label: pools.label(o.pool), models: o.models,
                // A pool's members as stable pseudonyms (Exchange shows the pool's card with its members), and whether
                // every model on it is verified: a new or failed pool is free tier only.
                ...(o.pool ? { pool: pools.publicPool(o.pool), free_only: !states.every((s) => s && s.status === 'verified'), verified: states.every((s) => s && s.status === 'verified') } : {}),
                hours: o.hours, concurrency: o.concurrency,
                price: o.price, audience: o.audience, health: o.health, open_now: openNow, ready: o.ready && openNow,
            };
        }));
    }

    return { enabled, offers, choose, execute, verify, sell, markSpendable, publicOffers, kudosBenefits, kudosBonus, queuePriority, _test: { normalize, withinHours, refreshReputation, reputationIdle, fingerprintMatches, latencyPenalty, latencyStats, similar, messagesOf, freeTier, spotCheck, recordUsage } };
}

module.exports = { createCommunity, CANARY_PROMPTS, withinHours, fingerprintMatches, latencyPenalty, similar, messagesOf };
