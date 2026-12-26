'use strict';
/**
 * AI tasks and choices (rich-content plan §1): one system for which model does what, owned by OpenVibe.AI and managed
 * on Exchange. A task is a named piece of AI work with a kind; a choice names a model and the source it comes from
 * (OpenVibe's supply, the person's own key, or one of their machines through Link).
 *
 * Resolution, first match wins: the run's own choice, the person's saved choice for the task, their default for the
 * kind (ai.preferences.defaults), the owner's default for the task, the category default, and the network's built-in. The owner's defaults
 * are read through a 60-second cache and every change is audited with its before and after.
 */
const { AiError, iso } = require('../util');
const { PROVIDERS: ENGINES } = require('../research');
const { isBlogDraft } = require('./draft-policy');

const KINDS = ['text', 'code', 'vision', 'image', 'search'];
const CATEGORIES = ['writing', 'coding', 'reasoning', 'chat', 'summarizing', 'translating', 'vision', 'image', 'search'];
const QUALITY = ['low', 'medium', 'high', 'max'];
const CATEGORIZED_KINDS = { code: 'coding', vision: 'vision', image: 'image', search: 'search' };
const TAG_RE = /^[a-z][a-z0-9_-]{0,39}$/;

function isWritingTask(name) {
    return /^content\./.test(name) || /(?:^|\.)(write|draft|draft_post)(?:\.|$)/.test(name);
}

function categoryFor(name, kind, tags = []) {
    if (CATEGORIZED_KINDS[kind]) return CATEGORIZED_KINDS[kind];
    if (isWritingTask(name)) return 'writing';
    if (/(?:^|\.)(code|coding|review|fix)(?:\.|$)/.test(name)) return 'coding';
    if (/(?:^|\.)(summarize|summary)(?:\.|$)/.test(name)) return 'summarizing';
    if (/(?:^|\.)(translate|translation)(?:\.|$)/.test(name)) return 'translating';
    if (/^(decide|reasoning)\./.test(name)) return 'reasoning';
    return tags.find((tag) => CATEGORIES.includes(tag) && !['vision', 'image', 'search'].includes(tag)) || 'chat';
}

const builtinTaskQuality = (workflow) => isBlogDraft(workflow) ? 'max' : null;

const SOURCES = ['openvibe', 'keys', 'machines'];
const GENERAL = ['ai.generate', 'ai.complete', 'ai.image', 'image.picture', 'research.gather'];
const MAX_COST_USD = 1000;
const CACHE_MS = 60000;

const built = (model = 'openvibe/auto') => ({ model, source: 'openvibe' });

// The tasks the plan names, seeded once. A service registers its own with POST /api/v1/tasks.
const SEEDS = [
    ['blog.devblog.write', 'text', 'Write a named devblog from the team’s changes.', 'content.devblog'],
    ['content.devblog', 'text', 'Write a devblog from project changes.', 'content.devblog'],
    ['blog.devblog.art', 'image', 'Draw title art for a devblog.', 'ai.image'],
    // 12-13 (images, adjustable): every image job is a task, so each has its own model order, preference and budget.
    ['live.rundown.cover', 'image', 'Draw the cover of a stream’s Rundown episode (the home page and The Rundown).', 'ai.image'],
    ['blog.post.cover', 'image', 'Draw a blog post’s cover.', 'ai.image'],
    // 12-13 (Blog plan §11b B4): a member's AI draft (from a topic or from what they fed the blog) on the model they choose.
    ['blog.draft_post', 'text', 'Write a blog post draft from notes, links and data.', 'blog.draft_post'],
    ['wiki.article.write', 'text', 'Write a sourced wiki article.', 'ai.generate'],
    ['wiki.article.images', 'search', 'Find licensed pictures for a wiki article.', 'research.gather'],
    ['image.picture', 'image', 'Find a licensed picture or make one, stored in Media.', 'image.picture'],
    ['design.icon', 'code', 'Draw an original SVG icon.', 'ai.chat'],
    // openvibe.design's name effect maker (plan §AD.15): a model writes one effect's CSS, which Design checks.
    ['design.name_effect', 'code', 'Write a name effect: one class of CSS and its keyframes.', 'ai.chat'],
    ['pics.orientation', 'vision', 'Which way is up in a photograph: 0, 90, 180 or 270 degrees, with a confidence.', 'pics.orientation'],
    ['chat.reply', 'text', 'Answer a chat message.', 'ai.complete'],
    ['image.generate', 'image', 'Make an image from a description.', 'ai.image'],
    ['search.web', 'search', 'Find sources on the web.', 'research.gather'],
    ['search.images', 'search', 'Find licensed images.', 'research.gather'],
    ['blog.changelog.tag', 'text', 'Describe and tag a shipped change.', 'blog.changelog.tag'],
    ['ui.layout.suggest', 'text', 'Turn a person’s words into a layout for one surface.', 'ui.layout.suggest'],
    ['decide.fallback', 'text', 'Answer closed-set questions about one input when the Decisions API cannot.', 'decide.fallback'],
];

const MODEL_RE = /^[a-zA-Z0-9._:/@+\-]{1,200}$/;
// An image task's preference (12-13): free = the cheapest first (free models before paid), quality = the dearest the
// task's per-picture ceiling allows first, order = exactly the order the owner listed.
const PREFER = ['free', 'quality', 'order'];
const SIZE_RE = /^[0-9]{3,4}x[0-9]{3,4}$/;
/**
 * What each image task does until the owner changes it (12-13, the owner: "default values that make the most sense …
 * not more than like $1 per day"). Together these stay inside the images-wide $1.00 a day: the pictures people see most
 * (The Rundown's covers on the home page, a devblog's title art) may use a paid model, up to a few cents a picture and a
 * share of the day; the rest are free first. A person's own pictures (image.generate) are theirs to pay for.
 */
const IMAGE_TASK_DEFAULTS = Object.freeze({
    'live.rundown.cover': { prefer: 'quality', max_cost_usd: 0.04, budget_usd_per_day: 0.40, size: '1344x768' },
    'blog.devblog.art': { prefer: 'quality', max_cost_usd: 0.04, budget_usd_per_day: 0.20, size: '1344x768' },
    'blog.post.cover': { prefer: 'free', max_cost_usd: 0.02, budget_usd_per_day: 0.15, size: '1344x768' },
    // image.picture keeps its own price rules (server/workflows/pictures.js: per-picture price, daily_cap): no built-in ceiling.
    'image.picture': { prefer: 'free', max_cost_usd: null, budget_usd_per_day: null },
    'image.generate': { prefer: 'free', max_cost_usd: null, budget_usd_per_day: null },
});
const MACHINE_RE = /^(any|dev_[0-9A-HJKMNP-TV-Z]{26})$/;
const TASK_RE = /^[a-z][a-z0-9_-]*\.[a-z0-9_.-]{1,100}$/;
const ENGINE_RE = /^[a-z][a-z0-9_-]{0,39}$/;

/** A search task answers from a search engine: its choice is `search/<engine>` from the research providers. */
function checkSearchChoice(kind, picked) {
    if (kind !== 'search') return;
    const engine = String(picked.model).replace(/^search\//, '');
    if (!picked.model.startsWith('search/') || !ENGINES.includes(engine)) {
        throw new AiError(422, 'choice.invalid', `a search task names an engine: ${ENGINES.map((e) => `search/${e}`).join(', ')}`);
    }
}

/** One model and its source, or 422. A machine choice names the machine; no other source does. */
function choice(value) {
    const usable = value && typeof value === 'object' && !Array.isArray(value);
    const extra = usable ? Object.keys(value).filter((k) => !['model', 'source', 'machine'].includes(k)) : null;
    if (!usable || extra.length || !SOURCES.includes(value.source) || typeof value.model !== 'string' || !MODEL_RE.test(value.model)) {
        throw new AiError(422, 'choice.invalid', 'a choice needs a model and a source (openvibe, keys or machines)');
    }
    if (value.source === 'machines' ? !MACHINE_RE.test(value.machine || '') : value.machine != null) {
        throw new AiError(422, 'choice.invalid', 'only a machine choice names a machine');
    }
    return { model: value.model, source: value.source, ...(value.machine ? { machine: value.machine } : {}) };
}

/** The owner's default for one task (ai.task-defaults@1), checked field by field, or 422. */
function defaultValue(value) {
    const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || keys.some((k) => !['signed_out', 'signed_in', 'fallbacks', 'image_model', 'search_engines', 'max_cost_usd', 'daily_cap', 'guest_find', 'effort', 'method', 'confidence', 'budget_usd_per_day', 'prefer', 'size'].includes(k))
        || (value.fallbacks != null && !Array.isArray(value.fallbacks))) {
        throw new AiError(422, 'defaults.invalid', 'invalid task defaults');
    }
    if (value.effort !== undefined && !['low', 'medium', 'high', 'max'].includes(value.effort)) throw new AiError(422, 'defaults.invalid', 'task default effort must be low|medium|high|max');
    const out = {
        ...(value.effort !== undefined ? { effort: value.effort } : {}),
        signed_out: choice(value.signed_out),
        signed_in: choice(value.signed_in),
        fallbacks: (value.fallbacks || []).map(choice),
        image_model: value.image_model == null ? null : choice(value.image_model),
        search_engines: value.search_engines == null ? [] : value.search_engines,
        max_cost_usd: value.max_cost_usd == null ? null : value.max_cost_usd,
        // The image task's two extra owner controls: a whole-picture daily cap per person (made pictures,
        // null for no cap) and whether a guest with no person may use find.
        daily_cap: value.daily_cap == null ? null : value.daily_cap,
        guest_find: value.guest_find === true,
        // The picture-orientation detector (pictures/2026-11-11): off until the owner turns it on, the confidence a
        // turn must reach, and a daily budget in USD beside the picture count. The keys stay absent from every other
        // task's defaults, so a value round-trips exactly as it was saved.
        ...(value.method !== undefined ? { method: value.method } : {}),
        ...(value.confidence !== undefined ? { confidence: value.confidence } : {}),
        ...(value.budget_usd_per_day !== undefined ? { budget_usd_per_day: value.budget_usd_per_day } : {}),
        // An image task's own controls (12-13): free first, the best first, or the listed order; and its picture size.
        ...(value.prefer !== undefined ? { prefer: value.prefer } : {}),
        ...(value.size !== undefined ? { size: value.size } : {}),
    };
    const all = [out.signed_out, out.signed_in, ...out.fallbacks, ...(out.image_model ? [out.image_model] : [])];
    if (all.some((c) => c.source !== 'openvibe')) throw new AiError(422, 'defaults.invalid', 'the owner’s defaults use OpenVibe supply');
    if (out.fallbacks.length > 10) throw new AiError(422, 'defaults.invalid', 'at most ten fallbacks');
    if (!Array.isArray(out.search_engines) || out.search_engines.length > 10
        || out.search_engines.some((e) => !e || !ENGINE_RE.test(e.engine) || typeof e.enabled !== 'boolean')
        || new Set(out.search_engines.map((e) => e.engine)).size !== out.search_engines.length) {
        throw new AiError(422, 'defaults.invalid', 'invalid search engine order');
    }
    if (out.max_cost_usd !== null && (typeof out.max_cost_usd !== 'number' || !Number.isFinite(out.max_cost_usd)
        || out.max_cost_usd < 0 || out.max_cost_usd > MAX_COST_USD)) {
        throw new AiError(422, 'defaults.invalid', `max_cost_usd must be 0–${MAX_COST_USD} or null`);
    }
    if (out.daily_cap !== null && (!Number.isInteger(out.daily_cap) || out.daily_cap < 0 || out.daily_cap > 1000)) {
        throw new AiError(422, 'defaults.invalid', 'daily_cap must be a whole number of pictures from 0 to 1000, or null');
    }
    if (out.prefer !== undefined && out.prefer !== null && !PREFER.includes(out.prefer)) throw new AiError(422, 'defaults.invalid', `prefer must be one of ${PREFER.join(', ')}`);
    if (out.size !== undefined && out.size !== null && !SIZE_RE.test(String(out.size))) throw new AiError(422, 'defaults.invalid', 'size is WIDTHxHEIGHT, e.g. 1344x768');
    if (out.method !== undefined && !['off', 'vision'].includes(out.method)) throw new AiError(422, 'defaults.invalid', 'method must be off or vision');
    if (out.confidence !== undefined && (typeof out.confidence !== 'number' || !Number.isFinite(out.confidence) || out.confidence < 0 || out.confidence > 1)) {
        throw new AiError(422, 'defaults.invalid', 'confidence must be a number from 0 to 1');
    }
    if (out.budget_usd_per_day !== undefined && out.budget_usd_per_day !== null
        && (typeof out.budget_usd_per_day !== 'number' || !Number.isFinite(out.budget_usd_per_day) || out.budget_usd_per_day < 0 || out.budget_usd_per_day > MAX_COST_USD)) {
        throw new AiError(422, 'defaults.invalid', `budget_usd_per_day must be 0–${MAX_COST_USD} or null`);
    }
    return out;
}

/**
 * An image task's policy: what the owner saved, else the built-in default for the task (IMAGE_TASK_DEFAULTS), else free
 * first with no budget of its own. max_cost_usd is the most one picture may cost; budget_usd_per_day the task's day.
 */
function imagePolicyOf(name, owner) {
    const built = IMAGE_TASK_DEFAULTS[name] || { prefer: 'free', max_cost_usd: null, budget_usd_per_day: null };
    const has = (k) => owner && owner[k] !== undefined && owner[k] !== null;
    return {
        prefer: has('prefer') ? owner.prefer : built.prefer,
        size: has('size') ? owner.size : (built.size || null),
        max_cost_usd: has('max_cost_usd') ? owner.max_cost_usd : (built.max_cost_usd ?? null),
        budget_usd_per_day: has('budget_usd_per_day') ? owner.budget_usd_per_day : (built.budget_usd_per_day ?? null),
        policy_from: owner && (has('prefer') || has('max_cost_usd') || has('budget_usd_per_day') || has('size')) ? 'owner' : 'built-in',
    };
}

function createChoices({ db, registry, preferences, credentials, machines, catalog, adultStatus, ratings = async () => [], categoryModel = async () => null, clock = { now: () => Date.now() } }) {
    let cached = null, cachedCategories = null;
    let categoriesAt = 0;
    // The catalogue for the model sheet, kept 30 s and served stale while one rebuild runs behind it (the Exchange API's
    // own memo). Every sheet rebuilt it (eight queries, a week of measurements): /api/v1/choices took 4.8 s at p95 and
    // the menu's Vibe waited on it (11-18).
    const { memo } = require('../api/exchange');
    const catalogs = new Map();
    const catalogFor = (kind) => {
        if (!catalogs.has(kind)) catalogs.set(kind, memo(() => catalog.models({ kind, imagePrices: kind === 'image', offerVision: kind === 'chat' }), 30_000, clock));
        return catalogs.get(kind)();
    };
    let cachedAt = 0;

    const decode = (r) => r && ({ name: r.name, service: r.service, kind: r.kind, category: r.category || categoryFor(r.name, r.kind, r.tags || []), tags: r.tags || [], sentence: r.sentence, default: JSON.parse(r.builtin), workflow: r.workflow });
    const task = async (name) => decode(await db.prepare('SELECT * FROM ai_tasks WHERE name = ?').get(name));
    const tasks = async () => (await db.prepare('SELECT * FROM ai_tasks ORDER BY name').all()).map(decode);

    async function seed() {
        for (const [name, kind, sentence, workflow] of SEEDS) {
            const model = kind === 'search' ? (name === 'search.web' ? 'search/wikipedia' : 'search/commons') : 'openvibe/auto';
            await db.prepare('INSERT INTO ai_tasks (name, service, kind, sentence, builtin, workflow, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (name) DO NOTHING')
                .run(name, name.split('.')[0], kind, sentence, JSON.stringify(built(model)), workflow, iso(clock.now()));
        }
        await db.prepare("UPDATE ai_tasks SET workflow = 'content.devblog' WHERE name = 'blog.devblog.write' AND workflow = 'ai.generate'").run();
        // Design's icon generator is the first consumer and what it already does becomes the owner's default:
        // signed out the cheapest good model, signed in Claude.
        await db.prepare('INSERT INTO ai_task_defaults (task, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (task) DO NOTHING')
            .run('design.icon', JSON.stringify({ signed_out: built('openvibe/cheapest'), signed_in: built('anthropic/claude-opus-5-5'), fallbacks: [built('openvibe/cheapest')], image_model: null, search_engines: [], max_cost_usd: 0.5 }), 'seed', iso(clock.now()));
        // Blog's changelog tagger runs on every batch of collected commits: the cheapest good model, signed out
        // and in, with a small per-batch ceiling. The owner can change it on Exchange like any task default.
        await db.prepare('INSERT INTO ai_task_defaults (task, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (task) DO NOTHING')
            .run('blog.changelog.tag', JSON.stringify({ signed_out: built('openvibe/cheapest'), signed_in: built('openvibe/cheapest'), fallbacks: [built('openvibe/cheapest')], image_model: null, search_engines: [], max_cost_usd: 0.1 }), 'seed', iso(clock.now()));
        // The shared image task (rich-content plan §4/§5): find is on for signed-in editors and off for guests
        // until the owner says otherwise; make is off until the owner picks an image model (image_model: null).
        const pictureEngines = [{ engine: 'commons', enabled: true }, { engine: 'openverse', enabled: true }];
        await db.prepare('INSERT INTO ai_task_defaults (task, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (task) DO NOTHING')
            .run('image.picture', JSON.stringify({ signed_out: built('openvibe/auto'), signed_in: built('openvibe/auto'), fallbacks: [], image_model: null, search_engines: pictureEngines, max_cost_usd: null, daily_cap: 24, guest_find: false }), 'seed', iso(clock.now()));
        // OpenVibe.Media's rotation detector (pictures/2026-11-11): off until the owner turns it on. The model is
        // OpenVibe's own router (the cheapest capable vision model, the detector asks for the cheapest preset), and
        // the cap and daily budget bound what a site may spend before a receipt is written.
        await db.prepare('INSERT INTO ai_task_defaults (task, value, updated_by, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (task) DO NOTHING')
            .run('pics.orientation', JSON.stringify({ signed_out: built('openvibe/auto'), signed_in: built('openvibe/auto'), fallbacks: [], image_model: null, search_engines: [], max_cost_usd: 0.05, daily_cap: 50, budget_usd_per_day: 0.25, method: 'off', confidence: 0.8 }), 'seed', iso(clock.now()));
    }

    async function register(body, service) {
        if (!body || typeof body.name !== 'string' || !TASK_RE.test(body.name) || body.name.split('.')[0] !== service
            || !KINDS.includes(body.kind) || typeof body.sentence !== 'string' || !body.sentence.trim() || body.sentence.length > 300) {
            throw new AiError(422, 'task.invalid', 'register a named task in your service namespace with a kind and a sentence');
        }
        const c = choice(body.default);
        const workflow = body.workflow || body.name;
        if (typeof workflow !== 'string' || (!workflow.startsWith(`${service}.`) && !GENERAL.includes(workflow))) {
            throw new AiError(422, 'task.invalid', 'the workflow must belong to the service or be a general AI workflow');
        }
        checkSearchChoice(body.kind, c);
        const tags = body.tags === undefined ? null : body.tags;
        if (tags !== null && (!Array.isArray(tags) || tags.length > 12 || tags.some((tag) => typeof tag !== 'string' || !TAG_RE.test(tag)) || new Set(tags).size !== tags.length)) {
            throw new AiError(422, 'task.invalid', 'tags must be at most 12 distinct lower-case names');
        }
        const requiredCategory = CATEGORIZED_KINDS[body.kind];
        if (body.category !== undefined && (!CATEGORIES.includes(body.category)
            || (requiredCategory ? body.category !== requiredCategory : ['vision', 'image', 'search'].includes(body.category)))) {
            throw new AiError(422, 'task.invalid', 'the category must be compatible with the task kind');
        }
        await db.tx(async () => {
            const before = await task(body.name);
            const nextTags = tags || before?.tags || [];
            await db.prepare(`INSERT INTO ai_tasks (name, service, kind, category, tags, sentence, builtin, workflow, updated_at)
                VALUES (?, ?, ?, ?, CAST(? AS jsonb), ?, ?, ?, ?) ON CONFLICT (name) DO UPDATE SET
                kind = excluded.kind,
                category = COALESCE(excluded.category, CASE WHEN ai_tasks.kind = excluded.kind THEN ai_tasks.category END),
                tags = excluded.tags, sentence = excluded.sentence,
                builtin = excluded.builtin, workflow = excluded.workflow, updated_at = excluded.updated_at`)
                .run(body.name, service, body.kind, body.category ?? null, JSON.stringify(nextTags), body.sentence, JSON.stringify(c), workflow, iso(clock.now()));
            await registry.audit(service, 'task.register', 'task', body.name, { metadata: { kind: body.kind, before, after: await task(body.name) } });
        });
        return task(body.name);
    }

    async function defaults() {
        if (!cached || clock.now() - cachedAt >= CACHE_MS) {
            cached = Object.fromEntries((await db.prepare('SELECT * FROM ai_task_defaults ORDER BY task').all()).map((r) => [r.task, JSON.parse(r.value)]));
            cachedAt = clock.now();
        }
        return structuredClone(cached);
    }

    async function categoryDefaults() {
        if (!cachedCategories || clock.now() - categoriesAt >= CACHE_MS) {
            const rows = await db.prepare('SELECT category, model, quality FROM ai_category_defaults ORDER BY category').all();
            cachedCategories = Object.fromEntries(rows.map(({ category, model, quality }) => [category, { model, quality }]));
            categoriesAt = clock.now();
        }
        return structuredClone(cachedCategories);
    }

    async function putCategoryDefaults(body, actor) {
        const values = body?.defaults;
        if (!values || typeof values !== 'object' || Array.isArray(values)) {
            throw new AiError(422, 'defaults.invalid', 'defaults must be an object keyed by category');
        }
        const entries = Object.entries(values).sort(([a], [b]) => a.localeCompare(b));
        for (const [category, value] of entries) {
            if (!CATEGORIES.includes(category) || !value || !QUALITY.includes(value.quality)
                || typeof value.model !== 'string' || !MODEL_RE.test(value.model)
                || Object.keys(value).some((key) => key !== 'model' && key !== 'quality')) {
                throw new AiError(422, 'defaults.invalid', 'category defaults need a category, model and quality');
            }
            if (category === 'search') checkSearchChoice('search', built(value.model));
            else if (value.model.startsWith('search/')) throw new AiError(422, 'defaults.invalid', 'search engines only serve search tasks');
        }
        await db.tx(async () => {
            for (const [category, value] of entries) {
                // Take the row lock even for a category being configured for the first time.
                const inserted = await db.prepare(`INSERT INTO ai_category_defaults (category, model, quality, updated_by, updated_at)
                    VALUES (?, ?, ?, ?, ?) ON CONFLICT (category) DO NOTHING RETURNING category`)
                    .get(category, value.model, value.quality, actor, iso(clock.now()));
                let before = null;
                if (!inserted) {
                    before = await db.prepare('SELECT model, quality FROM ai_category_defaults WHERE category = ? FOR UPDATE').get(category);
                    await db.prepare('UPDATE ai_category_defaults SET model = ?, quality = ?, updated_by = ?, updated_at = ? WHERE category = ?')
                        .run(value.model, value.quality, actor, iso(clock.now()), category);
                }
                if (before?.model !== value.model || before?.quality !== value.quality) {
                    await registry.audit(actor, 'category.defaults', 'category', category, { metadata: { before, after: value } });
                }
            }
        });
        cachedCategories = null;
        return categoryDefaults();
    }

    async function categories() {
        const [settings, registered] = await Promise.all([categoryDefaults(), tasks()]);
        return Promise.all(CATEGORIES.map(async (category) => {
            const measured = await categoryModel(category);
            const owner = settings[category];
            return {
                category,
                model: measured?.model || owner?.model || (['image', 'search'].includes(category) ? null : 'openvibe/auto'),
                quality: owner?.quality || null,
                source: measured ? 'measurement' : owner ? 'owner' : 'builtin',
                measurement: measured,
                tasks: registered.filter((t) => t.category === category).map((t) => t.name),
            };
        }));
    }

    /** The task's category model (measured, else the owner's), as resolution would pick it with no personal choice, or null. */
    async function categoryChoice(t) {
        const model = (await categoryModel(t.category))?.model || (await categoryDefaults())[t.category]?.model;
        return model ? built(model) : null;
    }

    /**
     * What the sheet recommends: what the task runs on without the person's own choice (a run's, a saved or a kind
     * choice). That is the resolved choice when nothing personal picked it; else the owner's task default as resolution
     * reads it (an image task's image_model first), else the category model, else the built-in.
     */
    async function recommendation(resolved, subject) {
        if (['owner', 'category', 'builtin'].includes(resolved.why)) return resolved.choice;
        const t = resolved.task;
        const owner = (await defaults())[t.name];
        const fromOwner = owner && (t.kind === 'image' && owner.image_model ? owner.image_model : subject ? owner.signed_in : owner.signed_out);
        return fromOwner || await categoryChoice(t) || t.default;
    }

    async function taskQuality(name, knownTask, workflow) {
        const t = knownTask || await task(name);
        if (!t) return null;
        return (await categoryDefaults())[t.category]?.quality || builtinTaskQuality(workflow || t.workflow);
    }

    async function putDefaults(body, actor) {
        if (!body || !Array.isArray(body.defaults) || body.defaults.length > 200) throw new AiError(422, 'defaults.invalid', 'defaults must be a list of task settings');
        const list = [];
        for (const row of body.defaults) {
            const t = await task(row.task);
            if (!t) throw new AiError(404, 'task.not_found', 'unknown task');
            // The generic defaults page does not draw the orientation detector's own fields; a save from it keeps the
            // method, confidence and daily bounds it cannot show, rather than turning the detector off in silence.
            let incoming = row.value;
            if (row.task === 'pics.orientation') {
                const prev = await db.prepare('SELECT value FROM ai_task_defaults WHERE task = ?').get(row.task);
                const old = prev ? JSON.parse(prev.value) : null;
                if (old && incoming && typeof incoming === 'object') for (const key of ['method', 'confidence', 'daily_cap', 'budget_usd_per_day']) {
                    if (incoming[key] === undefined && old[key] !== undefined) incoming = { ...incoming, [key]: old[key] };
                }
            }
            const value = defaultValue(incoming);
            for (const c of [value.signed_out, value.signed_in, ...value.fallbacks]) checkSearchChoice(t.kind, c);
            list.push([row.task, value]);
        }
        await db.tx(async () => {
            for (const [name, value] of list) {
                const before = await db.prepare('SELECT value FROM ai_task_defaults WHERE task = ?').get(name);
                await db.prepare(`INSERT INTO ai_task_defaults (task, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
                    ON CONFLICT (task) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
                    .run(name, JSON.stringify(value), actor, iso(clock.now()));
                await registry.audit(actor, 'task.defaults', 'task', name, { metadata: { before: before ? JSON.parse(before.value) : null, after: value } });
            }
        });
        cached = null;
        return defaults();
    }

    async function save(subject, name, value) {
        const t = await task(name);
        if (!t) throw new AiError(404, 'task.not_found', 'unknown task');
        const c = choice(value);
        checkSearchChoice(t.kind, c);
        await db.prepare(`INSERT INTO ai_task_choices (subject, task, choice, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT (subject, task) DO UPDATE SET choice = excluded.choice, updated_at = excluded.updated_at`)
            .run(subject, name, JSON.stringify(c), iso(clock.now()));
        return c;
    }

    /** The resolved choice for a task: first match wins, and `why` says which step picked it. */
    async function resolve(name, { subject = null, choice: explicit = null, workflow = null } = {}) {
        let t = await task(name);
        if (!t) {
            // A workflow without a registered task resolves as one: the caller may use any workflow.
            const wf = await registry.activeWorkflow(name);
            if (!wf) throw new AiError(404, 'task.not_found', `unknown task ${name}`);
            const kind = wf.steps.some((s) => s.kind === 'image') ? 'image' : 'text';
            t = { name, kind, category: categoryFor(name, kind), tags: [], sentence: wf.name, default: built(), workflow: name };
        }
        const owner = (await defaults())[name] || null;
        const saved = subject ? await db.prepare('SELECT choice FROM ai_task_choices WHERE subject = ? AND task = ?').get(subject, name) : null;
        const prefs = subject && preferences ? await preferences.get(subject) : null;
        const perKind = prefs && prefs.defaults ? prefs.defaults[t.kind] : null;
        const fromOwner = (owner && (t.kind === 'image' && owner.image_model ? owner.image_model : subject ? owner.signed_in : owner.signed_out)) || null;
        const category = (await categoryDefaults())[t.category];
        const canUseCategory = !explicit && !saved && (!perKind || perKind === 'auto') && !fromOwner;
        const measured = canUseCategory ? await categoryModel(t.category) : null;
        const fromCategory = measured?.model || category?.model;
        const categoryFallback = category?.model ? built(category.model) : t.default;
        const picked = explicit ? { value: choice(explicit), why: 'run' }
            : saved ? { value: JSON.parse(saved.choice), why: 'saved' }
                : perKind && perKind !== 'auto' ? { value: built(perKind), why: 'kind' }
                    : fromOwner ? { value: fromOwner, why: 'owner' }
                        : canUseCategory && fromCategory ? { value: built(fromCategory), why: 'category' }
                            : { value: t.default, why: 'builtin' };
        checkSearchChoice(t.kind, picked.value);
        if (picked.value.source !== 'openvibe' && !subject) throw new AiError(401, 'choice.sign_in', 'sign in to use your keys or machines');
        if (prefs && prefs.only_my_keys && picked.value.source === 'openvibe') throw new AiError(422, 'ai.needs_key', 'only_my_keys is on; choose one of your keys or machines');
        return {
            task: t, choice: picked.value, why: picked.why, quality: owner?.effort || category?.quality || builtinTaskQuality(workflow || t.workflow),
            category_source: picked.why === 'category' ? (measured ? 'measurement' : 'owner') : null, only_my_keys: Boolean(prefs && prefs.only_my_keys),
            // A fallback is the owner's list, so it applies only when the owner's default supplied the choice.
            fallbacks: picked.why === 'owner' ? owner.fallbacks : measured && measured.model !== categoryFallback.model ? [categoryFallback] : [],
            max_cost_usd: owner ? owner.max_cost_usd : null,
            search_engines: owner ? owner.search_engines : [],
            // image.picture's two modes: the owner's model is the make switch (null = off), and the cap and
            // guest rule are read by the step itself.
            image_model: owner && owner.image_model ? owner.image_model : null,
            daily_cap: owner && owner.daily_cap != null ? owner.daily_cap : null,
            guest_find: Boolean(owner && owner.guest_find),
            // The orientation detector's own controls, read by server/api/orientation.js.
            method: owner && owner.method ? owner.method : 'off',
            confidence: owner && owner.confidence != null ? owner.confidence : 0.8,
            budget_usd_per_day: owner && owner.budget_usd_per_day != null ? owner.budget_usd_per_day : null,
            ...(t.kind === 'image' ? imagePolicyOf(name, owner) : {}),
        };
    }

    /** What the chip's sheet shows: the resolved choice, why, and the options grouped by source. */
    async function get(name, { subject = null } = {}) {
        const resolved = await resolve(name, { subject });
        // A saved or kind choice must not move the recommendation from the category's model to the built-in (Auto would
        // show the cheapest model as Recommended), nor an image task's from the owner's image model to Auto.
        const recommended = await recommendation(resolved, subject);
        if (resolved.task.kind === 'search') {
            return {
                ...resolved, picked: resolved.choice, recommended, recommended_pick: recommended, catalog_estimate: null, adult: false,
                options: {
                    openvibe: ENGINES.map((engine) => ({ model: `search/${engine}`, source: 'openvibe', name: engine, maker: null, price_estimate_usd: engine === 'deepseek' ? null : 0, speed_ms: null, quality: null, adult: false })),
                    keys: [], machines: [],
                },
            };
        }
        const [qualityRows, adult, raw, keys, own] = await Promise.all([
            ratings(),
            subject && adultStatus ? adultStatus.adultFor(subject).catch(() => false) : false,
            catalogFor(resolved.task.kind === 'image' ? 'image' : 'chat'),
            subject && credentials ? credentials.listSelf(subject) : [],
            subject && machines ? machines.mine(subject).catch(() => []) : [],
        ]);
        const options = { openvibe: [], keys: [], machines: [] };
        const { managedCatalogOfferAllowed } = require('../providers/model-catalog');
        for (const m of raw.models) {
            if (m.uncensored && !adult) continue;
            // A vision task needs a deployment that sees images, read on each offer: the group's vision flag says only
            // that some deployment does, and it may be one managed routing cannot use while a text-only one is priced.
            const capable = resolved.task.kind === 'vision' ? m.offers.filter((o) => o.vision === true) : m.offers;
            if (!capable.length) continue;
            // OpenVibe's own supply is what managed routing may run: offers the network may resell (12-11: Actor's
            // picker offered Free Gemma 4 26B from an UNVERIFIED provider, and the run answered "No requested model is
            // available"). The person's own key still reaches every offer of its provider (the Keys group below).
            const managed = capable.filter(managedCatalogOfferAllowed);
            // One picture for images; 1,000 input and 1,000 output tokens for text, code and vision.
            const prices = managed.map((o) => resolved.task.kind === 'image' ? o.price_per_image_usd
                : o.price && (o.price.in + o.price.out) / 1000).filter(Number.isFinite);
            const speeds = managed.map((o) => o.speed && o.speed.p50_ms).filter((n) => n != null).sort((a, b) => a - b);
            const rated = qualityRows.find((r) => r.id === m.canonical);
            const row = {
                model: m.canonical, source: 'openvibe', name: m.name, maker: m.canonical.split('/')[0],
                price_estimate_usd: prices.length ? Math.min(...prices) : null,
                speed_ms: speeds.length ? speeds[0] : null,
                quality: rated && rated.rating ? (rated.rating.value ?? rated.rating.rating ?? null) : null,
                adult: Boolean(m.uncensored),
            };
            if (managed.length) options.openvibe.push(row);
            if (keys.some((key) => capable.some((o) => o.provider === key.provider))) options.keys.push({ ...row, source: 'keys', price_estimate_usd: 0 });
        }
        // A machine's model is offered only for what it does (12-13, UI note #693): text, code and vision tasks take its
        // chat models, an image task its image models; an embedding model answers neither.
        const wants = resolved.task.kind === 'image' ? 'image' : resolved.task.kind === 'search' ? null : 'chat';
        for (const machine of own) {
            if (!machine.online) continue;
            for (const model of machine.models) {
                const kind = (machine.kinds && machine.kinds[model]) || require('../machines').modelKind(model);
                if (!wants || kind !== wants) continue;
                options.machines.push({ model, source: 'machines', machine: machine.id, name: model, maker: null, machine_name: machine.name, price_estimate_usd: 0, speed_ms: null, quality: null, adult: false });
            }
        }
        // The catalogue example is a price only, never a route prediction: Auto leaves the model to the router, and even
        // Cheapest can fall back. Only run.answered names the result. choice and recommended stay the selection as made
        // (the same as picked and recommended_pick): Network's Frame read choice and showed a person who saved Auto a
        // concrete model as their choice.
        const lowest = options.openvibe.filter((o) => !o.adult && Number.isFinite(o.price_estimate_usd))
            .sort((a, b) => a.price_estimate_usd - b.price_estimate_usd)[0];
        const dynamic = (c) => c.source === 'openvibe' && (c.model === 'openvibe/auto' || c.model === 'openvibe/cheapest');
        return {
            ...resolved, picked: resolved.choice, recommended_pick: recommended,
            choice: resolved.choice, recommended,
            catalog_estimate: lowest && dynamic(resolved.choice)
                ? { basis: 'lowest_priced_standard_offer', model: lowest.model, price_estimate_usd: lowest.price_estimate_usd }
                : null,
            options, adult,
        };
    }

    return { seed, tasks, task, register, defaults, putDefaults, categoryDefaults, putCategoryDefaults, categories, taskQuality, save, resolve, get };
}

module.exports = { createChoices, choice, defaultValue, SEEDS, KINDS, SOURCES, CATEGORIES };
