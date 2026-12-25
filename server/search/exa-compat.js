'use strict';
/**
 * Exa-compatible search (12-04, the owner: "Even implement [Exa]"): Exa's own SDKs and any code written for Exa's API
 * work against Exchange by changing the base URL to https://api.openvibe.exchange/exa (exa-js: new Exa(key, base);
 * exa-py: Exa(api_key, base_url=…)). The key is an Exchange key, sent as Exa sends it (x-api-key) or as a Bearer token.
 *
 *   POST /exa/search       Exa's search body → search v2 (our engines, fused), Exa's response shape
 *   POST /exa/findSimilar  { url, … } → search v2's similar_to
 *   POST /exa/contents     { urls | ids, text, highlights, summary, maxAgeHours, subpages, extras, snapshotAsOf } → /v1/contents
 *   POST /exa/answer       { query, text, outputSchema, systemPrompt } → search v2 with a sourced answer
 *
 * Shapes follow exa-js 2.30.0's types (results with id, url, title, publishedDate, author, text, highlights, summary;
 * costDollars.total; statuses; output.content and output.grounding). A field we do not have is ignored and named in
 * `warnings` (code IGNORED_FIELD), as Exa names the fields it ignores; nothing is silently dropped.
 *
 * Money: each call is held and settled on the Exchange key at what it really cost (as the same /v1 call would be);
 * with a person's own sign-in it runs on free engines only.
 */
const { AiError } = require('../util');
const { settledCharge, chargeOf, LATE } = require('./late-read');   // a search's charge once the paid work it gave up on has ended

const TYPES = { instant: 'instant', lite: 'instant', fast: 'fast', keyword: 'fast', auto: 'fast', neural: 'standard', hybrid: 'standard', 'deep-lite': 'standard', deep: 'deep', 'deep-reasoning': 'deep' };
const CATEGORY = { company: 'company', people: 'people', news: 'news', 'research paper': 'research', publication: 'research', pdf: 'pdf', 'financial report': 'financial', 'personal site': 'personal_site', github: 'code', tweet: null };
const QTYPE = { noul: 'yes_no', yes_no: 'yes_no', choice: 'choice', score: 'score', number: 'number', text: 'text' };
const confidenceWord = (c) => (c == null ? 'medium' : c >= 0.75 ? 'high' : c >= 0.4 ? 'medium' : 'low');
const day = (s) => { const t = Date.parse(String(s || '')); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null; };
const bad = (m) => new AiError(400, 'exa.invalid', m);

function warnings() {
    const list = [];
    return { list, ignore: (path, why) => list.push({ code: 'IGNORED_FIELD', path, message: why || `${path} is not supported here and was ignored` }) };
}

/** Exa's contents options (inside search, or a /contents body) → ours. */
function contentsOf(c, w, at = 'contents') {
    const out = {};
    if (!c || typeof c !== 'object') return out;
    const chars = (o, key) => (o && typeof o === 'object' && Number.isFinite(o[key]) ? { max_characters: o[key] } : true);
    if (c.text) {
        out.text = chars(c.text, 'maxCharacters');
        if (out.text !== true) out.text.max_characters = Math.max(200, Math.min(50000, out.text.max_characters));
        for (const k of ['includeHtmlTags', 'verbosity', 'includeSections', 'excludeSections']) if (c.text && c.text[k] != null) w.ignore(`${at}.text.${k}`);
    }
    if (c.highlights) {
        const h = typeof c.highlights === 'object' ? c.highlights : {};
        out.highlights = { ...(Number.isFinite(h.maxCharacters) ? { max_characters: Math.max(100, Math.min(8000, h.maxCharacters)) } : {}), ...(typeof h.query === 'string' && h.query.trim() ? { query: h.query.slice(0, 500) } : {}) };
        if (!Object.keys(out.highlights).length) out.highlights = true;
        for (const k of ['numSentences', 'highlightsPerUrl', 'dynamic']) if (h[k] != null) w.ignore(`${at}.highlights.${k}`);
    }
    if (c.summary) {
        const s = typeof c.summary === 'object' ? c.summary : {};
        out.summary = { ...(typeof s.query === 'string' && s.query.trim() ? { query: s.query.slice(0, 500) } : {}), ...(s.schema && typeof s.schema === 'object' ? { schema: s.schema } : {}) };
        if (!Object.keys(out.summary).length) out.summary = true;
    }
    // On /contents, livecrawl "always" means read it now (max_age_hours 0); elsewhere it is not ours.
    for (const k of ['livecrawl', 'livecrawlTimeout', 'context', 'filterEmptyResults']) if (c[k] != null && !(k === 'livecrawl' && at === '' && c[k] === 'always')) w.ignore(`${at}.${k}`);
    return out;
}

/** Exa's search body → search v2's. */
function searchBody(b, w, { similar = false } = {}) {
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('the body must be a JSON object');
    const out = {};
    if (similar) {
        if (typeof b.url !== 'string' || !/^https?:\/\//i.test(b.url)) throw bad('url must be a web address');
        out.similar_to = b.url.replace(/^http:/i, 'https:');
        if (b.excludeSourceDomain) { try { out.exclude_domains = [new URL(out.similar_to).hostname.replace(/\.$/, '').replace(/^www\./, '')]; } catch { /* checked above */ } }
    } else {
        if (typeof b.query !== 'string' || !b.query.trim()) throw bad('query is required');
        if (b.query.length > 500) throw bad('query must be at most 500 characters here');
        out.q = b.query.trim();
    }
    const type = b.type == null ? 'auto' : String(b.type);
    out.depth = TYPES[type] || 'fast';
    if (!TYPES[type]) w.ignore('type', `type "${type.slice(0, 40)}" is not known here; searched as auto`);
    if (b.numResults != null) out.limit = Math.max(1, Math.min(50, Math.floor(Number(b.numResults)) || 10));
    for (const [from, to] of [['includeDomains', 'include_domains'], ['excludeDomains', 'exclude_domains']]) {
        if (!Array.isArray(b[from]) || !b[from].length) continue;
        out[to] = [...(out[to] || []), ...b[from].map(String)].slice(0, 20);
        if (b[from].length > 20) w.ignore(`${from}[20:]`, `only the first 20 of ${from} are used here`);
    }
    if (b.startPublishedDate) out.from = day(b.startPublishedDate);
    if (b.endPublishedDate) out.to = day(b.endPublishedDate);
    if (b.category != null) {
        const c = CATEGORY[String(b.category)];
        if (c) out.category = c; else w.ignore('category', `category "${String(b.category).slice(0, 40)}" is not one we search by; searched without it`);
    }
    if (Array.isArray(b.includeText) && b.includeText.length) out.include_text = b.includeText.map(String).slice(0, 5);
    if (Array.isArray(b.excludeText) && b.excludeText.length) out.exclude_text = b.excludeText.map(String).slice(0, 5);
    const goal = [b.objective, b.systemPrompt].filter((x) => typeof x === 'string' && x.trim()).join('\n').slice(0, 1000);
    if (goal) out.objective = goal;
    if (Array.isArray(b.additionalQueries) && b.additionalQueries.length) out.queries = b.additionalQueries.map(String).filter((q) => q.trim()).slice(0, 5);
    if (b.outputSchema && typeof b.outputSchema === 'object') {
        if (b.outputSchema.type === 'text') out.output = 'answer';
        else if (b.outputSchema.type === 'object') { out.output = 'structured'; out.schema = b.outputSchema; }
    }
    if (b.decisions && typeof b.decisions === 'object' && b.decisions.questions && typeof b.decisions.questions === 'object') {
        const questions = {};
        for (const [name, q] of Object.entries(b.decisions.questions)) {
            if (!q || typeof q !== 'object') continue;
            const type = QTYPE[q.type];
            if (!type) { w.ignore(`decisions.questions.${name}`, `type "${String(q.type).slice(0, 20)}" is not one we answer`); continue; }
            questions[name] = { type, instructions: String(q.instructions || ''), ...(q.criteria != null && (type === 'choice' || type === 'score') ? { criteria: q.criteria } : {}) };
        }
        if (Object.keys(questions).length) out.decisions = { ...(typeof b.decisions.prompt === 'string' ? { prompt: b.decisions.prompt } : {}), questions };
    }
    Object.assign(out, contentsOf(b.contents, w));
    if (b.contents && (b.contents.subpages || b.contents.extras || b.contents.maxAgeHours != null)) w.ignore('contents.subpages', 'subpages, extras and maxAgeHours are for /contents here');
    for (const k of ['userLocation', 'moderation', 'flags', 'userIdentifier', 'startCrawlDate', 'endCrawlDate', 'useAutoprompt']) if (b[k] != null) w.ignore(k);
    return out;
}

/** One of our results → Exa's. */
function resultOf(r) {
    return {
        id: r.url, url: r.url, title: r.title || null,
        ...(r.published ? { publishedDate: new Date(Date.parse(r.published) || Date.now()).toISOString() } : {}),
        ...(r.author ? { author: r.author } : {}),
        ...(Number.isFinite(r.score) ? { score: r.score } : {}),
        ...(r.image || r.thumbnail ? { image: r.image || r.thumbnail } : {}),
        ...(r.text != null ? { text: r.text } : {}),
        ...(Array.isArray(r.highlights) ? { highlights: r.highlights, highlightScores: r.highlights.map((_, i) => Math.round((1 - i * 0.1) * 1000) / 1000) } : {}),
        ...(r.summary != null ? { summary: typeof r.summary === 'string' ? r.summary : JSON.stringify(r.summary) } : {}),
        ...(Array.isArray(r.links) || Array.isArray(r.images) ? { extras: { ...(Array.isArray(r.links) ? { links: r.links.map((l) => (typeof l === 'string' ? l : l.url)) } : {}), ...(Array.isArray(r.images) ? { imageLinks: r.images.map((l) => (typeof l === 'string' ? l : l.url)) } : {}) } } : {}),
        ...(Array.isArray(r.subpages) ? { subpages: r.subpages.map(resultOf) } : {}),
    };
}

function createExaCompat({ db, search, keys = null, CHARGE, now = () => Date.now(), log = console }) {
    /** A call as its own /v1 request would run: held on the key at its plan's ceiling, settled at what it cost. */
    async function run(kind, body, { owner, keyId }) {
        const key = keyId && keys ? await db.prepare('SELECT * FROM exchange_api_keys WHERE id = ?').get(keyId) : null;
        if (!key) {
            if (kind === 'web') body.free_only = true;
            return kind === 'contents' ? search.contents({ ...body, max_cost_usd: 0 }, { subject: owner }) : search.search('web', body, { subject: owner });
        }
        const plan = await search.prepare(kind, body, { subject: owner });
        const hold = plan.ceiling > 0 ? await keys.reserve(key, `search:/exa/${kind === 'contents' ? 'contents' : 'search'}`, false, plan.ceiling, true) : null;
        let from = null;
        try {
            const out = kind === 'contents'
                ? await search.contents(body, { subject: owner, plan, ...(hold ? { budget: hold.amount } : {}) })
                : await search.search('web', body, { subject: owner, plan, ...(hold ? { budget: hold.amount } : {}) });
            from = out;
            return out;
        } catch (err) {
            from = err;
            throw err;
        } finally {
            // Paid work the search gave up on that still runs: the hold settles once it has ended, after the answer.
            if (hold && from && from[LATE]) settledCharge(from, CHARGE).then((cost) => hold.settle({ cost_usd: cost })).catch((e) => log.error(`[exa] settle: ${e.message}`));
            else if (hold) await hold.settle({ cost_usd: chargeOf(from, CHARGE) });
        }
    }
    const requestId = (out) => (out && out.receipt && out.receipt.id) || `req_${now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
    const cost = (out) => ({ total: Math.round((Number(out && out.receipt && out.receipt.cost_usd) || Number(out && out[CHARGE]) || 0) * 1e6) / 1e6 });

    async function searchCall(body, who, { similar = false } = {}) {
        const w = warnings();
        const ours = searchBody(body, w, { similar });
        const started = now();
        const out = await run('web', ours, who);
        const res = { requestId: requestId(out), resolvedSearchType: ours.depth === 'deep' ? 'deep' : ours.depth === 'standard' ? 'neural' : ours.depth, results: (out.results || []).map(resultOf), costDollars: cost(out), searchTime: now() - started };
        if (out.answer || out.structured !== undefined) {
            res.output = out.answer
                ? { content: out.answer.text, grounding: [{ field: 'content', citations: (out.answer.citations || []).map((c) => ({ url: c.url, title: c.title })), confidence: 'medium' }] }
                : { content: out.structured, grounding: (out.grounding || []).map((g) => ({ field: g.field, citations: (g.citations || []).map((c) => ({ url: c.url, title: c.title })), confidence: confidenceWord(g.confidence) })) };
        }
        if (out.decisions) res.decisions = out.decisions;
        if (w.list.length) res.warnings = w.list;
        return res;
    }

    async function contentsCall(b, who) {
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('the body must be a JSON object');
        const w = warnings();
        const urls = Array.isArray(b.urls) ? b.urls : Array.isArray(b.ids) ? b.ids : typeof b.urls === 'string' ? [b.urls] : null;
        if (!urls || !urls.length) throw bad('urls must name at least one page');
        if (urls.length > 20) throw bad('at most 20 urls a call here');
        const ours = { urls: urls.map((u) => String(u).replace(/^http:/i, 'https:')), ...contentsOf(b, w, '') };
        if (!ours.text && !ours.highlights && !ours.summary) ours.text = true;
        if (b.maxAgeHours != null) ours.max_age_hours = Math.max(-1, Math.min(8760, Math.floor(Number(b.maxAgeHours))));
        else if (b.livecrawl === 'always') ours.max_age_hours = 0;
        if (Number.isFinite(b.subpages)) ours.subpages = Math.max(0, Math.min(10, b.subpages));
        if (b.subpageTarget) ours.subpage_target = (Array.isArray(b.subpageTarget) ? b.subpageTarget : [b.subpageTarget]).map(String).slice(0, 5);
        if (b.extras && typeof b.extras === 'object') {
            if (Number.isFinite(b.extras.links)) ours.links = Math.max(0, Math.min(100, b.extras.links));
            if (Number.isFinite(b.extras.imageLinks)) ours.images = Math.max(0, Math.min(50, b.extras.imageLinks));
        }
        if (b.snapshotAsOf) ours.as_of = String(b.snapshotAsOf).slice(0, 40);
        const out = await run('contents', ours, who);
        const statuses = (out.statuses || []).map((s) => ({ id: s.url, status: s.status === 'ok' ? 'success' : 'error', source: 'crawled', ...(s.status === 'ok' ? {} : { error: { tag: s.reason || 'CRAWL_ERROR', httpStatusCode: null } }) }));
        return { requestId: requestId(out), results: (out.results || []).map(resultOf), statuses, costDollars: cost(out), ...(w.list.length ? { warnings: w.list.map((x) => ({ ...x, path: x.path.replace(/^\./, '') })) } : {}) };
    }

    async function answerCall(b, who) {
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw bad('the body must be a JSON object');
        if (b.stream) throw bad('stream is not supported on /exa/answer here: ask without it, or use POST /v1/search with "stream": true');
        if (typeof b.query !== 'string' || !b.query.trim()) throw bad('query is required');
        if (b.query.length > 500) throw bad('query must be at most 500 characters here');
        const ours = { q: b.query.trim(), depth: 'standard', ...(b.outputSchema && typeof b.outputSchema === 'object' ? { output: 'structured', schema: b.outputSchema } : { output: 'answer' }), ...(b.text ? { text: { max_characters: 4000 } } : {}) };
        if (typeof b.systemPrompt === 'string' && b.systemPrompt.trim()) ours.objective = b.systemPrompt.slice(0, 1000);
        const out = await run('web', ours, who);
        const byUrl = new Map((out.results || []).map((r) => [r.url, r]));
        const cites = out.answer ? out.answer.citations || [] : [...new Map((out.grounding || []).flatMap((g) => g.citations || []).map((c) => [c.url, c])).values()];
        return {
            requestId: requestId(out),
            answer: out.answer ? out.answer.text : out.structured,
            citations: cites.map((c) => resultOf({ ...(byUrl.get(c.url) || {}), url: c.url, title: c.title || (byUrl.get(c.url) || {}).title })).map((r) => (b.text ? r : (({ text, highlights, highlightScores, ...rest }) => rest)(r))),
            costDollars: cost(out),
        };
    }
    return { search: (b, who) => searchCall(b, who), findSimilar: (b, who) => searchCall(b, who, { similar: true }), contents: contentsCall, answer: answerCall };
}

/** An error the way Exa's API answers one: { requestId, error, tag } with the HTTP status. */
function exaError(res, err) {
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    const http = status === 422 ? 400 : status;
    res.status(http).json({ requestId: `req_${Date.now().toString(36)}`, error: String((err && err.message) || 'the request failed').slice(0, 500), tag: String((err && err.code) || 'INTERNAL_ERROR').toUpperCase().replace(/[^A-Z0-9]+/g, '_') });
}

module.exports = { createExaCompat, searchBody, contentsOf, resultOf, exaError, TYPES };
