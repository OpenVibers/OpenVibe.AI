'use strict';
/**
 * The AI companies OpenVibe sends work to now (GET /api/v1/ai-companies): one public list that
 * OpenVibe.Network's /privacy, the shared How it works page and the Exchange read, so no site keeps its own copy.
 *
 * It is built from the provider records the router may dispatch to right now: switched on, with the key it needs
 * present (the same test as the router's `no_credentials` skip in server/providers/index.js), not the stub and not
 * a synthetic test record. A hidden record is still listed: hidden keeps it off the catalog, not off the router. So is
 * a record a path beside the router calls on its own (Google's Decisions API, server/api/decisions.js), for that use.
 *
 * Per company: its public name, what it is used for and which models, what it does with what it is sent (keeps it
 * and for how long, trains on it), each fact with the page it was read from, its policy link and the day it was
 * checked. A fact nobody recorded is "unknown", never a guess. Nothing internal leaves: no provider key, secret
 * reference, base URL, price, spend or balance.
 */
const { http } = require('openvibe-contracts');
const { policyOf } = require('./exchange/catalog');
const privacy = require('./exchange/privacy');
const upstream = require('./providers/upstream');
const { providerSecret, sha256 } = require('./util');
const decisions = require('./api/decisions');

const USES = {
    chat: 'chat and writing', vision: 'reading pictures', embedding: 'matching search', stt: 'speech to text',
    image: 'making pictures', video: 'video', speech: 'reading aloud', rerank: 'ranking search results',
    decisions: 'answering yes/no and multiple-choice questions',
};
// The ids of the lines that are not one upstream company. A company's own name never takes one: a provider called
// "Own" or "Community" would otherwise be folded into OpenVibe's own line ("does not leave them") or the community one.
const RESERVED = new Set(['own', 'community', 'unnamed']);
const ANSWER_RANK = { no: 0, unknown: 1, yes: 2 };

/** May the router send this record work right now? Mirrors skipReason's 'disabled' and 'no_credentials'. */
function inUse(p, env) {
    if (!p || p.status !== 'active' || p.kind === 'stub') return false;
    if (p.metadata && p.metadata.synthetic) return false;
    if (p.auth_mode === 'none') return true;
    const profile = p.billing_profile || 'metered';
    if (profile === 'free' || (profile === 'subscription' && !p.secret_ref)) return true;
    try { return Boolean(providerSecret(p, env)); } catch { return false; }
}

const ownDeployment = (p) => p.kind === 'whisper' || Boolean(p.metadata && p.metadata.local === true);
const community = (p) => Boolean(p.metadata && p.metadata.community === true);
const httpsUrl = (v) => (typeof v === 'string' && /^https:\/\/[^\s]+$/i.test(v) ? v : null);
const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const slug = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * A company's id: its name in lowercase letters, digits and dashes (at most 80). A name with none of those (深度求索)
 * gets a stable id from the name itself rather than "unnamed", which is the line of the upstreams nobody named.
 */
function companyId(name) {
    let id = slug(name).slice(0, 80).replace(/-+$/, '');
    if (!id) id = `provider-${sha256(String(name).normalize('NFKC')).slice(0, 12)}`;
    if (RESERVED.has(id)) id = `${id}-provider`;
    return id;
}

/** Who the company is: OpenVibe itself, a community machine, the real upstream, or one nobody named. */
function companyOf(p) {
    if (ownDeployment(p)) return { name: 'OpenVibe (its own machines)', kind: 'own' };
    if (community(p)) return { name: 'Community machines', kind: 'community' };
    const up = upstream.upstreamOf(p);
    return up ? { name: up.name, kind: 'provider' } : { name: 'A provider we have not named', kind: 'unnamed' };
}

/** One record's facts: what it keeps and whether it trains, each with the page it came from. */
function factsOf(p, kind) {
    if (kind === 'own') {
        return { label: 'private', keeps: { answer: 'no', days: 0, source: null }, trains: { answer: 'no', source: null }, region: null, wording: null, policy_url: null, checked_on: null };
    }
    const meta = p.metadata || {};
    const dp = (meta.data_policy && typeof meta.data_policy === 'object') ? meta.data_policy : {};
    const pv = (meta.privacy && typeof meta.privacy === 'object') ? meta.privacy : {};
    const read = kind === 'unnamed' ? null : policyOf(p);
    const policyUrl = kind === 'unnamed' ? null : (httpsUrl(dp.terms_url) || httpsUrl(pv.terms_url));
    const source = kind === 'unnamed' ? null : (httpsUrl(dp.source) || policyUrl);
    let keeps = { answer: 'unknown', days: null, source };
    if (read && read.retention_days === 0) keeps = { answer: 'no', days: 0, source };
    else if (read && read.retention_days > 0) keeps = { answer: 'yes', days: read.retention_days, source };
    else if (read && (read.retention === 'limited' || read.retention === 'standard')) keeps = { answer: 'yes', days: null, source, how: read.retention };
    const trains = { answer: !read || read.trains == null ? 'unknown' : (read.trains ? 'yes' : 'no'), source };
    const label = kind === 'unnamed' ? 'anonymized' : privacy.labelFor({ record: p }).label;
    return {
        label: kind === 'community' ? 'community' : label, keeps, trains,
        region: read && read.region ? read.region : null,
        wording: kind === 'unnamed' || typeof pv.wording !== 'string' ? null : pv.wording.slice(0, 500),
        policy_url: policyUrl,
        checked_on: kind === 'unnamed' ? null : (day(dp.checked) || day(pv.checked)),
    };
}

/** Two records of one company: the weaker reading wins (yes over unknown over no), the older check day too. */
function merge(a, b) {
    // Equal answers: the longer stay, and "for a short time" only when both records say so (a record that keeps for a
    // year beside one that keeps "for a short time" is not a short time, whichever of the two was read first).
    const worse = (x, y) => (ANSWER_RANK[y.answer] > ANSWER_RANK[x.answer] ? y : (ANSWER_RANK[y.answer] < ANSWER_RANK[x.answer] ? x
        : { ...x, days: x.days == null || y.days == null ? (x.answer === 'yes' ? null : x.days) : Math.max(x.days, y.days),
            how: x.how === y.how ? x.how : undefined, source: x.source || y.source }));
    return {
        label: privacy.labelRank(b.label) > privacy.labelRank(a.label) ? b.label : a.label,
        keeps: worse(a.keeps, b.keeps), trains: worse(a.trains, b.trains),
        region: a.region === b.region ? a.region : null,
        wording: a.wording || b.wording, policy_url: a.policy_url || b.policy_url,
        checked_on: !a.checked_on || !b.checked_on ? null : (a.checked_on < b.checked_on ? a.checked_on : b.checked_on),
    };
}

/** The company's line, in plain words: what it does with what you send. */
function says(kind, f) {
    if (kind === 'own') return 'OpenVibe runs it on its own machines: what you send does not leave them.';
    const head = kind === 'community' ? 'A person\'s machine on the network runs it and sees what you send. ' : '';
    if (f.keeps.answer === 'unknown' && f.trains.answer === 'unknown') return `${head}We don't know if it keeps what you send or trains on it.`;
    const keeps = f.keeps.answer === 'no' ? 'Keeps nothing you send'
        : f.keeps.answer === 'unknown' ? 'We don\'t know if it keeps what you send'
            : f.keeps.days ? `Keeps what you send for ${f.keeps.days} day${f.keeps.days === 1 ? '' : 's'}`
                : f.keeps.how === 'limited' ? 'Keeps what you send for a short time' : 'Keeps what you send';
    const trains = f.trains.answer === 'no' ? 'does not train on it' : f.trains.answer === 'yes' ? 'trains on it' : 'we don\'t know if it trains on it';
    return `${head}${keeps}, and ${trains}.`;
}

/**
 * The records the router does not decide on but that still get work: POST /api/v1/decisions calls Google's Decisions API
 * with the gemini record's key whatever the record's status, or with GEMINI_API_KEY when there is no record
 * (server/api/decisions.js geminiKey). Each is listed for that use alone.
 */
function directUses(providers, env) {
    const out = [];
    const gemini = providers.find((p) => p && p.key === 'gemini') || null;
    if (decisions.geminiKey(gemini, env)) {
        out.push({ p: gemini || { key: 'gemini', display_name: 'Google Gemini', kind: 'openai', metadata: {} }, names: [decisions.GEMINI_MODEL], uses: [USES.decisions] });
    }
    return out;
}

/** The list, from the registry's provider and model rows. Pure: the route and the tests call it the same way. */
function companiesFrom({ providers = [], models = [], env = process.env } = {}) {
    const byCompany = new Map();
    const lines = [];
    for (const p of providers) {
        if (!inUse(p, env)) continue;
        const rows = models.filter((m) => m.provider_key === p.key && m.status === 'active' && !(m.metadata && m.metadata.missing_since));
        const names = rows.map((m) => m.display_name || m.model_key);
        if (!rows.length && p.default_model) names.push(p.default_model);
        const uses = rows.length ? rows.map((m) => USES[m.type] || m.type) : ((p.capabilities || []).includes('chat') ? [USES.chat] : []);
        lines.push({ p, names, uses });
    }
    lines.push(...directUses(providers, env));
    for (const { p, names, uses } of lines) {
        const who = companyOf(p);
        const id = who.kind === 'provider' ? companyId(who.name) : who.kind;
        const facts = factsOf(p, who.kind);
        const prev = byCompany.get(id);
        if (!prev) byCompany.set(id, { id, company: who.name, kind: who.kind, models: new Set(names), uses: new Set(uses), facts });
        else { names.forEach((n) => prev.models.add(n)); uses.forEach((u) => prev.uses.add(u)); prev.facts = merge(prev.facts, facts); }
    }
    const order = (c) => (c.kind === 'own' ? 1 : 0);
    return [...byCompany.values()].sort((a, b) => order(a) - order(b) || a.company.localeCompare(b.company)).map((c) => ({
        id: c.id, company: c.company, label: c.facts.label,
        says: says(c.kind, c.facts),
        uses: [...c.uses].sort(), models: [...c.models].sort((a, b) => a.localeCompare(b)),
        keeps: { answer: c.facts.keeps.answer, days: c.facts.keeps.days, source: c.facts.keeps.source },
        trains: { answer: c.facts.trains.answer, source: c.facts.trains.source },
        region: c.facts.region, wording: c.facts.wording, policy_url: c.facts.policy_url, checked_on: c.facts.checked_on,
    }));
}

/** GET /api/v1/ai-companies: a failed read is a 503, never an empty list (an empty list would say "nobody"). */
function companiesRoute({ registry, env, clock = { now: () => Date.now() }, log = console }) {
    return async (req, res) => {
        let list;
        try {
            const [providers, models] = await Promise.all([registry.listProviders(), registry.listModels()]);
            list = companiesFrom({ providers, models, env });
        } catch (err) {
            log.warn(`[ai] ai-companies read failed: ${err && err.code ? err.code : 'error'}`);
            res.setHeader('Cache-Control', 'no-store');
            return http.sendProblem(res, 503, 'ai.companies_unavailable', { detail: 'The list of AI companies could not be read; try again soon.', ctx: req.ov });
        }
        res.setHeader('Cache-Control', 'public, max-age=300');
        return res.json({ companies: list, count: list.length, generated_at: new Date(clock.now()).toISOString() });
    };
}

module.exports = { companiesFrom, companiesRoute, inUse };
