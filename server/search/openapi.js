'use strict';
const { schema } = require('openvibe-contracts');
const searchClasses = require('./classes');
const searchContract = require('./contract');
const contract = id => {
    const { $id, $schema, ...s } = schema(id);
    return s;
};
// The result contract with the engine class the receipt now carries (plan §W.2 step 4).
const resultSchema = kind => {
    const base = contract(kind === 'web' ? 'exchange.search-result@1' : 'exchange.image-result@1');
    return { ...base, properties: { ...base.properties, receipt: searchContract.extended(kind === 'web' ? 'web' : 'images').properties.receipt } };
};
const json = s => ({ content: { 'application/json': { schema: s } } });
const properties = {
    q: { type: 'string', minLength: 1, maxLength: 500 },
    engine: { type: 'string', default: 'auto', description: 'Engine ID from the public catalog. Auto prefers personal keys, then price among healthy engines supporting freshness. Failed personal keys never fall back to shared keys.' },
    limit: { type: 'integer', minimum: 1, maximum: 50, default: 10, description: 'Maximum returned results; some providers return fewer.' },
    freshness: { type: 'string', enum: ['day', 'month', 'year'] },
    purpose: { type: 'string', enum: require('./terms').PURPOSES, description: 'What the results are for (default interactive_display). An engine whose own terms do not allow it is skipped (or refused when named): Brave never serves evaluation, benchmarks or training; an unreviewed engine never serves any AI-use purpose.' },
    class: { oneOf: [{ type: 'string', enum: searchClasses.CLASS_NAMES }, { type: 'array', items: { type: 'string', enum: searchClasses.CLASS_NAMES } }], description: 'The engine classes to use, one name or a list. Only engines of these classes are called. Without it a web search uses the default classes (an independent index, a SERP proxy, OpenVibe\'s own index, a metasearch); an answer engine or a semantic engine joins only when the request asks for one, or when the purpose is answer_grounding or agent_research. Auto never ranks unlike engines by price alone. An unknown class is 422.' },
    private: { type: 'boolean', description: 'A sensitive query: only engines whose terms keep no query (zero or transient retention) are used; otherwise the call is refused.' },
    max_cost_usd: { type: 'number', minimum: 0, description: 'Maximum provider cost for this call, including BYOK. Variable-cost engines must fit their documented conservative ceiling.' },
};
const errors = Object.fromEntries([401, 403, 422, 429, 503].map(n => [n, { description: 'Authentication, invalid request, cap/rate limit or engine unavailable (application/problem+json).' }]));
const paths = {};
for (const kind of ['web', 'images', 'icons']) {
    paths['/v1/search' + (kind === 'web' ? '' : '/' + kind)] = { post: {
        operationId: 'search' + kind[0].toUpperCase() + kind.slice(1), tags: ['exchange'],
        summary: `Search ${kind} through Exchange`, security: [{ bearer: [] }],
        description: 'Accepts an Exchange key, person token, authorized service or app token. What may be kept of a search is decided by the provider\'s own terms: a same-person cache answers that person only, a shared one answers anyone, and a private request is never kept.' + (kind === 'icons' ? ' A first-party service holding exchange.search.icons reaches this route only, with its own minute quota.' : '') + ' Receipt reports engine, provider cost in USD and elapsed milliseconds, including fallbacks, and lists each ordered attempt (ok, error or skipped) with its provider, engine, safe reason, latency and cost. It also names the class of the engine that answered, the classes the request allowed, and the engines whose class kept them out of it. The receipt names the rate card that priced the call (its id and version), the day the terms of the provider were reviewed, the purpose it was made for, the hold it reserved (the card\'s ceiling × the units the call may use) and what it settled (the card\'s price × the units it used), both as exact integer nano-USD. It also says whether the answer came from the service\'s cache of that provider\'s results (cache: {hit, age_s}): a hit costs nothing, and a private request is never cached and never answered from a cache. If a timed-out or malformed upstream answer may already have been billed, its reserved ceiling is included conservatively. BYOK has zero Exchange charge and zero fee; its provider cost remains visible in the receipt. Shared keys settle that cost against the Exchange key cap. The rate cards (price, ceiling, unit, the day the price was read) are in GET /api/v1/exchange/search/engines.',
        requestBody: { required: true, ...json({ type: 'object', ...(kind === 'web' ? {} : { required: ['q'] }), properties: {
            ...properties,
            // Search v2 (server/search/multi.js): any of these fields turns on depth, several queries and engines merged,
            // and answers. The response then has results (each naming every engine and query that found it), answer or
            // structured, queries and a receipt whose engine is "multi", with every call, read and model step in it.
            ...(kind === 'web' ? {
                depth: { type: 'string', enum: ['instant', 'fast', 'standard', 'deep'], description: 'instant: one engine. fast (the v2 default): two engines of different kinds side by side. standard: three engines, two rewrites of the question, the top three pages read for the passage that answers it. deep: standard plus a second round for what the first did not cover and six pages read.' },
                queries: { type: 'array', maxItems: 5, items: { type: 'string', minLength: 1, maxLength: 500 }, description: 'More queries searched with q (or instead of it), merged into one list.' },
                output: { type: 'string', enum: ['results', 'answer', 'structured'], description: 'results (default); answer: a sourced answer, every claim cited [n] with the cited sources listed (a failed or blank write is tried once more, only by a writer that has not written it, within the same hold; with no answer, no_answer { step: search | sources | answer, reason, sources } names the step that failed); structured: JSON shaped by schema, filled from the sources only.' },
                schema: { type: 'object', description: 'The JSON schema for output structured (at most 8 KB).' },
                engines: { type: 'array', maxItems: 5, items: { type: 'string' }, description: '["auto"] (default) or engine ids searched side by side and merged.' },
                include_domains: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'Only results from these sites (and searches aimed at them).' },
                exclude_domains: { type: 'array', maxItems: 20, items: { type: 'string' }, description: 'Sites never returned.' },
                from: { type: 'string', format: 'date', description: 'Nothing published before this day; undated results follow the dated ones.' },
                region: { type: 'string', pattern: '^[A-Za-z]{2}$', description: "A country's two-letter code (jp, gb): each engine searches as from there. Only engines that can are asked (Serper, Google, and SearXNG with a language); none can: 422. Also on a plain search. A v2 receipt names it." },
                language: { type: 'string', pattern: '^[A-Za-z]{2}$', description: "A language's two-letter code (ja, en): each engine is asked for pages in it. Only engines that can are asked (Serper, Google, SearXNG); none can: 422. Also on a plain search. A v2 receipt names it." },
                excerpts: { type: 'boolean', description: 'Read the top pages and return the passage that answers the query (on by default at standard and deep).' },
                stream: { type: 'boolean', description: 'Answer as Server-Sent Events, sources first: `started` (the search id, for POST /v1/search/stop), `results` (stage first, merged, second_round, read; each a whole list), `answer` or `structured`, then `done` with the whole answer and its receipt, or `error`. A bad request is still a plain 422. Hanging up stops the search, charged only what ran.' },
                max_time_ms: { type: 'integer', minimum: 300, maximum: 120000, description: 'No new engine call, page read or model step starts after this long; the search answers with what it has (receipt.stopped "time"), charged only what ran.' },
                search_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,64}$', description: 'Names the search so POST /v1/search/stop { id } can end it early (a stream names one in `started` when none is given).' },
                free_only: { type: 'boolean', description: 'Only engines and page readers that cost nothing: OpenVibe\'s own index, Wikipedia, the metasearch, the caller\'s own keys. Model steps still run when asked.' },
                steps: { type: 'object', description: "The depth's steps, changed for this search.", properties: {
                    rewrites: { type: 'integer', minimum: 0, maximum: 5 }, second_round: { type: 'integer', minimum: 0, maximum: 5 },
                    pages_read: { type: 'integer', minimum: 0, maximum: 10 }, rerank: { type: 'boolean' },
                } },
                model: { type: 'string', description: 'For output answer or structured: the model to prefer (a soft preference; default deepseek/deepseek-flash).' },
                own_index: { type: 'boolean', description: "false: leave OpenVibe's own index out (by default it is searched alongside every auto search, free, and kept only when on the question)." },
                cache: { type: 'boolean', description: 'false: never answer from the 10-minute memory of identical searches (a remembered answer costs nothing; receipt.cache true).' },
                // Exa's fields (12-04, server/search/extras.js).
                category: { type: 'string', enum: require('./extras').CATEGORY_NAMES, description: "Aim at one kind of page: one more query with its words, searches on its sites, its free vertical index (research: OpenAlex; tech_news: Hacker News; security: NVD), and its pages ranked first. Engines that know categories (Exa) are told it. queries.category and queries.verticals say what was asked; receipt.category names it." },
                highlights: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { max_characters: { type: 'integer', minimum: 100, maximum: 8000 } } }], description: 'Every result gets `highlights`: the passages of its page that answer the query, in page order, within max_characters (default 1200). The results shown are read (up to ten); one not read gives its passage or snippet.' },
                text: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { max_characters: { type: 'integer', minimum: 200, maximum: 20000 } } }], description: 'Every read result gets `text`: its page text, cut at max_characters (default 8000).' },
                summary: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { query: { type: 'string', maxLength: 500 }, schema: { type: 'object' } } }], description: 'Every read result gets `summary`: a sentence or two on what it says about the query (or summary.query), or an object shaped by summary.schema. One model step.' },
                include_text: { type: 'array', maxItems: 5, items: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Phrases every result must contain (checked on the page when it was read, else its title and snippet; case-insensitive).' },
                exclude_text: { type: 'array', maxItems: 5, items: { type: 'string', minLength: 1, maxLength: 100 }, description: 'Phrases no result may contain.' },
                to: { type: 'string', format: 'date', description: 'Nothing published after this day; undated results follow the dated ones. With from, a date range.' },
                objective: { type: 'string', maxLength: 1000, description: 'What the search is for, beyond the query: steers the rewritten queries, the ranking by meaning, and every written answer, structured output, summary and decision.' },
                similar_to: { type: 'string', format: 'uri', maxLength: 2000, description: "A page's https address: it is read, queries for pages like it are written, and the search runs on them (q optional). The page and its site are left out unless include_domains names it. The answer has similar_to { url, title }." },
                decisions: { type: 'object', description: 'Typed questions about what the search found, answered from the sources: { prompt?, questions: { <name>: { type: yes_no | choice | score | number | text, instructions, criteria? } } } (at most 20; choice: { option: what it means }, 2–10; score: 2–10 levels, lowest first). The answer has decisions.answers.<name> { type, value, confidence 0–1, probabilities (yes_no, choice, score), legend (score), citations, reason }; a question the sources do not settle is unknown or null.' },
            } : {}),
            ...(kind === 'web' ? {} : {
                license: { type: 'string', description: 'Exact licence filter; cc-by and by are equivalent. Unknown licences never pass commercial=true.' },
                commercial: { type: 'boolean', description: 'Only results whose rights allow commercial use and are not unknown (web-image discovery never passes).' },
                require_known_rights: { type: 'boolean', description: 'Drop results whose rights are unknown: web-image discovery, or a licence the catalog does not name.' },
                allow_provider_license: { type: 'boolean', description: 'false keeps only open licences and public domain (no Unsplash, Pexels or Pixabay content licences).' },
                format: { type: 'string' },
                orientation: { type: 'string', enum: ['landscape', 'portrait', 'square'] },
                size: { type: 'string', enum: ['small', 'medium', 'large'], description: 'Longest side: below 800px, 800–1999px, or 2000px and above. Missing dimensions do not match.' },
                color: { type: 'string', enum: ['black_and_white', 'black', 'white', 'yellow', 'orange', 'red', 'purple', 'magenta', 'green', 'teal', 'blue'], description: 'Available through Unsplash. Requires a configured Unsplash key.' },
                after: { type: 'string', format: 'date', description: 'Only results on or after this day: original publication date where known, otherwise the Openverse indexing date. Results without a date are omitted.' },
                safe_search: { type: 'string', enum: ['strict'], description: 'Only engines that can honour strict safe search are used; an engine without it is skipped or refused, never treated as safe.' },
                upstream: { type: 'string', enum: ['google', 'bing', 'yandex'], description: 'SearchAPI.io images: which upstream index to ask. Every result names the upstream that answered.' },
                type: { type: 'string', enum: ['icon', 'photo', 'illustration', 'vector'] }, set: { type: 'string' },
                style: { type: 'string', enum: ['any', 'line', 'solid'] },
            }),
        } }) },
        responses: { 200: { description: kind === 'web' ? 'exchange.search-result@1. Sonar answer text is the snippet on each cited source.' : 'exchange.image-result@1. Images include size, author, licence, source page and attribution; unavailable metadata is null. Search results confer no additional licence.', ...json(resultSchema(kind)) }, ...errors },
    } };
}
paths['/v1/search/reverse-image'] = { post: {
    operationId: 'searchReverseImage', tags: ['exchange'],
    summary: 'Find pages that carry an image (reverse image search)', security: [{ bearer: [] }],
    description: 'An explicit reverse_image operation, never a keyword search. TinEye accepts an image URL or a base64 image upload; SerpApi Google Reverse Image accepts an image URL. Results are matches with their pages, marked reverse_image, with the upstream that answered and its rank. Receipt and cap semantics match search; the response validates against exchange.image-result@1.',
    requestBody: { required: true, ...json({ type: 'object', properties: {
        engine: { type: 'string', enum: ['tineye', 'serpapi-reverse'], description: 'Required; reverse image is explicit selection only.' },
        image_url: { type: 'string', format: 'uri', maxLength: 8192 },
        image: { type: 'string', description: 'A base64 data URL (PNG, JPEG, GIF, BMP, TIFF or WebP, at most 5 MB decoded). TinEye only.' },
        limit: properties.limit, max_cost_usd: properties.max_cost_usd, purpose: properties.purpose, private: properties.private,
    }, oneOf: [{ required: ['image_url'] }, { required: ['image'] }] }) },
    responses: { 200: { description: 'exchange.image-result@1 with reverse_image rows', ...json(resultSchema('images')) }, ...errors },
} };
paths['/v1/search/images/unsplash/download'] = { post: {
    operationId: 'trackUnsplashDownload', tags: ['exchange'],
    summary: "Record Unsplash's required download event once for a chosen picture", security: [{ bearer: [] }],
    description: 'Call this when a person chooses or imports an Unsplash picture, never for every search result. The subject and download_location are the idempotency key: a repeat returns already=true without a second upstream event. The server uses the person\'s Unsplash key when stored, otherwise the shared key.',
    requestBody: { required: true, ...json({ type: 'object', required: ['download_location'], properties: {
        download_location: { type: 'string', format: 'uri', description: 'The result\'s download_location (https://api.unsplash.com/photos/…/download), including its ixid query.' },
    } }) },
    responses: { 200: { description: 'Recorded, or already recorded', ...json({ type: 'object', required: ['tracked'], properties: {
        tracked: { type: 'boolean' }, already: { type: 'boolean' },
    } }) }, ...errors },
} };
paths['/v1/contents'] = { post: {
    operationId: 'readContents', tags: ['exchange'], summary: 'Read many pages at once: text, key passages, summaries, links, pictures, an archived version', security: [{ bearer: [] }],
    description: 'Each page through the same page readers as /v1/fetch (free first), held at every read\'s ceiling and charged what ran. A read kept here within max_age_hours costs nothing. as_of reads the Internet Archive\'s newest snapshot at or before the moment. statuses says for each address whether it was read (not_kept, no_snapshot, archive_unavailable, budget, timeout, page_refused).',
    requestBody: { required: true, ...json({ type: 'object', required: ['urls'], properties: {
        urls: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', format: 'uri', maxLength: 2000 }, description: 'https addresses (http is read as https)' },
        text: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { max_characters: { type: 'integer', minimum: 200, maximum: 50000 } } }], description: 'The page text (answered when nothing else is asked; 10000 characters by default)' },
        highlights: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { max_characters: { type: 'integer', minimum: 100, maximum: 8000 }, query: { type: 'string', maxLength: 500 } } }], description: 'The passages that answer query (or highlights.query), in page order' },
        summary: { oneOf: [{ type: 'boolean' }, { type: 'object', properties: { query: { type: 'string', maxLength: 500 }, schema: { type: 'object' } } }], description: 'A short summary of each page, or an object shaped by summary.schema (one model step)' },
        query: { type: 'string', maxLength: 500, description: 'What highlights and summaries are about' },
        max_age_hours: { type: 'integer', minimum: -1, maximum: 8760, description: '-1: only a read kept here; 0: read now; else a kept read younger than this (default 24)' },
        links: { type: 'integer', minimum: 0, maximum: 100, description: "How many of each page's links ({ url, text })" },
        images: { type: 'integer', minimum: 0, maximum: 50, description: "How many of each page's pictures" },
        subpages: { type: 'integer', minimum: 0, maximum: 10, description: 'More pages of the same site, followed from each page\'s links' },
        subpage_target: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 60 }, description: 'Words the followed links should have (their address or words), closest first' },
        as_of: { type: 'string', description: 'A date (YYYY-MM-DD) or date-time: the page as the Internet Archive kept it then' },
        free_only: { type: 'boolean', description: 'Only page readers that cost nothing; a summary\'s model step still runs' },
        model: { type: 'string', description: 'For summary: the model to prefer (default deepseek/deepseek-flash)' }, max_cost_usd: properties.max_cost_usd, purpose: properties.purpose, private: properties.private,
    } }) },
    responses: { 200: { description: 'The pages read, a status for each address, and the receipt', ...json({ type: 'object', required: ['results', 'statuses', 'receipt'], properties: {
        results: { type: 'array', items: { type: 'object', required: ['url'], properties: {
            url: { type: 'string' }, final_url: { type: 'string' }, title: { type: ['string', 'null'] }, published: { type: ['string', 'null'] }, text: { type: 'string' },
            highlights: { type: 'array', items: { type: 'string' } }, summary: {}, links: { type: 'array', items: { type: 'object' } }, images: { type: 'array', items: { type: 'string' } },
            subpages: { type: 'array', items: { type: 'object' } }, snapshot: { type: 'object', properties: { url: { type: 'string' }, at: { type: 'string' } } }, read_at: { type: 'string' },
        } } },
        statuses: { type: 'array', items: { type: 'object', required: ['url', 'status'], properties: { url: { type: 'string' }, status: { type: 'string', enum: ['ok', 'error'] }, reason: { type: 'string' } } } },
        receipt: { type: 'object' },
    } }) }, ...errors },
} };
// What a link, a photo or words are about (12-21; server/search/find.js).
const find = require('./find-profiles');
const factValue = { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'object', required: ['amount', 'currency'], properties: { amount: { type: 'number' }, currency: { type: ['string', 'null'] } } }] };
const factStatus = { type: 'string', enum: ['confirmed', 'reported', 'disputed'] };
const factSources = { type: 'array', items: { type: 'integer' }, description: 'Numbers in sources' };
/** POST /v1/find, its profile enum the given finder's profile ids (find-profiles.js findBody): the built-in ones by default. */
const findPath = (ids) => { const body = find.findBody(ids); return { post: {
    operationId: 'find', tags: ['exchange'], summary: 'What a link, a photo or a few words are about: the thing, its facts and the pages that say so', security: [{ bearer: [] }],
    description: 'Reads what was given, searches, and answers the facts of the chosen profile. A fact is confirmed by the maker\'s own site or by `agree` separate sites (pages of one site, or with the same text, count once), else reported; when pages differ every value is kept in others, and two with the same standing are disputed. Prices in different currencies are separate facts, never a dispute; an amount whose currency no page tells has unknown: ["currency"]. A value no cited page carries is dropped. A link behind a sign-in or cookie wall counts as not read, and when a link or photo is given every thing answered is one it names. gaps says what could not be found. Held at every step\'s ceiling and charged what ran.',
    requestBody: { required: true, ...json({ ...body, properties: { ...body.properties, purpose: properties.purpose, private: properties.private } }) },
    responses: { 200: { description: 'The things found, the pages read, and the receipt', ...json({ type: 'object', required: ['things', 'sources', 'gaps', 'receipt'], properties: {
        things: { type: 'array', items: { type: 'object', required: ['name', 'facts'], properties: {
            name: { type: 'string' }, kind: { type: 'string' }, maker: { type: ['string', 'null'] }, confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            facts: { type: 'array', items: { type: 'object', required: ['field', 'value', 'status', 'sources'], properties: {
                field: { type: 'string' }, value: factValue, status: factStatus, sources: factSources, official: { type: 'boolean' },
                unknown: { type: 'array', items: { type: 'string', enum: ['currency'] }, description: 'What no page tells of the value: currency, for an amount whose currency cannot be told' },
                others: { type: 'array', items: { type: 'object', properties: { value: factValue, status: factStatus, sources: factSources } } },
            } } },
            matches: { type: 'array', items: { type: 'object', properties: { site: { type: 'string' }, title: { type: 'string' }, url: { type: 'string' } } }, description: 'The same thing on OpenVibe\'s own sites' },
        } } },
        seen: { type: 'object', description: 'What the photo shows: recognised, name, kind, maker, the words in it' },
        fields: { type: 'array', description: 'Every field asked for, in order, with the label a card shows and its type', items: { type: 'object', required: ['name', 'label', 'type'], properties: { name: { type: 'string' }, label: { type: 'string' }, type: { type: 'string', enum: find.TYPES } } } },
        sources: { type: 'array', items: { type: 'object', required: ['n', 'url'], properties: { n: { type: 'integer' }, url: { type: 'string' }, title: { type: 'string' }, published: { type: ['string', 'null'] }, given: { type: 'boolean' } } } },
        gaps: { type: 'array', items: { type: 'string' } }, receipt: { type: 'object' },
    } }) }, ...errors },
} }; };
paths['/v1/find'] = findPath();
paths['/v1/find/profiles'] = { get: { operationId: 'listFindProfiles', tags: ['exchange'], summary: 'The profiles /v1/find knows, with their fields', security: [{ bearer: [] }], responses: { 200: { description: 'The profiles', ...json({ type: 'object', properties: {
    data: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, about: { type: 'string' }, fields: { type: 'array', items: { type: 'object' } } } } }, types: { type: 'array', items: { type: 'string' } },
} }) }, ...errors } } };
// Search monitors (12-04, Exa's Monitors; server/search/monitors.js).
const monitorBody = { type: 'object', properties: {
    name: { type: 'string', maxLength: 80 },
    search: { type: 'object', description: 'A POST /v1/search body (q, depth, category, highlights, decisions …); never a stream or a fixed search_id' },
    every: { type: 'string', enum: ['1h', '6h', '12h', '1d', '1w', '30d'], description: 'How often it runs (default 1d)' },
    max_cost_usd: { type: 'number', minimum: 0, maximum: 5, description: 'The most one run may spend (a key\'s monitor; default 0.05). 0, or a monitor made with a person\'s own sign-in: free engines only' },
    status: { type: 'string', enum: ['active', 'paused'] },
} };
const monitorView = { type: 'object', properties: {
    id: { type: 'string', pattern: '^mon_' }, name: { type: 'string' }, search: { type: 'object' }, every: { type: 'string' }, max_cost_usd: { type: 'number' },
    status: { type: 'string' }, billing: { type: 'string', enum: ['key', 'free_only'] }, next_run_at: { type: ['string', 'null'] }, last_run_at: { type: ['string', 'null'] },
    last_error: { type: ['string', 'null'] }, runs: { type: 'integer' }, last_runs: { type: 'array', items: { type: 'object' } },
} };
const runView = { type: 'object', properties: { id: { type: 'string' }, started_at: { type: 'string' }, finished_at: { type: ['string', 'null'] }, status: { type: 'string', enum: ['running', 'ok', 'error'] },
    found: { type: 'integer' }, new_count: { type: 'integer' }, cost_usd: { type: 'number' }, results: { type: 'array', items: { type: 'object' } }, error: { type: 'string' } } };
const idParam = [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^mon_[0-9A-Z]{26}$' } }];
paths['/v1/search/monitors'] = {
    post: { operationId: 'createSearchMonitor', tags: ['exchange'], summary: 'Watch a search: run it on a schedule and get only what is new', security: [{ bearer: [] }],
        description: 'Each run searches as its owner and keeps only the results no earlier run returned (by canonical address); new results go to the owner\'s Exchange webhooks as a search.monitor event (signed, retried). Made with an Exchange key, each run is held and settled on that key\'s monthly cap (at most max_cost_usd); made with a person\'s own sign-in, it runs on free engines only. At most 20 a person.',
        requestBody: { required: true, ...json({ ...monitorBody, required: ['name', 'search'] }) }, responses: { 201: { description: 'The monitor (its first run is due now)', ...json(monitorView) }, ...errors } },
    get: { operationId: 'listSearchMonitors', tags: ['exchange'], summary: 'Your search monitors', security: [{ bearer: [] }],
        responses: { 200: { description: 'The monitors', ...json({ type: 'object', properties: { data: { type: 'array', items: monitorView } } }) }, ...errors } },
};
paths['/v1/search/monitors/{id}'] = {
    get: { operationId: 'getSearchMonitor', tags: ['exchange'], summary: 'A search monitor and its last runs', security: [{ bearer: [] }], parameters: idParam, responses: { 200: { description: 'The monitor', ...json(monitorView) }, ...errors } },
    patch: { operationId: 'updateSearchMonitor', tags: ['exchange'], summary: 'Change, pause or resume a monitor (a new search starts over)', security: [{ bearer: [] }], parameters: idParam,
        requestBody: { required: true, ...json(monitorBody) }, responses: { 200: { description: 'The monitor', ...json(monitorView) }, ...errors } },
    delete: { operationId: 'deleteSearchMonitor', tags: ['exchange'], summary: 'Remove a monitor and its runs', security: [{ bearer: [] }], parameters: idParam,
        responses: { 200: { description: 'Removed', ...json({ type: 'object', properties: { id: { type: 'string' }, removed: { type: 'boolean' } } }) }, ...errors } },
};
paths['/v1/search/monitors/{id}/run'] = { post: { operationId: 'runSearchMonitor', tags: ['exchange'], summary: 'Run a monitor now, outside its schedule', security: [{ bearer: [] }], parameters: idParam,
    responses: { 200: { description: 'The run: what was new and what it cost', ...json(runView) }, ...errors } } };
paths['/v1/search/monitors/{id}/runs'] = { get: { operationId: 'listSearchMonitorRuns', tags: ['exchange'], summary: 'A monitor\'s runs, newest first', security: [{ bearer: [] }], parameters: [...idParam, { in: 'query', name: 'limit', schema: { type: 'integer', minimum: 1, maximum: 100 } }],
    responses: { 200: { description: 'The runs', ...json({ type: 'object', properties: { data: { type: 'array', items: runView } } }) }, ...errors } } };
// Search batches (12-04, Exa's Batch API; server/search/batches.js).
const batchView = { type: 'object', properties: {
    id: { type: 'string', pattern: '^sbat_' }, status: { type: 'string', enum: ['queued', 'running', 'done', 'cancelled'] }, total: { type: 'integer' }, done: { type: 'integer' }, failed: { type: 'integer' },
    cost_usd: { type: 'number' }, max_cost_usd: { type: 'number' }, billing: { type: 'string', enum: ['key', 'free_only'] }, created_at: { type: 'string' }, finished_at: { type: ['string', 'null'] },
    items: { type: 'array', items: { type: 'object', properties: { custom_id: { type: 'string' }, path: { type: 'string' }, status: { type: 'string', enum: ['queued', 'running', 'ok', 'error', 'skipped'] }, cost_usd: { type: 'number' }, error: { type: 'string' } } } },
} };
const batchId = [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^sbat_[0-9A-Z]{26}$' } }];
paths['/v1/search/batches'] = {
    post: { operationId: 'createSearchBatch', tags: ['exchange'], summary: 'Many searches and page reads at once, answered later', security: [{ bearer: [] }],
        description: 'Up to 100 requests, each a /v1/search or /v1/contents body, run in the background three at a time and checked as the endpoint itself checks them. Made with an Exchange key, each item is held and settled on that key at its own cost, and no item starts once the batch\'s max_cost_usd (default 1, at most 50) is spent (it is skipped). Made with a person\'s own sign-in, every search runs on free engines only. Kept 7 days; at most 5 running at once.',
        requestBody: { required: true, ...json({ type: 'object', required: ['requests'], properties: {
            requests: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', required: ['body'], properties: { custom_id: { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,64}$' }, path: { type: 'string', enum: ['/v1/search', '/v1/contents'] }, body: { type: 'object' } } } },
            max_cost_usd: { type: 'number', minimum: 0, maximum: 50 },
        } }) }, responses: { 201: { description: 'The batch, queued', ...json(batchView) }, ...errors } },
    get: { operationId: 'listSearchBatches', tags: ['exchange'], summary: 'Your search batches (the last 50)', security: [{ bearer: [] }], responses: { 200: { description: 'The batches', ...json({ type: 'object', properties: { data: { type: 'array', items: batchView } } }) }, ...errors } },
};
paths['/v1/search/batches/{id}'] = { get: { operationId: 'getSearchBatch', tags: ['exchange'], summary: 'A batch: where it stands, item by item', security: [{ bearer: [] }], parameters: batchId, responses: { 200: { description: 'The batch', ...json(batchView) }, ...errors } } };
paths['/v1/search/batches/{id}/results'] = { get: { operationId: 'getSearchBatchResults', tags: ['exchange'], summary: 'The answers, one JSON line per request in order', security: [{ bearer: [] }], parameters: batchId,
    responses: { 200: { description: 'JSON Lines: { custom_id, path, status, cost_usd, result | error }', content: { 'application/x-ndjson': { schema: { type: 'string' } } } }, ...errors } } };
paths['/v1/search/batches/{id}/cancel'] = { post: { operationId: 'cancelSearchBatch', tags: ['exchange'], summary: 'Cancel what has not started (it is skipped)', security: [{ bearer: [] }], parameters: batchId, responses: { 200: { description: 'The batch', ...json(batchView) }, ...errors } } };
// Search lists (12-04, Exa's Websets; server/search/lists.js).
const listItem = { type: 'object', properties: { name: { type: 'string' }, url: { type: ['string', 'null'] }, status: { type: 'string', enum: ['match', 'partial', 'rejected'] },
    criteria: { type: 'object', description: '<criterion>: { value: yes | no | unknown, reason, citations }' }, enrichments: { type: 'object' }, sources: { type: 'array', items: { type: 'object' } } } };
const listView = { type: 'object', properties: {
    id: { type: 'string', pattern: '^slst_' }, status: { type: 'string', enum: ['queued', 'discovering', 'verifying', 'done', 'cancelled', 'error'] },
    query: { type: 'string' }, entity: { type: 'string' }, criteria: { type: 'array', items: { type: 'string' } }, enrichments: { type: 'array', items: { type: 'object' } }, count: { type: 'integer' },
    candidates: { type: 'integer' }, verified: { type: 'integer' }, matched: { type: 'integer' }, cost_usd: { type: 'number' }, max_cost_usd: { type: 'number' },
    billing: { type: 'string', enum: ['key', 'free_only'] }, error: { type: 'string' }, created_at: { type: 'string' }, finished_at: { type: ['string', 'null'] }, items: { type: 'array', items: listItem },
} };
const listId = [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^slst_[0-9A-Z]{26}$' } }];
paths['/v1/search/lists'] = {
    post: { operationId: 'createSearchList', tags: ['exchange'], summary: 'Find a list on the web, each item checked against your criteria, with the columns you ask for', security: [{ bearer: [] }],
        description: 'It builds in the background: queries are planned and searched, candidates picked from the results, then each candidate gets its own search and a model step that answers every criterion (yes, no or unknown, with its reason and sources) and fills each column from those sources. match: every criterion yes; partial: none no; rejected candidates are kept (?rejected=1) so the list says what it threw away and why. It stops at count matches, when the candidates run out, or at max_cost_usd. Made with an Exchange key it holds max_cost_usd (default 0.5, at most 20) on the key while it builds and settles at what it cost; a person\'s own list searches free engines only (at most 25 items, 5 lists a day). Kept 30 days.',
        requestBody: { required: true, ...json({ type: 'object', required: ['query'], properties: {
            query: { type: 'string', maxLength: 500, description: 'What the list is of: "AI startups in Lisbon", "papers on test-time compute"' },
            entity: { type: 'string', enum: ['company', 'person', 'paper', 'article', 'place', 'product', 'other'] },
            criteria: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 300 } },
            enrichments: { type: 'array', maxItems: 10, items: { type: 'object', required: ['name', 'instructions'], properties: { name: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,39}$' }, type: { type: 'string', enum: ['text', 'number', 'date', 'url', 'choice', 'yes_no'] }, instructions: { type: 'string', maxLength: 500 }, options: { type: 'array', items: { type: 'string' } } } } },
            count: { type: 'integer', minimum: 5, maximum: 100 }, max_cost_usd: { type: 'number', minimum: 0, maximum: 20 },
            candidates: { type: 'array', maxItems: 100, description: 'Your own candidates (a name, or { name, url }): checked and filled in instead of found', items: { oneOf: [{ type: 'string' }, { type: 'object', required: ['name'], properties: { name: { type: 'string' }, url: { type: 'string' } } }] } },
            exclude: { type: 'array', maxItems: 500, items: { type: 'string' }, description: 'Names never checked (ones you already have)' },
        } }) }, responses: { 201: { description: 'The list, queued', ...json(listView) }, ...errors } },
    get: { operationId: 'listSearchLists', tags: ['exchange'], summary: 'Your lists (the last 50)', security: [{ bearer: [] }], responses: { 200: { description: 'The lists', ...json({ type: 'object', properties: { data: { type: 'array', items: listView } } }) }, ...errors } },
};
paths['/v1/search/lists/{id}'] = {
    get: { operationId: 'getSearchList', tags: ['exchange'], summary: 'A list: where it stands, and its items', security: [{ bearer: [] }], parameters: [...listId, { in: 'query', name: 'rejected', schema: { type: 'string', enum: ['1', 'true'] } }], responses: { 200: { description: 'The list', ...json(listView) }, ...errors } },
    delete: { operationId: 'deleteSearchList', tags: ['exchange'], summary: 'Remove a list and its items', security: [{ bearer: [] }], parameters: listId, responses: { 200: { description: 'Removed', ...json({ type: 'object', properties: { id: { type: 'string' }, removed: { type: 'boolean' } } }) }, ...errors } },
};
paths['/v1/search/lists/{id}/items.csv'] = { get: { operationId: 'getSearchListCsv', tags: ['exchange'], summary: 'The items as CSV (name, url, status, each criterion, each column, sources)', security: [{ bearer: [] }], parameters: listId, responses: { 200: { description: 'CSV', content: { 'text/csv': { schema: { type: 'string' } } } }, ...errors } } };
paths['/v1/search/lists/{id}/cancel'] = { post: { operationId: 'cancelSearchList', tags: ['exchange'], summary: 'Stop building a list (what was checked stays)', security: [{ bearer: [] }], parameters: listId, responses: { 200: { description: 'The list', ...json(listView) }, ...errors } } };
// Research runs (12-04, Exa's Agent; server/search/research.js).
const researchView = { type: 'object', properties: {
    id: { type: 'string', pattern: '^sres_' }, status: { type: 'string', enum: ['queued', 'planning', 'searching', 'reflecting', 'writing', 'done', 'cancelled', 'error'] },
    instructions: { type: 'string' }, effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high'] }, output_schema: { type: 'object' },
    questions: { type: 'integer' }, rounds: { type: 'integer' }, cost_usd: { type: 'number' }, max_cost_usd: { type: 'number' }, billing: { type: 'string', enum: ['key', 'free_only'] },
    output: { type: 'object', description: '{ content (markdown, every claim cited [n]), citations } or { structured, grounding: [{ field, citations, confidence }], citations }' },
    events: { type: 'array', items: { type: 'object', properties: { at: { type: 'string' }, type: { type: 'string', enum: ['queued', 'plan', 'finding', 'gaps', 'writing', 'output', 'done', 'cancelled', 'error'] } } } },
    error: { type: 'string' }, created_at: { type: 'string' }, finished_at: { type: ['string', 'null'] },
} };
const researchId = [{ in: 'path', name: 'id', required: true, schema: { type: 'string', pattern: '^sres_[0-9A-Z]{26}$' } }];
paths['/v1/search/research'] = {
    post: { operationId: 'createResearch', tags: ['exchange'], summary: 'Research: instructions in, a cited report or a filled JSON schema out', security: [{ bearer: [] }],
        description: 'It runs in the background: questions are planned from the instructions, each searched with a sourced answer, gaps looked for and searched (medium: one more round, high: two), then a report is written with every claim cited [n] against one source list, or, with output_schema, the object is filled with the sources and confidence of each field. Efforts: minimal (1 question), low (3), medium (4 + a round), high (6, deep searches, + two rounds). Made with an Exchange key it holds max_cost_usd (default by effort: 0.05, 0.15, 0.4, 1; at most 10) and settles at what it cost; a person\'s own run searches free engines only (10 a day). Follow it at GET …/:id or as Server-Sent Events at GET …/:id/events. Kept 30 days.',
        requestBody: { required: true, ...json({ type: 'object', required: ['instructions'], properties: {
            instructions: { type: 'string', maxLength: 4000 }, effort: { type: 'string', enum: ['minimal', 'low', 'medium', 'high'] },
            output_schema: { type: 'object', description: 'A JSON schema of an object (at most 8 KB)' }, max_cost_usd: { type: 'number', minimum: 0, maximum: 10 },
        } }) }, responses: { 201: { description: 'The run, queued', ...json(researchView) }, ...errors } },
    get: { operationId: 'listResearch', tags: ['exchange'], summary: 'Your research runs (the last 50)', security: [{ bearer: [] }], responses: { 200: { description: 'The runs', ...json({ type: 'object', properties: { data: { type: 'array', items: researchView } } }) }, ...errors } },
};
paths['/v1/search/research/{id}'] = { get: { operationId: 'getResearch', tags: ['exchange'], summary: 'A research run: its events and, when done, its output', security: [{ bearer: [] }], parameters: researchId, responses: { 200: { description: 'The run', ...json(researchView) }, ...errors } } };
paths['/v1/search/research/{id}/events'] = { get: { operationId: 'streamResearch', tags: ['exchange'], summary: 'The run\'s events as Server-Sent Events, then the run', security: [{ bearer: [] }], parameters: researchId,
    responses: { 200: { description: 'event: plan | finding | gaps | writing | output | done | cancelled | error, then event: run with the whole run', content: { 'text/event-stream': { schema: { type: 'string' } } } }, ...errors } } };
paths['/v1/search/research/{id}/cancel'] = { post: { operationId: 'cancelResearch', tags: ['exchange'], summary: 'Stop a run (what it found stays)', security: [{ bearer: [] }], parameters: researchId, responses: { 200: { description: 'The run', ...json(researchView) }, ...errors } } };
paths['/v1/fetch'] = { post: {
    operationId: 'fetchSearchPage', tags: ['exchange'], summary: 'Read a public HTTPS page as text or Markdown', security: [{ bearer: [] }],
    description: 'engine: auto, openvibe-egress, deepseek or jina. Auto prefers an eligible personal reader key, otherwise free local egress. Remote reader targets pass the existing public DNS/address guard before submission. Direct reads recheck DNS at connect time. Remote reader redirects are subject to the provider security policy. Receipt and cap semantics match search.',
    requestBody: { required: true, ...json({ type: 'object', required: ['url'], properties: {
        url: { type: 'string', format: 'uri', maxLength: 8192 }, engine: properties.engine, max_cost_usd: properties.max_cost_usd, purpose: properties.purpose, private: properties.private,
    } }) },
    responses: { 200: { description: 'The URL, extracted text (at most 200000 characters) and receipt', ...json({ type: 'object', required: ['url', 'text', 'receipt'], properties: {
        url: { type: 'string', format: 'uri' }, text: { type: 'string' }, receipt: searchContract.extended('web').properties.receipt,
    } }) }, ...errors },
} };
module.exports = { paths, findPath };
