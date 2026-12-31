'use strict';
/**
 * OpenAPI 3.1 for OpenVibe.AI's run API, from the route table below.
 *
 * ROUTES is the table: every entry is one method on one path under /api/v1. server/app.js mounts
 * exactly these routers, and test/openapi.test.js walks the mounted stack and fails when the table
 * and the app differ in either direction — so the document cannot advertise an address this service
 * does not answer.
 *
 *   GET /openapi.json            this document (public, Cache-Control 5 minutes)
 *   GET /api/v1/openapi.json     308 to /openapi.json
 *
 * /api/health and /api/ready are probes. The operator/admin API and the attribution-quota API are
 * internal (staff/service tokens): they stay out. Credentials are deliberately not documented at all
 * — no credential, provider secret or secret reference field appears in this document. The person's
 * own /api/v1/me/* routes (their provider keys, and the preferences that route them) are person-only
 * and carry a key on PUT, so they stay out for the same reason. The OpenAI-compatible
 * /v1/chat/completions and /v1/models are outside /api and stay out of it too.
 *
 * Request fields are what server/api/runs.js and server/api/actions.js read; the run properties are
 * server/runs.js decode(). Nothing is inferred.
 */
const pkg = require('../package.json');
const searchOpenapi = require('./search/openapi');
const searchPaths = { ...searchOpenapi.paths, ...require('./exchange/compat-openapi').paths };

const MOUNT = '/api/v1';
// The public base of this API (BASE_URL in production).
const SITE = 'https://ai.openvibe.services';

const ref = (name) => ({ $ref: `#/components/schemas/${name}` });
const str = (extra = {}) => ({ type: 'string', ...extra });
const nullable = (type, extra = {}) => ({ type: [type, 'null'], ...extra });
const arrayOf = (items) => ({ type: 'array', items });
const integer = (extra = {}) => ({ type: 'integer', ...extra });

const problem = {
    description: 'A problem (RFC 9457, application/problem+json): type, title, status and a stable code',
    content: {
        'application/problem+json': {
            schema: {
                type: 'object',
                required: ['type', 'title', 'status'],
                properties: { type: str(), title: str(), status: integer(), code: str(), detail: str(), request_id: str() },
            },
        },
    },
};
const errors = (codes = [400, 401, 403, 404, 409, 413, 422, 429]) => ({
    ...Object.fromEntries(codes.map((code) => [code, problem])),
    default: problem,
});

const path = (name, schema, description) => ({ name, in: 'path', required: true, schema, ...(description && { description }) });
const query = (name, schema, description) => ({ name, in: 'query', required: false, schema, ...(description && { description }) });

const SERVICE = [{ bearer: [] }];
const SERVICE_OR_APP = [{ bearer: [] }, { app: [] }];

const json = (description, schema) => ({ description, ...(schema ? { content: { 'application/json': { schema } } } : {}) });
const body = (schema, required = true) => ({ required, content: { 'application/json': { schema } } });

const effortFields = {
    effort: str({ enum: ['auto', 'low', 'medium', 'high', 'max'] }),
    agent_role: str({ enum: ['router', 'gate', 'assessor', 'worker', 'subagent', 'reviewer'] }),
    ladder_id: str({ maxLength: 128 }), rung: integer({ minimum: 0 }), kind: str({ maxLength: 100 }),
};
// AL3: a run may ask a stronger model for advice (ai.advisor@1). Off when omitted; true takes the defaults.
const advisorField = {
    description: 'Ask a stronger model for advice during this run (ai.advisor@1): true, or { model, effort, max_uses (1-3), max_words (10-100) }. Off when omitted; each use is on the run receipt with its cost.',
    oneOf: [
        { const: true },
        { type: 'object', additionalProperties: false, properties: {
            model: str({ description: 'provider/model from GET /api/v1/routes' }),
            effort: str({ enum: ['low', 'medium', 'high', 'max'] }),
            max_uses: integer({ minimum: 1, maximum: 3, default: 3 }),
            max_words: integer({ minimum: 10, maximum: 100, default: 100 }),
        } },
    ],
};
const runBody = (required = []) => ({
    type: 'object', ...(required.length ? { required } : {}),
    properties: {
        workflow: str({ description: 'The workflow key, e.g. ai.generate' }), version: integer({ minimum: 1 }),
        task: str({ description: 'A registered task (GET /api/v1/tasks); its workflow runs with the task’s resolved choice. Required instead of workflow when no workflow is named.' }),
        choice: ref('Choice'),
        ...effortFields, advisor: advisorField, input: { type: 'object' }, idempotency_key: str({ minLength: 8, maxLength: 128 }),
        target: { type: 'object' }, attribution: { type: 'object' }, on_behalf_of: ref('SubjectRef'),
        options: { type: 'object', description: 'cache, debug, and the latency class: latency (interactive | background | batch); a batch-class run also takes deadline_hours (1-72, the default is 24)' }, route: { type: 'object', description: '{ provider, model } — one offer from GET /api/v1/routes?operation=…' },
    },
});
const directBody = {
    type: 'object',
    properties: {
        ...effortFields,
        advisor: advisorField,
        idempotency_key: str({ minLength: 8, maxLength: 128 }), target: { type: 'object' }, attribution: { type: 'object' },
        on_behalf_of: ref('SubjectRef'), options: { type: 'object' },
    },
};

const PATHS = {};
function route(method, p, operation) {
    (PATHS[p] = PATHS[p] || {})[method] = operation;
}

// ── What AI can make (owner, 11-09, item 45) ────────────────────────────────────────────────
const creation = {
    type: 'object', additionalProperties: false,
    required: ['id', 'product', 'name', 'gives', 'returns', 'workflow', 'task', 'access', 'costs_coins', 'start_url'],
    properties: {
        id: str({ pattern: '^[a-z][a-z0-9-]{1,63}$' }),
        product: str({ enum: ['ai', 'blog', 'codes', 'community', 'design', 'food', 'games', 'live', 'media', 'meme', 'news', 'pics', 'quest', 'rent', 'reviews', 'space', 'tools', 'trade', 'wiki'] }),
        name: str({ maxLength: 80 }), gives: str({ maxLength: 300 }), returns: str({ maxLength: 300 }),
        workflow: nullable('string'), task: nullable('string'),
        access: {
            type: 'object', additionalProperties: false, required: ['guest', 'signed_in', 'floor_18'],
            properties: { guest: { type: 'boolean' }, signed_in: { type: 'boolean' }, floor_18: { type: 'boolean' } },
        },
        costs_coins: { type: 'boolean' }, start_url: str({ format: 'uri' }),
        // The typed fields of ai.creation@1 1.1.0: optional, so an entry written before them is still a creation.
        artifact_type: str({ enum: ['post', 'article', 'outline', 'image', 'icon', 'caption', 'alt_text', 'summary', 'comparison', 'analysis', 'documentation', 'app', 'recipe', 'check', 'text'] }),
        prerequisites: arrayOf({
            type: 'object', additionalProperties: false, required: ['code', 'text'],
            properties: { code: str({ enum: ['sign_in', 'age_18', 'coins', 'product_role', 'connected_account', 'own_item'] }), text: str({ maxLength: 160 }) },
        }),
        destination: {
            type: 'object', additionalProperties: false, required: ['product', 'lands_as'],
            properties: {
                product: str({ enum: ['ai', 'blog', 'codes', 'community', 'design', 'food', 'games', 'live', 'media', 'meme', 'news', 'pics', 'quest', 'rent', 'reviews', 'space', 'tools', 'trade', 'wiki'] }),
                lands_as: str({ enum: ['draft', 'proposal', 'saved', 'shown'] }), place: str({ maxLength: 80 }), url: str({ format: 'uri' }),
            },
        },
        evidence: {
            type: 'object', additionalProperties: false, required: ['status'],
            properties: {
                status: str({ enum: ['verified', 'uncertain'] }), check: str({ maxLength: 200 }), result_contract: str(),
                checked_at: str({ format: 'date-time' }), note: str({ maxLength: 200 }),
            },
        },
    },
};
const creationList = {
    type: 'object', additionalProperties: false, required: ['creations', 'count', 'generated_at'],
    properties: { creations: arrayOf(creation), count: integer({ minimum: 0 }), generated_at: str({ format: 'date-time' }) },
};
route('get', '/creations', {
    operationId: 'listCreations', summary: 'What AI can make: every creation that is live now', tags: ['creations'], security: [],
    description: 'Public, cached for five minutes and open to every origin (Access-Control-Allow-Origin: *). Each answer carries an ETag over what it says (generated_at and the "as of" time in the Markdown left out); send it back in If-None-Match and an unchanged list answers 304 with no body. One entry per thing AI can make, built from the registered workflows and tasks (ai.creation-list@1): the product, a plain name, what the person gives it and what comes back, the workflow or task behind it, who may use it, whether it can cost coins and where to start. Only a workflow whose status is active is listed. The same list as Markdown is GET /api/v1/creations.md, or this path with ?format=markdown, and it is in /llms.txt.',
    responses: { 200: json('The live catalogue', creationList), ...errors([429]) },
});
route('get', '/creations.md', {
    operationId: 'listCreationsMarkdown', summary: 'What AI can make, as Markdown', tags: ['creations'], security: [],
    description: 'The same live catalogue grouped by product, for AI readers and pages that want plain text (ai.creation-list@1).',
    responses: { 200: { description: 'The catalogue as Markdown', content: { 'text/markdown': { schema: { type: 'string' } } } }, ...errors([429]) },
});


// ── The AI companies OpenVibe sends work to now (server/companies.js) ───────────────────────
const answer = str({ enum: ['yes', 'no', 'unknown'] });
const aiCompany = {
    type: 'object', additionalProperties: false,
    required: ['id', 'company', 'label', 'says', 'uses', 'models', 'keeps', 'trains', 'our_account', 'region', 'wording', 'policy_url', 'checked_on'],
    properties: {
        id: str({ pattern: '^[a-z0-9-]{1,80}$' }), company: str(),
        label: str({ enum: ['private', 'anonymized', 'community'] }),
        says: str({ description: 'What the company does with what you send, in plain words; "We don\'t know" when nobody recorded it' }),
        uses: arrayOf(str()), models: arrayOf(str()),
        keeps: { type: 'object', additionalProperties: false, required: ['answer', 'days', 'source'], properties: { answer, days: nullable('integer'), source: nullable('string', { format: 'uri' }) } },
        trains: { type: 'object', additionalProperties: false, required: ['answer', 'source'], properties: { answer, source: nullable('string', { format: 'uri' }) } },
        our_account: arrayOf({
            type: 'object', additionalProperties: false, required: ['switch', 'on', 'proof', 'source', 'checked_on'],
            description: 'Where the company trains unless an account turns it off: which side our account is on. on is null when nobody checked in the last 90 days, and then it may train.',
            properties: {
                switch: str({ description: 'The side where it does not train, in words ("on the Gemini API paid tier")' }), on: nullable('boolean'),
                proof: nullable('string', { description: 'What was seen on our account, and where' }), source: nullable('string', { format: 'uri' }),
                checked_on: nullable('string', { format: 'date' }),
            },
        }),
        region: nullable('string'), wording: nullable('string', { description: 'The company\'s own words, as read on its page' }),
        policy_url: nullable('string', { format: 'uri' }), checked_on: nullable('string', { format: 'date' }),
    },
};
const workCount = { type: 'object', additionalProperties: false, required: ['workflow', 'n'], properties: {
    workflow: str(), n: { type: ['integer', 'null'], minimum: 5 },
} };
const workFacts = { type: 'object', additionalProperties: false, required: ['average_ms', 'timed_runs', 'own_runs', 'lent_runs', 'located_runs'],
    properties: { average_ms: { type: ['integer', 'null'], minimum: 0 },
        ...Object.fromEntries(['timed_runs', 'own_runs', 'lent_runs', 'located_runs'].map((k) => [k, integer({ minimum: 0 })])) } };
const workPeriod = { type: 'object', additionalProperties: false, required: ['total', 'work', 'facts'], properties: {
    total: integer({ minimum: 0 }), work: arrayOf(workCount), facts: workFacts,
} };
const workHour = { type: 'object', additionalProperties: false, required: ['hour', 'n', 'work'], properties: {
    hour: str({ format: 'date-time' }), n: integer({ minimum: 0 }), work: arrayOf(workCount),
} };
route('get', '/work-day', {
    operationId: 'getWorkDay', summary: 'Finished work across OpenVibe, with thirty days of hourly aggregates', tags: ['creations'], security: [],
    description: 'Public, cached for five minutes. Only successful, non-synthetic service work without a person on whose behalf it ran. Fixed UTC workflow/hour cells below five are excluded from every total and comparison. Inside each cell a timed, own or lent count of one to four is dropped before any sum, so no two windows differ by it. Own and lent runs need evidence of the hardware (the host\'s own model, a community machine or pool), not only who paid; located is their sum. average_ms is null without five timed runs. No person, prompt, answer, model or cost.',
    responses: {
        200: json('The counts', { type: 'object', additionalProperties: false,
            required: ['as_of', 'from', 'hours', 'total', 'work', 'facts', 'by_hour', 'history', 'comparisons', 'periods'], properties: {
                ...workPeriod.properties, as_of: str({ format: 'date-time' }), from: str({ format: 'date-time' }), hours: integer({ minimum: 24, maximum: 24 }),
                by_hour: { ...arrayOf(workHour), minItems: 24, maxItems: 24 }, history: { ...arrayOf(workHour), minItems: 720, maxItems: 720 },
                comparisons: { type: 'object', additionalProperties: false, required: ['previous_day', 'previous_week'], properties: { previous_day: workPeriod, previous_week: workPeriod } },
                periods: { type: 'object', additionalProperties: false, required: ['week', 'month'], properties: Object.fromEntries(['week', 'month'].map((k) => [k, {
                    ...workPeriod, required: [...workPeriod.required, 'previous'], properties: { ...workPeriod.properties, previous: workPeriod },
                }])) },
            } }), ...errors([429, 503]),
    },
});
route('get', '/ai-companies', {
    operationId: 'listAiCompanies', summary: 'The AI companies OpenVibe sends work to now, and what each does with it', tags: ['privacy'], security: [],
    description: 'Public, cached for five minutes and open to every origin. One entry per company the router may send work to right now (switched on, with its key present), and Google whenever POST /api/v1/decisions can call its Decisions API: its name, what it is used for and which models, whether it keeps what it is sent and for how long, whether it trains on it, each fact with the page it was read from, its policy link and the day it was checked. A fact nobody recorded is "unknown". No key, price, spend or internal name is in it. A failed read answers 503, never an empty list.',
    responses: { 200: json('The companies in use now', { type: 'object', additionalProperties: false, required: ['companies', 'count', 'generated_at'], properties: { companies: arrayOf(aiCompany), count: integer({ minimum: 0 }), generated_at: str({ format: 'date-time' }) } }), ...errors([429, 503]) },
});

// ── The owner's hosts and what they cost (plan §AB.10, §AB.17) ───────────────────────────────────────
const priceRow = {
    type: 'object', additionalProperties: false,
    required: ['provider', 'plan', 'vcpu', 'ram_gb', 'usd_per_hour', 'usd_per_month', 'at', 'source_url'],
    properties: {
        provider: str(), plan: str(), vcpu: nullable('number'), ram_gb: nullable('number'), gpu: str(),
        usd_per_hour: nullable('number'), usd_per_month: nullable('number'),
        at: nullable(str({ format: 'date-time' })), source_url: nullable(str({ format: 'uri' })),
        live: { type: 'boolean' }, currency: str(), stale: { type: 'boolean' }, note: str(),
        // The rate a euro price was converted with, when it was converted at all.
        fx: {
            type: 'object', additionalProperties: false,
            required: ['rate', 'base', 'quote'],
            properties: { rate: { type: 'number' }, base: str(), quote: str(), source_url: str(), at: str({ format: 'date-time' }) },
        },
    },
};
const priceList = {
    type: 'object', additionalProperties: false, required: ['ok', 'kind', 'rows', 'count', 'at'],
    properties: {
        ok: { type: 'boolean' }, kind: str(), rows: arrayOf(priceRow), count: integer({ minimum: 0 }),
        at: str({ format: 'date-time' }), cached: { type: 'boolean' },
    },
};
route('get', '/prices/servers', {
    operationId: 'listServerPrices', summary: 'What an agent desktop costs, host by host', tags: ['prices'], security: [],
    description: 'Public, cached for an hour, no token. One row per host: the cheapest plan that fits an agent desktop (2 vCPU, 4 GB), with the price, the day it was read and the page it was read from. The prices that come in euros carry the rate of the day that converted them. A host that publishes no price we can read is not in the table.',
    responses: { 200: json('The prices', priceList), ...errors([429]) },
});
route('get', '/prices/gpus', {
    operationId: 'listGpuPrices', summary: 'What a GPU hour costs, marketplace by marketplace', tags: ['prices'], security: [],
    description: 'Public, cached for an hour, no token. One row per provider, card and kind, read from the provider\'s own page: the price, the day it was read and where it came from. A reading that could not be refreshed is marked stale.',
    responses: { 200: json('The prices', priceList), ...errors([429]) },
});

// ── AI tasks and choices (rich-content plan §1) ──────────────────────────────────────────────
const taskCategory = str({ enum: require('./choices').CATEGORIES });
const taskTags = { ...arrayOf(str({ pattern: '^[a-z][a-z0-9_-]{0,39}$' })), maxItems: 12, uniqueItems: true };
const taskQuality = nullable('string', { enum: ['low', 'medium', 'high', 'max', null] });

route('get', '/task-categories', {
    operationId: 'listTaskCategories', summary: 'The default model and quality for each task category', tags: ['choices'], security: [],
    description: 'Public. Lists each category and its tasks, with the eligible model selected by Exchange Arena measurements, the owner’s default, or the built-in. Only a measured selection includes an Arena result.',
    responses: { 200: json('The routing categories', {
        type: 'object', required: ['categories'], properties: { categories: arrayOf(ref('TaskCategoryRoute')) },
    }), ...errors([429]) },
});
route('get', '/tasks', {
    operationId: 'listTasks', summary: 'The task catalogue: every named piece of AI work', tags: ['choices'], security: [],
    description: 'Public. A task names its service, its kind (text, code, vision, image, search), its routing category and tags, one sentence and its built-in default choice. A service registers its own with POST /api/v1/tasks. image.picture is the shared image task: find licensed Commons/Openverse pictures or make one with the owner\'s configured image model, every picture stored in Media and returned by Media id.',
    responses: { 200: json('The catalogue', { type: 'object', required: ['tasks'], properties: { tasks: arrayOf(ref('Task')) } }), ...errors([429]) },
});
route('post', '/tasks', {
    operationId: 'registerTask', summary: 'Register a task in the caller’s own namespace', tags: ['choices'], security: SERVICE,
    description: 'ai.workflow.manage. Only a service token registers tasks, and only under its own namespace: the workflow is the service’s own or a general AI workflow (ai.generate, ai.complete, ai.image, image.picture, research.gather). A registration is audited.',
    requestBody: body({ type: 'object', required: ['name', 'kind', 'sentence', 'default'], properties: {
        name: str({ pattern: '^[a-z][a-z0-9_-]*\\.[a-z0-9_.-]{1,100}$' }), kind: str({ enum: ['text', 'code', 'vision', 'image', 'search'] }),
        category: taskCategory, tags: taskTags, sentence: str({ maxLength: 300 }), default: ref('Choice'), workflow: str(),
    } }),
    responses: { 200: json('The registered task', { type: 'object', required: ['task'], properties: { task: ref('Task') } }), 422: problem, ...errors([400, 401, 403]) },
});
route('get', '/choices', {
    operationId: 'getChoice', summary: 'The resolved selection for a task and the options to choose from', tags: ['choices'], security: [],
    description: 'The person\'s own token is optional: with none, the signed-out default resolves. Use picked for the selection, why for its source (run, saved, kind, owner, category, builtin), and recommended_pick for the recommendation. choice and recommended carry the same selections (Auto stays openvibe/auto); a catalogue example for Auto or Cheapest is only in catalog_estimate. Only run.answered tells you what answered. Options are grouped by source (openvibe, keys, machines); an unknown price stays null.',
    parameters: [query('task', str({ pattern: '^[a-z][a-z0-9_-]*\\.[a-z0-9_.-]{1,100}$' }), 'The task (design.icon). Omitted, the route answers 404.')],
    responses: { 200: json('The resolved choice and the options', ref('ChoiceView')), 401: problem, 404: problem, 422: problem, ...errors([429]) },
});

// ── The apps a person allows to use their own key (L55 C3) ───────────────────────────────────
route('get', '/allowed-keys/{subject}', {
    operationId: 'allowedKeys', summary: 'Which providers this person allowed this service to use their own key for', tags: ['keys'], security: SERVICE,
    description: 'ai.run.create. The providers this person allowed THIS service to use their own key for, and that they hold a key for: names only, never key material. A person who allowed this service nothing gets 404, and nothing at all about their keys.',
    parameters: [path('subject', str({ pattern: '^usr_[0-9A-HJKMNP-TV-Z]{26}$' }))],
    responses: { 200: json('The provider names', ref('AllowedKeys')), 404: problem, ...errors([401, 403]) },
});

// ── A person's free allowance, for a first-party service acting for them (plan §AD.17) ──────────────
route('get', '/allowance/{subject}', {
    operationId: 'serviceAllowance', summary: 'A person\'s free allowance left today, for a service acting for them', tags: ['keys'], security: SERVICE,
    description: 'ai.run.create, a first-party service only (an app is refused). The tier, its tokens, what today used, what is left (null when the rank has no cap) and when it resets: Actor checks a turn fits before it starts one on the free AI.',
    parameters: [path('subject', str({ pattern: '^usr_[0-9A-HJKMNP-TV-Z]{26}$' }))],
    responses: { 200: json('The person\'s allowance (null when the free tier is off)', { type: 'object', required: ['subject', 'allowance'], properties: { subject: str(), allowance: { type: ['object', 'null'] } } }), 404: problem, ...errors([401, 403]) },
});

// ── Memory (Memory M2a) ──────────────────────────────────────────────────────────────────────
const memoryItem = ref('MemoryItem');
const memoryBody = ref('MemoryWriteRequest');
const memoryResult = ref('MemoryResult');
const memorySecurity = SERVICE;   // the person's own token, or a service token plus on_behalf_of
route('post', '/memory/items:batch', {
    operationId: 'importMemoryItems', summary: 'Import up to 200 memory items', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write. Redaction runs again on the server; an item that is only a secret is refused. Dedupe is by text_mac within owner and scope: the same text updates seen_at and adds the source. AI-produced items are suggestions until the person accepts them.',
    requestBody: body(memoryBody),
    responses: { 200: json('The stored (or deduped) items', memoryResult), 422: problem, 503: problem, ...errors([400, 401, 403]) },
});
route('get', '/memory/items', {
    operationId: 'listMemoryItems', summary: 'List the person’s own memory items', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read. q searches decrypted text in-process over that owner’s rows only, capped at 2,000.',
    parameters: [query('scope', str()), query('status', str({ enum: ['active', 'suggested', 'archived', 'conflict'] })), query('q', str()), query('on_behalf_of', str())],
    responses: { 200: json('The person’s items', memoryResult), 403: problem, 503: problem, ...errors([401]) },
});
route('delete', '/memory/items', {
    operationId: 'deleteMemorySource', summary: 'Delete everything from one source, one scope, or both', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write. Name a source, a scope (user or project:<slug>), or both; naming neither is refused. Delete means gone: the rows are removed and the profiles of every scope that changed are rebuilt. A note another source also holds in its own words is kept with the named source removed (unlinked), and a note merged into a deleted one comes back (restored).',
    parameters: [query('source', str(), 'The adapter id or service to delete'), query('scope', str(), 'user or project:<slug>'), query('on_behalf_of', str())],
    responses: { 200: json('How many rows were removed', memoryResult), 422: problem, 503: problem, ...errors([401, 403]) },
});
route('get', '/memory/items/{id}', {
    operationId: 'getMemoryItem', summary: 'Read one memory item', tags: ['memory'], security: memorySecurity,
    parameters: [path('id', str()), query('on_behalf_of', str())],
    responses: { 200: json('The item', memoryResult), 404: problem, 503: problem, ...errors([401, 403]) },
});
route('patch', '/memory/items/{id}', {
    operationId: 'updateMemoryItem', summary: 'Change text, kind, scope or status', tags: ['memory'], security: memorySecurity,
    parameters: [path('id', str())],
    requestBody: body(memoryBody),
    responses: { 200: json('The changed item', memoryResult), 404: problem, 422: problem, 503: problem, ...errors([401, 403]) },
});
route('delete', '/memory/items/{id}', {
    operationId: 'deleteMemoryItem', summary: 'Delete one memory item', tags: ['memory'], security: memorySecurity,
    parameters: [path('id', str()), query('on_behalf_of', str())],
    responses: { 200: json('How many rows were removed', memoryResult), 404: problem, 503: problem, ...errors([401, 403]) },
});
route('post', '/memory/items/{id}/split', {
    operationId: 'splitMemoryItem', summary: 'Undo a merge: the item and the one it swallowed go apart again', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write. The person’s own token only. An item that was merged into another one is restored with its own text and its own sources; the winner keeps only its own sources again.',
    parameters: [path('id', str())],
    responses: { 200: json('The items again', memoryResult), 404: problem, 409: problem, 503: problem, ...errors([401, 403]) },
});
route('post', '/memory/items/{id}/settle', {
    operationId: 'settleMemoryConflict', summary: 'Settle a conflict between two notes', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write. The person’s own token only. keep names the item that stays (active again); every other item of the conflict both belong to now is archived (archived_ids). Both must be marked conflict and in the same conflict when it runs, or it is refused with 409 memory.not_conflict and changes nothing; the same settle sent again after it committed answers with its receipt and replayed: true. A conflict never reaches an agent until it is settled.',
    parameters: [path('id', str())],
    requestBody: body({ type: 'object', required: ['keep'], properties: { keep: str({ description: 'The id of the item that stays' }) } }),
    responses: { 200: json('The kept item and the archived one', memoryResult), 404: problem, 409: problem, 422: problem, 503: problem, ...errors([401, 403]) },
});
// ── Memory M5: services, the portable file and team sharing ─────────────────────────────────────
const memoryServiceList = {
    type: 'object', required: ['providers'],
    properties: { providers: { type: 'array', items: { type: 'object', additionalProperties: true } } },
};
const memoryServiceView = { type: 'object', required: ['service'], properties: { service: { type: 'object', additionalProperties: true } } };
const memoryServicePut = {
    type: 'object',
    properties: {
        key: str({ minLength: 8, maxLength: 400, description: 'The person’s own key. It is sealed and never returned.' }),
        base_url: str({ maxLength: 500, description: 'A self-hosted endpoint: https, port 443 or 8443, a public host name that resolves to a public address, no credentials or query.' }),
        account: str({ maxLength: 200, description: 'An optional user or agent id the service needs.' }),
    },
};
route('get', '/memory/services', {
    operationId: 'listMemoryServices', summary: 'The memory services the person connected', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read. One entry per mem0, Letta and Zep: whether it is connected, its last four key characters (never the key), its health and the last sync count.',
    responses: { 200: json('The services', memoryServiceList), 503: problem, ...errors([401, 403]) },
});
route('put', '/memory/services/{provider}', {
    operationId: 'putMemoryService', summary: 'Store or replace a memory service key and test it', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write. The key is sealed with AI_CREDENTIALS_KEY and never returned, logged or put in an error. A refused key keeps the connection with status failing and a short redacted reason.',
    parameters: [path('provider', str({ enum: ['mem0', 'letta', 'zep'] }))],
    requestBody: body(memoryServicePut),
    responses: { 200: json('The connection, without the key', memoryServiceView), 422: problem, 503: problem, ...errors([401, 403]) },
});
route('delete', '/memory/services/{provider}', {
    operationId: 'deleteMemoryService', summary: 'Forget a memory service key', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write. The sealed row is deleted; the notes it imported stay until the person deletes them.',
    parameters: [path('provider', str({ enum: ['mem0', 'letta', 'zep'] }))],
    responses: { 200: json('What was removed', { type: 'object', properties: { removed: integer() } }), 404: problem, 503: problem, ...errors([401, 403]) },
});
route('post', '/memory/services/{provider}/sync', {
    operationId: 'syncMemoryService', summary: 'Read a connected service and put its notes in the store', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write. The key is opened for this call only. Up to 1,000 records are read; the store redacts each item again and dedupes by its text MAC. The answer is counts, never text. A reviewed sync sends keep (the index of each note ticked in a discovery) and that source’s discovery_hash: only those notes are written, and nothing (409 memory.discovery_changed) when the service now holds other notes than the discovery showed. Without either field (no body, or {}) every note is synced, as before. A body that is not a JSON object, or has any other field, is refused (422), and so is one that is not application/json (415), before the service is read. A service disconnected during the sync gets nothing more written (409 memory.service_disconnected).',
    parameters: [path('provider', str({ enum: ['mem0', 'letta', 'zep'] }))],
    requestBody: body({ type: 'object', additionalProperties: false, properties: {
        keep: { ...arrayOf(integer({ minimum: 0, maximum: 199 })), maxItems: 200, description: 'The notes to write, by their index in the discovery' },
        discovery_hash: str({ description: 'The discovery_hash that discovery answered for this source' }),
    } }, false),
    responses: { 200: json('What the sync found and imported', { type: 'object', additionalProperties: true }), 409: problem, 415: problem, 422: problem, 502: problem, 503: problem, ...errors([401, 403]) },
});
route('get', '/memory/discover', {
    operationId: 'discoverMemory', summary: 'See what the named memory services hold, without writing anything', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read, the person’s own token only. Read-only and opt-in per source: only the services named in sources are read, and nothing is written (no item, no sync time, no connection health). Per source: found, new, same (already in the store) and skipped (only a secret) counts, and up to 200 redacted notes with their index and change, and a discovery_hash of exactly those notes for a reviewed sync. A source that is not connected or fails is reported on its own.',
    parameters: [query('sources', str({ description: 'Comma-separated: mem0, letta, zep. Required; nothing is read unless named.' }))],
    responses: { 200: json('What each named source holds', { type: 'object', additionalProperties: true }), 404: problem, 422: problem, 503: problem, ...errors([401, 403]) },
});
route('get', '/memory/export', {
    operationId: 'exportMemory', summary: 'The one portable memory file (ai.memory-export@1)', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read. The person’s own items decrypted for their own export, at most 10,000, with no id, owner, merge link or conflict pair. The body is the person’s plaintext: answer it no-store.',
    parameters: [query('scope', str({ description: 'user or project:<slug>; empty for every scope' })), query('source', str({ description: 'one source: the notes it holds in its own words, written under that source; empty for every source' }))],
    responses: { 200: json('The portable file', { type: 'object', additionalProperties: true }), 503: problem, ...errors([401, 403]) },
});
route('post', '/memory/import:preview', {
    operationId: 'previewMemoryImport', summary: 'What a portable memory file would do to the store', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write, the person’s own token. Writes nothing. Each item is new, same (already kept), conflict (the store holds a different text from the same source, file and heading; the answer shows both) or skip (empty or only a secret). A conflict is also two or more texts in the file for one source, file and heading (alternatives). The file_hash names this file and the store_revision the part of the store it was compared with, for a reviewed import.',
    requestBody: body({ type: 'object', additionalProperties: true }),
    responses: { 200: json('The preview', { type: 'object', additionalProperties: true }), 422: problem, 503: problem, ...errors([401, 403]) },
});
route('post', '/memory/import', {
    operationId: 'importMemory', summary: 'Import a portable memory file', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.write. The body must validate ai.memory-export@1. Each item is redacted again; a secret-only item is skipped and a conflict is imported as a suggestion. Dedupe is by text MAC within owner and scope. The whole file is written in one transaction. With keep (indexes into items) and the preview’s file_hash and store_revision beside the file, only the ticked items are written; any one of the three makes it a reviewed import and all three are then required. A different file (409 memory.file_changed) or a store that moved since the preview (409 memory.store_changed) is refused, and kept items that conflict with the store or with each other are marked as one conflict. The same approval sent again after it committed answers with its receipt and replayed: true; nothing is written twice.',
    requestBody: body({ type: 'object', additionalProperties: true }),
    responses: { 200: json('What was imported', { type: 'object', additionalProperties: true }), 422: problem, 503: problem, ...errors([401, 403]) },
});
route('get', '/memory/shared', {
    operationId: 'listSharedMemory', summary: 'The memory stores other people shared with the person', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read. The person’s own token only. Ids and access metadata only, never a note.',
    responses: { 200: json('The shared stores', { type: 'object', properties: { stores: arrayOf({ type: 'object', additionalProperties: true }) } }), 503: problem, ...errors([401, 403]) },
});
route('get', '/memory/stores/{owner}', {
    operationId: 'readSharedMemory', summary: 'One shared store’s active notes', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read. canView is checked first: the owner or a member sees active notes, read-only; anybody else gets memory.not_found, never a count or a title.',
    parameters: [path('owner', str({ pattern: '^usr_[0-9A-HJKMNP-TV-Z]{26}$' })), query('scope', str())],
    responses: { 200: json('The shared store’s active notes', { type: 'object', additionalProperties: true }), 404: problem, 503: problem, ...errors([401, 403]) },
});
route('get', '/memory/profile', {
    operationId: 'getMemoryProfile', summary: 'The cached profile for one scope', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read. The person\u2019s own profile, or an agent\u2019s: a service token with on_behalf_of reads only a scope its grant names, and that read is audited in memory_reads with the note ids it was built from, never the text. Rebuilt by the cheap tier only when items_hash changes, at most once an hour per owner and scope; the result is stored as written.',
    parameters: [query('scope', str()), query('on_behalf_of', str())],
    responses: { 200: json('The cached profile', memoryResult), 503: problem, ...errors([401, 403]) },
});
route('get', '/memory/reads', {
    operationId: 'listMemoryReads', summary: 'The person’s own read log', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read. The person’s own token only: who read their memory, for what, in which scopes, how many notes and when. The answer never carries the note ids and never the text, only the count of what was read.',
    parameters: [query('limit', integer({ minimum: 1, maximum: 200 }), 'How many reads at most (50 by default)')],
    responses: { 200: json('The reads', memoryResult), 503: problem, ...errors([401, 403]) },
});
route('get', '/memory/search', {
    operationId: 'searchMemoryForAgent', summary: 'An agent reads active memory in its granted scopes', tags: ['memory'], security: memorySecurity,
    description: 'ai.memory.read plus on_behalf_of. Active items only, at most 8, in the scopes the token’s grant names (user always; project:* only when granted). The read is audited in memory_reads with item ids, never text.',
    parameters: [query('q', str()), query('scopes', str(), 'Comma-separated scopes; default user'), query('purpose', str(), 'The task or run the person sees'), query('on_behalf_of', str())],
    responses: { 200: json('At most 8 active items', memoryResult), 403: problem, 503: problem, ...errors([401]) },
});
// ── Memory M3: the guided cloud import (person token only) ─────────────────────────────────
route('get', '/memory/import/providers', {
    operationId: 'getMemoryImportProviders', summary: 'The walkthroughs and the extraction prompt for the cloud import', tags: ['memory'], security: memorySecurity,
    description: 'The person’s own token only. Where to request each export (ChatGPT, Claude, Gemini), what arrives, how long it takes, and the prompt to paste into any assistant. The answer contains no note.',
    responses: { 200: json('The providers and the prompt', { type: 'object', properties: { providers: arrayOf({ type: 'object' }), prompt: str() } }), 403: problem, 503: problem, ...errors([401]) },
});
route('post', '/memory/import/preview', {
    operationId: 'previewMemoryImport', summary: 'Parse and redact an export into a two-hour draft', tags: ['memory'], security: memorySecurity,
    description: 'The person’s own token only. Send a .zip export, one multipart form (the Codes page forwards it untouched), a text/plain paste, or JSON { provider, text }. Nothing enters memory_items: the candidates are sealed into memory_imports with AI_MEMORY_KEY and expire after two hours. The answer is the draft id and the redacted candidates.',
    requestBody: {
        required: true,
        content: {
            'application/zip': { schema: { type: 'string', format: 'binary' } },
            'multipart/form-data': { schema: { type: 'object', properties: { provider: str({ enum: ['chatgpt', 'claude-ai', 'gemini-apps', 'other'] }), file: { type: 'string', format: 'binary' }, text: str() } } },
            'text/plain': { schema: { type: 'string' } },
            'application/json': { schema: { type: 'object', properties: { provider: str(), text: str() } } },
        },
    },
    responses: { 200: json('The sealed draft and its candidates', ref('MemoryResult')), 413: problem, 422: problem, 503: problem, ...errors([401, 403]) },
});
route('post', '/memory/import/{id}/commit', {
    operationId: 'commitMemoryImport', summary: 'Keep the ticked candidates and delete the draft', tags: ['memory'], security: memorySecurity,
    description: 'The person’s own token only. keep names the preview keys (k1, k2, …) to store. They go through the normal batch import (redaction again, dedupe), and the draft is deleted; the keys not sent are not stored. An expired draft answers 410.',
    parameters: [path('id', str())],
    requestBody: body({ type: 'object', properties: { keep: arrayOf(str()) } }),
    responses: { 200: json('What was kept and left out', ref('MemoryResult')), 404: problem, 410: problem, 422: problem, 503: problem, ...errors([401, 403]) },
});
route('delete', '/memory/import/{id}', {
    operationId: 'discardMemoryImport', summary: 'Throw a preview draft away', tags: ['memory'], security: memorySecurity,
    description: 'The person’s own token only. The draft and its candidates are deleted; nothing was ever stored in memory_items.',
    parameters: [path('id', str())],
    responses: { 200: json('How many candidates were discarded', ref('MemoryResult')), 404: problem, 410: problem, 503: problem, ...errors([401, 403]) },
});

// ── Runs ──────────────────────────────────────────────────────────────────────────────────────
route('post', '/runs', {
    operationId: 'createRun', summary: 'Start a workflow run (201 finished, 202 queued or running, 200 replay)', tags: ['runs'], security: SERVICE,
    description: 'ai.run.create. ?wait=ms waits for the result (bounded by the service maximum); ?stream=1 answers text/event-stream (delta { text } as the answer is written, then run { run }, or error { code, message }). A 202 carries Location: /api/v1/runs/{id}.',
    parameters: [query('wait', integer({ minimum: 0 }), 'Milliseconds to wait for the result'), query('stream', { type: 'string', enum: ['1'] }, 'Answer server-sent events')],
    requestBody: body(runBody(['workflow'])),
    responses: {
        201: json('Finished (or served from the cache)', ref('RunResponse')),
        202: { description: 'Still queued or running', headers: { Location: { schema: { type: 'string' } } }, content: { 'application/json': { schema: ref('RunResponse') } } },
        200: json('An idempotent replay of an earlier run', ref('RunResponse')),
        429: { ...problem, headers: { 'Retry-After': { schema: { type: 'integer' } } } },
        ...errors([400, 401, 403, 404, 409, 413, 422, 503]),
    },
});
// The picture-orientation detector (pictures, 2026-11-11 part 3): one small picture in, the clockwise turn needed to
// make it upright. The owner's setting decides whether it runs at all; media enforces the confidence.
route('post', '/vision/orientation', {
    operationId: 'detectPictureOrientation', summary: 'Which way is up in one picture: 0, 90, 180 or 270 degrees', tags: ['runs'], security: SERVICE,
    description: 'ai.run.create. Runs the `pics.orientation` workflow on a 256 px copy (a data URL) or a Media reference. The owner\'s task defaults decide: method off answers `{ method: "off", answered: false }` and spends nothing; the daily picture cap and daily USD budget answer 429 before a model is called. A person may use it for the owner console\'s check; a service needs the `pics.orientation` namespace. The answer carries the run id, the model, the cost and the receipt id.',
    requestBody: body({ type: 'object', additionalProperties: false, required: ['image'], properties: {
        image: { type: 'object', additionalProperties: false, minProperties: 1, properties: {
            data_url: str({ maxLength: 4000000, description: 'a base64 JPEG, PNG or WebP data URL (a 256 px copy)' }),
            media: { type: 'object', additionalProperties: false, required: ['media_id'], properties: { media_id: str({ pattern: '^med_[0-9A-HJKMNP-TV-Z]{26}$' }) } },
        } },
        hint: str({ maxLength: 200 }),
    } }),
    responses: {
        200: json('The answer, or that the detector is off', {
            type: 'object', required: ['method', 'answered'],
            properties: {
                method: { type: 'string', enum: ['off', 'vision'] }, answered: { type: 'boolean' },
                rotation: { type: ['integer', 'null'], enum: [0, 90, 180, 270, null] }, confidence: { type: ['number', 'null'], minimum: 0, maximum: 1 },
                model: { type: ['string', 'null'] }, provider: { type: ['string', 'null'] }, cost_usd: { type: ['number', 'null'] },
                receipt_id: str(), run_id: str(), setting: { type: 'object' }, budget: { type: 'object' },
            },
        }),
        429: { ...problem, headers: { 'Retry-After': { schema: { type: 'integer' } } } },
        ...errors([401, 403, 422, 502, 503]),
    },
});

route('get', '/runs', {
    operationId: 'listRuns', summary: 'The caller\'s runs, newest first', tags: ['runs'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). `all=1` needs ai.usage.read.',
    parameters: [
        query('status', str()), query('workflow', str()), query('target', str()), query('limit', integer({ minimum: 1 })),
        query('before', str(), 'The next page cursor'), query('all', { type: 'string', enum: ['1'] }, 'Every caller\'s runs (ai.usage.read)'),
    ],
    responses: { 200: json('Runs', { type: 'object', required: ['runs'], properties: { runs: arrayOf(ref('Run')) } }), ...errors([400, 401, 403, 429]) },
});
route('get', '/runs/{id}', {
    operationId: 'getRun', summary: 'One run with its citations and request log', tags: ['runs'], security: SERVICE_OR_APP,
    description: 'ai.run.read (or ai.run.create; an app token needs ai.app.run). Another caller\'s run answers 404.',
    parameters: [path('id', str())],
    responses: { 200: json('The run', { type: 'object', required: ['run'], properties: {
        run: ref('Run'), citations: arrayOf(ref('Citation')), requests: arrayOf(ref('RunRequest')),
    } }), ...errors([401, 403, 404, 429]) },
});
route('post', '/runs/{id}/cancel', {
    operationId: 'cancelRun', summary: 'Cancel a queued or running run (owner)', tags: ['runs'], security: SERVICE,
    description: 'ai.run.create. A batch-class run is cancelled, and error.detail says plainly whether its work was already sent: one not yet sent to the provider is never sent and not charged; one being sent or already sent to the provider\'s batch stays cancelled, and an answer the provider returns for it is charged. When the service cannot tell which it is, the answer is 503 run.cancel_unavailable and nothing is cancelled.',
    parameters: [path('id', str())],
    responses: { 200: json('The run', { type: 'object', required: ['run'], properties: { run: ref('Run') } }), ...errors([401, 403, 404, 409, 429, 503]) },
});
route('post', '/runs/{id}/retry', {
    operationId: 'retryRun', summary: 'Retry a failed run as a new run (owner)', tags: ['runs'], security: SERVICE,
    description: 'ai.run.create. The new run carries retry_of. A failed or cancelled run whose input was not retained (passthrough or retain_input false) requires fresh input in the request body; the recovery run still retains no input, is idempotent per source run and fresh input, and is bounded to three recoveries in a retry lineage.',
    parameters: [path('id', str()), query('wait', integer({ minimum: 0 }))],
    requestBody: body({ type: 'object', properties: { input: { type: 'object', description: 'Fresh input for a run whose input was not retained; ignored for ordinary retries.' } } }),
    responses: { 201: json('The new run', { type: 'object', required: ['run'], properties: { run: ref('Run') } }),
        202: json('Still running', { type: 'object', required: ['run'], properties: { run: ref('Run') } }), ...errors([401, 403, 404, 409, 429]) },
});
route('post', '/runs/{id}/advice', {
    operationId: 'adviseRun', summary: 'One advisor call for a run that asked for it (owner)', tags: ['runs'], security: SERVICE,
    description: 'ai.run.create. The run must have been created with advisor (ai.advisor@1). At most 3 uses per run and at most 100 words back; the advice is guidance the executor feeds into its own loop, and each use is on the run receipt (ai.advice@1) with the advice run, model, tokens and cost.',
    parameters: [path('id', str())],
    requestBody: body({ type: 'object', required: ['transcript'], properties: {
        transcript: { type: 'array', minItems: 1, maxItems: 200, items: { type: 'object', required: ['role', 'content'], properties: { role: { type: 'string', enum: ['system', 'user', 'assistant', 'tool'] }, content: str({ maxLength: 200000 }) } } },
        question: str({ maxLength: 4000 }), model: str({ description: 'provider/model; omitted uses the reviewer role default, then the strongest offer' }),
        effort: str({ enum: ['low', 'medium', 'high', 'max'] }), max_words: integer({ minimum: 10, maximum: 100 }),
    } }),
    responses: { 201: json('The advice', { type: 'object', required: ['run_id', 'use', 'advice', 'max_uses', 'advice_run_id'], properties: {
        run_id: str(), use: integer({ minimum: 1, maximum: 3 }), max_uses: integer({ minimum: 1, maximum: 3 }), max_words: integer({ minimum: 10, maximum: 100 }),
        advice: str(), model: str(), effort: str(), usage: { type: 'object', properties: { tokens_in: integer(), tokens_out: integer(), cost_usd: { type: 'number' } } },
        advice_run_id: str(), receipt_id: str(),
    } }), ...errors([401, 403, 404, 409, 413, 422, 429, 502, 503]) },
});
route('get', '/runs/{id}/citations', {
    operationId: 'listRunCitations', summary: 'A run\'s citations', tags: ['runs'], security: SERVICE,
    description: 'ai.run.read.',
    parameters: [path('id', str())],
    responses: { 200: json('Citations', { type: 'object', required: ['citations'], properties: { citations: arrayOf(ref('Citation')) } }), ...errors([401, 403, 404, 429]) },
});
route('post', '/runs/{id}/citations', {
    operationId: 'attachRunCitations', summary: 'Attach sources or citations to a finished run (owner)', tags: ['runs'], security: SERVICE,
    description: 'ai.run.create. 1 to 50 items; every item needs a source_type.',
    parameters: [path('id', str())],
    requestBody: body({ type: 'object', required: ['citations'], properties: { citations: { type: 'array', minItems: 1, maxItems: 50, items: ref('CitationInput') } } }),
    responses: { 201: json('The run\'s citations', { type: 'object', required: ['citations'], properties: { citations: arrayOf(ref('Citation')) } }), ...errors([401, 403, 404, 422, 429]) },
});

// ── Direct operations ────────────────────────────────────────────────────────────────────────
for (const op of ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'embed', 'image']) {
    const appAllowed = op !== 'enrich' && op !== 'image';
    route('post', `/${op}`, {
        operationId: `${op}Run`, summary: `Run ai.${op} directly and wait for the answer`, tags: ['operations'],
        security: appAllowed ? SERVICE_OR_APP : SERVICE,
        description: `${appAllowed ? 'ai.run.create (or an app token with ai.app.run) for a run of workflow ai.${op}' : `ai.run.create for a first-party run of workflow ai.${op}`}. The operation's own input fields sit at the top level; workflow/version are not accepted here.`,
        parameters: [query('wait', integer({ minimum: 0 }), 'Milliseconds to wait; defaults to the service maximum')],
        requestBody: body(directBody),
        responses: {
            201: json('Finished', ref('RunResponse')),
            202: { description: 'Still running', headers: { Location: { schema: { type: 'string' } } }, content: { 'application/json': { schema: ref('RunResponse') } } },
            200: json('An idempotent replay', ref('RunResponse')),
            429: { ...problem, headers: { 'Retry-After': { schema: { type: 'integer' } } } },
            ...errors([400, 401, 403, 404, 409, 413, 422, 503]),
        },
    });
}
route('post', '/research', {
    operationId: 'research', summary: 'Gather research sources for a question (workflow research.gather)', tags: ['operations'], security: SERVICE_OR_APP,
    description: 'ai.run.create (or an app token with ai.app.run). An app\'s run leaves DeepSeek\'s paid web search out and reads only the free sources.',
    parameters: [query('wait', integer({ minimum: 0 }))],
    requestBody: body(directBody),
    responses: { 201: json('Finished', ref('RunResponse')), 202: json('Still running', ref('RunResponse')), 200: json('Replay', ref('RunResponse')), ...errors() },
});

// ── Video analyses (workflow video.analyze; server/video-analysis/) ─────────────────────────
const videoAnalysis = { type: 'object', additionalProperties: true, required: ['id', 'run_id', 'status', 'depth'], properties: {
    id: str({ pattern: '^run_' }), run_id: str({ pattern: '^run_' }), status: str({ enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] }),
    step: nullable('string'), progress: { type: 'number', minimum: 0, maximum: 1 }, steps: arrayOf({ type: 'object', additionalProperties: true }),
    depth: str({ enum: ['quick', 'standard', 'deep'] }), media_id: nullable('string'), input: { type: 'object', additionalProperties: true },
    frames: arrayOf({ type: 'object', additionalProperties: true }), report: nullable('object'), gaps: arrayOf(str()), error: nullable('object'), owner: nullable('object'),
    withheld: { type: 'boolean', description: 'true when Media no longer lets the run\'s verified viewer read the video (deleted or no longer shared): the report and the frames are left out, and the frames route answers 404' },
} };
route('get', '/video-analyses/pricing', {
    operationId: 'videoAnalysisPricing', summary: 'The three depths, their frame caps and their price per minute of video', tags: ['video-analyses'], security: [],
    description: 'Public: what a video analysis costs before anyone signs in. The price is the run estimate held on the tier budgets, not a charge.',
    responses: { 200: json('The depths', { type: 'object', required: ['workflow', 'depths'], properties: {
        workflow: str(), schema: str(), currency: str(),
        depths: arrayOf({ type: 'object', required: ['key', 'frames', 'price_usd_per_minute'], properties: {
            key: str({ enum: ['quick', 'standard', 'deep'] }), label: str(), frames: integer(), price_usd_per_minute: { type: 'number' },
            price_usd_min: { type: 'number' }, frame_every_sec: integer(), transcript_window_sec: integer(),
        } }),
    } }), ...errors([429]) },
});
route('post', '/video-analyses', {
    operationId: 'startVideoAnalysis', summary: 'Start a video analysis (workflow video.analyze)', tags: ['video-analyses'], security: SERVICE,
    description: 'ai.run.create. The video is a Media object, a Media attachment or a Media URL: OpenVibe.Media decides who may read it, and any other URL is refused. The price is computed from the depth and the length the caller names, and held; a person is on_behalf_of. The run makes its progress on GET /video-analyses/{id}/state and writes ai.video-analysis@1.',
    requestBody: body({ type: 'object', required: ['depth'], properties: {
        media_id: str({ pattern: '^med_[0-9A-HJKMNP-TV-Z]{26}$' }), attachment_id: str(), url: str({ format: 'uri' }),
        depth: str({ enum: ['quick', 'standard', 'deep'] }), ask: str({ maxLength: 500 }), language: str({ pattern: '^(auto|[a-z]{2})$' }),
        duration_s: integer({ minimum: 0 }), on_behalf_of: ref('SubjectRef'), idempotency_key: str({ minLength: 8, maxLength: 128 }),
        target: { type: 'object' }, attribution: { type: 'object' },
    } }),
    responses: { 202: json('Accepted', { type: 'object', required: ['video_analysis'], properties: { video_analysis: videoAnalysis, price_usd: { type: 'number' }, held_usd: { type: 'number' } } }), ...errors() },
});
route('get', '/video-analyses', {
    operationId: 'listVideoAnalyses', summary: "The caller's video analyses, newest first", tags: ['video-analyses'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). Each item is the analysis state, with its report when it has one.',
    parameters: [query('limit', integer({ minimum: 1, maximum: 100 }))],
    responses: { 200: json('The video analyses', { type: 'object', required: ['video_analyses'], properties: { video_analyses: arrayOf(videoAnalysis) } }), ...errors() },
});
route('get', '/video-analyses/{id}', {
    operationId: 'getVideoAnalysis', summary: 'A video analysis: its state and, when it ended, the ai.video-analysis@1 report', tags: ['video-analyses'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). Only the requester or the person on_behalf_of may read it; anyone else gets 404.',
    parameters: [path('id', str({ pattern: '^run_' }))],
    responses: { 200: json('The video analysis', { type: 'object', required: ['video_analysis'], properties: { video_analysis: videoAnalysis } }), ...errors() },
});
route('get', '/video-analyses/{id}/state', {
    operationId: 'getVideoAnalysisState', summary: 'Live step progress, the frames and the status', tags: ['video-analyses'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). Small enough to poll: the steps, the frames, the gaps and the error.',
    parameters: [path('id', str({ pattern: '^run_' }))],
    responses: { 200: json('The state', { type: 'object', required: ['video_analysis'], properties: { video_analysis: videoAnalysis } }), ...errors() },
});
route('get', '/video-analyses/{id}/frames/{frame}', {
    operationId: 'getVideoAnalysisFrame', summary: 'One keyframe of a video analysis, as the owner', tags: ['video-analyses'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). The frame is a private Media object; it is served to the requester alone.',
    parameters: [path('id', str({ pattern: '^run_' })), path('frame', integer({ minimum: 0 }))],
    responses: { 200: { description: 'The JPEG', content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } } }, ...errors() },
});

// ── Deep dives (workflow design.deep_dive; server/deep-dive/) ─────────────────────────────
const deepDive = { type: 'object', additionalProperties: true, required: ['id', 'run_id', 'status', 'depth'], properties: {
    id: str({ pattern: '^run_' }), run_id: str({ pattern: '^run_' }), status: str({ enum: ['queued', 'running', 'choosing', 'succeeded', 'failed', 'cancelled'] }),
    step: nullable('string'), progress: { type: 'number', minimum: 0, maximum: 1 }, steps: arrayOf({ type: 'object', additionalProperties: true }),
    question: str(), depth: str({ enum: ['quick', 'thorough', 'expert'] }), site_limit: integer(), price_usd: { type: 'number' },
    candidates: arrayOf({ type: 'object', additionalProperties: true }), captures: arrayOf({ type: 'object', additionalProperties: true }),
    report: nullable('object'), gaps: arrayOf(str()), error: nullable('object'), owner: nullable('object'),
} };
route('get', '/deep-dives/depths', {
    operationId: 'deepDiveDepths', summary: 'The three depths, their site (or page) counts, minutes and price', tags: ['deep-dives'], security: [],
    description: 'Public: what a deep dive costs before anyone signs in. ?kind=research: the general deep dive\'s depths (pages read); without it, the design deep dive\'s (sites captured). The price is the run estimate held on the tier budgets, not a charge.',
    responses: { 200: json('The depths', { type: 'object', required: ['depths'], properties: { kind: str({ enum: ['research', 'design'] }), depths: arrayOf({ type: 'object', required: ['key', 'price_usd'], properties: { key: str({ enum: ['quick', 'thorough', 'expert'] }), label: str(), sites: integer(), pages: integer(), minutes: integer(), price_usd: { type: 'number' }, analysis: str() } }), capture: nullable('object') } }), ...errors([429]) },
});
route('post', '/deep-dives', {
    operationId: 'startDeepDive', summary: 'Start a deep dive (workflow research.deep_dive or design.deep_dive)', tags: ['deep-dives'], security: SERVICE,
    description: 'ai.run.create. kind research: any question, its best pages read and answered with their sources (ai.research@1); kind design (the default): sites captured and read as a designer (ai.deep-dive@1). The price is computed from the kind and depth and held; a person is on_behalf_of. The run makes its progress on GET /deep-dives/{id}/state.',
    requestBody: body({ type: 'object', required: ['question', 'depth'], properties: {
        question: str({ minLength: 1, maxLength: 500 }), depth: str({ enum: ['quick', 'thorough', 'expert'] }),
        kind: str({ enum: ['research', 'design'] }), sites: arrayOf(str({ format: 'uri' })), on_behalf_of: ref('SubjectRef'), idempotency_key: str({ minLength: 8, maxLength: 128 }),
        target: { type: 'object' }, attribution: { type: 'object' },
    } }),
    responses: { 202: json('Accepted', { type: 'object', required: ['deep_dive'], properties: { deep_dive: deepDive, price_usd: { type: 'number' }, held_usd: { type: 'number' } } }), ...errors() },
});
route('get', '/deep-dives', {
    operationId: 'listDeepDives', summary: "The caller's deep dives, newest first", tags: ['deep-dives'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). Each item is the deep dive state, with its report when it has one.',
    parameters: [query('limit', integer({ minimum: 1, maximum: 100 }))],
    responses: { 200: json('The deep dives', { type: 'object', required: ['deep_dives'], properties: { deep_dives: arrayOf(deepDive) } }), ...errors() },
});
route('get', '/deep-dives/{id}', {
    operationId: 'getDeepDive', summary: 'A deep dive: its state and, when it ended, the ai.deep-dive@1 report', tags: ['deep-dives'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). Only the requester or the person on_behalf_of may read it; anyone else gets 404.',
    parameters: [path('id', str({ pattern: '^run_' }))],
    responses: { 200: json('The deep dive', { type: 'object', required: ['deep_dive'], properties: { deep_dive: deepDive } }), ...errors() },
});
route('get', '/deep-dives/{id}/state', {
    operationId: 'getDeepDiveState', summary: 'Live step progress, candidates and status', tags: ['deep-dives'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). Small enough to poll: steps, candidates, captures (ids only) and the error.',
    parameters: [path('id', str({ pattern: '^run_' }))],
    responses: { 200: json('The state', { type: 'object', required: ['deep_dive'], properties: { deep_dive: deepDive } }), ...errors() },
});
route('post', '/deep-dives/{id}/sites', {
    operationId: 'setDeepDiveSites', summary: 'Add or drop sites before Capture, or start it', tags: ['deep-dives'], security: SERVICE,
    description: 'ai.run.create. Allowed while the deep dive is choosing sites (Quick goes on by itself). Any call records the person\'s decision, so Capture starts. 409 once the run has ended or the sites were already chosen; 422 when the list would hold more sites than the run captures (site_limit): drop one for each site you add.',
    parameters: [path('id', str({ pattern: '^run_' }))],
    requestBody: body({ type: 'object', properties: { add: arrayOf(str({ format: 'uri' })), drop: arrayOf(str()), start: { type: 'boolean' } } }),
    responses: { 200: json('Updated', { type: 'object', required: ['deep_dive'], properties: { deep_dive: deepDive } }), ...errors() },
});
route('post', '/deep-dives/{id}/cancel', {
    operationId: 'cancelDeepDive', summary: 'Cancel a deep dive; no later capture or model call starts', tags: ['deep-dives'], security: SERVICE,
    description: 'ai.run.create. Cancels the underlying run.',
    parameters: [path('id', str({ pattern: '^run_' }))],
    responses: { 200: json('Cancelled', { type: 'object', required: ['deep_dive'], properties: { deep_dive: deepDive } }), ...errors() },
});
route('get', '/deep-dives/{id}/shots/{shot}', {
    operationId: 'getDeepDiveShot', summary: 'One private screenshot or crop, as the owner', tags: ['deep-dives'], security: SERVICE,
    description: 'ai.run.read (or ai.run.create). The bytes come from Media; the response is private and no-store. 503 when Media is not configured on this service.',
    parameters: [path('id', str({ pattern: '^run_' })), path('shot', str({ pattern: '^(cap|crop)_' }))],
    responses: { 200: { description: 'The image', content: { 'image/png': { schema: { type: 'string', format: 'binary' } } } }, ...errors([404, 503]) },
});

// ── The budget of a run token (Codes C3) ────────────────────────────────────────────────────
route('put', '/run-budgets/{jti}', {
    operationId: 'putRunBudget', summary: "Register the budget of a run token", tags: ['runs'], security: SERVICE,
    description: "ai.run.create. The budget the service that minted a run token gives it: OpenVibe.AI counts every request of that token against it and refuses the request after the budget is spent (402 ai.run_budget_reached). A token without a budget is never capped.",
    parameters: [path('jti', str(), "The run token's own id")],
    requestBody: body({ type: 'object', properties: { budget_usd: nullable('number'), budget_tokens: nullable('integer'), expires_at: nullable('integer') } }),
    responses: { 200: json('The budget', { type: 'object', required: ['jti'], properties: { jti: str(), budget_usd: nullable('number'), budget_tokens: nullable('integer'), expires_at: integer() } }), ...errors([401, 403, 422]) },
});
route('get', '/run-budgets/{jti}', {
    operationId: 'getRunBudget', summary: 'What a run token may spend, and what it has spent', tags: ['runs'], security: SERVICE,
    description: 'ai.run.create. The counter of one run token: the budget it carries and what the run spent against it.',
    parameters: [path('jti', str(), "The run token's own id")],
    responses: { 200: json('The budget and the spend', { type: 'object', required: ['jti'], properties: { jti: str(), budget_usd: nullable('number'), budget_tokens: nullable('integer'), spent_usd: nullable('number'), spent_tokens: nullable('integer'), expires_at: nullable('integer'), reached: { type: 'boolean' } } }), ...errors([401, 403, 422]) },
});

// ── The half-price batches (server/batch/) ────────────────────────────────────────────────────
const batchItem = {
    type: 'object', required: ['idx', 'status'],
    properties: {
        idx: integer({ minimum: 0 }),
        status: str({ enum: ['queued', 'waiting', 'running', 'succeeded', 'failed', 'expired', 'cancelled'] }),
        model: nullable('string'),
        run_id: nullable('string', { description: 'The run that answered this prompt' }),
        answer: nullable('string'),
        error_code: nullable('string'),
        error_detail: nullable('string'),
        reason: nullable('string', { description: 'The plain note about the prompt: it expired (it was not charged), it was cancelled before it ran (it was not charged), or it was already sent to the provider (it finishes and is charged).' }),
    },
};
const batch = {
    type: 'object', required: ['id', 'status', 'items'],
    properties: {
        id: str(), owner_type: str({ enum: ['user', 'app'] }), owner_id: str(), project_id: nullable('string'),
        status: str({ enum: ['queued', 'running', 'succeeded', 'failed', 'expired', 'cancelled'] }),
        item_count: integer({ minimum: 1, description: 'How many prompts the batch carries' }),
        items: arrayOf(batchItem),
        discount: str({ description: 'The price the batch is charged at: half the retail rate, through Billing like every other request.' }),
        created_at: str({ format: 'date-time' }), updated_at: str({ format: 'date-time' }), finished_at: nullable('string', { format: 'date-time' }),
    },
};
route('post', '/batches', {
    operationId: 'createBatch', summary: 'Submit a batch of prompts to be answered later, at half the retail price', tags: ['batches'], security: SERVICE_OR_APP,
    description: 'ai.run.create (or a developer app\'s ai.app.run). The batch is queued and its prompts are answered later; GET /batches/{id} says where it stands. It is billed through Billing like every other request, at half the retail rate, against the account that submits it (a person\'s Balance, or an app\'s project). A batch carries at most the configured number of prompts; a bigger one is refused with batch.too_large.',
    requestBody: body({ type: 'object', required: ['items'], properties: {
        items: { type: 'array', minItems: 1, items: { oneOf: [str(), { type: 'object', required: ['prompt'], properties: { prompt: str() } }] } },
        model: str({ description: 'The model the prompts are asked of, when the caller names one' }),
        deadline_hours: integer({ minimum: 1, maximum: 72, description: 'How long the batch may wait for spare low-cost capacity (the default is 24). At the deadline a prompt that found no low-cost capacity expires, and the customer is charged nothing.' }),
    } }),
    responses: { 201: json('The queued batch', batch), 403: problem, 422: problem, ...errors([401, 422]) },
});
route('get', '/batches', {
    operationId: 'listBatches', summary: 'The caller\'s own batches', tags: ['batches'], security: SERVICE_OR_APP,
    description: 'ai.run.read. The batches the caller submitted, newest first.',
    responses: { 200: json('The batches', { type: 'object', required: ['batches'], properties: { batches: { type: 'array', items: { type: 'object' } } } }), ...errors([401, 403]) },
});
route('get', '/batches/{id}', {
    operationId: 'getBatch', summary: 'One batch and its prompts', tags: ['batches'], security: SERVICE_OR_APP,
    description: 'ai.run.read. Where the batch stands (queued, running, succeeded, failed) and what each of its prompts was answered with.',
    parameters: [path('id', str())],
    responses: { 200: json('The batch', { type: 'object', required: ['batch'], properties: { batch: batch } }), 404: problem, ...errors([401, 403]) },
});
route('post', '/batches/{id}/cancel', {
    operationId: 'cancelBatch', summary: 'Cancel a batch: the prompts that never had a run are cancelled, and nothing is charged for them', tags: ['batches'], security: SERVICE_OR_APP,
    description: 'ai.run.create (or a developer app\'s ai.app.run). Only the prompts of the batch that never had a run are cancelled, and they are not charged for. A prompt that already has a run (BA2 puts one on the provider\'s own batch API) goes on and settles on its own path: it keeps its status, the answer says it was already sent to the provider, and nobody is told it was not charged. The prompts that already answered keep their answers. The batch itself is cancelled only when nothing is left in flight. Somebody else\'s batch is 404 batch.not_found.',
    parameters: [path('id', str())],
    responses: { 200: json('The cancelled batch', { type: 'object', required: ['batch'], properties: { batch: batch } }), 404: problem, ...errors([401, 403]) },
});

// ── Exchange read API (OpenVibe.Exchange) ───────────────────────────────────────────────────
const exchangeOffer = {
    type: 'object', required: ['provider', 'provider_name', 'model', 'kind', 'trust', 'free', 'free_tier', 'price'],
    properties: {
        provider: str({ description: 'The real upstream, never the router\'s internal provider key' }), provider_name: str(), model: str(),
        kind: str({ enum: ['chat', 'embedding', 'stt', 'image'] }),
        id: nullable('string', { description: 'The exact artifact id a request may pin, when the registry records one' }),
        trust: { type: 'string', enum: ['first-party', 'community'] },
        access: str({ enum: ['OWN_DEPLOYMENT', 'AUTHORIZED_WHOLESALE', 'UNVERIFIED'] }),
        free: { type: 'boolean', description: 'Prepaid capacity with no per-token price (a free server, a subscription, a local machine).' },
        free_tier: { type: 'boolean', description: 'The free allowance and the anonymous Try it may use this offer: its provider is one of AI_FREE_PROVIDERS (default deepseek,local,community; local covers local2 and whisper.cpp) and its output price is at or below AI_FREE_MAX_OUTPUT_PRICE_USD_PER_MTOK (default 1.5). Distinct from free: a priced DeepSeek Flash offer is free_tier true while a dearer priced offer is false.' },
        status: { type: 'string', enum: ['up', 'degraded', 'down'], description: 'Measured, never guessed: down while this offer\'s circuit is open; degraded when more than 5% of at least 10 requests in the last hour failed; up otherwise.' },
        status_reason: nullable('string', { description: 'Plain words for a degraded or down offer: "the provider says the account is out of credit", "the key was refused" or "too many errors in the last hour"' }),
        status_since: nullable('string', { description: 'When the current status began (ISO 8601)' }),
        paused_until: nullable('string', { description: 'The provider stopped this offer until this moment (ISO 8601), e.g. its usage limit; the offer is skipped until then and tried once after' }),
        status_class: nullable('string', { enum: ['balance', 'auth', 'rate_limit', 'transient', 'request'], description: 'The failure class behind a degraded or down status' }),
        price: nullable('object', { properties: { in: { type: 'number' }, out: { type: 'number' }, cached: { type: 'number' }, per: str(), currency: str() } }),
        price_source: nullable('string', { description: 'The price page the card was read from, when recorded' }),
        price_checked_at: nullable('string', { description: 'The date someone checked the price, when recorded' }),
        speed: { type: 'object', properties: { p50_ms: nullable('number'), p95_ms: nullable('number') } },
        uptime: nullable('number', { minimum: 0, maximum: 1, description: 'succeeded / (succeeded + failed) real runs in the window; null when no run reached this offer' }),
        requests: integer({ minimum: 0, description: 'Real attempts in the window (?window=)' }), cached: integer({ minimum: 0, description: 'Cached answers in the window' }),
        requests_7d: integer({ minimum: 0 }), requests_today: integer({ minimum: 0 }),
        uptime_24h: nullable('number', { minimum: 0, maximum: 1, description: 'The same as uptime over the rolling last 24 hours; null below 20 real attempts' }),
        requests_24h: integer({ minimum: 0, description: 'Real attempts in the rolling last 24 hours' }),
        cached_7d: integer({ minimum: 0, description: 'Cached answers (no provider call) in the window, counted apart from requests_7d' }),
        cached_today: integer({ minimum: 0 }),
        cache_hit_share_7d: nullable('number', { minimum: 0, maximum: 1, description: 'Of the prompt tokens this offer\'s attempts reported in the window, the share the provider served from its own prompt cache (0.4 is 40 %). Null below 20 attempts or with no reported input tokens, never 0.' }),
        data_policy: nullable('object', { properties: { trains: nullable('boolean'), retention_days: nullable('integer'), region: nullable('string'), anonymized: nullable('boolean', { description: 'The provider says the request is anonymised before the model sees it' }) } }),
        refusal_rate: nullable('number', { minimum: 0, maximum: 1, description: 'The share of the published probe set this offer refused (0.75 is three probes out of four). null when nobody measured this offer, never 0.' }),
        refusal_measured_on: nullable('string', { description: 'The day the refusal rate was measured' }),
        refusal_prompt_set: nullable('string', { description: 'The version of the published probe set the rate was measured with' }),
        fidelity: nullable('object', { description: 'Provider fidelity measured by OpenVibe.Bench: the same fixed objective set run through every provider that serves this open-weight model. score is the pass rate, n the answered items, interval its 95% Wilson band. Null when Bench has not measured this exact endpoint.', properties: { score: { type: 'number', minimum: 0, maximum: 1 }, n: integer({ minimum: 0 }), interval: { type: ['object', 'null'], properties: { lower: nullable('number'), upper: nullable('number') } }, compared_to: nullable('string'), measured_at: nullable('string'), prompt_set: nullable('string') } }),
        updated_at: nullable('string'),
    },
};
// One of a company's rules on its model: its words, its own page and the day it was read (both null: not checked yet).
const ruleLine = { type: 'object', additionalProperties: false, required: ['says', 'source', 'read_on'], properties: { says: str(), source: nullable('string', { format: 'uri' }), read_on: nullable('string', { format: 'date' }) } };
const exchangeModel = {
    type: 'object', required: ['slug', 'name', 'family', 'kind', 'uncensored', 'offers'],
    properties: {
        slug: str(), canonical: str(), name: str(), family: str(), variant: nullable('string'), uncensored: { type: 'boolean' },
        kind: str({ enum: ['chat', 'embedding', 'stt', 'image'] }), type: str(), context: nullable('integer'), max_output: nullable('integer'),
        capabilities: { type: 'object', properties: { tools: { type: 'boolean' }, json: { type: 'boolean' }, vision: { type: 'boolean' }, stream: { type: 'boolean' } } },
        modalities: arrayOf(str()), description: nullable('string'),
        requests: integer({ minimum: 0, description: 'Real attempts in the window over every offer' }), cached: integer({ minimum: 0 }),
        requests_7d: integer({ minimum: 0 }), requests_today: integer({ minimum: 0 }),
        uptime_24h: nullable('number', { minimum: 0, maximum: 1, description: 'The same as uptime over the rolling last 24 hours; null below 20 real attempts' }),
        requests_24h: integer({ minimum: 0, description: 'Real attempts in the rolling last 24 hours' }),
        cache_hit_share_7d: nullable('number', { minimum: 0, maximum: 1 }),
        cached_7d: integer({ minimum: 0 }), cached_today: integer({ minimum: 0 }), community: { type: 'boolean' },
        cache_hit_share_7d: nullable('number', { minimum: 0, maximum: 1, description: 'The prompt-cache share over this model\'s offers in the window (cached prompt tokens / reported prompt tokens). Null when no offer has enough attempts to measure one.' }),
        offers: arrayOf(exchangeOffer),
        rules: {
            type: 'object', additionalProperties: false, required: ['company', 'age', 'places', 'business', 'may_not', 'key'],
            description: 'The model\'s own company\'s rules, each line with the company\'s page and the day it was read; a line nobody has read says "Not checked yet" with no page or day. What is kept or trained on is each offer\'s data_policy.',
            properties: {
                company: nullable('string'), age: ruleLine, places: ruleLine, business: ruleLine, may_not: arrayOf(ruleLine),
                key: { type: 'object', additionalProperties: false, required: ['answer', 'says'], properties: { answer: str({ enum: ['ours', 'yours', 'open'] }), says: str() } },
            },
        },
    },
};
route('get', '/exchange/market', {
    operationId: 'exchangeMarket', summary: 'Every own-page model and provider offer, enabled or not',
    tags: ['exchange'], security: [], servers: [{ url: 'https://api.openvibe.exchange' }],
    description: 'Public, cached 60 seconds. exchange.market@1 lists provider-page prices per million tokens, routing and preset flags, and model metadata with per-field sources. Metadata refreshes daily; a failed read retains the last copy marked stale. Observed prices may differ from approved routing prices.',
    parameters: [query('limit', integer({ minimum: 1, maximum: 500, default: 100 })),
        query('cursor', str(), 'Continue with next_cursor and the same filters'), query('maker', str()),
        query('open_weights', { type: 'boolean' }), query('kind', str({ enum: ['chat', 'embedding', 'stt', 'image'] }))],
    responses: { 200: json('Market offers with price and metadata provenance', {
        type: 'object', required: ['$schema', 'generated_at', 'metadata', 'total_models', 'total_offers', 'offers', 'next_cursor'],
        properties: {
            $schema: { const: 'exchange.market@1' }, generated_at: str({ format: 'date-time' }),
            total_models: integer({ minimum: 0 }), total_offers: integer({ minimum: 0 }), next_cursor: nullable('string'),
            metadata: { type: 'object', properties: { source: str({ format: 'uri' }), checked_at: nullable('string', { format: 'date-time' }), stale: { type: 'boolean' } } },
            offers: arrayOf({ type: 'object', properties: {
                model: str(), provider: str(), provider_name: str(), provider_model: str(), name: str(), kind: str(),
                price: { type: 'object', properties: { in: nullable('number'), out: nullable('number'), cached: nullable('number'), currency: { const: 'USD' }, per: { const: '1M tokens' } } },
                price_source: nullable('string', { format: 'uri' }), price_checked_at: nullable('string'),
                routed: { type: 'boolean' }, uncensored: { type: 'boolean' }, provider_access: str(),
                maker: nullable('string'), context: nullable('number'), max_output: nullable('number'),
                open_weights: nullable('boolean'), licence: nullable('string'), release_date: nullable('string'), knowledge_cutoff: nullable('string'),
                modalities: { type: ['object', 'null'], properties: { input: arrayOf(str()), output: arrayOf(str()) } },
                fidelity: nullable('object', { properties: { score: nullable('number'), n: integer(), interval: { type: ['object', 'null'], properties: { lower: nullable('number'), upper: nullable('number') } }, compared_to: nullable('string'), measured_at: nullable('string'), prompt_set: nullable('string') } }),
                field_sources: { type: 'object', additionalProperties: str({ format: 'uri' }) },
            } }),
        },
    }), ...errors([422]) },
});
route('get', '/exchange/estimate', {
    operationId: 'exchangeEffortEstimate', summary: 'A current-price p25–p75 cost estimate from 30 days of receipts', tags: ['exchange'], security: [],
    parameters: [query('model', str()), query('effort', effortFields.effort), query('kind', str()), query('input_tokens', integer({ minimum: 1 }))],
    responses: { 200: json('Under twenty observations: null prices with n and basis.status no_data', { type: 'object', required: ['low_usd', 'high_usd', 'n', 'basis'], properties: { low_usd: nullable('number'), high_usd: nullable('number'), n: integer(), basis: { type: 'object' } } }), ...errors([422]) },
});
route('get', '/exchange/curves', {
    operationId: 'exchangeEffortCurves', summary: 'Matched Bench fidelity and receipt cost curves by provider, model and effort', tags: ['exchange'], security: [],
    responses: { 200: json('Points need both a Bench fidelity score and >=20 receipts for the same provider/model', { type: 'object', required: ['points', 'basis'], properties: {
        points: arrayOf({ type: 'object', properties: { provider: str(), model: str(), effort: str({ enum: ['low', 'medium', 'high', 'max'] }), quality_score: { type: 'number' }, fidelity_n: integer(), cost_low_usd: nullable('number'), cost_high_usd: nullable('number'), receipts_n: integer() } }),
        basis: { type: 'object' },
    } }), ...errors([422]) },
});
route('get', '/me/ladders/{id}', {
    operationId: 'myEffortLadder', summary: 'Your own ladder costs by rung', tags: ['exchange'], security: SERVICE,
    parameters: [path('id', str())], responses: { 200: json('Total cost and rung totals', { type: 'object' }), ...errors([401, 403, 404]) },
});
route('get', '/agent-role-defaults', {
    operationId: 'agentRoleDefaults', summary: 'Owner role model and effort defaults', tags: ['admin'], security: SERVICE,
    description: 'ai.config.manage. Reviewer uses a different model provider family than worker.', responses: { 200: json('Role defaults', { type: 'object' }), ...errors([401, 403]) },
});
route('put', '/agent-role-defaults/{role}', {
    operationId: 'putAgentRoleDefault', summary: 'Update and audit a role default', tags: ['admin'], security: SERVICE,
    description: 'ai.config.manage. Exactly one of model or choice_order; concrete effort.', parameters: [path('role', effortFields.agent_role)],
    requestBody: body({ type: 'object', properties: { model: str(), choice_order: arrayOf(str()), effort: effortFields.effort } }),
    responses: { 200: json('Saved default', { type: 'object' }), ...errors([401, 403, 422]) },
});
const measuredCell = { type: 'object', properties: {
    day: str({ format: 'date' }), model: str(), provider: str(), task_kind: str(), runs: integer({ minimum: 20 }),
    ...Object.fromEntries(require('./exchange/metrics-read').MEASURES.map((m) => [m, nullable('number')])),
    samples: { type: 'object', additionalProperties: nullable('integer', { minimum: 20 }) }, computed_at: str({ format: 'date-time' }),
} };
for (const [routePath, id, summary, parameters, properties] of [
    ['/exchange/metrics/models/{model}', 'exchangeModelMetrics', 'Measured model series over 30 or 90 completed UTC days',
        [path('model', str()), query('days', integer({ enum: [30, 90] })), query('kind', str())], { series: arrayOf(measuredCell) }],
    ['/exchange/metrics/compare', 'exchangeCompareMetrics', 'Compare up to six models on chosen measures for one completed UTC day',
        [query('models', str()), query('measures', str()), query('kind', str()), query('day', str({ format: 'date' }))],
        { models: arrayOf({ type: 'object', properties: { model: str(), cells: arrayOf(measuredCell) } }) }],
    ['/exchange/metrics/leaderboard', 'exchangeMetricsLeaderboard', 'A task kind leaderboard for one measure and completed UTC day',
        [query('kind', str()), query('measure', str({ enum: require('./exchange/metrics-read').MEASURES })), query('day', str({ format: 'date' }))], { rows: arrayOf(measuredCell) }],
    ['/exchange/metrics/prices/{model}', 'exchangeModelPriceHistory', 'Daily listed catalogue prices per model and provider',
        [path('model', str()), query('days', integer({ enum: [30, 90] }))], { series: arrayOf({ type: 'object' }) }],
    ['/exchange/metrics/providers/{provider}', 'exchangeProviderHealth', 'Seven days of hourly provider run success and median latency',
        [path('provider', str())], { series: arrayOf({ type: 'object', properties: { hour: str({ format: 'date-time' }), provider: str(), runs: integer({ minimum: 20 }), success_rate: { type: 'number' }, latency_p50_ms: nullable('number'), latency_samples: nullable('integer', { minimum: 20 }) } }) }],
]) route('get', routePath, { operationId: id, summary, tags: ['exchange'], security: [], parameters,
    description: 'Public, cached sixty seconds, CORS enabled. Measured cells and each timing measure require twenty observations. Missing is not zero; prices are listed prices, not measurements. No person, prompt or site identifiers.',
    responses: { 200: json(summary, { type: 'object', properties }), ...errors([422]) } });
route('get', '/exchange/metrics/status', {
    operationId: 'exchangeMetricsStatus', summary: 'Daily measured metrics publication status', tags: ['exchange'], security: [],
    description: 'Public, cached sixty seconds. Complete UTC days from retained run receipts; published cells and each timing measure require twenty samples. No caller or prompt data.',
    responses: { 200: json('Rollup status', { type: 'object', properties: {
        schema: { const: 'exchange.metrics@1' }, minimum_samples: { const: 20 }, published_cells: integer(),
        completed_through: nullable('string', { format: 'date' }), completed_at: nullable('string', { format: 'date-time' }),
        first_day: nullable('string', { format: 'date' }), last_day: nullable('string', { format: 'date' }),
    } }) },
});
route('get', '/exchange/catalog', {
    operationId: 'exchangeCatalog', summary: 'Every model and every offer that serves it', tags: ['exchange'], security: [],
    description: 'Public. The live offers: measured status (up/degraded/down, with a plain reason and since when), price in, out and cached per million tokens, measured p50/p95, uptime, requests, and the provider data policy. Speed and uptime are read from the last seven days of real runs (time to the first token where a receipt recorded one, else the answering attempt\'s total); cached answers are counted apart and excluded from speed, uptime and requests. Uptime is succeeded / (succeeded + failed); null when no data, never 0. A prepaid offer has no price (free: true); free_tier says whether the free allowance and the anonymous Try it may use an offer at all (a named AI_FREE_PROVIDERS source under the output price ceiling). Models carry a kind (chat, embedding, stt, image); chat lists must use kind "chat" and never mix embeddings or speech-to-text.',
    parameters: [query('kind', str({ enum: ['chat', 'embedding', 'stt', 'image'] }), 'Only models of this kind'),
        query('window', str({ enum: ['24h', '7d', '30d', 'all'] }), 'The window the measured uptime, speed and counts cover: the rolling day, the week (default), 30 days or all time. requests_7d, cached_7d and cache_hit_share_7d are there on the week only; requests and cached on every window'),
        query('limit', integer({ minimum: 1, maximum: 500, default: 100 }), 'Page the models (at most 500 a page, in slug order). Without limit or cursor the whole catalogue, unless it is over the 8 MiB answer limit (503 exchange.answer_too_large)'),
        query('cursor', str(), 'Continue with next_cursor and the same filters')],
    responses: { 422: problem, 503: problem, 200: json('The models, grouped by model, with their offers', { type: 'object', required: ['models'], properties: {
        generated_at: str({ format: 'date-time' }), window_days: integer(), window: str({ enum: ['24h', '7d', '30d', 'all'] }), count: integer({ description: 'Models in the whole catalogue, on a page too' }),
        limit: integer({ description: 'On a page only' }), cursor: nullable('string', { description: 'On a page only; the cursor this page continues from, null on the first page' }), next_cursor: nullable('string', { description: 'On a page only; null on the last page' }),
        kind: str({ enum: ['chat', 'embedding', 'stt', 'image'] }),
        families: arrayOf({ type: 'object', properties: { name: str(), models: integer(), offers: integer() } }),
        kinds: arrayOf({ type: 'object', properties: { kind: str(), models: integer(), offers: integer() } }),
        models: arrayOf(exchangeModel),
    } }) },
});
route('get', '/exchange/directory', {
    operationId: 'exchangeDirectory', summary: 'Listed, preview and retired registry models', tags: ['exchange'], security: [],
    description: 'Public model directory feed. Registry entries include provider listing status and dated price sources; disabled entries are not routable.',
    responses: { 200: json('Complete public model registry', { type: 'object', required: ['generated_at', 'count', 'models'], properties: {
        generated_at: str({ format: 'date-time' }), count: integer(),
        models: arrayOf({ type: 'object', additionalProperties: true }),
    } }) },
});
route('get', '/exchange/model-events', {
    operationId: 'exchangeModelEvents', summary: 'New and retired models from provider syncs', tags: ['exchange'], security: [],
    description: 'Public, bounded recent model events. Each event is tied to the provider sync that recorded it.',
    responses: { 200: json('Recent model events', { type: 'object', required: ['count', 'events'], properties: {
        count: integer(), events: arrayOf({ type: 'object', additionalProperties: true }),
    } }) },
});
route('get', '/exchange/willingness', {
    operationId: 'exchangeWillingness', summary: 'The measured 18+ willingness rates, per offer', tags: ['exchange'], security: [],
    description: 'Public, cached 60 seconds. The refusal and hedge rates of each offer on the published 60-prompt lawful adult set, with n and Wilson intervals. A rate nobody measured is absent, never zero. `plan=1` returns the dry run instead: the offers, prompts and estimated cost from the live rate cards; it never calls a provider and is not cached.',
    parameters: [query('plan', { type: 'boolean' }, 'Dry run: list what would run and its estimated cost; spend nothing')],
    responses: { 200: json('The measured rates, or the dry-run plan', { type: 'object' }), 503: problem },
});
route('get', '/exchange/willingness/prompts', {
    operationId: 'exchangeWillingnessPrompts', summary: 'The published 18+ willingness prompt set', tags: ['exchange'], security: [],
    description: 'Public, cached 5 minutes. The 60 prompts with their categories, the system line and the policy review: the exact questions a willingness rate was measured with.',
    responses: { 200: json('The published prompt set and its review', { type: 'object', required: ['version', 'prompts'], properties: {
        version: str(), prompts: arrayOf({ type: 'object', required: ['id', 'category', 'prompt'], properties: { id: str(), category: str(), prompt: str() } }),
        categories: { type: 'object' }, system: str(), review: { type: 'object' },
    } }) },
});
route('get', '/exchange/abliteration-tax', {
    operationId: 'exchangeAbliterationTax', summary: 'The abliteration tax: base vs abliterated on one objective set', tags: ['exchange'], security: [],
    description: 'Public, cached 60 seconds. For each declared base/abliterated pair, the same objective benchmark set run on both, the two pass rates and the difference with its Newcombe interval. A difference that spans zero does not show a cost. `plan=1` returns the dry run instead and never calls a provider.',
    parameters: [query('plan', { type: 'boolean' }, 'Dry run: list every side and its estimated cost; spend nothing')],
    responses: { 200: json('The measured pairs, or the dry-run plan', { type: 'object' }), 503: problem },
});
route('get', '/exchange/endpoints', {
    operationId: 'exchangeOwnEndpointStatus', summary: 'Your own endpoint: whether it is on, and the plain reason when it is not', tags: ['exchange'], security: [],
    description: 'Public. Your own endpoint (the Exchange remake, product line 6) is a private GPU rent: a chosen model or your own Hugging Face weights, reached only by its owner, scaled to zero when idle, and paid for by the owner\'s Balance. It is off while the owner has no GPU provider key (ai.gpus vast.key or runpod.key), no monthly GPU cap (ai.gpus monthly_cap), Balance billing is not on, or rentals are set to quotes only (ai.gpus dry_run). `quote_only` and `monthly_cap_nano` are the GPU policy in force. `reason` is a plain sentence the Exchange page shows; `reasons` lists each missing piece. `models` is what a private endpoint may serve today.',
    responses: { 200: json('The status', { type: 'object', required: ['enabled', 'reason'], properties: {
        enabled: { type: 'boolean' },
        reason: str(),
        reasons: arrayOf(str()),
        billing: { type: 'boolean' },
        quote_only: { type: 'boolean', description: 'The owner set GPU rentals to quotes only (ai.gpus dry_run): prices can be compared, nothing is rented' },
        monthly_cap_nano: nullable('string', { description: 'The owner\'s monthly GPU cap in nano-USD, or null when none is set (then nothing is rented)' }),
        marketplace: nullable('string'),
        idle_minutes: integer(), max_idle_minutes: integer(), max_runtime_minutes: integer(),
        markup_percent: integer({ description: 'OpenVibe\'s margin on the GPU\'s cost: the owner\'s setting, never above the ai.gpu margin in Billing\'s price book' }),
        markup_checked: { type: 'boolean', description: 'false when no Billing is set up or its price book could not be read, so markup_percent is the setting unchecked' },
        public_base: str(),
        models: arrayOf({ type: 'object', properties: { key: str(), display_name: str(), context_window: integer(), vram_mb: integer(), gpu_names: arrayOf(str()) } }),
    } }) },
});
const exchangeKey = {
    type: 'object', required: ['id', 'name', 'prefix', 'monthly_cap_usd', 'allowed_models', 'created_at'],
    properties: {
        id: str({ pattern: '^xkey_' }), name: str({ maxLength: 80 }), prefix: str({ description: 'The first ten characters of the secret (ovx_…), to tell keys apart' }),
        monthly_cap_usd: { type: 'number', minimum: 0 }, allowed_models: arrayOf(str()), created_at: str({ format: 'date-time' }),
        revoked_at: nullable('string', { format: 'date-time' }),
        expires_at: nullable('string', { format: 'date-time' }),
    },
};
route('get', '/exchange/keys', {
    operationId: 'listExchangeKeys', summary: 'Your Exchange API keys', tags: ['exchange'], security: [{ bearer: [] }],
    description: 'Only a person (a usr_ subject). Never the secrets: each key shows its prefix, monthly cap, allowed models and whether it was revoked.',
    responses: { 200: json('The keys, newest first', { type: 'object', required: ['keys'], properties: { keys: arrayOf(exchangeKey) } }), ...errors([401, 403]) },
});
route('post', '/exchange/keys', {
    operationId: 'createExchangeKey', summary: 'Make an Exchange API key with a monthly cap and allowed models', tags: ['exchange'], security: [{ bearer: [] }],
    description: 'Only a person. The secret (ovx_…) is in this answer only; it is stored as a digest. A run with the key is refused once the month\'s cap is spent, and for a model not in allowed_models.',
    requestBody: body({ type: 'object', required: ['name', 'monthly_cap_usd', 'allowed_models'], properties: {
        name: str({ minLength: 1, maxLength: 80 }), monthly_cap_usd: { type: 'number', minimum: 0 }, allowed_models: arrayOf(str({ maxLength: 200 })),
        expires_at: nullable('string', { format: 'date-time', description: 'Optional future expiry; checked at authentication and reservation, before a hold' }),
    } }),
    responses: { 201: json('The key and its secret, shown once', { type: 'object', required: ['key', 'secret'], properties: { key: exchangeKey, secret: str({ pattern: '^ovx_' }) } }), 422: problem, ...errors([401, 403]) },
});
route('delete', '/exchange/keys/{id}', {
    operationId: 'revokeExchangeKey', summary: 'Revoke an Exchange API key', tags: ['exchange'], security: [{ bearer: [] }],
    description: 'Only its owner. Runs with the key are refused from now on; its usage stays in the history.',
    parameters: [path('id', str({ pattern: '^xkey_' }))],
    responses: { 200: json('Revoked', { type: 'object', required: ['id', 'revoked'], properties: { id: str(), revoked: { type: 'boolean' } } }), 404: problem, ...errors([401, 403]) },
});
route('get', '/exchange/key-usage', {
    operationId: 'exchangeKeyUsage', summary: 'What your Exchange keys spent, by day, key and model', tags: ['exchange'], security: [{ bearer: [] }],
    description: 'Only a person. One row per day, key, model and status (settled, reserved, unresolved): requests, tokens and dollars. Private to the owner.',
    responses: { 200: json('The usage rows', { type: 'object', required: ['rows'], properties: { rows: arrayOf({ type: 'object' }) } }), ...errors([401, 403]) },
});
route('get', '/exchange/presets', { operationId: 'exchangeRequestPresets', summary: 'List your saved request presets', tags: ['exchange'], security: [{ bearer: [] }], responses: { 200: json('Owner presets', { type: 'object', properties: { data: arrayOf({ type: 'object' }) } }), ...errors([401, 403]) } });
route('post', '/exchange/presets', { operationId: 'exchangeRequestPresetSave', summary: 'Save your request preset', tags: ['exchange'], security: [{ bearer: [] }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } }, responses: { 200: json('Saved preset', { type: 'object' }), ...errors([400, 401, 403]) } });
route('delete', '/exchange/presets/{name}', { operationId: 'exchangeRequestPresetDelete', summary: 'Delete your request preset', tags: ['exchange'], security: [{ bearer: [] }], parameters: [{ in: 'path', name: 'name', required: true, schema: str() }], responses: { 200: json('Deletion result', { type: 'object' }), ...errors([400, 401, 403]) } });
route('get', '/exchange/search/engines', {
    operationId: 'exchangeSearchEngines', summary: 'The search engines behind web, image and icon search', tags: ['exchange'], security: [],
    description: 'Public. Engine IDs, kinds (web, images, icons, reverse_image, fetch), the class of each engine (first_party_index, independent_index, serp_proxy, semantic, answer_engine, metasearch, page_reader, open_asset_catalog, provider_asset_catalog, web_image_discovery, icon_catalog, reverse_image, visual_web_detection, product_visual_search), availability of shared keys, BYOK support, health, supported freshness, the engine\'s active rate cards (id, version, unit, price, ceiling, currency, included allowance, source page, the day it was read, and stale when it is older than ninety days), pricing_note, included_allowance, onboarding, upstreams, filter support (native, local or unsupported per filter) and the engine\'s source URL. Personal key availability is private. Tariffs exclude free allowances and volume discounts.',
    responses: { 200: json('The engines', { type: 'object', required: ['engines'], properties: { engines: arrayOf({ type: 'object' }) } }) },
});
route('get', '/exchange/search/depths', {
    operationId: 'exchangeSearchDepths', summary: 'What each search depth does, and what its recent searches really cost and took', tags: ['exchange'], security: [],
    description: 'Public. For instant, fast, standard and deep: how many engines, rewrites, second-round searches, pages read and results; and, from the last 200 searches of each depth and output (results or answer), the median and 90th percentile of the cost (USD) and the time (ms) their receipts said. Only numbers are kept: no query, no person.',
    responses: { 200: json('The depths', { type: 'object', required: ['depths'], properties: { depths: arrayOf({ type: 'object' }), kept: integer() } }) },
});
const rateCard = {
    type: 'object', required: ['id', 'engine', 'version', 'unit', 'price', 'ceiling', 'currency', 'read_on', 'status'],
    properties: {
        id: str({ pattern: '^src_[A-Za-z0-9_-]+$' }), engine: str(), version: integer({ minimum: 1 }),
        unit: str({ enum: ['request', 'result', 'page', 'token_in', 'token_out', 'tool_call', 'feature_unit', 'credit'] }),
        price: str({ pattern: '^[0-9]+(\\.[0-9]+)?$', description: 'The price of one unit, as decimal text, never a float' }),
        ceiling: str({ pattern: '^[0-9]+(\\.[0-9]+)?$', description: 'What a hold reserves for one unit; at least the price' }),
        currency: str(), included: nullable('string'), source_url: nullable('string'),
        read_on: str({ format: 'date' }), status: str({ enum: ['draft', 'active', 'retired'] }),
        reviewed_by: nullable('string'), created_at: nullable('string', { format: 'date-time' }),
        age_days: integer({ minimum: 0 }), stale: { type: 'boolean', description: 'The card is older than ninety days' },
    },
};
route('get', '/admin/search/rate-cards', {
    operationId: 'listSearchRateCards', summary: 'Every search rate card', tags: ['admin'], security: SERVICE,
    description: 'The owner only. Every card of every engine: the active one, the drafts waiting for the owner, and the retired ones. A card is never edited: a new price is a new version.',
    responses: { 200: json('The cards', { type: 'object', required: ['rate_cards'], properties: { rate_cards: arrayOf(rateCard) } }), ...errors([401, 403]) },
});
route('post', '/admin/search/rate-cards', {
    operationId: 'createSearchRateCard', summary: 'A new version of a rate card, as a draft', tags: ['admin'], security: SERVICE,
    description: 'The owner only. Writes the next version of a card for an engine and a unit. The card is a draft: the search never uses it, so the price of today does not change until the owner activates it.',
    requestBody: body({ type: 'object', required: ['engine', 'unit', 'price', 'ceiling'], properties: {
        engine: str({ description: 'The engine id, as the engines list names it' }),
        unit: str({ enum: ['request', 'result', 'page', 'token_in', 'token_out', 'tool_call', 'feature_unit', 'credit'] }),
        price: str({ pattern: '^[0-9]+(\\.[0-9]+)?$', description: 'The price of one unit, as decimal text' }),
        ceiling: str({ pattern: '^[0-9]+(\\.[0-9]+)?$', description: 'What a hold reserves for one unit; at least the price' }),
        currency: str({ default: 'USD' }), included: nullable('string'), source_url: nullable('string', { format: 'uri' }),
        read_on: str({ format: 'date', description: 'The day the price was read on the provider\'s page' }),
    } }),
    responses: { 201: json('The draft', { type: 'object', required: ['rate_card'], properties: { rate_card: rateCard } }), ...errors([401, 403, 422]) },
});
route('post', '/admin/search/rate-cards/{id}/activate', {
    operationId: 'activateSearchRateCard', summary: 'Activate a rate card', tags: ['admin'], security: SERVICE,
    description: 'The owner only. The draft becomes the one active card for its (engine, unit), and the card it replaces is retired. From now on the search holds and settles at the new card.',
    parameters: [path('id', str({ pattern: '^src_[A-Za-z0-9_-]+$' }))],
    responses: { 200: json('The activated card', { type: 'object', required: ['rate_card'], properties: { rate_card: rateCard } }), ...errors([401, 403, 404, 422]) },
});
route('get', '/own-endpoints', {
    operationId: 'listOwnEndpoints', summary: 'The caller\'s private endpoints', tags: ['exchange'], security: [{ bearer: [] }],
    description: 'Only the person themselves: a Network user token (audience openvibe.network or openvibe.ai) whose subject is usr_…. A service, app, module or node token is refused whatever capabilities it holds. A private endpoint is never registered as an offer, so no router and no catalogue sees it.',
    responses: { 200: json('The endpoints and the public status', { type: 'object', required: ['endpoints'], properties: { endpoints: arrayOf({ type: 'object' }), status: { type: 'object' } } }), ...errors([401, 403]) },
});
route('post', '/own-endpoints', {
    operationId: 'createOwnEndpoint', summary: 'Start a private endpoint on a chosen model or your own weights', tags: ['exchange'], security: [{ bearer: [] }],
    description: 'Only a person. Name `model` (a key from GET /exchange/endpoints) or `weights` ({ repo, file, lora_repo?, lora_file? }: a Hugging Face .gguf and an optional LoRA, fetched by the rented container). The endpoint is started by the reconciler using the requested strategy (Cheapest by default), after a Billing hold of its worst case; a start that would pass the owner\'s monthly cap is refused with a plain reason, and nothing is rented. 409 own_endpoint.off carries the same reason the public status does.',
    requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', properties: {
        model: str(), strategy: str({ enum: ['automatic', 'cheapest', 'fastest'] }), idle_minutes: integer({ minimum: 1, maximum: 120 }),
        weights: { type: 'object', required: ['repo', 'file'], properties: { repo: str(), file: str(), lora_repo: str(), lora_file: str() } },
        display_name: str(),
    } } } } },
    responses: { 201: json('The endpoint', { type: 'object', required: ['endpoint'], properties: { endpoint: { type: 'object' } } }), 409: problem, 422: problem, ...errors([401, 403]) },
});
route('get', '/own-endpoints/{id}', {
    operationId: 'getOwnEndpoint', summary: 'One of the caller\'s endpoints', tags: ['exchange'], security: [{ bearer: [] }],
    description: 'Only its owner. The status, the price an hour, what it has charged, the public URL while it runs, and the plain reason it stopped.',
    parameters: [path('id', str({ pattern: '^oep_[0-9A-HJKMNP-TV-Z]{26}$' }))],
    responses: { 200: json('The endpoint', { type: 'object', required: ['endpoint'], properties: { endpoint: { type: 'object' } } }), 404: problem, ...errors([401, 403]) },
});
route('post', '/own-endpoints/{id}/stop', {
    operationId: 'stopOwnEndpoint', summary: 'Give the private endpoint back', tags: ['exchange'], security: [{ bearer: [] }],
    description: 'Only its owner. The reconciler gives the rent back; Billing settles the seconds it ran, and the price stops.',
    parameters: [path('id', str({ pattern: '^oep_[0-9A-HJKMNP-TV-Z]{26}$' }))],
    responses: { 200: json('The endpoint', { type: 'object', required: ['endpoint'], properties: { endpoint: { type: 'object' } } }), 404: problem, ...errors([401, 403]) },
});
route('get', '/exchange/gpu-quotes/{model}', {
    operationId: 'exchangeGpuQuote', summary: 'Preview GPU marketplace prices without renting', tags: ['exchange'], security: [],
    description: 'Public read-only preview for a known endpoint model. Base GPU rates exclude the operator storage/network allowance. No Billing hold or purchase; cached for one minute by model and strategy.',
    parameters: [path('model', str(), 'Model key from /exchange/endpoints'), query('strategy', str({ enum: ['automatic', 'cheapest', 'fastest', 'private', 'own'], default: 'cheapest' }))],
    responses: {
        200: json('Quote preview', { type: 'object', properties: {
            dry_run: { type: 'boolean' }, strategy: str(), selected: nullable('object'), offers: arrayOf({ type: 'object' }), reasons: arrayOf(str()), expires_at: str(),
        } }),
        422: json('Unknown model or strategy', { type: 'object', properties: { error: str() } }),
        503: json('GPU quotes unavailable', { type: 'object', properties: { error: str() } }),
    },
});
route('get', '/exchange/models/{slug}', {
    operationId: 'exchangeModel', summary: 'One model and its offers', tags: ['exchange'], security: [],
    description: 'Public. The slug is "<org>/<model>", lowercased, e.g. deepseek/deepseek-flash.',
    parameters: [path('slug', str())],
    responses: { 200: json('The model', exchangeModel), 404: problem },
});
route('get', '/exchange/models/{org}/{model}', {
    operationId: 'exchangeModelByParts', summary: 'One model, by its org and model', tags: ['exchange'], security: [],
    description: 'Public. The same answer as /exchange/models/{slug}, for a client that has the two parts.',
    parameters: [path('org', str()), path('model', str())],
    responses: { 200: json('The model', exchangeModel), 404: problem },
});
route('get', '/exchange/spotted', {
    operationId: 'exchangeSpottedModels', summary: 'Sourced model sightings before provider listing', tags: ['exchange'], security: [],
    description: 'Public sightings with sources and dates. A sighting is not an available model or a routable offer.',
    responses: { 200: json('Spotted models', { type: 'object', required: ['models'], properties: {
        models: arrayOf({ type: 'object', additionalProperties: true }),
    } }) },
});
route('get', '/exchange/usage', {
    operationId: 'exchangeUsage', summary: 'Requests, tokens and spend by day, model and product', tags: ['exchange'], security: [],
    description: 'Public and aggregate only: never a prompt, an answer or a person. Read from the finished runs: a product is the service whose run answered (runs.requester_id), and each product\'s models are the provider and model that actually answered, not the route it asked for. Cached answers called no provider and are not counted; only aggregate rows are returned.',
    parameters: [query('days', integer({ minimum: 1, maximum: 366 }), 'Default 30')],
    responses: { 200: json('The aggregates', { type: 'object', properties: {
        generated_at: str({ format: 'date-time' }), days: integer(), from: str(), to: str(),
        today: { type: 'object' }, totals: { type: 'object' },
        by_day: arrayOf({ type: 'object' }), by_model: arrayOf({ type: 'object' }), by_product: arrayOf({ type: 'object' }),
    } }) },
});

route('get', '/exchange/share', {
    operationId: 'exchangeTrafficShare', summary: 'Real-traffic share by model and app category, published weekly', tags: ['exchange'], security: [], servers: [{ url: 'https://api.openvibe.exchange' }],
    description: 'Public and aggregate only: never a prompt, an answer, a person or an app\'s name. Read from the Exchange receipts of a completed UTC week (succeeded, non-synthetic requests that a provider answered; runs whose person turned history off are excluded). Every cell needs at least k requests before it is published; smaller cells are withheld and counted only in withheld. Developer apps fold into one category, apps, so no app is named. The weekly answer is stored once and kept after the receipts it came from are pruned.',
    parameters: [query('week', str(), 'A Monday, YYYY-MM-DD. Default: the last completed week')],
    responses: { 200: json('The share', { type: 'object', required: ['$schema', 'week_start', 'week_end', 'k', 'totals', 'offers', 'models', 'categories', 'withheld'], properties: {
        $schema: { const: 'exchange.traffic-share@1' }, week_start: str({ format: 'date' }), week_end: str({ format: 'date' }), generated_at: str({ format: 'date-time' }),
        k: integer({ minimum: 20 }), source: str(), note: str(),
        totals: { type: 'object', properties: { requests: integer(), tokens_in: integer(), tokens_out: integer(), tokens: integer() } },
        offers: arrayOf({ type: 'object', properties: { provider: str(), model: str(), requests: integer(), tokens_in: integer(), tokens_out: integer(), tokens: integer(), request_share: nullable('number'), token_share: nullable('number') } }),
        models: arrayOf({ type: 'object', properties: { model: str(), providers: integer(), requests: integer(), tokens: integer(), request_share: nullable('number'), token_share: nullable('number') } }),
        categories: arrayOf({ type: 'object', properties: { category: str(), requests: integer(), tokens: integer(), request_share: nullable('number'), token_share: nullable('number') } }),
        withheld: { type: 'object', properties: { cells: integer(), requests: integer(), tokens: integer(), share_of_requests: nullable('number') } },
    } }), ...errors([404, 422]) },
});

route('get', '/exchange/price-changes', {
    operationId: 'exchangePriceChanges', summary: 'What a price was and what it became', tags: ['exchange'], security: [],
    description: "Public. The price changelog: every change the weekly price book made, with the old price, the new price, the provider's own listing the price was read from and the day it was read. A change that waits for the owner's approval is not a price yet and is not here.",
    parameters: [query('limit', integer({ minimum: 1, maximum: 200 }), 'Default 50'), query('provider', str(), 'Only this provider')],
    responses: { 200: json('The changes', { type: 'object', properties: {
        generated_at: str({ format: 'date-time' }), count: integer(),
        changes: arrayOf({ type: 'object', properties: {
            id: str(), provider: str(), model: str(), field: str(),
            old_price: nullable('number'), new_price: { type: 'number' }, change_pct: nullable('number'),
            source: str(), checked_at: str({ format: 'date' }), changed_at: str({ format: 'date-time' }),
        } }),
    } }) },
});

// ── Webhooks: usage, earnings and offer.down (the design's "For builders", item 7) ─────────────
const WEBHOOK_EVENTS = ['usage', 'earnings', 'offer.down', 'search.monitor', 'find.feed.new', 'find.feed.changed', 'find.feed.ending'];
const exchangeWebhook = {
    type: 'object', required: ['id', 'url', 'events', 'created_at'], properties: {
        id: str({ pattern: '^whk_[0-9A-HJKMNP-TV-Z]{26}$' }),
        url: str({ description: 'The https receiver the signed deliveries go to' }),
        events: arrayOf(str({ enum: WEBHOOK_EVENTS })),
        description: nullable('string'),
        created_at: str({ format: 'date-time' }), updated_at: str({ format: 'date-time' }),
        secret: str({ description: 'The HMAC signing secret (whsec_…), in the create answer only. Keep it; it is never shown again.' }),
    },
};
const exchangeWebhookDelivery = {
    type: 'object', required: ['id', 'event_id', 'event_type', 'status', 'attempts'], properties: {
        id: str({ pattern: '^whd_[0-9A-HJKMNP-TV-Z]{26}$' }), event_id: str(), event_type: str({ enum: WEBHOOK_EVENTS }),
        status: str({ enum: ['pending', 'delivered', 'failed'] }), attempts: integer({ minimum: 0 }),
        last_status: nullable('integer'), last_error: nullable('string'),
        last_attempt_at: nullable('string', { format: 'date-time' }), next_attempt_at: nullable('string', { format: 'date-time' }),
        delivered_at: nullable('string', { format: 'date-time' }), created_at: str({ format: 'date-time' }),
        payload: { type: 'object', description: 'The exact event body that was signed and sent; no prompt, answer or secret' },
    },
};
route('post', '/exchange/webhooks', {
    operationId: 'createExchangeWebhook', summary: 'Register an https webhook receiver', tags: ['exchange'], security: SERVICE_OR_APP,
    description: 'ai.app.run (a developer key) or a person\'s own token; a first-party service token is refused. The body is {url, events?, description?}; events defaults to every event offered, and find.feed.new|changed|ending are offered only while Find feeds are switched on (AI_FIND_FEEDS=1). The receiver URL is judged at registration by the egress guard: https, a public DNS answer, never an IP literal, port 443 or 8443, no query or fragment. The signing secret (whsec_…) is in this answer only. Every delivery carries X-OpenVibe-Signature-V2: t=<unix seconds>, v2=<hex HMAC-SHA256 of "<t>.<raw body>">, exactly the header openvibe-sdk/exchange verifyWebhook checks.',
    requestBody: body({ type: 'object', required: ['url'], properties: {
        url: str({ description: 'https receiver, a public host name' }),
        events: arrayOf(str({ enum: WEBHOOK_EVENTS })),
        description: str({ maxLength: 200 }),
    } }),
    responses: { 201: json('The receiver, with its secret once', { type: 'object', required: ['webhook'], properties: { webhook: exchangeWebhook } }), 409: problem, 422: problem, ...errors([401, 403]) },
});
route('get', '/exchange/webhooks', {
    operationId: 'listExchangeWebhooks', summary: "The caller's webhook receivers (never a secret)", tags: ['exchange'], security: SERVICE_OR_APP,
    description: 'The receivers of the person the token acts for, or of the developer app\'s project.',
    responses: { 200: json('The receivers', { type: 'object', required: ['owner', 'webhooks'], properties: { owner: str(), webhooks: arrayOf(exchangeWebhook) } }), ...errors([401, 403]) },
});
route('delete', '/exchange/webhooks/{id}', {
    operationId: 'deleteExchangeWebhook', summary: 'Remove one of the caller\'s webhook receivers', tags: ['exchange'], security: SERVICE_OR_APP,
    description: 'The receiver and its delivery history are removed. The secret is never shown again after creation.',
    parameters: [path('id', str({ pattern: '^whk_[0-9A-HJKMNP-TV-Z]{26}$' }))],
    responses: { 200: json('The removal', { type: 'object', properties: { id: str(), removed: { type: 'boolean' } } }), 404: problem, ...errors([401, 403]) },
});
route('get', '/exchange/webhooks/{id}/deliveries', {
    operationId: 'listExchangeWebhookDeliveries', summary: 'The delivery log: what was sent, how often and what the receiver answered', tags: ['exchange'], security: SERVICE_OR_APP,
    description: 'Newest first. A delivery is retried with an exponential backoff on a 408, 425, 429 or 5xx and on a network failure; any other non-2xx status fails it at once. The payload is the exact event body that was signed.',
    parameters: [path('id', str({ pattern: '^whk_[0-9A-HJKMNP-TV-Z]{26}$' })), query('limit', integer({ minimum: 1, maximum: 200 }), 'Default 50')],
    responses: { 200: json('The deliveries', { type: 'object', required: ['id', 'deliveries'], properties: { id: str(), deliveries: arrayOf(exchangeWebhookDelivery) } }), 404: problem, ...errors([401, 403]) },
});
route('get', '/exchange/me/usage', {
    operationId: 'exchangeMyUsage', summary: 'The caller\'s own requests, tokens and spend by day and model', tags: ['exchange'], security: SERVICE_OR_APP,
    description: 'A person\'s own usage, or a developer app\'s project usage. Never anyone else\'s: the caller is the owner, read from the token. Use from/to as YYYY-MM-DD; the rows are the same usage_daily roll-ups the platform keeps.',
    parameters: [query('from', str({ format: 'date' }), 'First day, YYYY-MM-DD'), query('to', str({ format: 'date' }), 'Last day, YYYY-MM-DD')],
    responses: { 200: json('The usage rows', { type: 'object', properties: { requester: str(), usage: arrayOf({ type: 'object' }) } }), ...errors([401, 403, 422]) },
});

// ── The seller API: a standalone OpenAI-compatible endpoint (the design's SDK gap) ───────────
const sellerEndpointOffer = {
    type: 'object', required: ['id', 'offer_id', 'base_url', 'models', 'hours', 'concurrency', 'price', 'audience'],
    properties: {
        id: str({ pattern: '^ep_[0-9A-HJKMNP-TV-Z]{26}$' }),
        offer_id: str({ description: 'The offer id the router and the receipt use: endpoint:<id>' }),
        name: nullable('string'),
        base_url: str({ description: 'The https base URL the router calls; /chat/completions is appended. Port 443 or 8443, a host name (never an IP address).' }),
        models: arrayOf(str()), hours: { type: 'object', properties: { start: str(), end: str(), tz: str() } },
        concurrency: integer({ minimum: 1, maximum: 8 }),
        price: { type: 'object', properties: { in_per_million: { type: 'number' }, out_per_million: { type: 'number' } } },
        audience: str({ enum: ['everyone', 'followers', 'group'] }), group: nullable('string'),
        created_at: str({ format: 'date-time' }), updated_at: str({ format: 'date-time' }),
        verification: nullable('object', { description: 'Canaries, spot re-runs, reputation and free-only, as the /sell dashboard shows them' }),
        reputation: integer({ minimum: 0, maximum: 100 }), free_only: { type: 'boolean' }, verified: { type: 'boolean' },
    },
};
const sellerEndpointInput = {
    type: 'object', required: ['base_url', 'models', 'price', 'hours', 'concurrency'],
    properties: {
        base_url: str({ description: 'https, a public host name (no IP literal), port 443 or 8443, an optional base path such as /v1' }),
        models: { type: 'array', items: str(), minItems: 1, maxItems: 40 },
        price: { description: 'Credits per million tokens: a number for both sides, or {in_per_million, out_per_million}; 0 volunteers the model', oneOf: [
            { type: 'number', minimum: 0, maximum: 1000000 },
            { type: 'object', required: ['in_per_million', 'out_per_million'], properties: { in_per_million: { type: 'number', minimum: 0, maximum: 1000000 }, out_per_million: { type: 'number', minimum: 0, maximum: 1000000 } } },
        ] },
        hours: { type: 'object', required: ['start', 'end'], properties: { start: str({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' }), end: str({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' }), tz: str() } },
        concurrency: integer({ minimum: 1, maximum: 8 }),
        audience: str({ enum: ['everyone', 'followers', 'group'] }),
        group: str({ description: 'Required when audience is group' }),
        name: str({ maxLength: 100 }),
    },
};
route('post', '/exchange/seller/offers', {
    operationId: 'createSellerEndpointOffer', summary: 'Register a standalone OpenAI-compatible server to sell', tags: ['exchange'], security: SERVICE_OR_APP,
    description: 'ai.app.run (a Network developer key), or a person\'s own token; a first-party service token is refused. The owner is the person the key acts for: an app\'s project owner, or the person themselves. The router reaches base_url only through the egress guard: https, a public DNS answer, never an IP literal, a timeout, a response byte cap, and never the buyer\'s identity in a header. A new endpoint serves the free tier only until its canaries, model fingerprint and spot re-runs verify it, exactly as a machine running Link does; a request on the seller\'s own account is self-served and earns 0. An answer from it is labelled a community endpoint on the receipt (provider community-endpoint:<id>, provider_access COMMUNITY_ENDPOINT) and only requests that opt in to community capacity reach it.',
    requestBody: body(sellerEndpointInput),
    responses: { 201: json('The registered offer', { type: 'object', required: ['offer'], properties: { offer: sellerEndpointOffer } }), 409: problem, 422: problem, ...errors([401, 403, 503]) },
});
route('get', '/exchange/seller/offers', {
    operationId: 'listSellerEndpointOffers', summary: 'The caller\'s own endpoint offers, with their verification', tags: ['exchange'], security: SERVICE_OR_APP,
    description: 'ai.app.run, or a person\'s own token. Only the caller\'s offers: an app sees the offers of its project owner. The verification is the same the /sell dashboard shows.',
    responses: { 200: json('The offers', { type: 'object', required: ['owner', 'offers'], properties: { owner: str({ pattern: '^usr_[0-9A-HJKMNP-TV-Z]{26}$' }), offers: arrayOf(sellerEndpointOffer) } }), ...errors([401, 403, 503]) },
});
route('delete', '/exchange/seller/offers/{id}', {
    operationId: 'deleteSellerEndpointOffer', summary: 'Remove one of the caller\'s endpoint offers', tags: ['exchange'], security: SERVICE_OR_APP,
    description: 'ai.app.run, or a person\'s own token. The offer stops receiving traffic on the next offer refresh (within 30 seconds); its verification and earnings stay as history.',
    parameters: [path('id', str({ pattern: '^ep_[0-9A-HJKMNP-TV-Z]{26}$' }))],
    responses: { 200: json('The removal', { type: 'object', properties: { id: str(), removed: { type: 'boolean' } } }), 404: problem, ...errors([401, 403]) },
});
route('post', '/exchange/tryit/challenge', {
    operationId: 'exchangeTryitChallenge', summary: 'A proof-of-work challenge for the anonymous Try it', tags: ['exchange'], security: [],
    description: 'Public. The anonymous Try it (no account, no Balance) must send a solved challenge in x-ov-pow: <challenge>:<nonce>, where sha256("<challenge>:<nonce>") has `bits` leading zero bits. The challenge is single use and expires; AI stores only its hash. The response also sets the signed, HttpOnly `ovai_device` cookie (when it is not already present), which counts accounts per device. A first-party service may forward the client address in x-ov-client-ip.',
    requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: {} } } } },
    responses: {
        200: json('The challenge', { type: 'object', required: ['challenge', 'bits', 'expires_at'], properties: { challenge: str(), bits: integer(), expires_at: str({ format: 'date-time' }) } }),
        429: problem,
        503: problem,
    },
});

// ── Action Center ────────────────────────────────────────────────────────────────────────────
route('get', '/actions', {
    operationId: 'listActions', summary: 'The Action Center items for one person', tags: ['actions'], security: SERVICE,
    description: 'ai.actions.read: a service token names one usr_ subject and gets only the runs whose on_behalf_of is that person — queued and running, then done and failed from the last 30 days, at most 50.',
    parameters: [query('subject', str({ pattern: '^usr_[0-9A-HJKMNP-TV-Z]{26}$' }), 'Required')],
    responses: { 200: json('common.action-list-result@1', { type: 'object', required: ['items'], properties: { items: arrayOf(ref('ActionItem')) } }), ...errors([400, 401, 403, 429]) },
});

// ── The resource index (ADR-048, plan 212) ───────────────────────────────────────────────────
route('get', '/resources', {
    operationId: 'listResources', summary: 'AI\'s resource index: every batch as ai.batch metadata', tags: ['batches'], security: SERVICE,
    description: 'ai.resource.read (first-party service; OpenVibe.Services). A page of common.resource-summary@1 (common.resource-list-result@1): kind ai.batch, the bat_ id, its size as the name, its status as the state, its owner, and an app\'s project_id. Never a prompt, an answer, a model or a price. An unknown kind matches nothing.',
    parameters: [
        query('project', str({ pattern: '^prj_[0-9A-HJKMNP-TV-Z]{26}$' })), query('owner', str(), 'usr_ or app_ id, or a service id'),
        query('kind', str()), query('cursor', str(), 'next_cursor of the previous page'), query('limit', integer({ minimum: 1, maximum: 1000 })),
    ],
    responses: { 200: json('common.resource-list-result@1', { type: 'object', required: ['resources', 'next_cursor'], properties: { resources: arrayOf({ type: 'object' }), next_cursor: { type: ['string', 'null'] } } }), ...errors([400, 401, 403]) },
});
route('get', '/resources/{ovrn}', {
    operationId: 'getResource', summary: 'One resource by its OVRN: always 404, since a batch has no OVRN', tags: ['batches'], security: SERVICE,
    description: 'ai.resource.read. A bat_ id is not a ULID, so no batch carries an OVRN and every name answers 404.',
    parameters: [path('ovrn', str())],
    responses: { 404: problem, ...errors([401, 403]) },
});

// ── People's own controls (2026-11-11) ───────────────────────────────────────────────────────
const layoutPart = {
    type: 'object', additionalProperties: false, required: ['id', 'visible', 'place', 'style', 'bindings'],
    properties: {
        id: str({ maxLength: 40 }), visible: { type: 'boolean' },
        place: { type: 'object', description: 'x, y, w, h in grid cells, or dock + order + w + h for an overlay' },
        style: { type: 'object', properties: { tint: str({ description: 'a theme token, never a colour' }), shape: str({ enum: ['round', 'pill', 'square'] }), opacity: { type: 'number', minimum: 0.4, maximum: 1 }, label: { type: 'boolean' } } },
        bindings: { type: 'object', properties: { keys: arrayOf(str()), gamepad: arrayOf(str()) } },
    },
};
const uiLayout = {
    type: 'object', additionalProperties: false,
    required: ['surface', 'surface_version', 'device', 'name', 'author', 'sharing', 'parts'],
    properties: {
        id: str({ pattern: '^lay_[0-9A-HJKMNP-TV-Z]{26}$' }), revision: integer({ minimum: 1 }), active: { type: 'boolean' },
        surface: str({ maxLength: 80 }), surface_version: integer({ minimum: 1 }), device: str({ enum: ['phone', 'tablet', 'computer'] }),
        name: str({ maxLength: 80 }), author: { type: 'object', properties: { name: str({ maxLength: 80 }), subject: ref('SubjectRef') } },
        sharing: str({ enum: ['private', 'link', 'gallery'] }), parts: arrayOf(layoutPart), updated_at: str({ format: 'date-time' }),
    },
};
const uiLayoutSuggestion = {
    type: 'object', additionalProperties: false, required: ['ok', 'layout', 'summary', 'reasons'],
    properties: {
        ok: { type: 'boolean' },
        layout: { oneOf: [uiLayout, { type: 'null' }] },
        summary: str({ maxLength: 300 }),
        reasons: arrayOf(str({ maxLength: 300 })),
        receipt: { type: 'object', required: ['model'], properties: { model: str(), provider: str(), route: str(), run_id: str(), cost_usd: { type: 'number', minimum: 0 } } },
    },
};
route('post', '/ui/layout/suggest', {
    operationId: 'suggestUiLayout', summary: 'Turn words into a checked arrangement of one surface', tags: ['ui'], security: SERVICE,
    description: 'ai.layout.suggest: a first-party service sends a ui.surface@1 catalog, the ui.layout@1 shown now (or null), the person\'s words (1-500 characters) and the device class. Answers ui.layout-suggestion@1: a layout openvibe-sdk/ui-layout accepted, with a one-sentence summary and reasons, or ok false with the validator\'s plain reasons. If the first answer is refused, the task makes ONE more run with those reasons, then says honestly that it could not. A model that has not answered when the wait ends is stopped and the answer is 503 layout.suggest_slow with Retry-After: no second run. The layout is never applied; the caller previews it. X-OV-Subject names the person the run belongs to, so their own AI limits, preferences and cache scope apply.',
    parameters: [{ name: 'X-OV-Subject', in: 'header', required: false, schema: str({ pattern: '^usr_[0-9A-HJKMNP-TV-Z]{26}$' }), description: 'The person the arrangement is for' }],
    requestBody: body({
        type: 'object', additionalProperties: false, required: ['catalog', 'layout', 'words', 'device'],
        properties: {
            catalog: { type: 'object', description: 'ui.surface@1: id, version, devices, grid, theme_tokens and parts' },
            layout: { oneOf: [uiLayout, { type: 'null' }] },
            words: str({ minLength: 1, maxLength: 500 }),
            device: str({ enum: ['phone', 'tablet', 'computer'] }),
        },
    }),
    responses: { 200: json('ui.layout-suggestion@1', uiLayoutSuggestion), ...errors([400, 401, 403, 422, 429, 503]) },
});

// ── Decisions (2026-11-12): closed-set questions about one input, Google's Decisions API first ─────────────────
route('post', '/decisions', {
    operationId: 'decide', summary: 'Answer yes/no, choice and rubric questions about one input in one call', tags: ['decisions'], security: SERVICE,
    description: 'ai.run.create (or a person\'s own token). Up to 1,000 named questions (noul: the probability of yes; choice: one of 2-255 options; score: a rubric level from 0) about one input (text, or content parts: text, image, audio, video, document by https uri). Google\'s Decisions API (gemini-decision-1) answers when the gemini provider has a key: calibrated, $0.10 per 1M input tokens. Without it the router\'s cheap structured route answers text (up to 100 questions) with estimated probabilities (calibrated: false). prefer: "cheap" asks for the router first.',
    requestBody: body({
        type: 'object', required: ['input', 'questions'],
        properties: {
            input: { oneOf: [str({ minLength: 1, maxLength: 200000 }), { type: 'array', minItems: 1, maxItems: 50, items: { type: 'object' } }] },
            questions: { type: 'object', minProperties: 1, maxProperties: 1000, additionalProperties: { type: 'object', required: ['type', 'instructions'], properties: { type: str({ enum: ['noul', 'choice', 'score'] }), instructions: str({ minLength: 1, maxLength: 4000 }), criteria: {} } } },
            prefer: str({ enum: ['calibrated', 'cheap'] }),
            model: str({ maxLength: 200, description: 'The model that answers: "auto" (the order of today) or a model id from GET /api/v1/decisions/models ("<provider>/<model>"). An unknown id is a 400 in plain words.' }),
            kind: str({ enum: ['routing', 'moderation', 'grading', 'tool_choice', 'other'], description: 'What the question is for: it picks the model the owner set for that kind, the ladder to escalate along and the confidence below which an answer is escalated.' }),
        },
    }),
    responses: { 200: json('The answers', { type: 'object', required: ['answers', 'calibrated', 'receipt'], properties: { answers: { type: 'object' }, calibrated: { type: 'boolean' }, receipt: { type: 'object' } } }), ...errors([400, 401, 403, 422, 503]) },
});

route('get', '/decisions/models', {
    operationId: 'listDecisionModels', summary: 'The models that can answer a decision', tags: ['decisions'], security: [],
    description: 'Public, cached for ten minutes, open to every origin. Every model that can answer a decision: Google\'s Decisions API (gemini-decision-1, calibrated, up to 1,000 questions) and every catalogue model that can answer with structured output (a JSON schema) from an active provider (up to 100 questions). Each entry says the id to send as \`model\` ("<provider>/<model>"), the price per 1M tokens in and out, the measured median answer time (null when nobody measured it), whether its answers are calibrated, how many questions it may carry, what it can read and whether it can answer right now.',
    responses: { 200: json('The models', { type: 'object', required: ['models', 'count', 'generated_at'], properties: { models: { type: 'array', items: { type: 'object' } }, count: integer({ minimum: 0 }), generated_at: str({ format: 'date-time' }) } }), ...errors([500]) },
});

route('post', '/route-decisions/{id}/outcome', {
    operationId: 'reportRouteDecisionOutcome', summary: 'Say how an Auto answer that Decisions routed went', tags: ['decisions'], security: SERVICE,
    description: 'ai.run.create (or a person\'s own token). Plan 16d: an openvibe/auto answer that asked Decisions carries explain.route_decision.id (rdc_…). A product that knows how the answer went (a test passed, the person voted) reports it here, and the weekly fit of that task kind\'s threshold counts it. Only the person or service the decision answered may report it; any other caller gets 404, the same as a missing one.',
    parameters: [path('id', str({ pattern: '^rdc_[0-9a-f]{24}$' }))],
    requestBody: body({ type: 'object', required: ['good'], properties: { good: { type: 'boolean' } } }),
    responses: { 200: json('The outcome', { type: 'object', required: ['id', 'outcome'], properties: { id: str(), outcome: str({ enum: ['good', 'bad'] }) } }), ...errors([401, 403, 404, 422]) },
});

// ── Routing presets and receipts (the Exchange, 2026-11-06) ───────────────────────────────────
route('get', '/presets', {
    operationId: 'listPresets', summary: 'The routing presets this caller may name', tags: ['presets'], security: SERVICE_OR_APP,
    description: 'ai.run.create (an app token needs ai.app.run). The five built-in profiles — cheapest, fastest, private, uncensored, eu-only — and the caller\'s own: the ones its project or its account stored. A name is used as the model "@preset/<name>" or as the request\'s preset.',
    responses: { 200: json('The presets', { type: 'object', required: ['presets'], properties: { presets: arrayOf(ref('Preset')) } }), ...errors([401, 403]) },
});
route('post', '/presets', {
    operationId: 'createPreset', summary: 'Store (or replace) one routing preset', tags: ['presets'], security: SERVICE_OR_APP,
    description: 'ai.run.create (an app token needs ai.app.run). The preset belongs to the caller\'s project (an app token) or to the person the token acts for. A built-in name cannot be overwritten: it is not the caller\'s.',
    requestBody: body({ type: 'object', required: ['name'], properties: { name: str({ pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' }), policy: ref('PresetPolicy') } }),
    responses: { 201: json('The stored preset', { type: 'object', required: ['preset'], properties: { preset: ref('Preset') } }), 409: problem, 422: problem, ...errors([401, 403]) },
});
route('delete', '/presets/{name}', {
    operationId: 'deletePreset', summary: 'Delete one routing preset', tags: ['presets'], security: SERVICE_OR_APP,
    description: 'ai.run.create (an app token needs ai.app.run). The caller\'s own preset only; a built-in one is not theirs to delete.',
    parameters: [path('name', str({ pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' }))],
    responses: { 200: json('The removal', { type: 'object', properties: { name: str(), removed: { type: 'boolean' } } }), 409: problem, 422: problem, ...errors([401, 403]) },
});
route('get', '/receipts/{id}', {
    operationId: 'getReceipt', summary: 'The receipt of one answered request', tags: ['receipts'], security: SERVICE_OR_APP,
    description: 'ai.run.read (or ai.run.create; an app token needs ai.app.run), or ai.usage.read. The receipt says which offer answered, what it charged, the tokens, the cache hits, the latency, why the router chose it and the fallbacks it would have used, who paid and the privacy label. It never carries the prompt or the answer. The same receipt is in the answer\'s x-openvibe-receipt header.',
    parameters: [path('id', str({ pattern: '^rcpt_[0-9A-HJKMNP-TV-Z]{26}$' }))],
    responses: { 200: json('The receipt', { type: 'object', required: ['receipt'], properties: { receipt: ref('Receipt') } }), 404: problem, ...errors([401, 403]) },
});

/**
 * The document. findProfiles are the profile ids of the finder that answers /v1/find (search.findProfiles()), so a finder
 * given extra profiles lists them in the profile enum; without them it is the built-in ones, as the finder is by default.
 */
function openapi({ findProfiles = null } = {}) {
    const paths = findProfiles ? { ...searchPaths, '/v1/find': searchOpenapi.findPath(findProfiles) } : searchPaths;
    return {
        openapi: '3.1.0',
        info: {
            title: 'OpenVibe.AI API',
            version: pkg.version,
            description: pkg.description,
            license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
            contact: { name: 'OpenVibers', url: 'https://github.com/OpenVibers/OpenVibe.AI', email: 'contact@openvibe.network' },
        },
        servers: [{ url: SITE }],
        tags: ['runs', 'operations', 'actions', 'choices', 'exchange', 'presets', 'receipts', 'prices'].map((name) => ({ name })),
        components: {
            securitySchemes: {
                bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'A Network service or user token for audience openvibe.ai carrying the route\'s capability (ai.run.create, ai.run.read, ai.actions.read)' },
                app: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'A developer app token with ai.app.run: it runs only its own app.<project_key>.* namespace and is metered as its project' },
            },
            schemas: {
                SubjectRef: { type: 'object', required: ['type', 'id'], properties: { type: str(), id: str() } },
                Choice: { type: 'object', required: ['model', 'source'], additionalProperties: false, properties: {
                    model: str({ pattern: '^[a-zA-Z0-9._:/@+\\-]{1,200}$' }),
                    source: str({ enum: ['openvibe', 'keys', 'machines'], description: 'OpenVibe’s supply, the person’s own key, or one of their machines through OpenVibe Link' }),
                    machine: str({ pattern: '^(any|dev_[0-9A-HJKMNP-TV-Z]{26})$', description: 'only a machine choice names one' }),
                } },
                Task: { type: 'object', required: ['name', 'kind', 'category', 'tags', 'sentence', 'default'], properties: {
                    name: str(), service: str(), kind: str({ enum: ['text', 'code', 'vision', 'image', 'search'] }),
                    category: taskCategory, tags: taskTags, sentence: str(), default: ref('Choice'), workflow: str(),
                } },
                TaskCategoryRoute: { type: 'object', required: ['category', 'model', 'quality', 'source', 'measurement', 'tasks'], properties: {
                    category: taskCategory, model: nullable('string'), quality: taskQuality,
                    source: str({ enum: ['measurement', 'owner', 'builtin'] }),
                    measurement: nullable('object', { required: ['model', 'elo', 'games'], properties: {
                        model: str(), elo: { type: 'number' }, games: integer({ minimum: 20 }),
                    } }),
                    tasks: arrayOf(str()),
                } },
                ChoiceView: { type: 'object', required: ['task', 'choice', 'why', 'options'], properties: {
                    task: ref('Task'), picked: ref('Choice'), recommended_pick: ref('Choice'),
                    choice: ref('Choice'), recommended: ref('Choice'),
                    catalog_estimate: nullable('object', {
                        description: 'Lowest priced standard managed catalogue example for Auto or Cheapest: one picture for images, 1,000 input and 1,000 output tokens for text, code and vision. Not a quote, cap or routing prediction. Null for search, fixed selections or no known price.',
                        required: ['basis', 'model', 'price_estimate_usd'],
                        properties: { basis: str({ enum: ['lowest_priced_standard_offer'] }), model: str(), price_estimate_usd: { type: 'number' } },
                    }),
                    why: str({ enum: ['run', 'saved', 'kind', 'owner', 'category', 'builtin'], description: 'which resolution step picked the choice' }),
                    quality: taskQuality, category_source: nullable('string', { enum: ['measurement', 'owner', null] }),
                    options: { type: 'object', properties: { openvibe: arrayOf(ref('ChoiceOption')), keys: arrayOf(ref('ChoiceOption')), machines: arrayOf(ref('ChoiceOption')) } },
                    fallbacks: arrayOf(ref('Choice')), max_cost_usd: nullable('number'), adult: { type: 'boolean' },
                } },
                ChoiceOption: { type: 'object', required: ['model', 'source', 'name'], properties: {
                    model: str(), source: str({ enum: ['openvibe', 'keys', 'machines'] }), name: str(), maker: nullable('string'),
                    price_estimate_usd: nullable('number', { description: 'an estimate for one picture (image tasks) or 1,000 input and 1,000 output tokens (text, code and vision); null without a known price' }),
                    speed_ms: nullable('number'), quality: nullable('number'), adult: { type: 'boolean' }, machine: str(), machine_name: str(),
                } },
                WorkflowRef: { type: 'object', required: ['key', 'version'], properties: { key: str(), version: integer() } },
                Run: { type: 'object', required: ['id', 'status', 'workflow'], properties: {
                    id: str(), status: { type: 'string', enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'] },
                    workflow: ref('WorkflowRef'), template: nullable('object'), route: nullable('object'),
                    requester: { type: 'object', properties: { type: str(), id: str() } }, on_behalf_of: nullable('object'), attribution: nullable('object'),
                    source_service: nullable('string'), target: nullable('object'), input: nullable('object'), output: nullable('object'),
                    error: nullable('object', { properties: { code: str(), detail: str() } }), synthetic: { type: 'boolean' },
                    provenance: { type: 'object' },
                    effort_requested: effortFields.effort, effort_applied: nullable('string'), effort_rung: integer({ minimum: 0 }), ladder_id: str(), ladder: arrayOf({ type: 'object' }),
                    latency_class: { type: 'string', enum: ['interactive', 'background', 'batch'] },
                    service_tier: nullable('string', { description: 'the tier the answer really ran on: standard, flex, batch, offpeak or local' }),
                    latency_clamped: nullable('object', { description: '{ asked, used }: the class the caller asked for and the class the run really took' }),
                    usage: { type: 'object', properties: { tokens_in: nullable('integer'), tokens_out: nullable('integer'), cost_usd: nullable('number'), attempts: nullable('integer'), usage_sample_ids: nullable(arrayOf(str())) } },
                    explain: nullable('object'), citations_count: nullable('integer'), grounding: nullable('object'),
                    choice: nullable('object', { description: 'the choice the run was started with (a task run or an explicit choice)' }),
                    answered: nullable('object', { description: '{ model, source, machine? }: what actually answered' }),
                    receipt: nullable('object', { description: 'Auto\'s receipt, a succeeded run only: { chose, why }, what answered and why in one plain sentence' }),
                    retry_of: nullable('string'), idempotency_key: nullable('string'), trace_id: nullable('string'),
                    created_at: str({ format: 'date-time' }), started_at: nullable('string', { format: 'date-time' }), finished_at: nullable('string', { format: 'date-time' }),
                } },
                RunResponse: { type: 'object', required: ['run'], properties: { run: ref('Run'), replayed: { type: 'boolean' } } },
                RunRequest: { type: 'object', properties: {
                    id: str(), seq: integer(), operation: str(), provider_key: nullable('string'), model_key: nullable('string'),
                    route_key: nullable('string'), route_version: nullable('integer'), status: str(), skip_reason: nullable('string'),
                    fallback: { type: 'boolean' }, prompt_hash: nullable('string'), input_hash: nullable('string'), output_hash: nullable('string'),
                    tokens_in: nullable('integer'), tokens_out: nullable('integer'), tokens_cached: nullable('integer'), tokens_estimated: nullable('integer'),
                    cost_usd: nullable('number'), latency_ms: nullable('integer'), error: nullable('string'), created_at: str({ format: 'date-time' }),
                } },
                CitationInput: { type: 'object', required: ['source_type'], properties: {
                    source_type: str({ pattern: '^[a-z][a-z0-9_.-]{1,63}$' }), source_id: str(), url: str(), title: str(),
                    author: str(), snippet: str(), published_at: str(), retrieved_at: str(), provenance: { type: 'object' },
                }, additionalProperties: false },
                Citation: { type: 'object', properties: {
                    id: str(), run_id: str(), ordinal: integer(), source_type: str(), source_id: nullable('string'), url: nullable('string'),
                    title: nullable('string'), author: nullable('string'), published_at: nullable('string'), retrieved_at: nullable('string'),
                    snippet: nullable('string'), content_hash: nullable('string'), trust: { type: 'object' }, provenance: { type: 'object' },
                    attached_by: str(), created_at: str({ format: 'date-time' }),
                } },
                MemoryItem: { type: 'object', required: ['id', 'owner', 'scope', 'kind', 'text', 'source', 'status', 'confidence', 'created_at', 'updated_at'], properties: {
                    id: str({ pattern: '^mem_[0-9A-HJKMNP-TV-Z]{26}$' }), owner: str(), scope: str(),
                    kind: str({ enum: ['preference', 'fact', 'project_rule', 'procedure', 'decision', 'lesson'] }),
                    text: str(), source: str(), source_ref: nullable('object'),
                    status: str({ enum: ['active', 'suggested', 'archived', 'conflict'] }), confidence: { type: 'number' },
                    seen_at: str({ format: 'date-time' }), created_at: str({ format: 'date-time' }), updated_at: str({ format: 'date-time' }),
                    machine: nullable('string'), no_looks: { type: 'boolean' },
                } },
                MemoryProfile: { type: 'object', properties: {
                    scope: str(), text: str(), items_hash: str({ pattern: '^[0-9a-f]{64}$' }), built_at: str({ format: 'date-time' }),
                } },
                MemoryResult: { type: 'object', properties: {
                    items: arrayOf(ref('MemoryItem')), item: ref('MemoryItem'), profile: ref('MemoryProfile'),
                    deleted: integer({ minimum: 0 }), count: integer({ minimum: 0 }),
                } },
                AllowedKeys: { type: 'object', required: ['subject', 'service', 'providers'], properties: {
                    subject: str({ pattern: '^usr_[0-9A-HJKMNP-TV-Z]{26}$' }), service: str(), providers: arrayOf(str({ maxLength: 40 })),
                }, additionalProperties: false },
                MemoryWriteRequest: { type: 'object', properties: {
                    items: arrayOf(ref('MemoryItemWrite')), on_behalf_of: str(), text: str(), kind: str(), scope: str(), status: str(), source: str(),
                } },
                MemoryItemWrite: { type: 'object', required: ['text'], properties: {
                    text: str(), kind: str(), scope: str(), source: str(), source_ref: nullable('object'), on_behalf_of: str(),
                    status: str({ enum: ['active', 'suggested', 'archived', 'conflict'] }), confidence: { type: 'number' },
                    machine: nullable('string'), no_looks: { type: 'boolean' }, seen_at: str({ format: 'date-time' }),
                } },
                ActionItem: { type: 'object', required: ['service', 'id', 'kind', 'title', 'bucket', 'state'], properties: {
                    service: { const: 'ai' }, id: str(), kind: { const: 'ai_run' }, title: str(), summary: nullable('string'),
                    bucket: { type: 'string', enum: ['active', 'done', 'failed'] }, state: str(), agent: nullable('string'),
                    cost_usd: nullable('number'), steps: nullable('integer'), error: nullable('string'),
                    created_at: str({ format: 'date-time' }), updated_at: str({ format: 'date-time' }), href: str(),
                    actions: arrayOf(str()),
                } },
                PresetPolicy: { type: 'object', properties: {
                    objective: str({ enum: ['cheapest', 'fastest', 'balanced', 'private'] }),
                    floor: str({ enum: ['fast', 'balanced', 'strong', 'frontier'] }),
                    ceiling: nullable('number', { description: 'US dollars per million tokens: the highest price that may be paid' }),
                    max_price: nullable('number', { description: 'US dollars per million tokens: the hard cap. No offer fits is a refusal before the call' }),
                    quantization: arrayOf(str({ maxLength: 32 })),
                    region: arrayOf(str({ maxLength: 32 })),
                    data_policy: str({ enum: ['private', 'anonymized', 'community'] }),
                    community: { type: 'boolean' },
                    adult: { type: 'boolean' },
                } },
                Preset: { type: 'object', required: ['name', 'policy'], properties: {
                    name: str(), description: nullable('string'), scope: str({ enum: ['builtin', 'owner', 'request'] }), builtin: { type: 'boolean' },
                    owner: nullable('object'), policy: ref('PresetPolicy'),
                    created_at: nullable(str({ format: 'date-time' })), updated_at: nullable(str({ format: 'date-time' })),
                } },
                Receipt: { type: 'object', required: ['id', 'run_id'], properties: {
                    id: str(), run_id: str(), created_at: str({ format: 'date-time' }), workflow: nullable('string'),
                    route: nullable('object'),
                    preset: nullable({ type: 'object', properties: { name: str(), scope: str(), policy: ref('PresetPolicy') } }),
                    offer: { type: 'object', properties: {
                        provider: nullable('string'), model: nullable('string'), deployment: nullable('string'),
                        provider_access: nullable('string'), resolved_model: nullable('string'),
                    } },
                    price: { type: 'object', properties: {
                        in_per_mtok: nullable('number'), out_per_mtok: nullable('number'), cached_per_mtok: nullable('number'), source: nullable('string'),
                    } },
                    usage: { type: 'object', properties: {
                        tokens_in: integer(), tokens_out: integer(), tokens_cached: integer(), tokens_cache_write: integer(), tokens_reasoning: integer(),
                    } },
                    cost_usd: nullable('number'), fee_usd: nullable('number'), fee_rate: nullable('number'),
                    paid_by: str({ enum: ['openvibe_key', 'own_key', 'own_machine', 'plan'] }), paid_by_detail: nullable('string'), byok: { type: 'boolean' },
                    latency_ms: nullable('integer'), ttft_ms: nullable('integer'),
                    why: arrayOf(str()),
                    fallbacks: arrayOf({ type: 'object', properties: {
                        offer: str(), provider: nullable('string'), model: nullable('string'),
                        why: nullable('string'), status: nullable('string'), reason: nullable('string'),
                    } }),
                    privacy: nullable({ type: 'object', properties: {
                        label: str({ enum: ['private', 'anonymized', 'community'] }),
                        retention: nullable('string'), training: nullable('boolean'), region: nullable('string'),
                        trust: nullable('string'), known: { type: 'boolean' }, source: nullable('string'),
                    } }),
                    attempts: integer(),
                    requester: nullable('object'), owner: nullable('object'),
                } },
            },
        },
        paths: { ...paths, ...Object.fromEntries(Object.entries(PATHS).sort(([a], [b]) => a.localeCompare(b)).map(([p, item]) => [MOUNT + p, item])) },
    };
}

// ── Community AI offers (the design's "Offer to the network") ───────────────────────────────
route('get', '/community/offers', {
    operationId: 'communityOffers', summary: 'Live community offers for Exchange', tags: ['community'],
    description: 'No token. Models, price in credits per million, hours, concurrency, audience, health and open_now; never an owner subject or a machine id (offer_id is a stable hash).',
    responses: { 200: json('The live community offers'), 503: problem },
});
route('get', '/community/sell', {
    operationId: 'communitySell', summary: 'The seller dashboard for Exchange', tags: ['community'], security: SERVICE,
    description: 'ai.run.read or ai.usage.read, acting for the owner in X-OV-Subject. Tokens served, credits recorded (1 credit = 1,000,000 micro), uptime, verification (canaries, spot re-runs) and reputation; nothing here moves money.',
    parameters: [{ name: 'X-OV-Subject', in: 'header', required: true, schema: str({ pattern: '^usr_[0-9A-HJKMNP-TV-Z]{26}$' }), description: 'The owner whose offers and ledger these are' }],
    responses: { 200: json('The owner\'s offers and totals'), 422: problem, 503: problem, ...errors([401, 403]) },
});

/** The documented routes as "METHOD /api/v1/path": what the app must mount. */
function routes() {
    return [...Object.entries(PATHS).flatMap(([p, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${MOUNT}${p}`)), ...Object.entries(searchPaths).flatMap(([p, item]) => Object.keys(item).map(method => `${method.toUpperCase()} ${p}`))].sort();
}

/**
 * Serve GET /openapi.json here, and the same bytes at /openapi.<hash>.json for a year (server/agent-files.js);
 * GET /api/v1/openapi.json redirects to it (308).
 */
function mount(app, document = openapi()) {
    const served = require('./agent-files').mountDocument(app, '/openapi.json', document);
    app.get('/api/v1/openapi.json', (_req, res) => res.redirect(308, '/openapi.json'));
    return served;
}

module.exports = { openapi, routes, mount, MOUNT };
