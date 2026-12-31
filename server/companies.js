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
 * checked. Where the company trains unless an account turns it off, which side our account is on, with what was seen
 * and the day (server/providers/account-training.js). A fact nobody recorded is "unknown", never a guess. Nothing
 * internal leaves: no provider key, secret reference, base URL, price, spend or balance.
 */
const { http } = require('openvibe-contracts');
const { policyOf } = require('./exchange/catalog');
const privacy = require('./exchange/privacy');
const upstream = require('./providers/upstream');
const { providerSecret, sha256 } = require('./util');
const decisions = require('./api/decisions');
const { accountTraining } = require('./providers/account-training');

const USES = {
    chat: 'chat and writing', vision: 'reading pictures', embedding: 'matching search', stt: 'speech to text',
    image: 'making pictures', video: 'video', speech: 'reading aloud', rerank: 'ranking search results',
    decisions: 'answering yes/no and multiple-choice questions', search: 'searching the web', 'image-search': 'finding pictures on the web',
    'embed-image': 'matching pictures',
};
// A record with no model rows: what its capabilities let the router send it. A capability with no use here (json, tools)
// sends it nothing of its own, and a record with none of these is not listed: nothing on the sites can send it work.
const CAPABILITY_USES = {
    chat: USES.chat, complete: USES.chat, messages: USES.chat, generate: USES.chat, summarize: USES.chat, classify: USES.chat,
    extract: USES.chat, enrich: USES.chat, vision: USES.vision, embed: USES.embedding, embed_image: USES['embed-image'],
    transcribe: USES.stt, image: USES.image, video: USES.video, speech: USES.speech, speak: USES.speech, rerank: USES.rerank,
    'web-search': USES.search, 'image-search': USES['image-search'],
};
// The company behind a record whose name is a product's or the record's own ("Gemini voices", "Amazon Polly"), by the
// record's key, or by the upstream a shared key resolves to. Any other name loses a trailing "(…)": "OpenRouter (the
// last fallback)" is OpenRouter.
const COMPANY = {
    gemini: 'Google', google: 'Google', 'gemini-tts': 'Google', 'google-tts': 'Google', cloudflare: 'Cloudflare',
    polly: 'Amazon', meta: 'Meta', nebius: 'Nebius', mistral: 'Mistral AI',
};
// Cloudflare's public model catalogue distinguishes hosted @cf/ models from author/model
// models forwarded by AI Gateway. These verified catalogue pages name the maker; they are
// not evidence that the gateway's chosen provider or account uses the maker's direct policy.
// Read 2026-12-31: https://developers.cloudflare.com/workers-ai/platform/data-usage/
// and https://developers.cloudflare.com/ai-gateway/features/unified-billing/ (ZDR is conditional).
const GATEWAY_MAKERS = {
    'black-forest-labs': 'Black Forest Labs', bytedance: 'ByteDance', google: 'Google', klingai: 'Kling',
    pruna: 'Pruna AI', recraft: 'Recraft', xai: 'xAI', openai: 'OpenAI', anthropic: 'Anthropic',
};
// Only exact, independently read model catalogue IDs become public links. A future model
// with a known author may have a named row, but never a link to another model's page.
const GATEWAY_MODEL_PAGES = new Set([
    'black-forest-labs/flux-3-image-klein', 'black-forest-labs/flux-2-pro-preview', 'black-forest-labs/flux-1-kontext-pro',
    'bytedance/seedream-4.0', 'bytedance/seedream-4.5', 'google/nano-banana', 'klingai/kling-v4-image',
    'pruna/p-image', 'recraft/recraftv4-1', 'recraft/recraftv4-1-vector', 'xai/grok-imagine-image',
]);
const GATEWAY_READING = 'Cloudflare’s AI Gateway forwards a model from this maker; the model name does not establish which serving provider handles our request. Retention and training on this route are not established by the maker’s direct account policy.';

// Where a company says it keeps what it is sent, in words (data_policy.region). A value not here is not printed.
const REGIONS = { eu: 'the European Union', us: 'the United States', uk: 'the United Kingdom', ca: 'Canada', ch: 'Switzerland', china: 'China', singapore: 'Singapore' };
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

// A machine reached over Link (CLIP): OpenVibe's own when the record says it is its own deployment, else a person's.
const ownDeployment = (p) => p.kind === 'whisper' || Boolean(p.metadata && p.metadata.local === true)
    || (p.kind === 'machine-embed' && p.provider_access === 'OWN_DEPLOYMENT');
const community = (p) => Boolean(p.metadata && p.metadata.community === true) || p.kind === 'machine-embed';
const plainName = (name) => String(name).replace(/\s*\([^)]*\)\s*$/, '').trim() || String(name);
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
    return up ? { name: COMPANY[up.key] || plainName(up.name), kind: 'provider' } : { name: 'A provider we have not named', kind: 'unnamed' };
}

/**
 * One record's facts: what it keeps and whether it trains, each with the page it came from. `scope` is a reading that
 * holds for some of the record's models only (data_policy.scoped): it gives those models' keeps and trains; the label
 * stays the record's, the one the router reads.
 */
function factsOf(p, kind, scope = null, now = Date.now()) {
    if (kind === 'own') {
        return { label: 'private', keeps: { answer: 'no', days: 0, source: null }, trains: { answer: 'no', source: null }, accounts: [], region: null, wording: null, policy_url: null, checked_on: null };
    }
    const meta = p.metadata || {};
    const dp = (meta.data_policy && typeof meta.data_policy === 'object') ? meta.data_policy : {};
    const pv = (meta.privacy && typeof meta.privacy === 'object') ? meta.privacy : {};
    const read = kind === 'unnamed' ? null : policyOf(scope ? { metadata: { data_policy: scope } } : p);
    const policyUrl = kind === 'unnamed' ? null : (httpsUrl(dp.terms_url) || httpsUrl(pv.terms_url));
    const source = kind === 'unnamed' ? null : (httpsUrl(scope && scope.source) || httpsUrl(dp.source) || policyUrl);
    let keeps = { answer: 'unknown', days: null, source };
    if (read && read.retention_days === 0) keeps = { answer: 'no', days: 0, source };
    else if (read && read.retention_days > 0) keeps = { answer: 'yes', days: read.retention_days, source };
    else if (read && (read.retention === 'limited' || read.retention === 'standard')) keeps = { answer: 'yes', days: null, source, how: read.retention };
    // A company that trains unless the account turns it off: our account's side decides, not the page's default.
    const account = kind === 'provider' ? accountTraining(p, now) : null;
    const trains = account ? { answer: account.trains ? 'yes' : 'no', source: account.source || source }
        : { answer: !read || read.trains == null ? 'unknown' : (read.trains ? 'yes' : 'no'), source };
    const label = kind === 'unnamed' ? 'anonymized' : privacy.labelFor({ record: p }).label;
    return {
        label: kind === 'community' ? 'community' : label, keeps, trains, accounts: account ? [account] : [],
        region: read && read.region ? read.region : null,
        wording: kind === 'unnamed' || typeof pv.wording !== 'string' ? null : pv.wording.slice(0, 500),
        policy_url: policyUrl,
        checked_on: kind === 'unnamed' ? null : (day(scope && scope.checked) || day(dp.checked) || day(pv.checked)),
    };
}

/** The display maker of a third-party Cloudflare model; an unfamiliar author is not a verified name.
 * The @cf/ namespace is hosted by Workers AI, regardless of the model's original author.
 */
function gatewayMaker(p, key) {
    if (companyOf(p).kind !== 'provider' || !(p.kind === 'cloudflare' || upstream.upstreamOf(p)?.key === 'cloudflare')) return null;
    const id = String(key || '');
    if (!id || id.startsWith('@cf/')) return null;
    const author = /^([a-z0-9-]+)\/[^/]+$/.exec(id)?.[1];
    const maker = author && Object.hasOwn(GATEWAY_MAKERS, author) ? GATEWAY_MAKERS[author] : null;
    return maker ? { name: maker, source: GATEWAY_MODEL_PAGES.has(id) ? `https://developers.cloudflare.com/ai/models/${id}/` : null }
        : { name: null, source: null };
}

/** A maker's own reading only, never Cloudflare's broad policy or another account's assurances. */
function gatewayFacts(p, maker, scope, now) {
    if (!maker.name) return factsOf(p, 'unnamed', null, now);
    // Only an explicitly sourced and dated model-specific reading is evidence. Otherwise
    // the maker's public catalogue page is a reference for its identity, not a retention claim.
    const reading = scope && httpsUrl(scope.source) && day(scope.checked) ? scope : null;
    const record = { metadata: { data_policy: reading || {}, privacy: { wording: GATEWAY_READING } } };
    const facts = factsOf(record, 'provider', reading, now);
    const label = privacy.labelFor({ record: p }).label;
    return { ...facts, label: privacy.labelRank(label) > privacy.labelRank('anonymized') ? label : 'anonymized', accounts: [], gatewayReading: true,
        policy_url: reading ? (httpsUrl(reading.terms_url) || reading.source) : maker.source };
}

/** Two records of one company: the weaker reading wins (yes over unknown over no), the older check day too. */
function merge(a, b) {
    // Equal answers: the longer stay, and "for a short time" only when both records say so (a record that keeps for a
    // year beside one that keeps "for a short time" is not a short time, whichever of the two was read first).
    const worse = (x, y) => (ANSWER_RANK[y.answer] > ANSWER_RANK[x.answer] ? y : (ANSWER_RANK[y.answer] < ANSWER_RANK[x.answer] ? x
        : { ...x, days: x.days == null || y.days == null ? (x.answer === 'yes' ? null : x.days) : Math.max(x.days, y.days),
            how: x.how === y.how ? x.how : undefined, source: x.source || y.source }));
    const gateway = [a, b].filter((x) => x.gatewayReading).sort((x, y) => Number(!x.policy_url) - Number(!y.policy_url) || String(x.policy_url).localeCompare(String(y.policy_url)))[0];
    return {
        gatewayReading: Boolean(gateway),
        label: privacy.labelRank(b.label) > privacy.labelRank(a.label) ? b.label : a.label,
        keeps: worse(a.keeps, b.keeps), trains: worse(a.trains, b.trains), accounts: mergeAccounts(a.accounts, b.accounts),
        region: a.region === b.region ? a.region : null,
        wording: gateway ? gateway.wording : (a.wording || b.wording), policy_url: gateway ? gateway.policy_url : (a.policy_url || b.policy_url),
        checked_on: !a.checked_on || !b.checked_on ? null : (a.checked_on < b.checked_on ? a.checked_on : b.checked_on),
    };
}

/** One reading per switch; two records naming the same switch keep the weaker (not checked, then trains, then not). */
function mergeAccounts(a, b) {
    const rank = (x) => (x.on === null ? 2 : (x.on ? 0 : 1));
    const out = new Map();
    for (const x of [...a, ...b]) {
        const kept = out.get(x.switch);
        if (!kept || rank(x) > rank(kept) || (rank(x) === rank(kept) && x.checked_on && kept.checked_on && x.checked_on < kept.checked_on)) out.set(x.switch, x);
    }
    return [...out.values()];
}

/** Our account's side of each switch, in words: what was checked and when, or that nobody has. */
const accountSays = (x) => (x.on === null ? ` We have not checked if our account is ${x.switch}.`
    : ` Our account is ${x.on ? '' : 'not '}${x.switch} (checked ${x.checked_on}).`);

/** The company's line, in plain words: what it does with what you send. */
function says(kind, f) {
    if (kind === 'own') return 'OpenVibe runs it on its own machines: what you send does not leave them.';
    const head = kind === 'community' ? 'A person\'s machine on the network runs it and sees what you send. ' : '';
    // Where it is kept is said only of a company that says it keeps it: "we don't know if it keeps it" and "it keeps it in …" never stand together.
    const where = REGIONS[f.region] && f.keeps.answer === 'yes' ? ` It keeps it in ${REGIONS[f.region]}.` : '';
    const account = f.accounts.map(accountSays).join('');
    if (f.keeps.answer === 'unknown' && f.trains.answer === 'unknown') return `${head}We don't know if it keeps what you send or trains on it.${account}`;
    const keeps = f.keeps.answer === 'no' ? 'Keeps nothing you send'
        : f.keeps.answer === 'unknown' ? 'We don\'t know if it keeps what you send'
            : f.keeps.days ? `Keeps what you send for ${f.keeps.days} day${f.keeps.days === 1 ? '' : 's'}`
                : f.keeps.how === 'limited' ? 'Keeps what you send for a short time' : 'Keeps what you send';
    const trains = f.trains.answer === 'no' ? 'does not train on it' : f.trains.answer === 'yes' ? 'trains on it' : 'we don\'t know if it trains on it';
    return `${head}${keeps}, and ${trains}.${where}${account}`;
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
        out.push({ p: gemini || { key: 'gemini', display_name: 'Google Gemini', kind: 'openai', metadata: {} }, scope: null, names: [decisions.GEMINI_MODEL], uses: [USES.decisions] });
    }
    return out;
}

/**
 * A record's lines: its models (or, with no model rows, the model it answers with and the uses its capabilities give it),
 * one line per reading that covers them. A record with no use gives none.
 */
function linesOf(p, rows) {
    const entries = rows.length ? rows.map((m) => ({ key: m.model_key, name: m.display_name || m.model_key, uses: [USES[m.type] || m.type] }))
        : [{ key: p.default_model || '', name: p.default_model || null, uses: (p.capabilities || []).map((c) => CAPABILITY_USES[c]).filter(Boolean) }];
    const dp = p.metadata && p.metadata.data_policy;
    const scopes = dp && Array.isArray(dp.scoped) ? dp.scoped.filter((s) => s && typeof s.model_prefix === 'string' && s.model_prefix) : [];
    const groups = new Map();
    for (const e of entries) {
        const scope = scopes.find((s) => String(e.key).startsWith(s.model_prefix)) || null;
        const maker = gatewayMaker(p, e.key);
        const group = JSON.stringify([scopes.indexOf(scope), maker ? [maker.name || '', maker.source] : null]);
        if (!groups.has(group)) groups.set(group, { p, scope, maker, names: [], uses: [] });
        const g = groups.get(group);
        if (e.name) g.names.push(e.name);
        g.uses.push(...e.uses);
    }
    return [...groups.values()].filter((g) => g.uses.length);
}

/** The list, from the registry's provider and model rows. Pure: the route and the tests call it the same way. */
function companiesFrom({ providers = [], models = [], env = process.env, now = Date.now() } = {}) {
    const byCompany = new Map();
    const lines = [];
    for (const p of providers) {
        if (!inUse(p, env)) continue;
        lines.push(...linesOf(p, models.filter((m) => m.provider_key === p.key && m.status === 'active' && !(m.metadata && m.metadata.missing_since))));
    }
    lines.push(...directUses(providers, env));
    for (const { p, scope, maker, names, uses } of lines) {
        const who = maker ? (maker.name ? { name: maker.name, kind: 'provider' }
            : { name: 'A provider we have not named', kind: 'unnamed' }) : companyOf(p);
        const id = who.kind === 'provider' ? companyId(who.name) : who.kind;
        const facts = maker ? gatewayFacts(p, maker, scope, now) : factsOf(p, who.kind, scope, now);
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
        our_account: c.facts.accounts.map((x) => ({ switch: x.switch, on: x.on, proof: x.proof, source: x.source, checked_on: x.checked_on }))
            .sort((x, y) => x.switch.localeCompare(y.switch)),
        region: c.facts.region, wording: c.facts.wording, policy_url: c.facts.policy_url, checked_on: c.facts.checked_on,
    }));
}

/** GET /api/v1/ai-companies: a failed read is a 503, never an empty list (an empty list would say "nobody"). */
function companiesRoute({ registry, env, clock = { now: () => Date.now() }, log = console }) {
    return async (req, res) => {
        let list;
        try {
            const [providers, models] = await Promise.all([registry.listProviders(), registry.listModels()]);
            list = companiesFrom({ providers, models, env, now: clock.now() });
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
