#!/usr/bin/env node
'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomInt } = require('node:crypto');
const { anthropicUsage, openAiUsage } = require('../server/providers/usage');

const CAP_NANO = 500_000_000; // $0.50
const ROUTES = ['background.creative', 'background.json'];
const WORKFLOWS = ['live.rundown.segment', 'live.rundown.topic'];
const DIRECT = new Map([
    ['https://api.anthropic.com/v1/messages', 'anthropic'],
    ['https://api.openai.com/v1/chat/completions', 'openai'],
]);

function casesOf(input) {
    if (!input || input.segments?.length !== 10 || input.topics?.length !== 5 ||
        !Array.isArray(input.segments) || !Array.isArray(input.topics)) {
        throw new Error('Provide exactly 10 segments and 5 topics.');
    }
    if (!input.segments.every(x => x && typeof x.streamer === 'string' && x.streamer.trim() &&
        Array.isArray(x.lines) && x.lines.length > 0 && x.lines.length <= 400 &&
        x.lines.every(l => l && Number.isFinite(l.t) && l.t >= 0 && typeof l.text === 'string' && l.text.trim() && l.text.length <= 1000) &&
        (x.topics === undefined || (Array.isArray(x.topics) && x.topics.every(t => typeof t === 'string')))) ||
        !input.topics.every(x => x && typeof x.topic === 'string' && x.topic.trim() && Array.isArray(x.takes) && x.takes.length > 0 &&
            x.takes.every(t => t && typeof t === 'object' && !Array.isArray(t)))) {
        throw new Error('Invalid segment or topic fixture shape');
    }
    return [input.segments, input.topics].flatMap((cases, i) =>
        cases.map((data, j) => ({ id: `${i ? 'T' : 'S'}${j + 1}`, workflow: WORKFLOWS[i], data })));
}

/** The same guard covers every wire attempt, including fallbacks and internal adapter retries. */
function spendGuard(cards, fetchImpl = globalThis.fetch, limit = CAP_NANO) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > CAP_NANO) throw new Error('Invalid evaluation cap');
    if (!Array.isArray(cards) || cards.length === 0) throw new Error('No verified price cards');
    const prices = new Map();
    for (const card of cards) {
        const { endpoint, model, input, output, maxInputTokens } = card;
        const key = `${endpoint}|${model}`;
        if (!DIRECT.has(endpoint) || typeof model !== 'string' || !model ||
            ![input, output].every(n => Number.isFinite(n) && n > 0 && n <= 200) ||
            !Number.isSafeInteger(maxInputTokens) || maxInputTokens < 1024 || maxInputTokens > 200_000 ||
            prices.has(key)) throw new Error('Invalid or duplicate verified price card');
        prices.set(key, card);
    }
    let reserved = 0;
    let wireCalls = 0;
    let blocked = 0;
    let held = 0;
    let locked = false;
    const settle = (value) => ({ reserved_nano_usd: reserved, held_unknown_nano_usd: held, wire_calls: wireCalls, blocked_attempts: blocked, locked, ...value });
    const reject = () => { blocked++; throw new Error('Rundown eval refused an unapproved or over-budget provider attempt'); };

    async function fetch(url, init) {
        if (locked || init?.method !== 'POST' || typeof init.body !== 'string') return reject();
        let body;
        try { body = JSON.parse(init.body); } catch { return reject(); }
        if (!body || typeof body !== 'object') return reject();
        const endpoint = String(url);
        const card = prices.get(`${endpoint}|${body.model}`);
        const out = body.max_completion_tokens ?? body.max_tokens;
        // Reject nontext, unbounded completion shapes or multiple completions. No redirection is allowed.
        if (!card || body.stream || body.tools || body.n > 1 || !Number.isSafeInteger(out) || out <= 0 || out > 20000 ||
            !Array.isArray(body.messages) || !body.messages.every(m => typeof m.content === 'string' ||
                (Array.isArray(m.content) && m.content.every(x => x.type === 'text' && typeof x.text === 'string')))) return reject();
        // Conservative per-request envelope: all serialized bytes plus framing. The operator card caps
        // this envelope; its input rate must cover every input class including cache writes.
        const input = Buffer.byteLength(init.body) + 1024;
        if (input > card.maxInputTokens) return reject();
        const bound = Math.ceil(1000 * (input * card.input + out * card.output));
        if (bound > limit - reserved) return reject();
        reserved += bound;
        wireCalls++;
        let charged = null;
        try {
            const response = await fetchImpl(url, { ...init, redirect: 'error' });
            if (!response.ok) return response; // Keep the worst case for any unmetered/bad reply.
            const data = await response.clone().json();
            const usage = data?.usage;
            const anthropic = DIRECT.get(endpoint) === 'anthropic';
            const parsed = anthropic ? anthropicUsage(usage || {}) : openAiUsage(usage || {});
            // Use only provider-reported counts, but charge at ceiling rates (no assumed cache saving).
            // OpenAI completion_tokens already includes thinking; Anthropic output_tokens includes it.
            const rawOut = anthropic ? usage?.output_tokens : usage?.completion_tokens;
            const rawIn = anthropic ? usage?.input_tokens : usage?.prompt_tokens;
            if (anthropic && ![usage?.cache_read_input_tokens ?? 0, usage?.cache_creation_input_tokens ?? 0]
                .every(n => Number.isSafeInteger(n) && n >= 0)) return response;
            if (!Number.isSafeInteger(rawIn) || rawIn < 0 || !Number.isSafeInteger(rawOut) || rawOut < 0) return response;
            const actual = Math.ceil(1000 * (parsed.input * card.input + rawOut * card.output));
            if (parsed.input > input || rawOut > out || actual > bound) {
                locked = true;
                throw new Error('Provider exceeded its approved evaluation envelope; no further calls allowed');
            }
            charged = actual;
            return response;
        } finally {
            if (charged === null) held += bound;
            else reserved -= bound - charged;
        }
    }
    return { fetch, snapshot: () => settle() };
}

async function runStudy(fixtures, throughAi, flip = () => randomInt(2)) {
    const blinded = [], audit = [];
    for (const item of casesOf(fixtures)) {
        const mapping = flip() ? [...ROUTES].reverse() : [...ROUTES];
        const order = flip() ? [1, 0] : [0, 1];
        const pair = { id: item.id, workflow: item.workflow };
        for (const i of order) {
            const label = i ? 'B' : 'A';
            const result = await throughAi(item.workflow, mapping[i], item.data);
            pair[label] = result.output === undefined ? { unavailable: true } : { output: result.output };
            audit.push({ id: item.id, label, route: mapping[i], ...result.receipt });
        }
        // Do not reveal physical execution order in the published JSON.
        blinded.push({ id: pair.id, workflow: pair.workflow, A: pair.A, B: pair.B });
    }
    return { blinded, audit };
}

async function openHarness({ env, fetchImpl, scratch }) {
    const { load } = require('../server/config');
    const { validate } = require('../server/schemas');
    const { start } = require('../server/index');
    const { testDb } = require('../test/db');
    const arms = [
        { route: ROUTES[0], key: 'eval-anthropic', kind: 'anthropic', endpoint: 'https://api.anthropic.com/v1', credential: 'EVAL_ANTHROPIC_API_KEY', model: env.EVAL_CREATIVE_MODEL },
        { route: ROUTES[1], key: 'eval-openai', kind: 'openai', endpoint: 'https://api.openai.com/v1', credential: 'EVAL_OPENAI_API_KEY', model: env.EVAL_JSON_MODEL },
    ];
    if (!arms.every(a => typeof a.model === 'string' && /^[a-z0-9][a-z0-9.-]{0,100}$/i.test(a.model) && env[a.credential])) {
        throw new Error('Set both eval models and credentials');
    }
    const ttl = env.EVAL_RUNDOWN_CACHE_TTL || '5m';
    if (!['5m', '1h'].includes(ttl)) throw new Error('Invalid evaluation cache TTL');
    const localEnv = { EVAL_ANTHROPIC_API_KEY: env.EVAL_ANTHROPIC_API_KEY, EVAL_OPENAI_API_KEY: env.EVAL_OPENAI_API_KEY,
        AI_PRICING_JSON: env.AI_PRICING_JSON, NODE_ENV: 'test', AI_STUB_FALLBACK: 'false', AI_QUOTA_SERVICE_RPD: '0',
        AI_QUOTA_SERVICE_RPM: '0', AI_MEDIA_ANALYSIS_DIR: path.join(scratch, 'media') };
    // The database is always fresh PGlite, regardless of local.env or process.env.
    const { db, close } = await testDb({ store: 'pglite' });
    let h;
    const silent = { log() {}, warn() {}, error() {} };
    try {
        h = await start({ env: localEnv, config: load(localEnv), db, listen: false, fetchImpl, log: silent });
        for (const arm of arms) {
            const actor = 'rundown-eval';
            await h.registry.upsertProvider({ key: arm.key, kind: arm.kind, base_url: arm.endpoint,
                status: 'active', auth_mode: arm.kind === 'anthropic' ? 'x-api-key' : 'bearer', secret_ref: `env:${arm.credential}`,
                default_model: arm.model, capabilities: ['chat', 'generate', 'json'] }, { actor });
            await h.registry.upsertModel({ provider_key: arm.key, model_key: arm.model, type: 'chat', supports: { json: true } }, { actor });
            await h.registry.createRouteVersion(arm.route, { primary: { provider: arm.key, model: arm.model },
                capability: null, alias_of: null, fallbacks: [], constraints: { latency_class: 'background' },
                ...(ttl === '1h' ? { options: { rundown_prompt_cache_ttl: ttl } } : {}) }, { actor });
        }
        const versions = new Map(), schemas = new Map();
        for (const workflow of WORKFLOWS) {
            const source = await h.registry.activeWorkflow(workflow);
            schemas.set(workflow, source.input_schema);
            for (const route of ROUTES) {
                const variant = await h.registry.createWorkflowVersion(workflow, {
                    ...source, steps: source.steps.map(s => ({ ...s, route })), cache_mode: 'none',
                }, { actor: 'rundown-eval' });
                versions.set(`${workflow}|${route}`, variant.version);
            }
        }
        const principal = { subject: { type: 'service', id: 'live' } };
        return {
            validate(fixtures) {
                for (const item of casesOf(fixtures)) {
                    if (!validate(schemas.get(item.workflow), item.data).valid) throw new Error('Invalid workflow input');
                }
            },
            async execute(workflow, route, input) {
                const version = versions.get(`${workflow}|${route}`);
                if (!version) throw new Error('Unknown study route');
                let done;
                try {
                    const created = await h.runs.create({ workflow, version, input, options: { cache: false } }, principal);
                    await created.promise; // includes the service's ledger; no retries by this driver
                    done = await h.runs.get(created.run.id);
                } catch (err) {
                    return { receipt: { status: 'refused', code: String(err.code || 'unknown') } };
                }
                const attempts = await h.runs.requestsFor(done.id);
                const receipt = { status: done.status, run_cost_usd: done.usage.cost_usd, run_tokens_cached: done.usage.tokens_cached, fallback_used: done.provenance.fallback_used, synthetic: done.synthetic, route_version: done.provenance.route_version,
                    template_version: done.provenance.template_version, provider: done.provenance.provider, model: done.provenance.model,
                    attempts: attempts.map(({ provider_key, model_key, status, tokens_in, tokens_out, tokens_cached, tokens_cache_write, cost_usd, latency_ms }) =>
                        ({ provider_key, model_key, status, tokens_in, tokens_out, tokens_cached, tokens_cache_write, cost_usd, latency_ms })) };
                return { ...(done.status === 'succeeded' && !done.synthetic ? { output: done.output } : {}), receipt };
            },
            async close() { try { await h.close(); } finally { await close(); } },
        };
    } catch (err) {
        try { if (h) await h.close(); } finally { await close(); }
        throw err;
    }
}

async function main([fixturesPath, cardsPath, envPath, outputDir, approved]) {
    if (approved !== '--run-paid' || ![fixturesPath, cardsPath, envPath, outputDir].every(Boolean)) {
        throw new Error('Usage: node scripts/rundown-blind-eval.js FIXTURES.json PRICES.json LOCAL.env NEW_OUTPUT_DIR --run-paid');
    }
    const fixtures = JSON.parse(await fs.readFile(fixturesPath, 'utf8'));
    casesOf(fixtures); // before creating the service or spending
    const cards = JSON.parse(await fs.readFile(cardsPath, 'utf8'));
    const env = require('dotenv').parse(await fs.readFile(envPath, 'utf8'));
    const rates = JSON.parse(env.AI_PRICING_JSON || '{}');
    if (!Array.isArray(cards)) throw new Error('Invalid price cards');
    if (!cards.some(c => c.endpoint === 'https://api.anthropic.com/v1/messages' && c.model === env.EVAL_CREATIVE_MODEL) ||
        !cards.some(c => c.endpoint === 'https://api.openai.com/v1/chat/completions' && c.model === env.EVAL_JSON_MODEL)) {
        throw new Error('Both configured arms need verified price cards before any paid call');
    }
    const guard = spendGuard(cards);
    for (const c of cards) {
        const rate = rates[c.model];
        if (!rate || ![rate.in, rate.out, rate.cached, rate.cache_write].every(n => Number.isFinite(n) && n >= 0) ||
            rate.in <= 0 || rate.out <= 0 || Math.max(rate.in, rate.cached, rate.cache_write) > c.input || rate.out > c.output ||
            (DIRECT.get(c.endpoint) === 'anthropic' && rate.cache_write <= 0)) {
            throw new Error('Service rates must be configured and within the guard price bounds');
        }
    }
    await fs.mkdir(outputDir, { mode: 0o700 }); // never overwrite an earlier run
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'rundown-eval-'));
    let runner;
    try {
        runner = await openHarness({ env, fetchImpl: guard.fetch, scratch });
        runner.validate(fixtures);
        const study = await runStudy(fixtures, (...args) => runner.execute(...args));
        const opts = { flag: 'wx', mode: 0o600 };
        await fs.writeFile(path.join(outputDir, 'private-route-key.json'), JSON.stringify({ budget: guard.snapshot(), rows: study.audit }, null, 2) + '\n', opts);
        await fs.writeFile(path.join(outputDir, 'blind-pairs.json'), JSON.stringify(study.blinded, null, 2) + '\n', opts);
        const complete = study.blinded.filter((x) => x.A.output !== undefined && x.B.output !== undefined).length;
        console.log(`${complete}/15 complete pairs; ${guard.snapshot().wire_calls} metered attempts. Review blind-pairs.json for disclosures before sharing.`);
        if (complete !== 15 || guard.snapshot().locked) process.exitCode = 2;
    } finally {
        try { if (runner) await runner.close(); } finally { await fs.rm(scratch, { recursive: true, force: true }); }
    }
}

if (require.main === module) {
    main(process.argv.slice(2)).catch(() => {
        // Never print upstream errors or exception text: they may include the source speech.
        console.error('Evaluation stopped. Check usage, local configuration, fixtures, and price card bounds before attempting a new run.');
        process.exitCode = 1;
    });
}
module.exports = { CAP_NANO, casesOf, openHarness, runStudy, spendGuard };
