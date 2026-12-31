'use strict';
/**
 * The OpenVibe.Exchange MCP server (design EXCHANGE-REMAKE-2026-11-06, "For builders", item 7): the tools an MCP
 * client (Claude Desktop, Cursor, an agent) uses to pick a model and run a completion on the person's own account.
 *
 * It speaks MCP over stdio in bin/openvibe-exchange-mcp.js and calls the public Exchange API with the person's
 * Network token (OPENVIBE_EXCHANGE_TOKEN, sent as a Bearer, never printed or logged):
 *
 *   exchange_models  GET /api/v1/exchange/catalog -- the live catalog: price in/out, measured p50/p95, uptime
 *   exchange_chat    POST /v1/chat/completions -- the person's allowance, or their own stored provider key when the
 *                    request names a provider (x-openvibe-credential), exactly as the SDK's buyer side does
 *   exchange_usage   GET /api/v1/exchange/me/usage -- the person's own requests, tokens and spend by day and model
 *   exchange_search  POST /v1/search -- search v2 (plan AD.34): a depth (instant, fast, standard, deep), up to five more
 *                    queries merged and deduplicated, a sourced answer or JSON shaped by a schema, sites and a date
 *   exchange_fetch   POST /v1/fetch -- one public page as text, for reading a result in full
 *   exchange_find     POST /v1/find     -- what a link, a photo or words are about: facts, and the pages that agree
 *   exchange_contents POST /v1/contents -- up to 20 pages at once: text, key passages, summaries, links, a past version
 *   exchange_research POST /v1/search/research -- instructions in, a cited report (or a filled schema) out; waits for
 *                    it up to wait_s, else answers the run's id to read later with { id }
 *   exchange_list    POST /v1/search/lists -- a list found on the web (or your own names), each checked against
 *                    conditions with its sources, columns filled; waits like exchange_research
 *                    (12-04: Exa's MCP tools, web search, contents, research and Websets, all here)
 *
 * The server never stores a key, a prompt or an answer, and it does not answer a tool call without a token: a
 * missing token is refused before any request, and a 401 from the Exchange is refused back as the tool's error.
 */
const { CATEGORY_NAMES } = require('../search/extras');
const { findBody } = require('../search/find-profiles');
const pkg = require('../../package.json');

const MCP_PROTOCOL = '2024-11-05';
const DEFAULT_BASE = 'https://api.openvibe.exchange';
const DEFAULT_TIMEOUT_MS = 30000;
const CHAT_TIMEOUT_MS = 180000;
// Search waits as long as the Exchange page does for each depth, plus a margin (Exchange server/http/search.js).
const SEARCH_TIMEOUT_MS = { instant: 20000, fast: 25000, standard: 50000, deep: 60000 };
const DEPTHS = ['instant', 'fast', 'standard', 'deep'];
const OUTPUTS = ['results', 'answer', 'structured'];
const FETCH_TIMEOUT_MS = 45000;
// tools/list waits this long for the Exchange finder's profiles (GET /v1/find/profiles), else lists the built-in ones.
const PROFILES_TIMEOUT_MS = 5000;
const PROFILE_ID = /^[a-z][a-z0-9_]{0,39}$/;
const FETCH_TEXT_MAX = 60000;
const MAX_BODY = 8 * 1024 * 1024;
const MAX_MESSAGES = 200;
const MAX_CONTENT = 200000;

class McpError extends Error {
    constructor(message, code = 'exchange.error') { super(message); this.name = 'McpError'; this.code = code; }
}

const text = (s) => String(s == null ? '' : s);

/** The error the Exchange answered, without ever echoing the token. */
function apiError(status, body) {
    const detail = body && (body.detail || (body.error && body.error.message) || body.title);
    if (status === 401) return new McpError('the Exchange refused the token (401): make a new Network developer key and set OPENVIBE_EXCHANGE_TOKEN', 'auth.refused');
    if (status === 403) return new McpError(`the Exchange refused this token (403${detail ? `: ${text(detail)}` : ''})`, 'auth.refused');
    return new McpError(`the Exchange answered HTTP ${status}${detail ? `: ${text(detail)}` : ''}`, 'exchange.error');
}

/** The tools, with the JSON schemas an MCP client shows. */
const TOOLS = [
    {
        name: 'exchange_models',
        description: 'List the models OpenVibe.Exchange can run right now, with the live price (USD per million tokens, in and out), measured p50/p95 latency in ms, uptime (0-1), health and the provider data policy. Optional query and kind (chat, embedding, stt, image) filter the list. Public: no token is needed for this read.',
        inputSchema: {
            type: 'object', properties: {
                query: { type: 'string', description: 'Only models whose slug, name or family contains this text' },
                kind: { type: 'string', enum: ['chat', 'embedding', 'stt', 'image'], description: 'Only models of this kind' },
                limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many models to return (default 25)' },
            },
        },
    },
    {
        name: 'exchange_chat',
        description: "Run one chat completion on the person's OpenVibe.Exchange account: the person's daily free allowance or their Vibes, or their own stored provider key when `credential` names the provider. Returns the OpenAI-shaped answer and the receipt (x_openvibe). The prompt and the answer are not stored by the MCP server.",
        inputSchema: {
            type: 'object', required: ['model', 'messages'], properties: {
                model: { type: 'string', description: 'A model id (deepseek/deepseek-flash), openvibe/auto, or @preset/<name>' },
                messages: {
                    type: 'array', minItems: 1, maxItems: MAX_MESSAGES,
                    items: { type: 'object', required: ['role', 'content'], properties: {
                        role: { type: 'string', enum: ['system', 'user', 'assistant', 'tool'] },
                        content: { type: 'string' },
                    } },
                },
                max_tokens: { type: 'integer', minimum: 1, maximum: 32768, description: 'Default 512' },
                temperature: { type: 'number', minimum: 0, maximum: 2 },
                credential: { type: 'string', description: "A provider whose key the person stored on OpenVibe (for example deepseek), instead of the router's own capacity" },
            },
        },
    },
    {
        name: 'exchange_search',
        description: "Search the live web through OpenVibe.Exchange on the person's account. depth: instant (one engine, about 1 s), fast (two engines merged, the default), standard (three engines, rewritten queries, the best pages read for the passage that answers), deep (plus a second round for what is missing). output: results (a merged, deduplicated list; each result names the engines that agreed), answer (a short answer citing [n] results), structured (JSON shaped by `schema`, from the sources only). Cost is held up front and capped by max_cost_usd; the receipt says what was charged. To spend less: max_time_ms answers with what was found by then (charged only what ran), free_only uses only engines that cost nothing, steps turns a depth's rewrites, second round and page reads up or down. OpenVibe's own index (deals, jobs, tours, reviews, the network's pages) is searched alongside for free, and the same search again within minutes is answered free from memory. Also: category (news, tech_news, research, company, people, code, financial, pdf, security, personal_site, podcast) aims the search at that kind of page and its free indexes; highlights / text / summary add each result's answering passages, page text or a summary; include_text / exclude_text keep or drop pages by phrase; from / to bound the dates; objective says what the search is for; similar_to finds pages like a page; decisions answers typed questions (yes_no, choice, score, number, text) about what was found, with a confidence and sources; structured output names the sources behind each field (grounding).",
        inputSchema: {
            type: 'object', properties: {
                q: { type: 'string', maxLength: 500, description: 'The question or query' },
                queries: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 500 }, description: 'Up to 5 more queries searched with q and merged into one list' },
                depth: { type: 'string', enum: DEPTHS, description: 'How hard to look (default fast)' },
                output: { type: 'string', enum: OUTPUTS, description: 'results (default), answer or structured' },
                schema: { type: 'object', description: 'For output structured: the JSON schema the answer must fit' },
                include_domains: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'Only results from these sites (example.com)' },
                exclude_domains: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'Never results from these sites' },
                from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Nothing published before this day, YYYY-MM-DD' },
                limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many results (each depth has its own default)' },
                max_cost_usd: { type: 'number', minimum: 0, description: 'Never spend more than this on the call' },
                max_time_ms: { type: 'integer', minimum: 300, maximum: 120000, description: 'Answer with what was found by then; nothing new starts after it, and only what ran is charged' },
                free_only: { type: 'boolean', description: 'Only engines and page readers that cost nothing (the model steps still run when asked)' },
                steps: {
                    type: 'object', description: "Change the depth's steps", properties: {
                        rewrites: { type: 'integer', minimum: 0, maximum: 5, description: 'Rewritten queries' },
                        second_round: { type: 'integer', minimum: 0, maximum: 5, description: 'Follow-up searches for what is missing' },
                        pages_read: { type: 'integer', minimum: 0, maximum: 10, description: 'Top pages read for the passage that answers' },
                        rerank: { type: 'boolean', description: 'Order the top results by meaning' },
                    },
                },
                model: { type: 'string', maxLength: 100, description: 'For output answer or structured, summary or decisions: the model to prefer (e.g. deepseek/deepseek-flash)' },
                category: { type: 'string', enum: CATEGORY_NAMES, description: 'Aim at one kind of page: its sites, its words and its free index (research: OpenAlex; tech_news: Hacker News; security: NVD), its pages first' },
                highlights: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { max_characters: { type: 'integer', minimum: 100, maximum: 8000 } } }], description: "Each result's passages that answer the query (the pages are read)" },
                text: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { max_characters: { type: 'integer', minimum: 200, maximum: 20000 } } }], description: "Each read result's page text" },
                summary: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { query: { type: 'string', maxLength: 500 }, schema: { type: 'object' } } }], description: 'A short summary of each read result (or an object shaped by schema)' },
                include_text: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 100 }, description: 'Phrases every result must contain' },
                exclude_text: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 100 }, description: 'Phrases no result may contain' },
                to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Nothing published after this day, YYYY-MM-DD' },
                objective: { type: 'string', maxLength: 1000, description: 'What the search is for: which pages should rank first, what to pull from them' },
                similar_to: { type: 'string', maxLength: 2000, description: "A page's https address: find pages like it (q is then optional)" },
                decisions: { type: 'object', description: 'Typed questions about what is found: { prompt?, questions: { name: { type: yes_no | choice | score | number | text, instructions, criteria? } } } (choice: { option: meaning }; score: levels, lowest first)' },
            },
        },
    },
    {
        name: 'exchange_fetch',
        description: 'Read one public https page as plain text (for a search result worth reading in full). Free through OpenVibe egress unless the person chose a paid reader; the text is cut at 60,000 characters.',
        inputSchema: {
            type: 'object', required: ['url'], properties: {
                url: { type: 'string', maxLength: 8192, description: 'The https address' },
                max_cost_usd: { type: 'number', minimum: 0 },
            },
        },
    },
    {
        name: 'exchange_contents',
        description: 'Read up to 20 public pages at once (12-04, like Exa\'s contents): each page\'s clean text, the passages that answer a query, a short summary, its links and pictures, more pages of the same site, or the page as it was on a past date (the Internet Archive). Billed at what the reads cost.',
        inputSchema: {
            type: 'object', required: ['urls'], properties: {
                urls: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', maxLength: 2000 }, description: 'https addresses' },
                text: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { max_characters: { type: 'integer', minimum: 200, maximum: 50000 } } }], description: 'The page text (the default when nothing else is asked)' },
                highlights: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { max_characters: { type: 'integer', minimum: 100, maximum: 8000 }, query: { type: 'string', maxLength: 500 } } }], description: 'The passages that answer query' },
                summary: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { query: { type: 'string', maxLength: 500 }, schema: { type: 'object' } } }], description: 'A short summary of each page (or an object shaped by schema)' },
                query: { type: 'string', maxLength: 500, description: 'What the passages and summaries are about' },
                max_age_hours: { type: 'integer', minimum: -1, maximum: 8760, description: '0: read it now; -1: only a kept read; default 24' },
                links: { type: 'integer', minimum: 0, maximum: 100, description: 'Each page\'s links' },
                images: { type: 'integer', minimum: 0, maximum: 50, description: 'Each page\'s pictures' },
                subpages: { type: 'integer', minimum: 0, maximum: 10, description: 'More pages of the same site, followed from its links' },
                as_of: { type: 'string', maxLength: 40, description: 'A date: the page as the Internet Archive kept it then' },
                free_only: { type: 'boolean', description: 'Only page readers that cost nothing' },
                max_cost_usd: { type: 'number', minimum: 0 },
            },
        },
    },
    {
        name: 'exchange_find',
        description: 'Find out what a link, a photo or a few words are about: the thing, its facts (price, release, version, licence, tickets … by profile) and which pages say so. A fact is confirmed by the maker\'s own site or by two separate sites, else reported; differing values are all kept, and prices in two currencies are two facts. A post behind a sign-in is not read: add a photo or a few words. Use it for a product, a deal, a shoe drop, an AI model, a software release, an event or a film; use exchange_search for a plain question.',
        inputSchema: require('../search/find-profiles').BODY,
    },
    {
        name: 'exchange_research',
        description: 'Research a question on the live web (12-04, like Exa\'s Agent): questions are planned and searched with sources, gaps searched again at medium and high effort, then a report is written with every claim cited [n] (or output_schema filled, each field with its sources and confidence). It waits up to wait_s (default 120); a run still going answers its id: call again with { id } to read it. On a key it is billed at cost, never past max_cost_usd; on the person\'s own sign-in it searches free engines only.',
        inputSchema: {
            type: 'object', properties: {
                instructions: { type: 'string', maxLength: 4000, description: 'What to find out' },
                effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high'], description: 'minimal: one search; low (default): three; medium: four and a round for gaps; high: six deep searches and two rounds' },
                output_schema: { type: 'object', description: 'A JSON schema of an object to fill instead of a report' },
                max_cost_usd: { type: 'number', minimum: 0, maximum: 10 },
                id: { type: 'string', pattern: '^sres_[0-9A-Z]{26}$', description: 'Read a run already started instead' },
                wait_s: { type: 'integer', minimum: 0, maximum: 280, description: 'How long to wait for it to finish (default 120)' },
            },
        },
    },
    {
        name: 'exchange_list',
        description: 'Build a list from the web (12-04, like Exa\'s Websets): companies, people, papers, places… found by searching (or your own names in candidates), each checked against up to 5 conditions (yes, no or unknown, with the reason and sources) and up to 10 columns filled from its sources. It waits up to wait_s (default 120); a list still building answers its id: call again with { id } to read it.',
        inputSchema: {
            type: 'object', properties: {
                query: { type: 'string', maxLength: 500, description: 'What the list is of' },
                entity: { type: 'string', enum: ['company', 'person', 'paper', 'article', 'place', 'product', 'other'] },
                criteria: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 300 }, description: 'Conditions each must meet' },
                enrichments: { type: 'array', maxItems: 10, items: { type: 'object', required: ['name', 'instructions'], properties: { name: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,39}$' }, type: { type: 'string', enum: ['text', 'number', 'date', 'url', 'choice', 'yes_no'] }, instructions: { type: 'string', maxLength: 500 }, options: { type: 'array', items: { type: 'string' } } } }, description: 'Columns to fill' },
                count: { type: 'integer', minimum: 5, maximum: 100 },
                candidates: { type: 'array', maxItems: 100, items: { oneOf: [{ type: 'string' }, { type: 'object', properties: { name: { type: 'string' }, url: { type: 'string' } } }] }, description: 'Your own names: checked and filled in instead of searched for' },
                exclude: { type: 'array', maxItems: 500, items: { type: 'string' }, description: 'Names never checked' },
                max_cost_usd: { type: 'number', minimum: 0, maximum: 20 },
                rejected: { type: 'boolean', description: 'Also answer the candidates that failed a condition, with why' },
                id: { type: 'string', pattern: '^slst_[0-9A-Z]{26}$', description: 'Read a list already started instead' },
                wait_s: { type: 'integer', minimum: 0, maximum: 280, description: 'How long to wait for it to finish (default 120)' },
            },
        },
    },
    {
        name: 'exchange_usage',
        description: "Read the person's own Exchange usage for the last N days (or a date window): requests, tokens and spend by day, model and workflow. Never anyone else's usage.",
        inputSchema: {
            type: 'object', properties: {
                days: { type: 'integer', minimum: 1, maximum: 366, description: 'Look back this many days (default 30); ignored with from/to' },
                from: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'First day, YYYY-MM-DD' },
                to: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Last day, YYYY-MM-DD' },
            },
        },
    },
];

const byName = new Map(TOOLS.map((t) => [t.name, t]));

function createExchangeMcp({ token = null, baseUrl = DEFAULT_BASE, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, version = pkg.version } = {}) {
    const base = String(baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
    const authToken = token == null ? '' : String(token);

    async function publicCatalog({ kind = null } = {}) {
        const q = kind ? `?kind=${encodeURIComponent(kind)}` : '';
        const headers = { Accept: 'application/json' };
        if (authToken) headers.Authorization = `Bearer ${authToken}`;
        let res;
        try { res = await fetchImpl(`${base}/api/v1/exchange/catalog${q}`, { headers, signal: AbortSignal.timeout(timeoutMs) }); }
        catch (err) { throw new McpError(`the Exchange could not be reached: ${String((err && err.message) || err).slice(0, 200)}`, 'exchange.unreachable'); }
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (!res.ok) throw apiError(res.status, data);
        return data;
    }

    function compactModels(catalog, { query = null, limit = 25 } = {}) {
        const q = query == null ? '' : String(query).trim().toLowerCase();
        let models = Array.isArray(catalog && catalog.models) ? catalog.models : [];
        if (q) models = models.filter((m) => [m.slug, m.name, m.family, m.canonical].some((v) => String(v || '').toLowerCase().includes(q)));
        const n = Math.max(1, Math.min(200, Number(limit) || 25));
        return {
            generated_at: catalog && catalog.generated_at ? catalog.generated_at : null,
            window_days: catalog && catalog.window_days != null ? catalog.window_days : null,
            count: models.length,
            free_available: Boolean(catalog && catalog.free_available),
            models: models.slice(0, n).map((m) => ({
                slug: m.slug, name: m.name, family: m.family, kind: m.kind, uncensored: Boolean(m.uncensored),
                context: m.context == null ? null : m.context, free_now: Boolean(m.free_now),
                offers: (Array.isArray(m.offers) ? m.offers : []).map((o) => ({
                    provider: o.provider, model: o.model, status: o.status, trust: o.trust,
                    price: o.price ? { in: o.price.in, out: o.price.out, cached: o.price.cached, per: o.price.per } : null,
                    speed: o.speed ? { p50_ms: o.speed.p50_ms, p95_ms: o.speed.p95_ms } : null,
                    uptime: o.uptime == null ? null : o.uptime,
                    requests_7d: o.requests_7d == null ? null : o.requests_7d,
                    free_tier: Boolean(o.free_tier), privacy: o.privacy || null,
                })),
            })),
        };
    }

    function checkChat(args) {
        const a = args && typeof args === 'object' ? args : {};
        const model = text(a.model).trim();
        if (!model) throw new McpError('exchange_chat needs a model', 'input.invalid');
        if (!Array.isArray(a.messages) || !a.messages.length || a.messages.length > MAX_MESSAGES) {
            throw new McpError(`exchange_chat needs 1 to ${MAX_MESSAGES} messages`, 'input.invalid');
        }
        const messages = a.messages.map((m) => {
            if (!m || typeof m !== 'object') throw new McpError('each message is {role, content}', 'input.invalid');
            const role = text(m.role);
            if (!['system', 'user', 'assistant', 'tool'].includes(role)) throw new McpError('a message role is system, user, assistant or tool', 'input.invalid');
            return { role, content: text(m.content).slice(0, MAX_CONTENT) };
        });
        const body = { model, messages, stream: false };
        if (a.max_tokens != null) {
            const n = Number(a.max_tokens);
            if (!Number.isInteger(n) || n < 1 || n > 32768) throw new McpError('max_tokens is an integer from 1 to 32768', 'input.invalid');
            body.max_tokens = n;
        }
        if (a.temperature != null) {
            const t = Number(a.temperature);
            if (!Number.isFinite(t) || t < 0 || t > 2) throw new McpError('temperature is a number from 0 to 2', 'input.invalid');
            body.temperature = t;
        }
        return { body, credential: a.credential == null ? null : text(a.credential).trim().slice(0, 64) };
    }

    /** The search request: only the fields the Exchange knows, checked here so a bad call costs nothing. */
    function checkSearch(args) {
        const a = args && typeof args === 'object' ? args : {};
        const body = {};
        const q = a.q == null ? '' : text(a.q).trim();
        if (q) body.q = q.slice(0, 500);
        if (a.queries != null) {
            if (!Array.isArray(a.queries) || a.queries.length > 5) throw new McpError('queries is at most 5 queries', 'input.invalid');
            const more = a.queries.map((x) => text(x).trim()).filter(Boolean).map((x) => x.slice(0, 500));
            if (more.length) body.queries = more;
        }
        // Exa's fields (12-04): Exchange checks them and says what is wrong (a 422 with the reason).
        for (const k of ['category', 'highlights', 'text', 'summary', 'include_text', 'exclude_text', 'to', 'objective', 'similar_to', 'decisions']) if (a[k] != null) body[k] = a[k];
        if (!body.q && !body.queries && !body.similar_to) throw new McpError('exchange_search needs q (or queries, or similar_to)', 'input.invalid');
        const depth = a.depth == null ? 'fast' : text(a.depth);
        if (!DEPTHS.includes(depth)) throw new McpError(`depth is ${DEPTHS.join(', ')}`, 'input.invalid');
        body.depth = depth;
        if (a.output != null) {
            if (!OUTPUTS.includes(text(a.output))) throw new McpError(`output is ${OUTPUTS.join(', ')}`, 'input.invalid');
            body.output = text(a.output);
        }
        if (body.output === 'structured') {
            if (!a.schema || typeof a.schema !== 'object' || Array.isArray(a.schema)) throw new McpError('output structured needs a JSON schema in schema', 'input.invalid');
            body.schema = a.schema;
        }
        for (const k of ['include_domains', 'exclude_domains']) {
            if (a[k] == null) continue;
            if (!Array.isArray(a[k]) || a[k].length > 20) throw new McpError(`${k} is at most 20 sites`, 'input.invalid');
            body[k] = a[k].map((h) => text(h).trim()).filter(Boolean);
        }
        if (a.from != null) {
            const v = text(a.from);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new McpError('from is YYYY-MM-DD', 'input.invalid');
            body.from = v;
        }
        if (a.limit != null) {
            const n = Number(a.limit);
            if (!Number.isInteger(n) || n < 1 || n > 50) throw new McpError('limit is an integer from 1 to 50', 'input.invalid');
            body.limit = n;
        }
        if (a.max_cost_usd != null) {
            const c = Number(a.max_cost_usd);
            if (!Number.isFinite(c) || c < 0) throw new McpError('max_cost_usd is a number of at least 0', 'input.invalid');
            body.max_cost_usd = c;
        }
        if (a.max_time_ms != null) {
            const n = Number(a.max_time_ms);
            if (!Number.isInteger(n) || n < 300 || n > 120000) throw new McpError('max_time_ms is an integer from 300 to 120000', 'input.invalid');
            body.max_time_ms = n;
        }
        if (a.free_only != null) body.free_only = a.free_only === true;
        if (a.steps != null) {
            if (typeof a.steps !== 'object' || Array.isArray(a.steps)) throw new McpError('steps is an object (rewrites, second_round, pages_read, rerank)', 'input.invalid');
            body.steps = a.steps;
        }
        if (a.model != null) body.model = text(a.model).slice(0, 100);
        return body;
    }

    /** What an agent needs from a search answer, without the per-call plumbing. */
    function compactSearch(data) {
        const d = data && typeof data === 'object' ? data : {};
        const out = {
            results: (Array.isArray(d.results) ? d.results : []).map((r, i) => {
                const row = { n: i + 1, title: r.title, url: r.url };
                if (r.snippet) row.snippet = r.snippet;
                if (r.excerpt) row.passage = r.excerpt;
                if (r.published) row.published = r.published;
                if (Array.isArray(r.engines) && r.engines.length > 1) row.engines = r.engines;
                return row;
            }),
        };
        if (d.answer) out.answer = d.answer;
        // No answer: the step that failed, so an agent does not take a bare list for the answer.
        if (!d.answer && d.no_answer) out.no_answer = d.no_answer;
        if (d.structured !== undefined) out.structured = d.structured;
        const r = d.receipt || null;
        if (r) {
            out.receipt = {
                id: r.id || r.receipt_id || null, engine: r.engine || null, depth: r.depth || null,
                cost_usd: r.cost_usd == null ? null : r.cost_usd, time_ms: r.time_ms == null ? null : r.time_ms,
                engines: Array.isArray(r.engines) ? r.engines : undefined,
                duplicates_removed: r.duplicates_removed == null ? undefined : r.duplicates_removed,
            };
            // A call the budget or an engine left out is named, so an agent knows the list may be short.
            const missed = (Array.isArray(r.calls) ? r.calls : []).filter((c) => c && c.status !== 'ok').map((c) => ({ engine: c.engine, status: c.status, reason: c.reason || null }));
            if (missed.length) out.receipt.missed = missed;
        }
        return out;
    }

    async function runTool(name, args) {
        if (name === 'exchange_models') {
            const a = args && typeof args === 'object' ? args : {};
            const kind = a.kind == null ? null : text(a.kind);
            if (kind && !['chat', 'embedding', 'stt', 'image'].includes(kind)) throw new McpError('kind is chat, embedding, stt or image', 'input.invalid');
            const catalog = await publicCatalog({ kind });
            return compactModels(catalog, { query: a.query, limit: a.limit });
        }
        if (name === 'exchange_chat') {
            const { body, credential } = checkChat(args);
            const headers = {};
            if (credential) headers['x-openvibe-credential'] = credential;
            return await call('/v1/chat/completions', { method: 'POST', body, headers, timeout: CHAT_TIMEOUT_MS });
        }
        if (name === 'exchange_search') {
            const body = checkSearch(args);
            const data = await call('/v1/search', { method: 'POST', body, timeout: SEARCH_TIMEOUT_MS[body.depth] });
            return compactSearch(data);
        }
        if (name === 'exchange_fetch') {
            const a = args && typeof args === 'object' ? args : {};
            const url = text(a.url).trim();
            let parsed = null;
            try { parsed = new URL(url); } catch { parsed = null; }
            if (!parsed || parsed.protocol !== 'https:') throw new McpError('url is an https address', 'input.invalid');
            const body = { url: parsed.href };
            if (a.max_cost_usd != null) {
                const c = Number(a.max_cost_usd);
                if (!Number.isFinite(c) || c < 0) throw new McpError('max_cost_usd is a number of at least 0', 'input.invalid');
                body.max_cost_usd = c;
            }
            const data = await call('/v1/fetch', { method: 'POST', body, timeout: FETCH_TIMEOUT_MS });
            const full = text(data && data.text);
            return { url: (data && data.url) || parsed.href, text: full.slice(0, FETCH_TEXT_MAX), cut: full.length > FETCH_TEXT_MAX, receipt: data && data.receipt ? { id: data.receipt.id || null, cost_usd: data.receipt.cost_usd == null ? null : data.receipt.cost_usd } : null };
        }
        if (name === 'exchange_contents') {
            const a = args && typeof args === 'object' ? args : {};
            if (!Array.isArray(a.urls) || !a.urls.length || a.urls.length > 20) throw new McpError('urls is a list of 1–20 https addresses', 'input.invalid');
            const body = {};
            for (const k of ['urls', 'text', 'highlights', 'summary', 'query', 'max_age_hours', 'links', 'images', 'subpages', 'as_of', 'free_only', 'max_cost_usd']) if (a[k] != null) body[k] = a[k];
            const data = await call('/v1/contents', { method: 'POST', body, timeout: FETCH_TIMEOUT_MS * 2 });
            const results = (data && Array.isArray(data.results) ? data.results : []).map((r) => (r && typeof r.text === 'string' && r.text.length > FETCH_TEXT_MAX ? { ...r, text: r.text.slice(0, FETCH_TEXT_MAX), cut: true } : r));
            return { results, statuses: (data && data.statuses) || [], receipt: data && data.receipt ? { id: data.receipt.id || null, cost_usd: data.receipt.cost_usd } : null };
        }
        if (name === 'exchange_find') {
            const { BODY, FIND_TIME_MS } = require('../search/find-profiles');
            const a = args && typeof args === 'object' ? args : {};
            if (!a.url && !a.image && !a.q) throw new McpError('give a url, an image or q', 'input.invalid');
            const body = {};
            for (const k of Object.keys(BODY.properties)) if (a[k] != null) body[k] = a[k];
            // A find answers within FIND_TIME_MS with what it has; this waits longer, so its answer (and what it cost) is never dropped.
            return call('/v1/find', { method: 'POST', body, timeout: FIND_TIME_MS + 20000 });
        }
        if (name === 'exchange_research' || name === 'exchange_list') {
            const research = name === 'exchange_research';
            const a = args && typeof args === 'object' ? args : {};
            const path = research ? '/v1/search/research' : '/v1/search/lists';
            const wait = a.wait_s == null ? 120 : Number(a.wait_s);
            if (!Number.isInteger(wait) || wait < 0 || wait > 280) throw new McpError('wait_s is 0–280', 'input.invalid');
            const read = (id) => call(`${path}/${encodeURIComponent(id)}${!research && a.rejected ? '?rejected=1' : ''}`);
            let run;
            if (a.id != null) {
                if (!(research ? /^sres_[0-9A-Z]{26}$/ : /^slst_[0-9A-Z]{26}$/).test(text(a.id))) throw new McpError(`id is a ${research ? 'research run' : 'list'} id`, 'input.invalid');
                run = await read(text(a.id));
            } else {
                const fields = research ? ['instructions', 'effort', 'output_schema', 'max_cost_usd'] : ['query', 'entity', 'criteria', 'enrichments', 'count', 'candidates', 'exclude', 'max_cost_usd'];
                const body = {};
                for (const k of fields) if (a[k] != null) body[k] = a[k];
                if (research ? !body.instructions : !body.query) throw new McpError(research ? 'instructions say what to find out' : 'query says what the list is of', 'input.invalid');
                run = await call(path, { method: 'POST', body });
            }
            const open = (r) => r && ['queued', 'planning', 'searching', 'reflecting', 'writing', 'discovering', 'verifying'].includes(r.status);
            const until = Date.now() + wait * 1000;
            while (open(run) && Date.now() < until) {
                await new Promise((ok) => setTimeout(ok, Math.min(3000, Math.max(0, until - Date.now()))));
                run = await read(run.id);
            }
            if (research && run) {
                const { events, ...rest } = run;
                return { ...rest, ...(open(run) ? { note: `still working: call exchange_research again with { "id": "${run.id}" }` } : {}), steps: (events || []).map((e) => e.type) };
            }
            return { ...run, ...(open(run) ? { note: `still building: call exchange_list again with { "id": "${run.id}" }` } : {}) };
        }
        if (name === 'exchange_usage') {
            const a = args && typeof args === 'object' ? args : {};
            const params = new URLSearchParams();
            if (a.from || a.to) {
                for (const k of ['from', 'to']) {
                    if (a[k] == null) continue;
                    const v = text(a[k]).slice(0, 10);
                    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new McpError(`${k} is YYYY-MM-DD`, 'input.invalid');
                    params.set(k, v);
                }
            } else {
                const days = a.days == null ? 30 : Number(a.days);
                if (!Number.isInteger(days) || days < 1 || days > 366) throw new McpError('days is an integer from 1 to 366', 'input.invalid');
                params.set('days', String(days));
            }
            return await call(`/api/v1/exchange/me/usage?${params.toString()}`);
        }
        throw new McpError(`unknown tool ${name}`, 'tools.unknown');
    }

    /** The authenticated JSON call; extra headers carry the person's own provider key selector. */
    async function call(path, { method = 'GET', body = null, headers = {}, timeout = timeoutMs } = {}) {
        if (!authToken) throw new McpError('not signed in: set OPENVIBE_EXCHANGE_TOKEN to a Network developer key (the Exchange MCP server never runs without one)', 'auth.missing');
        const all = { Authorization: `Bearer ${authToken}`, Accept: 'application/json', ...headers };
        if (body != null) all['Content-Type'] = 'application/json';
        let res;
        try {
            res = await fetchImpl(`${base}${path}`, { method, headers: all, body: body == null ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
        } catch (err) {
            throw new McpError(`the Exchange could not be reached: ${String((err && err.message) || err).slice(0, 200)}`, 'exchange.unreachable');
        }
        const raw = await res.text();
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
        if (!res.ok) throw apiError(res.status, data);
        return data;
    }

    /**
     * The tools, exchange_find's profile enum the Exchange finder's own (GET /v1/find/profiles), so a profile set up there
     * beyond the built-in ones is offered too. Read once a server and kept; two lists at once share one read. Without a token,
     * or when the read fails, is late or answers no usable list, the built-in profiles are listed (every finder has them, and
     * /v1/find checks the profile itself) and the next tools/list reads again. No count of its own: the finder sets none
     * (find-profiles.js profileSet), so the tool lists every profile /openapi.json does.
     */
    let findTool = null, asking = null;
    async function listTools() {
        if (!findTool && authToken) {
            if (!asking) {
                const read = (async () => {
                    let data;
                    try { data = await call('/v1/find/profiles', { timeout: PROFILES_TIMEOUT_MS }); } catch { return; }
                    const ids = data && Array.isArray(data.data) ? data.data.map((p) => p && p.id) : [];
                    if (!ids.includes('any') || ids.some((x) => typeof x !== 'string' || !PROFILE_ID.test(x)) || new Set(ids).size !== ids.length) return;
                    findTool = { ...byName.get('exchange_find'), inputSchema: findBody(ids) };
                })();
                asking = read;
                read.finally(() => { if (asking === read) asking = null; });
            }
            await asking;
        }
        return findTool ? TOOLS.map((t) => (t.name === 'exchange_find' ? findTool : t)) : TOOLS;
    }

    /** One JSON-RPC message -> the response object, or null for a notification. */
    async function handle(message) {
        const isObject = message && typeof message === 'object' && !Array.isArray(message);
        if (!isObject) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
        const id = message.id === undefined ? null : message.id;
        const method = text(message.method);
        const notification = message.id === undefined;
        const reply = (result) => (notification ? null : { jsonrpc: '2.0', id, result });
        const fail = (code, msg) => (notification ? null : { jsonrpc: '2.0', id, error: { code, message: msg } });
        if (method === 'initialize') {
            return reply({
                protocolVersion: MCP_PROTOCOL,
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: 'openvibe-exchange', version },
                instructions: 'Tools for OpenVibe.Exchange: list live models and prices, run a chat completion on the signed-in person\'s allowance or their own provider key, search the live web at a chosen depth (a merged list, a cited answer or JSON), read a page, and read their usage. Set OPENVIBE_EXCHANGE_TOKEN to a Network developer key.',
            });
        }
        if (!method || method.startsWith('notifications/')) return null;
        if (method === 'ping') return reply({});
        if (method === 'tools/list') return reply({ tools: await listTools() });
        if (method === 'tools/call') {
            const name = text(message.params && message.params.name);
            const args = (message.params && message.params.arguments) || {};
            if (!byName.has(name)) return reply({ content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true });
            try {
                const value = await runTool(name, args);
                return reply({ content: [{ type: 'text', text: JSON.stringify(value) }] });
            } catch (err) {
                const msg = err instanceof McpError ? err.message : `the tool failed: ${String((err && err.message) || err).slice(0, 300)}`;
                return reply({ content: [{ type: 'text', text: msg }], isError: true });
            }
        }
        return fail(-32601, `method not found: ${method}`);
    }

    return { handle, tools: TOOLS, baseUrl: base, hasToken: Boolean(authToken), _test: { compactModels, checkChat, checkSearch, compactSearch } };
}

module.exports = { createExchangeMcp, McpError, TOOLS, MCP_PROTOCOL };
