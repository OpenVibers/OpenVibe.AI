'use strict';
/**
 * Owner settings (D11): AI's configuration on openvibe-shared/config.
 *
 *   ai.exchange        the AI Exchange's switches: the model catalogue, Billing Credits (danger) and the
 *                      routing-evidence flag with its parameters. Every key keeps today's environment variable
 *                      as its x-env pin, so the env wins while it is set and nothing changes until the owner sets
 *                      one; onActivate puts a change into the live config object.
 *   ai.provider_keys   the home of the owner's provider keys, replacing the provider_secrets vault. For each
 *                      provider `<p>.origin` is the origin of its base URL (AI writes it whenever a provider is
 *                      created or its base URL changes) and `<p>.key` is the secret, x-bind'ed to `<p>.origin`, so
 *                      a key can never be sent to a host it was not entered for.
 *
 * The provider pool resolves a key synchronously (server/vault.js holds the in-process cache), so the provider-key
 * store refreshes that cache in onActivate. The proxy below lets the factory rebuild the namespace's schema when a
 * provider is added, without remounting the admin routes.
 */
const { createConfigStore, ConfigError } = require('openvibe-shared/config');
const { AiError } = require('./util');
const { createDecisionsSettings } = require('./decisions/config');
const { keyPage } = require('./owner-inputs');
const { GPU_HOSTS, SERVER_HOSTS, ACCOUNTS } = require('./setup/hosts');

const EXCHANGE_NAMESPACE = 'ai.exchange';
const PROVIDER_KEYS_NAMESPACE = 'ai.provider_keys';
const GPU_NAMESPACE = 'ai.gpus';
const SERVERS_NAMESPACE = 'ai.servers';
const ACCOUNTS_NAMESPACE = 'ai.accounts';
const SERVICE = 'ai';
const SELF = Object.freeze({ type: 'service', id: SERVICE });
const GROUP = 'AI Exchange';
const BATCHES_NAMESPACE = 'ai.batches';
const FREE_NAMESPACE = 'ai.free';
const PROVIDER_GROUP = 'Provider keys';
const GPU_GROUP = 'OpenVibe GPUs';
const SERVER_GROUP = 'Servers';
const ACCOUNT_GROUP = 'AI provider accounts';
// The marketplaces the GPU provisioner rents from. AI owns these origins and writes them into the
// namespace, so the owner's key is sealed to the marketplace it was entered for.
const GPU_ORIGINS = Object.freeze(Object.fromEntries(GPU_HOSTS.map((h) => [h.id, h.origin])));

/**
 * Bounds from server/config.js (load()), so the schema and the code agree. Every field has a title in plain words and
 * a description that says what it does, what happens at the default and what more or less means (the owner-setup
 * design's clarity rules); the routing-evidence tuning is x-advanced, folded under "Advanced settings".
 */
const EXCHANGE_SCHEMA = Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'What the Exchange offers',
    description: 'Which models people can pick on openvibe.exchange, whether paid AI spends Credits, and how AI chooses between the models of a route. Change these when you open the Exchange, start charging, or want AI to learn which model works best.',
    type: 'object',
    additionalProperties: false,
    properties: {
        model_catalog: {
            type: 'boolean', title: 'List every model by name', 'x-group': GROUP, 'x-env': 'AI_MODEL_CATALOG',
            description: 'When on, the Exchange and the API list every model by its exact name, with the providers that can serve it. Off (the default) shows a single model called "openvibe" that picks one for the person.',
        },
        credits: {
            type: 'boolean', title: 'Charge Credits for paid AI', 'x-group': GROUP, 'x-env': 'AI_CREDITS', 'x-danger': true,
            description: 'When on, a paid AI request first holds Credits from the person\'s balance and then spends what it used. Off (the default) charges nothing. Turn it on only after Billing\'s Credits are open; turning it off again stops charging at once.',
        },
        // Try it first (12-08, plan AD.43): Credits charge these people while Charge Credits is off for everyone else,
        // so the owner tests the money path before it opens. The same people as Billing's "Try Balance first".
        credits_testers: {
            type: 'array', items: { type: 'string', pattern: '^usr_[0-9A-Za-z]{8,40}$' }, maxItems: 20, uniqueItems: true,
            title: 'Charge Credits for these people first', 'x-group': GROUP, 'x-env': 'AI_CREDITS_TESTERS', 'x-danger': true,
            description: 'People (their usr_ ids) whose paid AI requests hold and spend Credits while Charge Credits is off for everyone else. Use the same people as Billing\'s "Try Balance first". Empty: nobody. Has no effect once Charge Credits is on.',
        },
        routing_evidence: {
            type: 'boolean', title: 'Pick models by measured results', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE',
            description: 'When on, AI orders the models of a route by what each one really cost per good answer, measured from recent requests. Off (the default) keeps the order the route was written in.',
        },
        alpha: {
            type: 'number', title: 'How fast results change the order', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE_ALPHA', 'x-advanced': true,
            minimum: 0.01, maximum: 1, 'x-example': 0.2,
            description: 'How much one new request moves a model\'s measured score, from 0.01 to 1 (default 0.2). Higher follows the last few requests; lower remembers a longer history.',
        },
        min_samples: {
            type: 'integer', title: 'Requests before results count', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE_MIN_SAMPLES', 'x-advanced': true,
            minimum: 1, 'x-example': 20,
            description: 'A model needs at least this many measured requests before its results may change the order (default 20). Higher waits for more proof; lower trusts results sooner.',
        },
        success_floor: {
            type: 'number', title: 'Lowest success rate to move up', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE_SUCCESS_FLOOR', 'x-advanced': true,
            minimum: 0.01, maximum: 1, 'x-example': 0.1,
            description: 'A model that answers well less often than this share of the time (0.1 is one in ten, the default) is never moved up, however cheap it is.',
        },
        hysteresis_decisions: {
            type: 'integer', title: 'Wins needed to take first place', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE_DECISIONS', 'x-advanced': true,
            minimum: 1, 'x-example': 3,
            description: 'How many choices in a row a challenger must win before it replaces the model in first place (default 3). Higher keeps the order steady; lower switches sooner.',
        },
        exploration_share: {
            type: 'number', title: 'Share of requests that try another model', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE_EXPLORE', 'x-advanced': true,
            minimum: 0, maximum: 1, 'x-example': 0.05,
            description: 'The share of requests sent to a challenger to measure it, from 0 to 1 (default 0: never). 0.05 tries another model on one request in twenty.',
        },
        affinity_gain: {
            type: 'number', title: 'Bonus for a model that knows the task', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE_AFFINITY', 'x-advanced': true,
            minimum: 0, maximum: 1, 'x-example': 0.05,
            description: 'How much a model\'s past success on the same kind of prompt adds to its score, from 0 to 1 (default 0.05). Higher keeps a task on the model that did it well.',
        },
        min_gain: {
            type: 'number', title: 'How much better a challenger must be', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE_MIN_GAIN', 'x-advanced': true,
            minimum: 0, maximum: 1, 'x-example': 0.15,
            description: 'A challenger replaces the first model only when it scores at least this much better, from 0 to 1 (default 0.15, fifteen percent). Higher switches less often.',
        },
        free_daily_tokens: {
            type: 'integer', title: 'Free AI per person per day', 'x-group': 'Free use', 'x-env': 'AI_FREE_DAILY_TOKENS',
            minimum: 0, maximum: 10000000, 'x-example': 20000,
            description: 'How many tokens (about three quarters of a word each) a verified person may use free each day, counted in and out (default 20,000, about 15,000 words). A new account gets a quarter of it; 0 switches free AI off, so people use their own key or Credits.',
        },
        expected_output_tokens: {
            type: 'integer', title: 'Expected answer length (tokens)', 'x-group': GROUP, 'x-env': 'AI_ROUTING_EVIDENCE_OUTPUT_TOKENS', 'x-advanced': true,
            minimum: 1, 'x-example': 512,
            description: 'The answer length, in tokens (about three quarters of a word each), used to price a model before it answers (default 512). Raise it when most answers are long.',
        },
    },
});

/**
 * The ai.batches store: the owner's batch settings.
 *
 *   loss_budget_usd_per_day  how much the network may lose per UTC day by answering a batch on ordinary
 *                            capacity after its deadline. Zero (the default) means it never does: a batch
 *                            that finds no spare low-cost capacity expires, and the customer is charged
 *                            nothing.
 */
const BATCH_SCHEMA = Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'AI batches',
    type: 'object',
    additionalProperties: false,
    properties: {
        loss_budget_usd_per_day: {
            type: 'number', title: 'Batch loss budget (per day)', 'x-group': 'money', 'x-owner-input': true,
            'x-env': 'AI_BATCH_LOSS_BUDGET_USD_PER_DAY', minimum: 0,
            description: 'How much the network may lose per day by answering a batch on ordinary capacity after its deadline. Zero means a batch that finds no spare low-cost capacity expires and the customer is charged nothing.',
        },
    },
});

/** The store's effective values put into the live config object (undefined keys keep the code/env default). */
function applyBatches(config, values = {}) {
    if (!config.batches) return;
    if (Object.prototype.hasOwnProperty.call(values, 'loss_budget_usd_per_day') && values.loss_budget_usd_per_day !== undefined) {
        config.batches.lossBudgetUsdPerDay = Math.max(0, Number(values.loss_budget_usd_per_day) || 0);
    }
}

/**
 * The ai.free store (2026-11-16; the owner: "owner rank should be able to use more tokens per day", then the guided
 * setup "so I can set all that up"): how far each rank's free daily allowance stretches. Each key is "unlimited" or a
 * factor of the verified allowance (2 is twice it). An unset key keeps the code's default (abuse/trust.js RANK_FACTORS)
 * or AI_FREE_RANK_FACTORS; a set key wins over both.
 */
const FREE_RANKS = Object.freeze([
    ['owner', 'Owner'], ['admin', 'Admins'], ['global_mod', 'Global moderators'], ['streamer', 'Streamers'], ['user', 'Everyone else'],
]);
const FREE_SCHEMA = Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Free AI by rank',
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(FREE_RANKS.map(([rank, label]) => [`rank_${rank}`, {
        type: 'string', title: `${label}: free AI a day`, 'x-group': 'money',
        pattern: '^(unlimited|[0-9]{1,4}(\\.[0-9]{1,2})?)$',
        description: `How far ${label.toLowerCase()} stretch the free daily allowance: unlimited, or a factor (1 is the allowance, 2 twice it, 0 none).`,
    }])),
});

/** The factors the owner set, by rank (only the ranks set): { owner: 'unlimited', streamer: 3 }. */
function freeFactors(values = {}) {
    const out = {};
    for (const [rank] of FREE_RANKS) {
        const v = values[`rank_${rank}`];
        if (v === undefined || v === null || v === '') continue;
        if (String(v) === 'unlimited') out[rank] = 'unlimited';
        else if (Number.isFinite(Number(v)) && Number(v) >= 0) out[rank] = Number(v);
    }
    return out;
}

/** The ai.free values put into the live config: the abuse checks read config.abuse.rankFactorsSet on every run. */
function applyFree(config, values = {}) {
    if (!config.abuse) return;
    config.abuse.rankFactorsSet = freeFactors(values);
}

async function createFreeSettings({ db, env, log, onChange, config }) {
    const store = await createConfigStore({
        db, service: SERVICE, namespace: FREE_NAMESPACE, schema: FREE_SCHEMA, env, log, onChange,
        onActivate: (values) => applyFree(config, values),
    });
    return { store, proxy: store, namespace: FREE_NAMESPACE, values: () => store.get() || {} };
}

/** The ai.batches store: the owner's batch settings. */
async function createBatchesSettings({ db, env, log, onChange }) {
    const store = await createConfigStore({
        db, service: SERVICE, namespace: BATCHES_NAMESPACE, schema: BATCH_SCHEMA, env, log, onChange,
    });
    return { store, proxy: store, namespace: BATCHES_NAMESPACE, values: () => store.get() || {} };
}

/** The store's effective values put into the live config object (undefined keys keep the code/env default). */
function applyExchange(config, values = {}) {
    const has = (k) => Object.prototype.hasOwnProperty.call(values, k) && values[k] !== undefined;
    if (has('model_catalog')) config.modelCatalog.enabled = Boolean(values.model_catalog);
    if (has('credits')) config.credits.enabled = Boolean(values.credits);
    if (has('credits_testers')) config.credits.testers = (Array.isArray(values.credits_testers) ? values.credits_testers : []).filter((t) => typeof t === 'string' && /^usr_[0-9A-Za-z]{8,40}$/.test(t));
    const re = config.routingEvidence;
    if (has('routing_evidence')) re.enabled = Boolean(values.routing_evidence);
    for (const key of ['alpha', 'min_samples', 'success_floor', 'hysteresis_decisions', 'exploration_share', 'affinity_gain', 'min_gain', 'expected_output_tokens']) {
        if (has(key)) re[key] = Number(values[key]);
    }
    // The free daily allowance (server/abuse reads it at each admission).
    if (has('free_daily_tokens') && config.abuse) config.abuse.dailyTokens = Math.max(0, Math.floor(Number(values.free_daily_tokens) || 0));
}

/** The origin a provider key is bound to ('' when the base URL is missing or not http(s)). */
function originOf(baseUrl) {
    if (!baseUrl) return '';
    try {
        const u = new URL(String(baseUrl).trim());
        return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : '';
    } catch { return ''; }
}

/**
 * The ai.gpus namespace: the owner's GPU settings.
 *
 *   vast.origin / vast.key      Vast.ai: the origin AI owns and the owner's write-only API key, sealed
 *                                to that origin (a key can never be sent to another host).
 *   runpod.origin / runpod.key  the same for RunPod.
 *   monthly_cap                 the hard monthly cap in nano-USD. The provisioner never passes it: it
 *                                refuses to start an instance and says why. It is a money key, so it
 *                                needs a fresh sign-in to change.
 *   idle_minutes                how long an unused instance stays up before it scales to zero.
 *   max_runtime_minutes         how long one instance may run at most (its reservation).
 *   warm_window                 an optional window (UTC, "19:00-23:00") in which idle instances stay up.
 *   region                      the region the marketplace offers must be in.
 */
const GPU_SCHEMA = Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'OpenVibe GPUs',
    description: 'The GPUs AI rents by the second to run open models, the key of the marketplace it rents from and the most it may spend in a month. Change these to start renting, to move to another marketplace or to raise or lower the cap.',
    type: 'object',
    additionalProperties: false,
    properties: {
        strategy: {
            type: 'string', enum: ['automatic', 'cheapest', 'fastest', 'private', 'own'], default: 'cheapest', title: 'GPU placement strategy', 'x-class': 'internal',
            description: 'How GPU offers are selected within the required region, model resources and spending cap. Own and private strategies refuse marketplace rentals.',
            'x-enum-labels': {
                automatic: { label: 'Automatic', description: 'Use the first eligible compute tier, then choose by price.' },
                cheapest: { label: 'Cheapest', description: 'Choose the lowest hourly price that fits the model.' },
                fastest: { label: 'Fastest', description: 'Prefer measured latency; use regional price when unmeasured.' },
                private: { label: 'Most private', description: 'Require existing OpenVibe or own capacity; refuse marketplaces.' },
                own: { label: 'On my machine', description: 'Require existing own capacity; refuse marketplace rentals.' },
            },
        },
        dry_run: { type: 'boolean', default: false, title: 'Quote without renting', 'x-class': 'internal', description: 'Preview GPU choices and costs without creating a new paid instance. Existing paid instances still receive cleanup.' },
        costs_bounded: {
            type: 'boolean', default: false, title: 'Storage and network costs are bounded', 'x-group': GPU_GROUP, 'x-danger': true,
            description: 'Enable only after enforcing storage and network limits that fit the hourly allowance below. Without this confirmation GPU rentals remain off.',
        },
        extra_hourly_nano: {
            type: 'integer', minimum: 0, title: 'Storage and network allowance per hour', 'x-group': GPU_GROUP, 'x-unit': 'nano_usd', 'x-danger': true,
            description: 'A conservative upper bound for extra storage and network charges per instance per hour, in billionths of a dollar. Added to every reservation and metered estimate. Must be explicitly set, even when zero.',
        },
        // One row per GPU marketplace (server/setup/hosts.js): the key, the address it is sealed to, and
        // the key page, the line that says what to press there and the test that reads the marketplace's own
        // account. Every marketplace the provisioner rents from is here, so the owner can configure all of them.
        ...hostRows(GPU_HOSTS, GPU_GROUP, { requiredFor: 'Renting GPUs and own endpoints' }),
        monthly_cap: {
            type: 'integer', title: 'Most the GPUs may cost in a month', 'x-group': GPU_GROUP, 'x-unit': 'nano_usd', 'x-danger': true,
            minimum: 0, 'x-example': 50000000000,
            description: 'The most the rented GPUs may cost in one calendar month (in billionths of a dollar: 50000000000 is $50). AI refuses new reservations above it; failed provider deletion can continue billing and needs operator intervention. Unset, nothing is rented.',
            'x-owner-input': {
                group: 'gpus',
                unlocks: 'Lets AI rent GPUs up to this amount each month. Without a cap nothing is rented, even with a key.',
                get_it_at: 'https://openvibe.exchange/console/gpus',
                get_it_how: 'Pick the most you are happy to spend on GPUs in a month; the GPU page shows what this month has cost so far.',
                test: false,
            },
            'x-required-for': 'Renting GPUs and own endpoints',
        },
        markup_percent: {
            type: 'integer', title: 'Your margin on GPU rentals (percent)', 'x-group': GPU_GROUP,
            minimum: 0, maximum: 100, 'x-example': 5,
            description: 'What a person pays on top of what their rented GPU costs, shown to them beside the cost: 5 means a GPU that costs $1.00 an hour is $1.05 to them. 0 (the default) passes the cost on as it is. Keep it small: prices are open. The hold before a rent covers it too.',
        },
        idle_minutes: {
            type: 'integer', title: 'Minutes a GPU may sit unused (minutes)', 'x-group': GPU_GROUP,
            minimum: 1, maximum: 1440, 'x-example': 10,
            description: 'How many minutes a rented GPU may serve nobody before it is given back (default 10). Higher answers the next request faster; lower costs less.',
        },
        max_runtime_minutes: {
            type: 'integer', title: 'Longest one GPU may run (minutes)', 'x-group': GPU_GROUP,
            minimum: 1, maximum: 10080, 'x-example': 720,
            description: 'How many minutes one rented GPU may run at most before it is given back, busy or not (default 720, twelve hours). Lower limits what one GPU can cost.',
        },
        warm_window: {
            type: 'string', title: 'Hours to keep GPUs ready (UTC)', 'x-group': GPU_GROUP,
            pattern: '^([0-2][0-9]):[0-5][0-9]-([0-2][0-9]):[0-5][0-9]$', 'x-example': '19:00-23:00',
            description: 'A daily window, in UTC, when an unused GPU stays rented so the first answer is fast, written like 19:00-23:00. Empty (the default) gives every unused GPU back after the idle minutes.',
        },
        region: {
            type: 'string', title: 'Region the GPUs must be in', 'x-group': GPU_GROUP, 'x-example': 'US',
            description: 'The region a rented GPU must be in, as the marketplace names it (default US). Another region may be cheaper but answers people here more slowly.',
        },
    },
});

/**
 * The owner rows of a group of hosts (server/setup/hosts.js): one key per host, sealed to the host's own
 * origin, with the key page, the line that says what to press there, and the test that reads the host's own
 * account. A host that needs more than one value (a consumer key, a region, an organization) gets those as
 * the other fields of the same row: x-owner-row names the row they belong to.
 */
function hostRows(hosts, group, { requiredFor = '' } = {}) {
    const properties = {};
    for (const h of hosts) {
        if (h.no_key) continue;
        if (h.bind !== 'region') {
            properties[h.id + '.origin'] = {
                type: 'string', title: 'Address the ' + h.name + ' key is locked to', 'x-group': group, 'x-advanced': true,
                description: 'The ' + h.name + ' address AI sends the key to. AI writes it itself; the key below only opens for this address, so it can never be sent anywhere else.',
            };
        }
        properties[h.id + '.key'] = {
            type: 'string', title: h.name + ' API key', 'x-group': group, 'x-bind': h.bind === 'region' ? h.id + '.region' : h.id + '.origin',
            description: 'The key AI uses for ' + h.name + '. It is locked after saving and never shown again, only its last four characters.',
            'x-owner-input': {
                group: h.group,
                unlocks: h.unlocks,
                get_it_at: h.keys_page,
                get_it_how: h.keys_how,
                test: Boolean(h.test),
            },
            'x-owner-row': h.id,
            ...(requiredFor ? { 'x-required-for': requiredFor } : {}),
        };
        for (const part of h.parts || []) {
            properties[h.id + '.' + part.key] = {
                type: 'string', title: part.title, 'x-group': group,
                description: part.description,
                'x-owner-input': {
                    group: h.group,
                    unlocks: h.unlocks,
                    get_it_at: h.keys_page,
                    get_it_how: h.keys_how,
                    test: false,
                },
                'x-owner-row': h.id,
            };
        }
    }
    return properties;
}

/**
 * The owner rows of the providers whose credential is more than one value (Vertex AI: the service account,
 * the project and the region). One row per provider, with its fields.
 */
function accountRows(accounts) {
    const properties = {};
    for (const a of accounts) {
        properties[a.id + '.key'] = {
            type: 'string', title: a.name + ' service account key', 'x-group': ACCOUNT_GROUP,
            description: 'The service account JSON key AI signs its ' + a.name + ' requests with. It is locked after saving and never shown again, only its last four characters.',
            'x-owner-input': {
                group: a.group,
                unlocks: a.unlocks,
                get_it_at: a.keys_page,
                get_it_how: a.keys_how,
                test: Boolean(a.test),
            },
            'x-owner-row': a.id,
        };
        for (const part of a.parts || []) {
            properties[a.id + '.' + part.key] = {
                type: 'string', title: part.title, 'x-group': ACCOUNT_GROUP,
                description: part.description,
                'x-owner-input': {
                    group: a.group,
                    unlocks: a.unlocks,
                    get_it_at: a.keys_page,
                    get_it_how: a.keys_how,
                    test: false,
                },
                'x-owner-row': a.id,
            };
        }
    }
    return properties;
}

/**
 * The ai.servers store: the owner's server hosts. The addresses are written once (AI owns them), the keys
 * and the other fields of each row are the owner's.
 */
const SERVERS_SCHEMA = Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'Servers',
    description: 'The hosts that run agent desktops, Codes runners and routers, and the key of each one. Add a key when you sign up with a host; the key is sealed to that host and never shown again.',
    type: 'object',
    additionalProperties: false,
    properties: hostRows(SERVER_HOSTS.filter((h) => !h.no_key), SERVER_GROUP, { requiredFor: 'Running agent desktops, Codes runners and routers' }),
});

/**
 * The ai.accounts store: the AI providers whose credential is more than one value.
 */
const ACCOUNTS_SCHEMA = Object.freeze({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'AI provider accounts',
    description: 'The AI providers that need more than one value to be reached: a service account, a project and a region. The row is one provider with its own fields.',
    type: 'object',
    additionalProperties: false,
    properties: accountRows(ACCOUNTS),
});

/** Providers that never take a key: the stub, whisper.cpp and the local model servers (auth_mode none). */
const keyless = (p) => p.kind === 'stub' || p.kind === 'whisper' || p.auth_mode === 'none';

/**
 * The namespace for the providers there are today: <p>.origin (internal, advanced) and <p>.key (secret, bound to it).
 * `providers` are registry records (a bare key is accepted too). A provider that takes a key is an owner input in the
 * Setup tab's "AI providers" group, with its key page and a test (its model list); the shared provider's key is also
 * the image model's key, because images run on the shared provider's Images API (AI_IMAGE_MODEL).
 */
function providerKeysSchema(providers, { imageModel = '' } = {}) {
    const properties = {};
    for (const raw of providers) {
        const p = typeof raw === 'string' ? { key: raw } : raw;
        const key = p.key;
        const name = p.display_name || key;
        properties[`${key}.origin`] = {
            type: 'string', title: `Address the ${name} key is locked to`, 'x-group': PROVIDER_GROUP, 'x-advanced': true,
            description: `The address of ${name}'s API that its key is sent to. AI writes it from the provider's base URL; the key only opens for this address, so it can never be sent anywhere else.`,
        };
        const field = {
            type: 'string', title: `${name} API key`, 'x-group': PROVIDER_GROUP, 'x-bind': `${key}.origin`,
            description: `The key AI uses to call ${name}. It is locked after saving and never shown again, only its last four characters; changing the provider's base URL locks it until it is entered again.`,
        };
        if (keyless(p)) {
            field.title = `${name} key (not used)`;
            field.description = `${name} runs without a key, so nothing needs to be entered here. A key saved here would be sent only to the address above.`;
            field['x-advanced'] = true;
        } else {
            const page = keyPage(p);
            const images = key === 'shared' && imageModel;
            field['x-owner-input'] = {
                group: 'ai-providers',
                unlocks: images
                    ? `Lets AI answer with ${name}'s models and make pictures with ${imageModel}. Without a working key ${name} is skipped and image generation stays off.`
                    : key === 'shared' && p.kind !== 'anthropic'
                        ? `Lets AI answer with ${name}'s models; it is also the image model's key once an image model is chosen (AI_IMAGE_MODEL). Without a working key ${name} is skipped.`
                        : `Lets AI answer with ${name}'s models. Without a working key ${name} is skipped and its requests go to the next provider.`,
                ...(page.get_it_at ? { get_it_at: page.get_it_at } : {}),
                get_it_how: page.get_it_how,
                test: true,
            };
            if (images) field['x-required-for'] = 'Image generation';
        }
        properties[`${key}.key`] = field;
    }
    return {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        title: 'AI providers',
        description: 'The companies whose models OpenVibe can use, and the key for each. Add or replace a key when you sign up with a provider or rotate a key; a provider with no working key is skipped.',
        type: 'object', additionalProperties: false, properties,
    };
}

const classify = (key) => (String(key).endsWith('.key') ? 'secret' : 'internal');

/**
 * The ai.provider_keys store, with the schema rebuilt when a provider is added. `store` is a Proxy so the admin
 * routes, mounted once, keep using the current store; the vault cache is refreshed in onActivate.
 */
function createProviderKeys({ db, registry, env = process.env, clock = { now: () => Date.now() }, log = console, onChange, imageModel = '' }) {
    const vault = require('./vault');
    let store = null;
    let names = [];
    let queue = Promise.resolve();
    const serialized = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

    /** onActivate: refresh the synchronous cache and rebuild the adapters of providers whose key changed. */
    async function activate(values, prev) {
        vault.refresh(values);
        const changed = new Set();
        for (const [k, v] of Object.entries(values || {})) {
            if (k.endsWith('.key') && (!prev || prev[k] !== v)) changed.add(k.slice(0, -4));
        }
        for (const k of Object.keys(prev || {})) if (k.endsWith('.key') && !(values && Object.prototype.hasOwnProperty.call(values, k))) changed.add(k.slice(0, -4));
        if (!changed.size) return;
        const at = new Date(clock.now()).toISOString();
        for (const key of changed) {
            const prevRow = await registry.getProvider(key);
            if (!prevRow) continue;
            // The pool's adapter cache stamps itself with updated_at: bumping it rebuilds the adapter with the new key.
            // The day the key was set goes with it: a reading of our account's training switch taken before is of the old
            // key's account (server/providers/account-training.js).
            await registry.upsertProvider({ key, metadata: { ...(prevRow.metadata || {}), key_changed_at: at } }, { actor: `service:${SERVICE}`, origin: 'settings' })
                .catch((err) => {
                    log.warn(`[config] ${PROVIDER_KEYS_NAMESPACE}: ${key} adapter refresh failed: ${err.message}`);
                    // A reading that would outlive its key is refused with the key: the revision is rejected and the old key restored.
                    if (prevRow.metadata && prevRow.metadata.account_training) throw err;
                });
        }
        // A record that reads another record's key slot (Gemini's voices read vault:gemini) is on the new key too.
        for (const p of await registry.listProviders()) {
            const slot = /^vault:(.+)$/.exec(String(p.secret_ref || ''));
            if (changed.has(p.key) || !slot || !changed.has(slot[1]) || !p.metadata || !p.metadata.account_training) continue;
            await registry.upsertProvider({ key: p.key, metadata: { ...p.metadata, key_changed_at: at } }, { actor: `service:${SERVICE}`, origin: p.origin });
        }
    }

    async function rebuild() {
        const providers = await registry.listProviders();
        const next = [...new Set(providers.map((p) => p.key))].sort();
        if (store && next.length === names.length && next.every((k, i) => k === names[i])) return store;
        const records = next.map((k) => providers.find((p) => p.key === k));
        store = await createConfigStore({
            db, service: SERVICE, namespace: PROVIDER_KEYS_NAMESPACE, schema: providerKeysSchema(records, { imageModel }),
            classify, env, log, onChange, onActivate: activate,
        });
        names = next;
        vault.refresh(store.get());
        return store;
    }

    const proxy = new Proxy({}, {
        get(_target, prop) {
            if (prop === 'namespace') return PROVIDER_KEYS_NAMESPACE;
            if (prop === 'service') return SERVICE;
            if (prop === 'then') return undefined;
            if (prop === 'setSecret') return async (key, value, o) => {
                try { return await setKey(String(key).replace(/\.key$/, ''), value, o); }
                catch (err) { throw err instanceof ConfigError ? err : new ConfigError(err.code || 'config.secret_invalid', err.message, { status: err.status || 422 }); }
            };
            if (!store) throw new AiError(503, 'config.unavailable', 'the provider keys store is not ready');
            const value = store[prop];
            return typeof value === 'function' ? value.bind(store) : value;
        },
    });

    async function refresh() { return serialized(rebuild); }

    async function ensure(providerKey) {
        if (!names.includes(providerKey)) await rebuild();
        if (!names.includes(providerKey)) throw new AiError(422, 'ai.invalid', `add the provider ${providerKey} before its key`);
    }

    function setOrigin(providerKey, baseUrl, { actor = SELF, reason = 'provider origin' } = {}) {
        return serialized(async () => {
            await ensure(providerKey);
            const origin = originOf(baseUrl);
            if (!origin) return '';
            const key = `${providerKey}.origin`;
            const changes = await store.changes({ [key]: origin }, { merge: true });
            if (changes.length) await store.apply({ [key]: origin }, { merge: true, actor, reason });
            return origin;
        });
    }

    /** A provider key: write-only, sealed and bound to the provider's current origin. */
    function setKey(providerKey, value, { actor = SELF, reason = 'provider key' } = {}) {
        return serialized(async () => {
            const provider = await registry.getProvider(providerKey);
            if (!provider) throw new AiError(422, 'ai.invalid', `add the provider ${providerKey} before its key`);
            await ensure(providerKey);
            const origin = originOf(provider.base_url);
            if (!origin) throw new AiError(422, 'ai.invalid', `${providerKey} has no base URL to bind its key to`);
            const originKey = `${providerKey}.origin`;
            if ((await store.changes({ [originKey]: origin }, { merge: true })).length) {
                await store.apply({ [originKey]: origin }, { merge: true, actor: SELF, reason: 'provider origin' });
            }
            return await store.setSecret(`${providerKey}.key`, value, { actor, reason });
        });
    }

    function deleteKey(providerKey, o = {}) {
        return serialized(async () => {
            if (!names.includes(providerKey)) return null;
            return await store.deleteSecret(`${providerKey}.key`, o);
        });
    }

    /** Write every provider's current origin (boot, and a provider created or moved by the API). */
    function syncOrigins({ actor = SELF, reason = 'provider origin' } = {}) {
        return serialized(async () => {
            await rebuild();
            const values = {};
            for (const p of await registry.listProviders()) {
                const origin = originOf(p.base_url);
                if (origin) values[`${p.key}.origin`] = origin;
            }
            const changes = await store.changes(values, { merge: true });
            if (changes.length) await store.apply(values, { merge: true, actor, reason });
            return changes.length;
        });
    }

    return {
        proxy,
        refresh,
        setOrigin,
        setKey,
        deleteKey,
        syncOrigins,
        namespace: PROVIDER_KEYS_NAMESPACE,
        get sealed() { return Boolean(store && store.sealed); },
        get store() { return store; },
        get providers() { return [...names]; },
    };
}

const GPU_MARGIN = 'markup_percent';
const GPU_MARGIN_ITEM = 'ai.gpu';

/**
 * The write handle of ai.gpus the config routes use (Network's admin page: apply and rollback), with the guard
 * the provider markup has in server/api/admin.js: Billing's price book is the authority on margins (12-08, locked
 * prices), so markup_percent may be lowered freely and raised only up to the book's current ai.gpu margin. A
 * raise is refused when the book has no ai.gpu margin row, and when the book cannot be read (an unread book is
 * not "no limit"; the owner tries again). The check and the write run in turn, so two saves at once cannot both
 * compare against the old value. No Billing on this host (development): no book, so no guard.
 */
function guardGpuMargin(store, priceBook) {
    if (!priceBook || !priceBook.configured || typeof priceBook.margin !== 'function') return store;
    let queue = Promise.resolve();
    const inTurn = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };
    const field = (message) => [{ path: '/' + GPU_MARGIN, message }];
    async function check(after) {
        const before = Number(store.get(GPU_MARGIN)) || 0;
        if (!(after > before)) return;
        const book = await priceBook.margin(GPU_MARGIN_ITEM);
        if (!book.read) {
            const message = 'Billing\'s price book could not be read, so a higher GPU margin cannot be checked. Nothing changed; try again in a minute.';
            throw new ConfigError('ai.price_book_unreadable', message, { status: 503, errors: field(message) });
        }
        if (book.value == null) {
            const message = `Billing's price book has no GPU margin yet: a margin above ${before} % needs the owner's ai.gpu row in the book first.`;
            throw new ConfigError('ai.price_book', message, { status: 422, errors: field(message) });
        }
        if (after > book.value) {
            const message = `A GPU margin of ${after} % is above the ${book.value} % in Billing's price book: a higher price needs the owner's new row in the book first (people who joined before it keep the lower one).`;
            throw new ConfigError('ai.price_book', message, { status: 422, errors: field(message) });
        }
    }
    const marginOf = (values) => Number(values && values[GPU_MARGIN]) || 0;
    const guarded = Object.create(store);
    guarded.apply = (values, o = {}) => inTurn(async () => {
        const unset = Array.isArray(o.unset) && o.unset.includes(GPU_MARGIN);
        const given = values && typeof values === 'object' && Object.prototype.hasOwnProperty.call(values, GPU_MARGIN);
        // Without merge the new revision is only what is sent, so a margin left out is the default 0.
        const after = unset ? 0 : given ? Number(values[GPU_MARGIN]) : o.merge ? Number(store.get(GPU_MARGIN)) || 0 : 0;
        await check(after);
        return store.apply(values, o);
    });
    guarded.activate = (revision, o = {}) => inTurn(async () => {
        const snap = await store.snapshot(revision);
        if (snap) await check(marginOf(snap.values));
        return store.activate(revision, o);
    });
    guarded.rollback = (o = {}) => inTurn(async () => {
        const target = await store.rollbackTarget(o.to);
        const snap = await store.snapshot(target);
        if (snap) await check(marginOf(snap.values));
        return store.rollback({ ...o, to: target });
    });
    return guarded;
}

/**
 * The ai.gpus store: the owner's GPU settings. The marketplace origins are written once (AI owns them),
 * the keys and the cap are the owner's. `proxy` is the handle the config routes write through: it keeps the
 * margin within Billing's price book (guardGpuMargin); `store` is AI's own handle (the cap, the quote-only switch).
 */
async function createGpuSettings({ db, env = process.env, log = console, onChange, priceBook = null }) {
    const store = await createConfigStore({
        db, service: SERVICE, namespace: GPU_NAMESPACE, schema: GPU_SCHEMA, classify, env, log, onChange,
    });
    const origins = {};
    for (const [name, origin] of Object.entries(GPU_ORIGINS)) origins[name + '.origin'] = origin;
    const changes = await store.changes(origins, { merge: true });
    if (changes.length) await store.apply(origins, { merge: true, actor: SELF, reason: 'the GPU marketplace origins' });
    if (store.sealed) await store.reseal().catch((err) => log.warn('[config] ' + GPU_NAMESPACE + ': reseal failed: ' + err.message));

    /** The owner's GPU settings. The keys are the secrets; they never leave this process. */
    function values() {
        const v = store.get() || {};
        return {
            strategy: v.strategy || 'cheapest',
            dry_run: v.dry_run === true,
            costs_bounded: v.costs_bounded === true,
            extra_hourly_nano: v.extra_hourly_nano == null ? null : String(v.extra_hourly_nano),
            vast_origin: String(v['vast.origin'] || ''),
            vast_key: String(v['vast.key'] || ''),
            runpod_origin: String(v['runpod.origin'] || ''),
            runpod_key: String(v['runpod.key'] || ''),
            provider_keys: Object.fromEntries(Object.keys(GPU_ORIGINS).map(name => [name, String(v[`${name}.key`] || '')])),
            // The other fields of a marketplace row (Salad's organization and project): they are what the
            // marketplace asks for besides the key.
            parts: Object.fromEntries(GPU_HOSTS.filter((h) => (h.parts || []).length).map((h) => [h.id,
                Object.fromEntries(h.parts.map((part) => [part.key, String(v[`${h.id}.${part.key}`] || '')]))])),
            monthly_cap: v.monthly_cap == null ? null : String(v.monthly_cap),
            idle_minutes: v.idle_minutes == null ? null : Number(v.idle_minutes),
            markup_percent: v.markup_percent == null ? 0 : Number(v.markup_percent),
            max_runtime_minutes: v.max_runtime_minutes == null ? null : Number(v.max_runtime_minutes),
            warm_window: String(v.warm_window || ''),
            region: String(v.region || ''),
        };
    }

    return {
        store,
        proxy: guardGpuMargin(store, priceBook),
        namespace: GPU_NAMESPACE,
        values,
        get sealed() { return Boolean(store.sealed); },
    };
}
/**
 * The ai.servers store: the owner's server hosts. The addresses are written once (AI owns them), the keys
 * and the other fields of every row are the owner's. The values() answer holds the keys and the other fields
 * of each row, so the price table and the tests can use them without reading the store twice.
 */
async function createServersSettings({ db, env = process.env, log = console, onChange }) {
    const store = await createConfigStore({
        db, service: SERVICE, namespace: SERVERS_NAMESPACE, schema: SERVERS_SCHEMA, classify, env, log, onChange,
    });
    const origins = {};
    for (const h of SERVER_HOSTS) {
        if (h.no_key || h.bind === 'region') continue;
        origins[h.id + '.origin'] = h.origin;
    }
    const changes = await store.changes(origins, { merge: true });
    if (changes.length) await store.apply(origins, { merge: true, actor: SELF, reason: 'the server host addresses' });
    if (store.sealed) await store.reseal().catch((err) => log.warn('[config] ' + SERVERS_NAMESPACE + ': reseal failed: ' + err.message));

    /** The owner's server settings: the keys, and the other fields of each row. The keys never leave here. */
    function values() {
        const v = store.get() || {};
        const keys = {};
        const parts = {};
        for (const h of SERVER_HOSTS) {
            if (h.no_key) continue;
            keys[h.id] = String(v[h.id + '.key'] || '');
            parts[h.id] = Object.fromEntries((h.parts || []).map((p) => [p.key, String(v[h.id + '.' + p.key] || '')]));
        }
        return { keys, parts };
    }

    return {
        store,
        proxy: store,
        namespace: SERVERS_NAMESPACE,
        values,
        get sealed() { return Boolean(store.sealed); },
    };
}

/**
 * The ai.accounts store: the AI providers whose credential is more than one value (Vertex AI's service
 * account, project and region).
 */
async function createAccountsSettings({ db, env = process.env, log = console, onChange }) {
    const store = await createConfigStore({
        db, service: SERVICE, namespace: ACCOUNTS_NAMESPACE, schema: ACCOUNTS_SCHEMA, classify, env, log, onChange,
    });
    if (store.sealed) await store.reseal().catch((err) => log.warn('[config] ' + ACCOUNTS_NAMESPACE + ': reseal failed: ' + err.message));

    /** The owner's accounts: the keys, and the other fields of each row. */
    function values() {
        const v = store.get() || {};
        const keys = {};
        const parts = {};
        for (const a of ACCOUNTS) {
            keys[a.id] = String(v[a.id + '.key'] || '');
            parts[a.id] = Object.fromEntries((a.parts || []).map((p) => [p.key, String(v[a.id + '.' + p.key] || '')]));
        }
        return { keys, parts };
    }

    return {
        store,
        proxy: store,
        namespace: ACCOUNTS_NAMESPACE,
        values,
        get sealed() { return Boolean(store.sealed); },
    };
}


/**
 * Create both namespaces (the DDL is migrations/0028_config.sql), apply ai.exchange to the live config object,
 * load the provider-key cache and reseal plaintext/old-KEK rows once when OV_CONFIG_KEKS is set.
 */
async function createSettings({ db, config, registry, clock = { now: () => Date.now() }, env = process.env, log = console, onExchange = null, fetchImpl = globalThis.fetch,
    // The book is read from the Billing that Credits uses, or the usage samples' one (production's colocated Billing).
    priceBook = require('./price-book').createPriceBook({ billingUrl: (config && config.credits && config.credits.billingUrl) || (config && config.billing && config.billing.billingUrl) || '', fetchImpl, clock, log }) }) {
    const onChange = async ({ namespace, keys, actor, revision }) => {
        const who = actor ? `${actor.type}:${actor.id}` : 'system';
        await registry.audit(who, 'config.change', 'config', namespace, { metadata: { service: SERVICE, namespace, keys, actor: who, revision } });
    };
    const exchange = await createConfigStore({
        db, service: SERVICE, namespace: EXCHANGE_NAMESPACE, schema: EXCHANGE_SCHEMA, env, log, onChange,
        onActivate: (values) => {
            applyExchange(config, values);
            return onExchange ? onExchange(values) : undefined;
        },
    });
    applyExchange(config, exchange.get());
    const providerKeys = createProviderKeys({ db, registry, env, clock, log, onChange, imageModel: (config.image && config.image.model) || '' });
    await providerKeys.refresh();
    const batches = await createBatchesSettings({ db, env, log, onChange });
    applyBatches(config, batches.values());
    const free = await createFreeSettings({ db, env, log, onChange, config });
    applyFree(config, free.values());
    const gpus = await createGpuSettings({ db, env, log, onChange, priceBook });
    const servers = await createServersSettings({ db, env, log, onChange });
    const accounts = await createAccountsSettings({ db, env, log, onChange });
    // The owner's decisions settings (2026-11-14): per kind, the model, the ladder and the threshold.
    const decisions = await createDecisionsSettings({ db, env, log, onChange });
    if (exchange.sealed) await exchange.reseal().catch((err) => log.warn(`[config] ${EXCHANGE_NAMESPACE}: reseal failed: ${err.message}`));
    if (providerKeys.sealed) await providerKeys.store.reseal().catch((err) => log.warn(`[config] ${PROVIDER_KEYS_NAMESPACE}: reseal failed: ${err.message}`));
    return { exchange, providerKeys, gpus, servers, accounts, batches, free, decisions, onChange, priceBook };
}

module.exports = {
    EXCHANGE_NAMESPACE, PROVIDER_KEYS_NAMESPACE, GPU_NAMESPACE, SERVERS_NAMESPACE, ACCOUNTS_NAMESPACE, BATCHES_NAMESPACE, FREE_NAMESPACE,
    FREE_SCHEMA, FREE_RANKS, freeFactors, applyFree,
    SERVICE, SELF, EXCHANGE_SCHEMA, GPU_SCHEMA, GPU_ORIGINS, SERVERS_SCHEMA, ACCOUNTS_SCHEMA, BATCH_SCHEMA,
    applyExchange, applyBatches, originOf, providerKeysSchema, hostRows, accountRows,
    createGpuSettings, createServersSettings, createAccountsSettings, createBatchesSettings, createSettings, guardGpuMargin,
};
