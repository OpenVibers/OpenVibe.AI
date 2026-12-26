'use strict';
/**
 * Search's Exa-class fields (12-04; the owner: "make openvibe.exchange a way better search … it needs to have
 * everything [Exa] has … deep research"). Read with ~/openvibe/research-2026-12-04/exa.md. multi.js checks and runs
 * them; this file holds what they mean:
 *
 *   category        news | tech_news | research | company | people | code | financial | pdf | security | personal_site |
 *                   podcast: searches aimed at that kind of page (its sites, its words, a free vertical index where one
 *                   exists: OpenAlex for papers, Hacker News for tech news, NVD for CVEs) and its pages ranked first.
 *                   Engines that know categories natively (Exa) are told directly.
 *   highlights      true | { max_characters }: every read result gets the passages that answer the query
 *   text            true | { max_characters }: every read result gets its page's text
 *   summary         true | { query, schema }: every read result gets a short summary (or an object shaped by schema)
 *   include_text    up to 5 phrases every result must contain; exclude_text: up to 5 it must not
 *   to              YYYY-MM-DD: nothing published after it (with `from`, a date range)
 *   objective       the task the search serves: steers the rewrites, the ranking and every written answer
 *   similar_to      a page's address: find pages like it (q is then optional)
 *   decisions       { prompt?, questions: { name: { type, instructions, criteria? } } }: typed answers about what
 *                   the search found (yes_no, choice, score, number, text), each with a confidence and its sources
 * and, for output structured, `grounding`: the sources behind each field of the object.
 */
const { AiError } = require('../util');
const { plainNumber } = require('./find-amounts');

const invalid = (m) => new AiError(422, 'ai.invalid', m);

// Big platforms a personal site is not (category personal_site ranks the rest first).
const PLATFORMS = ['wikipedia.org', 'youtube.com', 'reddit.com', 'linkedin.com', 'facebook.com', 'x.com', 'twitter.com', 'instagram.com',
    'amazon.com', 'nytimes.com', 'cnn.com', 'bbc.co.uk', 'bbc.com', 'forbes.com', 'quora.com', 'pinterest.com', 'tiktok.com'];

/**
 * Each category: `words` added to one more query, `sites` searched (site:) on the cheapest engine, `verticals` (free
 * engines that only answer this kind of search), `exa` (Exa's own category, sent when Exa is one of the engines),
 * `newest` (recent pages first), and what makes a page "of the category" when ranking (`match`).
 */
const CATEGORIES = Object.freeze({
    news: { label: 'News', words: 'news', sites: [], verticals: [], exa: 'news', newest: true },
    tech_news: { label: 'Tech news', words: '', sites: [], verticals: ['hackernews'], exa: 'news', newest: true },
    research: { label: 'Research papers', words: 'research paper', sites: ['arxiv.org', 'pubmed.ncbi.nlm.nih.gov'], verticals: ['openalex'], exa: 'publication',
        match: (h, u) => /(^|\.)(arxiv\.org|doi\.org|pubmed\.ncbi\.nlm\.nih\.gov|semanticscholar\.org|nature\.com|science\.org|springer\.com|sciencedirect\.com|acm\.org|ieee\.org|biorxiv\.org|medrxiv\.org|ssrn\.com|researchgate\.net)$/.test(h) || /\.pdf($|\?)/i.test(u) },
    company: { label: 'Companies', words: 'company', sites: ['crunchbase.com', 'wikipedia.org'], verticals: [], exa: 'company' },
    people: { label: 'People', words: '', sites: ['linkedin.com', 'wikipedia.org'], verticals: [], exa: 'people' },
    code: { label: 'Code and docs', words: 'documentation', sites: ['github.com', 'stackoverflow.com'], verticals: [], exa: 'github',
        match: (h) => /(^|\.)(github\.com|gitlab\.com|stackoverflow\.com|stackexchange\.com|readthedocs\.io|npmjs\.com|pypi\.org|crates\.io|pkg\.go\.dev|developer\.mozilla\.org)$/.test(h) || /^docs?\./.test(h) },
    financial: { label: 'Financial reports', words: 'annual report earnings', sites: ['sec.gov'], verticals: [], exa: 'financial report',
        match: (h) => /(^|\.)(sec\.gov|investor\.|ir\.|annualreports\.com|macrotrends\.net)/.test(h) || /^(investors?|ir)\./.test(h) },
    pdf: { label: 'PDFs', words: 'filetype:pdf', sites: [], verticals: [], exa: 'pdf', match: (h, u) => /\.pdf($|[?#])/i.test(u) },
    security: { label: 'Security advisories', words: 'vulnerability advisory', sites: ['nvd.nist.gov'], verticals: ['nvd'],
        match: (h, u) => /(^|\.)(nvd\.nist\.gov|cve\.org|cve\.mitre\.org|cisa\.gov|security\.snyk\.io|osv\.dev)$/.test(h) || /\/(advisories|security)\b/i.test(u) || /CVE-\d{4}-\d+/i.test(u) },
    personal_site: { label: 'Blogs and personal sites', words: 'blog', sites: [], verticals: [], exa: 'personal site',
        match: (h) => !PLATFORMS.some((p) => h === p || h.endsWith(`.${p}`)) && !/(^|\.)(medium|substack)\.com$/.test(h) ? 1 : 0 },
    podcast: { label: 'Podcasts', words: 'podcast episode', sites: ['podcasts.apple.com', 'open.spotify.com'], verticals: [], exa: 'podcast',
        match: (h) => /(^|\.)(podcasts\.apple\.com|open\.spotify\.com|pocketcasts\.com|overcast\.fm|podbean\.com|buzzsprout\.com|transistor\.fm|simplecast\.com|libsyn\.com)$/.test(h) },
});
const CATEGORY_NAMES = Object.keys(CATEGORIES);

const hostOf = (url) => { try { return new URL(String(url)).hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, ''); } catch { return ''; } };

/** Is this result of the category? Its site, its address, or a vertical engine found it. */
function inCategory(cat, r) {
    if (!cat) return false;
    const c = CATEGORIES[cat];
    const h = hostOf(r.url);
    if ((r.engines || []).some((e) => c.verticals.includes(e))) return true;
    if (c.sites.some((s) => h === s || h.endsWith(`.${s}`))) return true;
    return c.match ? Boolean(c.match(h, String(r.url || ''))) : false;
}

/**
 * The category's pages first (a stable partition, when at least two are on the list); for news, the last month's
 * pages before older ones. Never drops a result: the caller's limit cuts.
 */
function rankForCategory(cat, rows, now = Date.now()) {
    if (!cat || !CATEGORIES[cat]) return rows;
    let out = rows;
    const mine = out.filter((r) => inCategory(cat, r));
    if (mine.length >= 2) out = [...mine, ...out.filter((r) => !mine.includes(r))];
    if (CATEGORIES[cat].newest) {
        const recent = (r) => { const t = Date.parse(r.published || ''); return Number.isFinite(t) && now - t <= 31 * 86400000; };
        const fresh = out.filter(recent);
        if (fresh.length >= 2) out = [...fresh, ...out.filter((r) => !fresh.includes(r))];
    }
    return out;
}

function phrasesOf(list, name) {
    if (list == null) return [];
    if (!Array.isArray(list) || list.length > 5 || list.some((x) => typeof x !== 'string' || !x.trim() || x.length > 100)) {
        throw invalid(`${name} must be a list of at most 5 phrases of 1–100 characters`);
    }
    return [...new Set(list.map((x) => x.trim().toLowerCase()))];
}
/** Does the result's text (title, snippet, passages, page) contain every phrase / none of them? */
function textOf(r) { return `${r.title || ''}\n${r.snippet || ''}\n${r.excerpt || ''}\n${(r.highlights || []).join('\n')}\n${r._page || ''}`.toLowerCase(); }
const passesText = (r, include, exclude) => {
    const t = textOf(r);
    return include.every((p) => t.includes(p)) && !exclude.some((p) => t.includes(p));
};

/** highlights / text: true or { max_characters }, within the field's bounds. */
function budgetOf(v, name, { def, min, max }) {
    if (v == null || v === false) return null;
    if (v === true) return { max: def };
    if (typeof v !== 'object' || Array.isArray(v)) throw invalid(`${name} must be true or { "max_characters": ${min}–${max} }`);
    for (const k of Object.keys(v)) if (k !== 'max_characters') throw invalid(`${name}: "${String(k).slice(0, 40)}" is not a setting (max_characters)`);
    const n = v.max_characters == null ? def : v.max_characters;
    if (!Number.isInteger(n) || n < min || n > max) throw invalid(`${name}.max_characters must be ${min}–${max}`);
    return { max: n };
}
function summaryOf(v) {
    if (v == null || v === false) return null;
    if (v === true) return { query: null, schema: null };
    if (typeof v !== 'object' || Array.isArray(v)) throw invalid('summary must be true or { "query": "…", "schema": { … } }');
    for (const k of Object.keys(v)) if (!['query', 'schema'].includes(k)) throw invalid(`summary: "${String(k).slice(0, 40)}" is not a setting (query, schema)`);
    if (v.query != null && (typeof v.query !== 'string' || !v.query.trim() || v.query.length > 500)) throw invalid('summary.query must be 1–500 characters');
    if (v.schema != null && (typeof v.schema !== 'object' || Array.isArray(v.schema) || JSON.stringify(v.schema).length > 4000)) throw invalid('summary.schema must be a JSON schema of at most 4 KB');
    return { query: v.query ? v.query.trim() : null, schema: v.schema || null };
}

const QUESTION_TYPES = ['yes_no', 'choice', 'score', 'number', 'text'];
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** decisions, checked: { prompt, questions: [{ name, type, instructions, criteria }] } (at most 20 questions). */
function decisionsOf(d) {
    if (d == null) return null;
    if (typeof d !== 'object' || Array.isArray(d)) throw invalid('decisions must be { "questions": { "name": { "type": "yes_no", "instructions": "…" } } }');
    for (const k of Object.keys(d)) if (!['prompt', 'questions'].includes(k)) throw invalid(`decisions: "${String(k).slice(0, 40)}" is not a setting (prompt, questions)`);
    if (d.prompt != null && (typeof d.prompt !== 'string' || d.prompt.length > 2000)) throw invalid('decisions.prompt must be at most 2000 characters');
    const qs = d.questions;
    if (!qs || typeof qs !== 'object' || Array.isArray(qs) || !Object.keys(qs).length || Object.keys(qs).length > 20) throw invalid('decisions.questions must name 1–20 questions');
    const questions = [];
    for (const [name, q] of Object.entries(qs)) {
        if (!NAME.test(name)) throw invalid(`decisions: "${String(name).slice(0, 40)}" must be a name of letters, digits and _ (up to 40)`);
        if (!q || typeof q !== 'object' || Array.isArray(q)) throw invalid(`decisions.${name} must be { "type", "instructions" }`);
        if (!QUESTION_TYPES.includes(q.type)) throw invalid(`decisions.${name}.type must be one of ${QUESTION_TYPES.join(', ')}`);
        if (typeof q.instructions !== 'string' || !q.instructions.trim() || q.instructions.length > 1000) throw invalid(`decisions.${name}.instructions must be 1–1000 characters`);
        let criteria = null;
        if (q.type === 'choice') {
            const c = q.criteria;
            if (!c || typeof c !== 'object' || Array.isArray(c) || Object.keys(c).length < 2 || Object.keys(c).length > 10) throw invalid(`decisions.${name}.criteria must name 2–10 options, each with what it means`);
            for (const [k, why] of Object.entries(c)) {
                if (!/^[A-Za-z0-9_]{1,40}$/.test(k) || k === 'unknown') throw invalid(`decisions.${name}.criteria: "${String(k).slice(0, 40)}" must be a short name (not "unknown")`);
                if (typeof why !== 'string' || why.length > 300) throw invalid(`decisions.${name}.criteria.${k} must say what it means in up to 300 characters`);
            }
            criteria = { ...c };
        } else if (q.type === 'score') {
            const c = q.criteria;
            if (!Array.isArray(c) || c.length < 2 || c.length > 10 || c.some((x) => typeof x !== 'string' || !x.trim() || x.length > 300)) throw invalid(`decisions.${name}.criteria must be 2–10 levels, lowest first`);
            criteria = c.slice();
        } else if (q.criteria != null) throw invalid(`decisions.${name}.criteria is for choice and score questions`);
        questions.push({ name, type: q.type, instructions: q.instructions.trim(), criteria });
    }
    return { prompt: d.prompt ? d.prompt.trim() : null, questions };
}

/** The JSON schema the model answers decisions in. */
function decisionsSchema(dec, nSources) {
    const props = {};
    for (const q of dec.questions) {
        const value = q.type === 'yes_no' ? { type: 'string', enum: ['yes', 'no', 'unknown'] }
            : q.type === 'choice' ? { type: 'string', enum: [...Object.keys(q.criteria), 'unknown'] }
            : q.type === 'score' ? { type: ['integer', 'null'], minimum: 0, maximum: q.criteria.length - 1 }
            : q.type === 'number' ? { type: ['number', 'null'] }
            : { type: ['string', 'null'], maxLength: 1000 };
        props[q.name] = { type: 'object', required: ['value', 'confidence'], properties: {
            value, confidence: { type: 'number', minimum: 0, maximum: 1 },
            ...(q.type === 'choice' || q.type === 'score' || q.type === 'yes_no' ? { probabilities: { type: 'object' } } : {}),
            cited: { type: 'array', items: { type: 'integer', minimum: 1, maximum: Math.max(1, nSources) }, maxItems: 10 },
            reason: { type: 'string', maxLength: 400 },
        } };
    }
    return { type: 'object', required: ['answers'], properties: { answers: { type: 'object', required: dec.questions.map((q) => q.name), properties: props } } };
}

/** How a question reads to the model. */
function questionText(q) {
    if (q.type === 'yes_no') return `- ${q.name} (yes, no, or unknown when the sources do not settle it): ${q.instructions}`;
    if (q.type === 'choice') return `- ${q.name} (one of: ${Object.entries(q.criteria).map(([k, v]) => `${k} = ${v}`).join('; ')}; or unknown): ${q.instructions}`;
    if (q.type === 'score') return `- ${q.name} (a level 0–${q.criteria.length - 1}: ${q.criteria.map((v, i) => `${i} = ${v}`).join('; ')}; null when unknown): ${q.instructions}`;
    if (q.type === 'number') return `- ${q.name} (a number, null when unknown): ${q.instructions}`;
    return `- ${q.name} (a short text, null when unknown): ${q.instructions}`;
}

const clamp01 = (x) => (Number.isFinite(Number(x)) ? Math.min(1, Math.max(0, Number(x))) : null);
/** The model's answers, checked: every value one the question allows, probabilities that add up, sources that exist. */
function decisionsAnswers(dec, json, pool) {
    const got = (json && json.answers && typeof json.answers === 'object') ? json.answers : {};
    const answers = {};
    for (const q of dec.questions) {
        const a = got[q.name] && typeof got[q.name] === 'object' ? got[q.name] : {};
        let value = a.value === undefined ? null : a.value;
        const options = q.type === 'yes_no' ? ['yes', 'no', 'unknown'] : q.type === 'choice' ? [...Object.keys(q.criteria), 'unknown'] : null;
        if (options && !options.includes(value)) value = 'unknown';
        if (q.type === 'score' && !(Number.isInteger(value) && value >= 0 && value < q.criteria.length)) value = null;
        if (q.type === 'number') value = plainNumber(value);   // " ", "", true or [] is unknown (null), never 0 or 1
        if (q.type === 'text' && value != null) value = String(value).slice(0, 1000);
        let probabilities = null;
        if (a.probabilities && typeof a.probabilities === 'object' && (options || q.type === 'score')) {
            const keys = options ? options.filter((k) => k !== 'unknown') : q.criteria.map((_, i) => String(i));
            const raw = keys.map((k) => Math.max(0, Number(a.probabilities[k]) || 0));
            const sum = raw.reduce((x, y) => x + y, 0);
            if (sum > 0) probabilities = Object.fromEntries(keys.map((k, i) => [k, Math.round((raw[i] / sum) * 1000) / 1000]));
        }
        const cited = [...new Set((Array.isArray(a.cited) ? a.cited : []).filter((n) => Number.isInteger(n) && n >= 1 && n <= pool.length))].sort((x, y) => x - y);
        answers[q.name] = {
            type: q.type, value, confidence: clamp01(a.confidence) == null ? 0 : clamp01(a.confidence),
            ...(probabilities ? { probabilities } : {}),
            ...(q.type === 'score' ? { legend: Object.fromEntries(q.criteria.map((v, i) => [String(i), v])) } : {}),
            citations: cited.map((n) => ({ n, title: pool[n - 1].title, url: pool[n - 1].url })),
            ...(typeof a.reason === 'string' && a.reason.trim() ? { reason: a.reason.trim().slice(0, 400) } : {}),
        };
    }
    return { answers };
}

/** Structured output with its grounding: the object under value, and which sources back each field. */
function groundedSchema(schema, nSources) {
    return { type: 'object', required: ['value'], properties: {
        value: schema,
        grounding: { type: 'array', maxItems: 100, items: { type: 'object', required: ['field', 'cited'], properties: {
            field: { type: 'string', maxLength: 200 },
            cited: { type: 'array', items: { type: 'integer', minimum: 1, maximum: Math.max(1, nSources) }, maxItems: 10 },
            confidence: { type: 'number', minimum: 0, maximum: 1 },
        } } },
    } };
}
/** → { structured, grounding } from what the model wrote (a model that answered the bare object still counts). */
function groundedOf(json, pool) {
    if (!json || typeof json !== 'object') return { structured: null, grounding: [] };
    const wrapped = Object.prototype.hasOwnProperty.call(json, 'value') && (Array.isArray(json.grounding) || Object.keys(json).every((k) => ['value', 'grounding'].includes(k)));
    const structured = wrapped ? json.value : json;
    const grounding = (wrapped && Array.isArray(json.grounding) ? json.grounding : []).filter((g) => g && typeof g.field === 'string').slice(0, 100).map((g) => {
        const cited = [...new Set((Array.isArray(g.cited) ? g.cited : []).filter((n) => Number.isInteger(n) && n >= 1 && n <= pool.length))].sort((x, y) => x - y);
        return { field: g.field.slice(0, 200), citations: cited.map((n) => ({ n, title: pool[n - 1].title, url: pool[n - 1].url })), ...(clamp01(g.confidence) != null ? { confidence: clamp01(g.confidence) } : {}) };
    });
    return { structured, grounding };
}

/** A query for pages like this one without a model: its title, then its first words that are not its site's name. */
function similarQueryOf(page) {
    const title = String(page.title || '').replace(/\s*[|·–—-]\s*[^|·–—-]{1,40}$/, '').trim();
    const body = String(page.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    return (title || body).slice(0, 200);
}

module.exports = {
    CATEGORIES, CATEGORY_NAMES, inCategory, rankForCategory, phrasesOf, passesText, budgetOf, summaryOf,
    QUESTION_TYPES, decisionsOf, decisionsSchema, questionText, decisionsAnswers, groundedSchema, groundedOf, similarQueryOf, hostOf,
};
