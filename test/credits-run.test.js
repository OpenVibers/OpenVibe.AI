'use strict';
const contractsLib = require('openvibe-contracts');
// AI Exchange F / P7 + D12 end to end, against a fake Billing. A paid managed request holds Balance before the
// provider runs: an app against its project's Balance (subject app + project_id, no Network lookup) and a person
// against their personal Balance (no project_id). max_cost_usd clamps the output; a pricier managed fallback
// extends the hold (or is skipped if Billing refuses); a settle Billing cannot take is queued and retried exactly
// once; a run with no payer never reaches a paid offer with a versioned card; an exact id then fails 402; a
// provider without a card behaves as before; a sandbox app token never reaches paid supply; with the flag off
// nothing changes.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot, request, token, suite, ALL, privateKey, ISSUER, trimProviders, resetTables, seamServer } = require('./helpers');

const t = suite('credits-run');
// The helper's 300s token life is shorter than this suite under load (many boots); mint one that outlives it.
const service = token('live', ALL, { exp: Math.floor(Date.now() / 1000) + 14400 });
const ULID = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
const PRJ = `prj_${ULID}`;
const APP = `app_${ULID}`;
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
/** A person's own Network token (audience openvibe.ai): the subject in sub and subject_id, no actor_type. */
function userToken(audience, subject = PERSON) {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: subject, subject_id: subject, aud: [audience], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
const appToken = (env) => token('app', ['ai.app.run'], { sub: `app:app_${ULID}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env } });
const producer = appToken('production');
const sandbox = appToken('sandbox');

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** One local fake Billing server for the file; each fakeBilling() call resets its state and keeps the same URL. */
const part = (tokens, rate) => {
    const n = BigInt(tokens || 0) * BigInt(rate || 0);
    return n === 0n ? 0n : (n % 1000000n === 0n ? n / 1000000n : n / 1000000n + 1n);
};
const chargeOf = (usage, retail) => {
    const perM = retail.nano_usd_per_m || {};
    return part(usage.input_tokens, perM.input) + part(usage.cached_read_tokens, perM.cached_read)
        + part(usage.cache_write_tokens, perM.cache_write) + part(usage.output_tokens, perM.output) + BigInt(retail.per_request_nano_usd || 0);
};
let billingServer = null;
let billingState = null;
let billingUrl = null;
async function fakeBilling() {
    billingState = { balance: 10_000_000_000n, held: 0n, short: false, failSettle: 0, refuseExtend: false,
        holds: new Map(), settlements: new Map(), releases: [], calls: [], oauthScopes: [], oauthAudiences: [], seq: 0, lockedMargin: null, membership: null };
    if (!billingServer) {
        billingServer = http.createServer((req, res) => {
            const state = billingState;
            const available = () => state.balance - state.held;
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', async () => {
                const path = new URL(req.url, 'http://x').pathname;
                const body = (() => { try { return raw ? JSON.parse(raw) : {}; } catch { return {}; } })();
                state.calls.push({ path, body });
                const send = (status, out) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out)); };
                if (path === '/oauth/token') {
                    const params = new URLSearchParams(raw);
                    state.oauthAudiences.push(String(params.get('audience') || ''));
                    state.oauthScopes.push(String(params.get('scope') || ''));
                    return send(200, { access_token: 'test-token', token_type: 'Bearer', expires_in: 300, scope: String(params.get('scope') || '') });
                }
                if (path === '/api/v1/usage') return send(201, { ok: true });
                if (path === '/internal/credits/holds') {
                    const key = body.idempotency_key;
                    const prev = state.holds.get(key);
                    if (prev) {
                        if (prev.fingerprint !== body.request_fingerprint) return send(409, { code: 'billing.hold_key_reused', detail: 'different fingerprint' });
                        return send(201, { hold_id: prev.hold_id, held_nano_usd: prev.held_nano_usd, available_nano_usd: String(available() < 0n ? 0n : available()), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
                    }
                    const amount = BigInt(String(body.max_nano_usd));
                    if (state.short || available() < amount) return send(402, { code: 'billing.insufficient_funds', detail: `need ${amount}, have ${state.short ? 0 : available()}` });
                    const hold = { hold_id: `hld_${String(++state.seq).padStart(26, '0')}`, held_nano_usd: String(amount), fingerprint: body.request_fingerprint, status: 'active', subject: body.subject, project_id: body.project_id || null };
                    state.holds.set(key, hold);
                    state.held += amount;
                    return send(201, { hold_id: hold.hold_id, held_nano_usd: hold.held_nano_usd, available_nano_usd: String(available()), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
                }
                let m = /^\/internal\/credits\/holds\/([^/]+)\/extend$/.exec(path);
                if (m) {
                    const hold = [...state.holds.values()].find((h) => h.hold_id === decodeURIComponent(m[1]));
                    const add = BigInt(String(body.add_nano_usd));
                    if (!hold || state.refuseExtend || state.short || available() < add) return send(402, { code: 'billing.insufficient_funds', detail: 'cannot extend' });
                    hold.held_nano_usd = String(BigInt(hold.held_nano_usd) + add);
                    hold.status = 'extended';
                    state.held += add;
                    return send(200, { hold_id: hold.hold_id, held_nano_usd: hold.held_nano_usd, available_nano_usd: String(available()), lease_expires_at: new Date(Date.now() + 300000).toISOString() });
                }
                m = /^\/internal\/credits\/holds\/([^/]+)\/settle$/.exec(path);
                if (m) {
                    if (state.beforeSettle) { try { await state.beforeSettle(body); } catch (err) { return send(500, { detail: err.message }); } }
                    if (state.failSettle > 0) { state.failSettle--; return send(500, { code: 'billing.internal', detail: 'settle is down' }); }
                    const prev = state.settlements.get(body.idempotency_key);
                    if (prev) return send(201, prev);
                    const hold = [...state.holds.values()].find((h) => h.hold_id === decodeURIComponent(m[1]));
                    if (!hold) return send(404, { code: 'billing.hold_not_found' });
                    const charge = body.byok ? 0n : chargeOf(body.usage, body.retail);
                    const held = BigInt(hold.held_nano_usd);
                    const out = { hold_id: hold.hold_id, subject: hold.subject, project_id: hold.project_id, charge_nano_usd: String(charge), released_nano_usd: String(charge >= held ? 0n : held - charge), journal_id: `txn_${state.settlements.size + 1}`, shortfall_nano_usd: '0' };
                    state.settlements.set(body.idempotency_key, out);
                    hold.status = 'settled';
                    state.held -= held;
                    state.balance -= charge;
                    return send(201, out);
                }
                m = /^\/internal\/credits\/holds\/([^/]+)\/release$/.exec(path);
                if (m) {
                    const id = decodeURIComponent(m[1]);
                    const hold = [...state.holds.values()].find((h) => h.hold_id === id);
                    if (hold && hold.status !== 'settled') {
                        state.releases.push({ hold_id: id, released_nano_usd: hold.held_nano_usd });
                        state.held -= BigInt(hold.held_nano_usd);
                        hold.status = 'released';
                    }
                    return send(200, state.releases[state.releases.length - 1] || { hold_id: id, released_nano_usd: '0' });
                }
                if (path === '/api/v1/prices') return send(200, { rule: 'x', current: [{ item: 'ai.credits', kind: 'margin_percent', unit: null, value: '3' }] });
                m = /^\/internal\/credits\/prices\/([^/]+)$/.exec(path);
                if (m) {
                    const value = state.lockedMargin == null ? '3' : String(state.lockedMargin);
                    return send(200, { subject: decodeURIComponent(m[1]), locked_at: '2026-12-08T00:00:00.000Z', membership: state.membership || null, prices: [{ item: 'ai.credits', kind: 'margin_percent', unit: null, value, effective_from: '2026-12-08T00:00:00.000Z', today: '3', locked: value !== '3' }] });
                }
                return send(404, { code: 'not_found', detail: path });
            });
        });
        await new Promise((r) => billingServer.listen(0, '127.0.0.1', r));
        billingUrl = `http://127.0.0.1:${billingServer.address().port}`;
    }
    billingState.url = billingUrl;
    billingState.close = async () => {};
    return billingState;
}

/** One local OpenAI-format upstream server for the file; each upstream() call gets a fresh path/state. */
let upstreamServer = null;
let upstreamUrl = null;
let upstreamRoutes = new Map();
let upstreamSeq = 0;
async function upstream(kind = 'ok') {
    const id = ++upstreamSeq;
    const state = { kind, calls: 0, bodies: [] };
    // 'gate': each answer waits until state.open(); state.until(n) settles once n requests wait at it.
    if (kind === 'gate') {
        const watchers = [];
        state.waiting = [];
        state.isOpen = false;
        state.until = (n) => new Promise((r) => { watchers.push({ n, r }); state.hold(null); });
        state.hold = (answer) => {
            if (answer && state.isOpen) return answer();
            if (answer) state.waiting.push(answer);
            for (const w of watchers.filter((x) => state.waiting.length >= x.n)) { watchers.splice(watchers.indexOf(w), 1); w.r(); }
        };
        state.open = () => { state.isOpen = true; for (const answer of state.waiting.splice(0)) answer(); };
    }
    upstreamRoutes.set(id, state);
    if (!upstreamServer) {
        upstreamServer = http.createServer((req, res) => {
            const prefix = /^\/u(\d+)\//.exec(req.url || '');
            const state = prefix ? upstreamRoutes.get(Number(prefix[1])) : null;
            if (!state) { res.writeHead(404); return res.end(); }
            let raw = '';
            req.on('data', (c) => { raw += c; });
            req.on('end', () => {
                let body = {};
                try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
                state.calls++;
                state.bodies.push(body);
                const completion = Math.min(12, Number(body.max_tokens || body.max_completion_tokens) || 12);
                if (state.kind === 'fail') {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    return res.end(JSON.stringify({ error: { message: 'upstream is down' } }));
                }
                if (body.stream) {
                    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                    const chunk = (o) => res.write(`data: ${JSON.stringify({ id: 'chatcmpl-up', object: 'chat.completion.chunk', model: 'gpt-up', ...o })}\n\n`);
                    // 'wordy': 80 characters streamed (20 tokens by the 4-characters projection) for 10 measured output tokens.
                    if (state.kind === 'wordy') {
                        for (let i = 0; i < 4; i++) chunk({ choices: [{ index: 0, delta: { ...(i ? {} : { role: 'assistant' }), content: 'twenty characters!! ' }, finish_reason: null }] });
                        chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
                        chunk({ choices: [], usage: { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 } });
                        res.write('data: [DONE]\n\n');
                        return res.end();
                    }
                    chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'from ' }, finish_reason: null }] });
                    chunk({ choices: [{ index: 0, delta: { content: 'the upstream' }, finish_reason: null }] });
                    if (state.kind === 'slow') {
                        state.timer = setInterval(() => chunk({ choices: [{ index: 0, delta: { content: ' more' }, finish_reason: null }] }), 25);
                        req.on('close', () => clearInterval(state.timer));
                        return;
                    }
                    chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
                    chunk({ choices: [], usage: { prompt_tokens: 60, completion_tokens: completion, total_tokens: 60 + completion } });
                    res.write('data: [DONE]\n\n');
                    return res.end();
                }
                const answer = () => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ id: 'chatcmpl-up', object: 'chat.completion', created: 1, model: 'gpt-up', choices: [{ index: 0, message: { role: 'assistant', content: 'an answer from upstream' }, finish_reason: 'stop' }], usage: { prompt_tokens: 60, completion_tokens: completion, total_tokens: 60 + completion } }));
                };
                // 'late': a model that answers, slowly (Gemma 4 on Gemini's 23 s, scaled down to 1.2 s).
                if (state.kind === 'late') return void setTimeout(answer, 1200);
                if (state.hold) return state.hold(answer);
                answer();
            });
        });
        await new Promise((r) => upstreamServer.listen(0, '127.0.0.1', r));
        upstreamUrl = `http://127.0.0.1:${upstreamServer.address().port}`;
    }
    state.url = `${upstreamUrl}/u${id}/v1`;
    state.close = async () => { clearInterval(state.timer); upstreamRoutes.delete(id); };
    return state;
}

async function seed(h, up, { cost = { in_per_mtok: 1, out_per_mtok: 2 }, rateVersion = 'retail-1', fallbacks = [] } = {}) {
    const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
        key: 'up', kind: 'openai', base_url: up.url, auth_mode: 'none', default_model: 'gpt-up', capabilities: ['chat'],
        provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
    assert.ok(made.status < 300, made.text);
    const model = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
        provider_key: 'up', model_key: 'gpt-up', type: 'chat', supports: { streaming: true }, cost,
        metadata: { ...(rateVersion ? { rate_version: rateVersion } : {}) } } });
    assert.ok(model.status < 300, model.text);
    const route = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: {
        primary: { provider: 'up', model: 'gpt-up' }, fallbacks, timeout_ms: 5000 } });
    assert.ok(route.status < 300, route.text);
}

function brokeredEnv(billing, env = {}) {
    return {
        AI_CREDITS: '1', AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        AI_GOVERN_TIERS: '1', AI_GOVERN_POLICY_JSON: JSON.stringify({ 'ai-token': { free: {} }, 'ai-usd': { free: {} } }),
        OV_BILLING_INTERNAL_URL: billing.url, OV_NETWORK_INTERNAL_URL: billing.url, OV_OAUTH_CLIENT_SECRET: 'test-secret', OV_OAUTH_CLIENT_ID: 'ai',
        USAGE_SAMPLES: 'off',
        ...env,
    };
}
// One booted credits-on service for the same-env tests; tables the tests write are emptied before each test.
let sharedH = null;
let sharedStop = null;
async function resetShared(h) {
    const tables = [
        'runs', 'requests', 'citations', 'ai_receipts', 'run_advisor_uses', 'usage_daily', 'usage_sample_outbox',
        'event_outbox', 'credit_settle_queue', 'community_paid_allocations', 'spend_consents', 'spend_task_spend', 'spend_task_holds', 'run_budgets',
        'budget_credit_attempts', 'budget_credit_balances', 'budget_shadow_run_lineage', 'free_allowance_usage',
        'cache_entries', 'provider_health', 'provider_circuits', 'provider_failure_counts', 'provider_metrics',
        'provider_stats_daily', 'placement_state', 'route_decisions', 'usage_counters', 'audit_log',
    ];
    await resetTables(h, tables);
    await h.db.prepare("DELETE FROM models WHERE provider_key IN (SELECT key FROM providers WHERE origin = 'admin')").run();
    await h.db.prepare("DELETE FROM providers WHERE origin = 'admin'").run();
    await h.db.prepare("DELETE FROM models WHERE NOT EXISTS (SELECT 1 FROM providers WHERE providers.key = models.provider_key)").run();
    await h.db.prepare("DELETE FROM routes WHERE created_by <> 'seed'").run();
}
async function bootWith(billing, env = {}) {
    if (Object.keys(env).length > 0) return freshBootWith(billing, env);
    if (!sharedH) {
        sharedH = await boot({ env: brokeredEnv(billing) });
        await trimProviders(sharedH, ['shared', 'local', 'stub']);
        sharedStop = sharedH.stop.bind(sharedH);
    }
    await resetShared(sharedH);
    return { ...sharedH, stop: async () => {} };
}
async function freshBootWith(billing, env = {}) {
    const h = await boot({ env: brokeredEnv(billing, env) });
    await trimProviders(h, ['shared', 'local', 'stub']);
    return h;
}

const chat = (h, { tok = producer, body = {}, headers = {} } = {}) => request(h.base, 'POST', '/v1/chat/completions', {
    tok, headers, body: { messages: [{ role: 'user', content: 'hello' }], ...body } });

/** The run id from an OpenAI answer's x_openvibe. */
const runIdOf = (r) => r.body.x_openvibe && r.body.x_openvibe.run_id;

t.test('a paid app request holds its project\'s Balance: the hold names the app and its project, no Network call', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const first = await chat(h, {});
        assert.strictEqual(first.status, 200, first.text);
        const holds = billing.calls.filter((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(holds.length, 1);
        assert.deepStrictEqual(holds[0].body.subject, { type: 'app', id: APP }, 'an app pays, not its owner');
        assert.strictEqual(holds[0].body.project_id, PRJ, 'the project Balance is the account');
        const second = await chat(h, {});
        assert.strictEqual(second.status, 200, second.text);
        assert.strictEqual(billing.calls.filter((c) => c.path.includes('/internal/projects/')).length, 0, 'Network was never called');
        assert.ok(!billing.oauthAudiences.includes('openvibe.network'), 'no Network service token was minted');
        assert.ok(billing.oauthScopes.every((scope) => !/network\.project\.read/.test(scope)), 'network.project.read was never requested');
        assert.strictEqual(billing.settlements.size, 2);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// 12-13: with no free capacity at all (the only offer is outside the free providers) nothing of the allowance was in play,
// so the answer is ai.free_unavailable ("no free model can take this"), never "the allowance is spent" (Codex's Gemma check).
t.test('a service naming a person cannot hold their Balance: no payer, and 402 ai.free_unavailable when no free capacity', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: service, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hello as me' }] },
            on_behalf_of: { type: 'user', id: PERSON } } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.body.run.status, 'failed');
        assert.strictEqual(r.body.run.error.code, 'ai.free_unavailable');
        assert.match(r.body.run.error.detail, /No free model can take this run/);
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 0, 'never a hold of their Balance');
        assert.strictEqual(billing.settlements.size, 0);
        assert.strictEqual(up.calls, 0, 'the paid offer was not served to a run nobody pays for');
        // The OpenAI route answers the same code as a 402.
        const viaChat = await chat(h, { tok: service, body: { x_openvibe: { on_behalf_of: { type: 'user', id: PERSON } } } });
        assert.strictEqual(viaChat.status, 402, viaChat.text);
        assert.strictEqual(viaChat.body.error.code, 'ai.free_unavailable');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a person\'s own token holds their personal Balance: no project_id and no Network call', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: userToken('openvibe.ai'), body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hello as me' }] } } });
        assert.ok(r.status < 300, r.text);
        assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
        assert.deepStrictEqual(r.body.run.on_behalf_of, { type: 'user', id: PERSON }, 'the run is theirs');
        // The OpenAI-compatible route accepts the same person token and holds the same personal Balance.
        const viaChat = await chat(h, { tok: userToken('openvibe.ai') });
        assert.strictEqual(viaChat.status, 200, viaChat.text);
        const holds = billing.calls.filter((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(holds.length, 2);
        assert.deepStrictEqual(holds[0].body.subject, { type: 'user', id: PERSON });
        assert.ok(!('project_id' in holds[0].body), 'a personal hold has no project_id');
        assert.strictEqual(billing.calls.filter((c) => c.path.includes('/internal/projects/')).length, 0, 'Network was never called');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a person\'s token may run only for themselves, and only the model API', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const someoneElse = await request(h.base, 'POST', '/api/v1/runs', { tok: userToken('openvibe.ai'), body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'x' }] },
            on_behalf_of: { type: 'user', id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNP1' } } });
        assert.strictEqual(someoneElse.status, 403, someoneElse.text);
        const product = await request(h.base, 'POST', '/api/v1/runs', { tok: userToken('openvibe.ai'), body: { workflow: 'live.viewers.line', input: { role: 'chat', user: 'x' } } });
        assert.strictEqual(product.status, 403, product.text);
        assert.strictEqual(product.body.code, 'capability.namespace_denied');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a subject assertion is not accepted until H1 lands (openvibe-sdk #122)', async () => {
    // The header exists in SDK #122. Until it is released and AI pins it, a service naming a person gets no Balance.
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: service,
            headers: { 'x-ov-subject-assertion': 'eyJhbGciOiJFUzI1NiJ9.e30.c2ln' },
            body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hello as me' }] }, on_behalf_of: { type: 'user', id: PERSON } } });
        assert.strictEqual(r.body.run.error.code, 'ai.free_unavailable');
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 0);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('insufficient credit: a 402 billing.insufficient_funds, and the provider is never called', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        billing.short = true;
        const r = await chat(h, {});
        assert.strictEqual(r.status, 402, r.text);
        assert.strictEqual(r.body.error.code, 'billing.insufficient_funds');
        assert.strictEqual(r.body.error.message, 'Not enough Vibes for this');
        assert.strictEqual(up.calls, 0, 'no provider call was made');
        assert.strictEqual(billing.settlements.size, 0);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('max_cost_usd clamps the provider\'s max_tokens and the settled charge never exceeds the cap', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        // Input is free here so the cap is entirely about output: $0.002/M = 2 nano per token, cap 10 nano = 5 tokens.
        await seed(h, up, { cost: { in_per_mtok: 0, out_per_mtok: 0.002 } });
        const r = await chat(h, { body: { max_tokens: 100, max_cost_usd: '0.00000001' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(up.bodies[0].max_tokens, 5, 'the provider was asked for the affordable output only');
        const settle = billing.calls.filter((c) => c.path.endsWith('/settle'))[0];
        assert.strictEqual(settle.body.usage.output_tokens, 5);
        const charged = BigInt([...billing.settlements.values()][0].charge_nano_usd);
        assert.ok(charged <= 10n, `charge ${charged} <= cap 10 nano`);
        assert.strictEqual(settle.body.retail.version, 'retail-1');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a two-step paid workflow uses one cap and reports the exact charged cost', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { cost: { in_per_mtok: 0, out_per_mtok: 0.002 } });
        const workflow = await h.registry.getWorkflow('ai.complete');
        const key = 'ai.credits-cap-fixture';
        await h.registry.createWorkflowVersion(key, { ...workflow, name: 'Two-call synthetic ledger', cache_mode: 'none', steps: [workflow.steps[0], workflow.steps[0]] });
        const run = await request(h.base, 'POST', '/api/v1/runs?wait=60000', {
            tok: userToken('openvibe.ai'), body: { workflow: key, input: { messages: [{ role: 'user', content: 'hello' }], max_tokens: 100 }, max_cost_usd: '0.00000004' },
        });
        assert.equal(run.status, 201, run.text);
        assert.equal(run.body.run.status, 'succeeded', run.text);
        assert.deepEqual(up.bodies.map(call => call.max_tokens), [20, 8], 'first 12 output tokens leave exactly eight second-step tokens');
        assert.equal(run.body.run.usage.cost_usd, 0.00000004);
        const receipts = [...billing.settlements.values()];
        assert.equal(receipts.length, 1);
        assert.equal(receipts[0].charge_nano_usd, '40', 'the fake Billing computation also enforces the total cap');
        assert.equal(billing.calls.find(call => call.path.endsWith('/settle')).body.usage.output_tokens, 20);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a pricier managed fallback extends the hold by the difference (clamped by max_cost_usd)', async () => {
    const billing = await fakeBilling();
    const bad = await upstream('fail');
    const good = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, bad, { cost: { in_per_mtok: 0, out_per_mtok: 0.001 } });
        const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'up2', kind: 'openai', base_url: good.url, auth_mode: 'none', default_model: 'gpt-up2', capabilities: ['chat'],
            provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
        assert.ok(made.status < 300, made.text);
        assert.ok((await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: 'up2', model_key: 'gpt-up2', type: 'chat', cost: { in_per_mtok: 0, out_per_mtok: 0.004 }, metadata: { rate_version: 'retail-2' } } })).status < 300);
        assert.ok((await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: {
            primary: { provider: 'up', model: 'gpt-up' }, fallbacks: [{ provider: 'up2', model: 'gpt-up2' }], timeout_ms: 5000 } })).status < 300);
        // max_tokens 100: up holds 100 nano; up2's worst is 400, capped at 250 => 62 output tokens / 248 nano.
        const r = await chat(h, { body: { max_tokens: 100, max_cost_usd: '0.00000025' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(bad.calls, 1);
        assert.strictEqual(good.calls, 1);
        const extend = billing.calls.filter((c) => c.path.endsWith('/extend'));
        assert.strictEqual(extend.length, 1, 'the hold grew for the pricier fallback');
        assert.strictEqual(extend[0].body.add_nano_usd, '148', '250 cap - 100 held, with 62 affordable tokens');
        assert.strictEqual(good.bodies[0].max_tokens, 62, 'the fallback got the clamped output');
        assert.strictEqual(billing.settlements.size, 1, 'one settlement');
        const settle = billing.calls.filter((c) => c.path.endsWith('/settle'))[0];
        assert.strictEqual(settle.body.attempts.length, 2);
        assert.deepStrictEqual(Object.keys(settle.body.attempts[0]).sort(), ['deployment_id', 'ended_at', 'error_code', 'provider_access', 'started_at']);
    } finally { await h.stop(); await bad.close(); await good.close(); await billing.close(); }
});

t.test('a fallback whose hold cannot be extended is skipped, not run', async () => {
    const billing = await fakeBilling();
    const bad = await upstream('fail');
    const good = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, bad, { cost: { in_per_mtok: 0, out_per_mtok: 0.001 } });
        assert.ok((await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'up2', kind: 'openai', base_url: good.url, auth_mode: 'none', default_model: 'gpt-up2', capabilities: ['chat'],
            provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } })).status < 300);
        assert.ok((await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: 'up2', model_key: 'gpt-up2', type: 'chat', cost: { in_per_mtok: 0, out_per_mtok: 0.004 }, metadata: { rate_version: 'retail-2' } } })).status < 300);
        assert.ok((await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: {
            primary: { provider: 'up', model: 'gpt-up' }, fallbacks: [{ provider: 'up2', model: 'gpt-up2' }], timeout_ms: 5000 } })).status < 300);
        billing.refuseExtend = true;
        const r = await chat(h, { body: { max_tokens: 100 } });
        assert.ok(r.status >= 500, r.text);
        assert.strictEqual(good.calls, 0, 'the pricier fallback never ran');
        // The skipped attempt is named in the run's explain.
        const listed = await request(h.base, 'GET', '/api/v1/runs?limit=1&all=1', { tok: service });
        const attempts = (listed.body.runs[0].explain && listed.body.runs[0].explain.attempts) || [];
        assert.ok(attempts.some((a) => a.status === 'skipped' && a.error === 'hold_not_extended'), JSON.stringify(attempts));
        assert.strictEqual(billing.releases.length, 1, 'the first hold was released');
    } finally { await h.stop(); await bad.close(); await good.close(); await billing.close(); }
});

// 12-23: a person waits on a model measured slow, and the only next one costs more than their hold. The pool cut the slow
// model after the first-answer limit, Billing then refused to extend the hold for the next one, and the person got no
// answer where the slow model would have given one. A paid offer the Balance may refuse cannot take the run.
t.test('a slow model is not cut for a pricier next one whose hold Billing may refuse: the slow model answers', async () => {
    const billing = await fakeBilling();
    const late = await upstream('late');
    const good = await upstream('ok');
    const h = await bootWith(billing, { AI_FIRST_ANSWER_MS: '300' });
    try {
        await seed(h, late, { cost: { in_per_mtok: 0, out_per_mtok: 0.001 } });
        assert.ok((await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'up2', kind: 'openai', base_url: good.url, auth_mode: 'none', default_model: 'gpt-up2', capabilities: ['chat'],
            provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } })).status < 300);
        assert.ok((await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: 'up2', model_key: 'gpt-up2', type: 'chat', cost: { in_per_mtok: 0, out_per_mtok: 0.004 }, metadata: { rate_version: 'retail-2' } } })).status < 300);
        assert.ok((await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: {
            primary: { provider: 'up', model: 'gpt-up' }, fallbacks: [{ provider: 'up2', model: 'gpt-up2' }], timeout_ms: 5000 } })).status < 300);
        // Measure the slow model: four answers of 1.2 s each (their median is over the 300 ms limit).
        const route = await h.registry.resolveRoute('default.chat');
        const measured = await Promise.all([1, 2, 3, 4].map(() => h.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 12 }, { routeKey: route.key })));
        assert.deepStrictEqual(measured.map((x) => x.provider), ['up', 'up', 'up', 'up']);
        const goodBefore = good.calls;
        billing.refuseExtend = true;
        const r = await chat(h, { body: { max_tokens: 100 } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.choices[0].message.content, 'an answer from upstream');
        assert.strictEqual(late.calls, 5, 'the slow model answered the person');
        assert.strictEqual(good.calls, goodBefore, 'the pricier model was never asked');
        assert.strictEqual(billing.settlements.size, 1, 'the slow model\'s answer was settled');
    } finally { await h.stop(); await late.close(); await good.close(); await billing.close(); }
});

t.test('an abort mid-stream settles the partial usage, never a release', async () => {
    const billing = await fakeBilling();
    const up = await upstream('slow');
    const h = await bootWith(billing);
    const controller = new AbortController();
    let res = null;
    let reader = null;
    let runId = null;
    try {
        await seed(h, up);
        res = await fetch(`${h.base}/v1/chat/completions`, { method: 'POST', signal: controller.signal, headers: { Authorization: `Bearer ${producer}`, 'Content-Type': 'application/json' }, body: JSON.stringify({
            stream: true, messages: [{ role: 'user', content: 'stream please' }] }) });
        assert.strictEqual(res.status, 200);
        runId = res.headers.get('x-openvibe-run-id');
        assert.match(String(runId), /^run_/);
        reader = res.body.getReader();
        const { value } = await reader.read();
        assert.ok(value && value.length > 0, 'a first chunk arrived');
        // The cancel route takes first-party service tokens (ai.workflow.manage), not app tokens.
        const cancelled = await request(h.base, 'POST', `/api/v1/runs/${runId}/cancel`, { tok: service });
        assert.ok(cancelled.status < 300, cancelled.text);
        await reader.cancel().catch(() => {});
        let run = null;
        for (let i = 0; i < 100; i++) {
            const got = await request(h.base, 'GET', `/api/v1/runs/${runId}`, { tok: service });
            if (['cancelled', 'failed', 'succeeded'].includes(got.body.run.status)) { run = got.body.run; break; }
            await new Promise((r) => setTimeout(r, 30));
        }
        assert.ok(run, 'the run reached a terminal state');
        assert.strictEqual(run.status, 'cancelled');
        // The cancel route marks the run cancelled before the worker unwinds the provider stream; the
        // settle (or release) follows in that unwind. Wait for it instead of assuming it already happened.
        for (let i = 0; i < 500 && billing.settlements.size === 0 && billing.releases.length === 0; i++) {
            await new Promise((r) => setTimeout(r, 20));
        }
        assert.strictEqual(billing.releases.length, 0, 'an abort settles; it does not release');
        assert.strictEqual(billing.settlements.size, 1);
        const settleCall = billing.calls.filter((c) => c.path.endsWith('/settle'))[0];
        assert.ok(settleCall.body.usage.output_tokens > 0, `partial output was settled (${JSON.stringify(settleCall.body.usage)})`);
        assert.ok(BigInt([...billing.settlements.values()][0].charge_nano_usd) > 0n);
    } finally {
        // Even after a failed assertion, close the response and let every in-flight run unwind before the next
        // shared test resets Billing and the database.
        controller.abort();
        if (reader) await reader.cancel().catch(() => {});
        await up.close();
        const inflight = [...h.runs.inflight.values()];
        for (const entry of inflight) {
            entry.controller.abort();
            if (typeof entry.release === 'function') entry.release();
        }
        await Promise.allSettled(inflight.map((entry) => entry.promise));
        await billing.close();
    }
});

t.test('an idempotent retry shares its run; correlation id alone cannot reuse another run’s hold', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const headers = { 'x-openvibe-request-id': 'req_credits_retry_1', 'idempotency-key': 'idem_credits_retry_1' };
        const first = await chat(h, { headers });
        const second = await chat(h, { headers });
        assert.strictEqual(first.status, 200, first.text);
        assert.strictEqual(second.status, 200, second.text);
        const settles = billing.calls.filter((c) => c.path.endsWith('/settle'));
        assert.strictEqual(runIdOf(second), runIdOf(first), 'idempotency binds the original run');
        assert.strictEqual(settles.length, 1, 'an idempotent retry never asks Billing again');
        assert.strictEqual(billing.settlements.size, 1);
        const another = await chat(h, { headers: { ...headers, 'idempotency-key': 'idem_credits_distinct' } });
        assert.strictEqual(another.status, 200, another.text);
        assert.notStrictEqual(runIdOf(another), runIdOf(first), 'the correlation id is not an idempotency key');
        const holds = billing.calls.filter(c => c.path === '/internal/credits/holds');
        assert.strictEqual(holds.length, 2);
        assert.notStrictEqual(holds[0].body.idempotency_key, holds[1].body.idempotency_key);
        assert.strictEqual(billing.settlements.size, 2);
        const settled = [...billing.settlements.values()][0];
        assert.ok(BigInt(settled.charge_nano_usd) > 0n);
        assert.strictEqual(settles[0].body.attempts.length, 1, 'the single managed attempt is reported');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a provider failure before the first token releases the hold', async () => {
    const billing = await fakeBilling();
    const up = await upstream('fail');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const r = await chat(h, {});
        assert.ok(r.status >= 500, r.text);
        assert.strictEqual(billing.releases.length, 1, 'the hold was released');
        assert.strictEqual(billing.settlements.size, 0, 'nothing was charged');
        assert.strictEqual(up.calls, 1);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('terminal recovery evidence survives an interruption before any Billing send', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const session = h.credits.begin({ requestId: 'req_promo_recovery_1', runId: 'run_promo_recovery',
            ctx: { requesterType: 'app', requesterId: APP, appId: APP, projectId: PRJ }, input: {} });
        await session.onRoute({ resolved_model: 'org/model@r1', provider_access: 'OWN_DEPLOYMENT' },
            { retail: { version: 'retail-1', input_nano_usd_per_m: '1000000000', output_nano_usd_per_m: '2000000000' }, maxTokens: 100 });
        const prepared = await session.prepareSettlement({ usage: { input: 100, output: 10 } });
        // Inject a DB rollback after staging, then a committed stage with no inline send (as if the process exited).
        await assert.rejects(h.db.tx(async () => { await session.stageSettlement(prepared); throw new Error('simulate transaction rollback'); }), /rollback/);
        assert.equal((await h.credits.pendingSettlements()).length, 0);
        await h.db.tx(() => session.stageSettlement(prepared));
        assert.equal(billing.settlements.size, 0, 'no remote charge before durable recovery evidence');
        const [queued] = await h.credits.pendingSettlements();
        assert.equal(queued.id, prepared.body.idempotency_key);
        assert.equal(queued.run_id, 'run_promo_recovery');
        assert.equal(queued.status, 'queued');
        assert.equal((await h.credits.drainSettlements({ force: true })).sent, 1);
        assert.equal(billing.settlements.size, 1);
        assert.equal((await h.credits.pendingSettlements())[0].status, 'sent');
        assert.equal((await h.credits.drainSettlements({ force: true })).sent, 0);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a settlement-staging fault on the ordinary worker path still ends the run and releases its hold uncharged', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    const manager = h.credits.manager;
    const enqueue = manager.enqueueSettle;
    let faults = 0;
    try {
        await seed(h, up);
        // The fault repeats: the success transaction's staging fails, then the failure transaction's does too.
        manager.enqueueSettle = async () => { faults++; throw new Error('synthetic settlement staging fault'); };
        const out = await chat(h, {});
        assert.ok(out.status >= 500, out.text);
        await Promise.allSettled([...h.runs.inflight.values()].map((entry) => entry.promise));
        const runs = await h.db.prepare('SELECT id, status, error_code FROM runs').all();
        assert.equal(runs.length, 1);
        assert.equal(runs[0].status, 'failed', 'the run reaches a terminal state, not running with no owner');
        assert.equal(h.runs.inflight.size, 0);
        assert.equal(faults, 2, 'the success and failure transactions each tried to stage once');
        assert.equal((await h.credits.pendingSettlements()).length, 0, 'no partial recovery row');
        assert.equal(billing.settlements.size, 0, 'nothing is charged without durable recovery evidence');
        assert.equal(billing.releases.length, 1, 'the hold is released instead of left without a delivery row');

        // A transient fault: the failure transaction stages the evidence with the terminal state, and it is delivered.
        manager.enqueueSettle = async (row) => { faults++; if (faults === 3) throw new Error('synthetic transient staging fault'); return enqueue(row); };
        const again = await chat(h, {});
        assert.ok(again.status >= 500, again.text);
        await Promise.allSettled([...h.runs.inflight.values()].map((entry) => entry.promise));
        const second = await h.db.prepare("SELECT id, status FROM runs WHERE id <> ?").get(runs[0].id);
        assert.equal(second.status, 'failed');
        const [queued] = await h.credits.pendingSettlements();
        assert.equal(queued.run_id, second.id, 'the recovery row committed with the terminal state');
        assert.equal(queued.status, 'sent');
        assert.equal(billing.settlements.size, 1, 'the produced usage is charged once');
        assert.equal(billing.releases.length, 1);
    } finally { manager.enqueueSettle = enqueue; await h.stop(); await up.close(); await billing.close(); }
});

t.test('ordinary run commits its immutable recovery row before the first attempted charge', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        let captured;
        billing.beforeSettle = async (body) => {
            captured = await h.db.prepare(`SELECT q.status AS queue_status, r.status AS run_status, q.run_id, q.receipt_binding
                FROM credit_settle_queue q JOIN runs r ON r.id = q.run_id WHERE q.id = ?`).get(body.idempotency_key);
        };
        const out = await chat(h, {});
        assert.equal(out.status, 200, out.text);
        assert.ok(captured, 'recoverable payment row is already committed before the first Billing request');
        assert.deepEqual([captured.run_status, captured.queue_status, captured.run_id], ['succeeded','queued',runIdOf(out)]);
        assert.ok(captured.receipt_binding);
        assert.equal(billing.settlements.size, 1);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a settle Billing cannot take is queued and retried with the same key: exactly one settlement', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        billing.failSettle = 2;
        const r = await chat(h, { headers: { 'x-openvibe-request-id': 'req_credits_queue_1' } });
        assert.strictEqual(r.status, 200, r.text);
        const queued = await h.credits.pendingSettlements();
        assert.strictEqual(queued.length, 1, 'the failed settle is kept');
        assert.strictEqual(queued[0].status, 'queued');
        assert.strictEqual(billing.settlements.size, 0, 'nothing was charged yet');
        billing.failSettle = 0;
        const out = await h.credits.drainSettlements({ force: true });
        assert.strictEqual(out.sent, 1, JSON.stringify(out));
        assert.strictEqual(billing.settlements.size, 1, 'exactly one settlement');
        const after = await h.credits.pendingSettlements();
        assert.strictEqual(after[0].status, 'sent');
        const settles = billing.calls.filter((c) => c.path.endsWith('/settle'));
        assert.strictEqual(settles[0].body.idempotency_key, settles[settles.length - 1].body.idempotency_key, 'the same key was retried');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('no payer: paid offers with a versioned card are skipped (payer_required) and a free offer answers', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { fallbacks: [{ provider: 'stub', model: 'stub-1' }] });
        const r = await chat(h, { tok: service });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(up.calls, 0, 'the paid managed offer was not served for free');
        assert.strictEqual(r.body.x_openvibe.provider, 'stub', 'the free local offer answered');
        const run = await request(h.base, 'GET', `/api/v1/runs/${runIdOf(r)}`, { tok: service });
        assert.ok(run.body.run.explain.attempts.some((a) => a.status === 'skipped' && a.error === 'payer_required'), JSON.stringify(run.body.run.explain.attempts));
        assert.strictEqual(billing.settlements.size, 0, 'no Balance was spent');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('an exact id whose only offer has a versioned card fails 402 billing.payer_required for a no-payer run', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'up', kind: 'openai', base_url: up.url, auth_mode: 'none', default_model: 'gpt-up', capabilities: ['chat'],
            provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
        assert.ok(made.status < 300, made.text);
        assert.ok((await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: 'up', model_key: 'gpt-up', type: 'chat', cost: { in_per_mtok: 1, out_per_mtok: 2 },
            metadata: { id: 'acme/only@r1', rate_version: 'retail-1' } } })).status < 300);
        const r = await chat(h, { tok: service, body: { model: 'acme/only@r1' } });
        assert.strictEqual(r.status, 402, r.text);
        assert.strictEqual(r.body.error.code, 'billing.payer_required');
        assert.strictEqual(up.calls, 0);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a person pays for a model whose row names no version, as every row in production: held and settled on the price\'s fingerprint', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { rateVersion: null });
        const r = await chat(h, {});
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(up.calls, 1);
        const holds = billing.calls.filter((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(holds.length, 1, 'Balance held once');
        assert.match(holds[0].body.rate_version, /^card-[0-9a-f]{16}$/);
        const { retailRate } = require('../server/providers/model-catalog');
        const card = (cost, extra = {}) => retailRate({ cost, metadata: extra }, { metadata: { markup_percent: 3 } });
        assert.strictEqual(card({ in_per_mtok: 1, out_per_mtok: 2 }).fingerprint, card({ out_per_mtok: 2, in_per_mtok: 1 }).fingerprint, 'the same prices are the same card');
        assert.notStrictEqual(card({ in_per_mtok: 1, out_per_mtok: 2 }).fingerprint, card({ in_per_mtok: 1, out_per_mtok: 3 }).fingerprint, 'another price is another card');
        assert.strictEqual(card({ in_per_mtok: 1 }, { rate_version: 'r1' }).version, 'r1+m3', 'a named version stays');
        assert.strictEqual(card({ in_per_mtok: 1, out_per_mtok: 2 }).version, undefined, 'and is never made up');
        assert.ok(!card({ out_per_mtok: 1 }).fingerprint && !card({ in_per_mtok: 1 }).fingerprint, 'a half-known price names no card');
        assert.ok(retailRate({ type: 'embed', cost: { in_per_mtok: 1 }, metadata: {} }).fingerprint, 'an embedding has only an input');
        const { retailOf } = require('../server/credits');
        const rates = retailOf(retailRate({ cost: { in_per_mtok: 1, out_per_mtok: 2 }, metadata: {} })).nano_usd_per_m;
        assert.deepStrictEqual(rates, { input: '1000000000', cached_read: '100000000', cache_write: '1000000000', output: '2000000000' }, 'cached words cost what the meter counts');
        assert.strictEqual(retailOf(retailRate({ cost: { in_per_mtok: 1, out_per_mtok: 2 }, metadata: { rate_version: 'r1' } })).nano_usd_per_m.cached_read, '0', 'a card written down stays as written');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a paid offer without a versioned card behaves as before for a no-payer run', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { rateVersion: null });
        const r = await chat(h, { tok: service });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(up.calls, 1, 'no card: the offer is not a Balance offer and still runs');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a sandbox app token never reaches paid supply, and is never charged (D10)', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { fallbacks: [{ provider: 'stub', model: 'stub-1' }] });
        const paid = await chat(h, {});
        assert.strictEqual(paid.status, 200, paid.text);
        assert.strictEqual(up.calls, 1);
        const r = await chat(h, { tok: sandbox });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.x_openvibe.provider, 'stub', 'the free local offer answered');
        assert.strictEqual(up.calls, 1, 'paid supply was never called for a sandbox token');
        assert.strictEqual(billing.calls.filter((c) => c.path.includes('/internal/projects/')).length, 0, 'a sandbox run resolves no payer');
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 1, 'only the production run held Balance');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// 12-08 (plan AD.43): the owner tries the money path before it opens. With Charge Credits off for everyone, a tester's
// own request holds and settles their Balance; anyone else's runs as before.
t.test('Credits off for everyone, on for a tester: only the tester\'s request holds Balance', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing, { AI_CREDITS: '0', AI_CREDITS_TESTERS: JSON.stringify([PERSON]) });
    try {
        await seed(h, up);
        assert.strictEqual(h.config.credits.enabled, false, 'off for everyone');
        assert.deepStrictEqual(h.config.credits.testers, [PERSON]);
        await personRun(h);
        const holds = billing.calls.filter((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(holds.length, 1, 'the tester\'s request held their Balance');
        assert.deepStrictEqual(holds[0].body.subject, { type: 'user', id: PERSON });
        const app = await chat(h, {});
        assert.strictEqual(app.status, 200, app.text);
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 1, 'an app\'s request is not charged while Credits are off');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('with AI_CREDITS off, a request runs exactly as before and Billing is never called', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing, { AI_CREDITS: '0' });
    try {
        await seed(h, up);
        const r = await chat(h, {});
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.choices[0].message.content, 'an answer from upstream');
        assert.strictEqual(up.calls, 1);
        assert.strictEqual(billing.calls.length, 0, 'no hold, extend, settle or release');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// 12-08: the charge was the bare model price while the catalog and the receipt showed the marked-up one, and the supply
// cost Billing booked was the marked-up one. Now the charge carries the provider's margin, the supply cost is the
// provider's own price, and a person whose price is locked lower (Billing's price book) is charged the lower margin.
async function personRun(h) {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: userToken('openvibe.ai'), body: {
        workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'what does this cost me' }] } } });
    assert.ok(r.status < 300, r.text);
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
    return r;
}

t.test('the charge carries the provider\'s margin, and the supply cost is the provider\'s own price (12-08)', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await freshBootWith(billing);
    try {
        await seed(h, up);
        const set = await request(h.base, 'PATCH', '/api/v1/providers/up', { tok: service, body: { markup_percent: 3 } });
        assert.strictEqual(set.status, 200, set.text);
        await personRun(h);
        const settle = billing.calls.find((c) => /\/settle$/.test(c.path));
        assert.ok(settle, 'settled');
        assert.strictEqual(settle.body.retail.nano_usd_per_m.input, '1030000000', '$1.00 a million + 3 %');
        assert.strictEqual(settle.body.retail.nano_usd_per_m.output, '2060000000', '$2.00 a million + 3 %');
        assert.strictEqual(settle.body.retail.version, 'retail-1+m3', 'the card says its margin');
        const usage = settle.body.usage;
        const own = (Number(usage.input_tokens) + Number(usage.cached_read_tokens || 0)) * 1 + Number(usage.output_tokens) * 2;   // nano-USD at the provider's own price
        const supply = Number(settle.body.supply_cost_nano_usd);
        assert.ok(Math.abs(supply - own * 1000) <= 2, `the supply cost is the provider's own price (${supply} vs ${own * 1000})`);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// A Gemini call cut off before any answer is asked again with more room; when another model answers the second call, each
// call is priced at its own model, and the supply cost Billing books is each one's own price, not the answering model's.
t.test('receipt-parity: a retry answered by another model carries each call\'s own amount on the run, receipt and Report record, and settles each call at its own supply cost', async () => {
    const billing = await fakeBilling();
    const ran = 'gemini-3.8-flash';
    const cutOff = { modelVersion: ran, candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 0, thoughtsTokenCount: 4 } };
    const answer = { modelVersion: 'gemini-3-flash', candidates: [{ content: { parts: [{ text: 'what it costs' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 5, thoughtsTokenCount: 2 } };
    const script = [cutOff, answer];
    const seam = await seamServer(() => script.shift() || { status: 500, body: { error: { message: 'unscripted' } } });
    // The Report record is an outbox row only while publishing is on: an unreachable Events keeps it there.
    const saved = { url: process.env.EVENTS_URL, secret: process.env.OV_OAUTH_CLIENT_SECRET };
    process.env.EVENTS_URL = 'http://127.0.0.1:9';
    process.env.OV_OAUTH_CLIENT_SECRET = 'test-secret';
    const h = await freshBootWith(billing);
    try {
        const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'gem', kind: 'openai', base_url: seam.url, auth_mode: 'none', default_model: 'gemini-3-flash', capabilities: ['chat', 'generate'],
            provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
        assert.ok(made.status < 300, made.text);
        // The registry's API does not offer the native kind; a stored row is how the pool builds that adapter.
        await h.db.prepare("UPDATE providers SET kind = 'gemini' WHERE key = 'gem'").run();
        await h.registry.upsertModel({ provider_key: 'gem', model_key: 'gemini-3-flash', type: 'chat', status: 'active',
            cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' }, metadata: { rate_version: 'retail-1' } }, { actor: 'test' });
        // The model that ran the cut-off call: its own price is the route model's, the owner's override charges four times it.
        await h.registry.upsertModel({ provider_key: 'gem', model_key: ran, type: 'chat', status: 'active',
            cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' },
            metadata: { rate_version: 'retail-1', owner_override: { cost: { in_per_mtok: 4, out_per_mtok: 8 } } } }, { actor: 'test' });
        const route = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: {
            primary: { provider: 'gem', model: 'gemini-3-flash' }, fallbacks: [], timeout_ms: 5000 } });
        assert.ok(route.status < 300, route.text);
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: userToken('openvibe.ai'), body: {
            workflow: 'ai.generate', input: { prompt: 'what does this cost me' } } });
        assert.ok(r.status < 300, r.text);
        assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
        assert.strictEqual(script.length, 0, 'both calls were made');
        const rows = await h.db.prepare("SELECT status, model_key, cost_usd FROM requests WHERE run_id = ? AND status <> 'skipped' ORDER BY seq").all(r.body.run.id);
        // 31 input and 4 thought tokens at the override's $4/$8 a million; 31 input and 7 output at $1/$2.
        assert.deepStrictEqual(rows.map((x) => [x.status, x.model_key, Math.round(x.cost_usd * 1e9)]), [['error', ran, 156000], ['ok', 'gemini-3-flash', 45000]]);
        const settles = billing.calls.filter((c) => /\/settle$/.test(c.path));
        assert.strictEqual(settles.length, 1);
        // Supply: the cut-off call at its own $1/$2 (39,000 nano-USD) and the answer at $1/$2 (45,000), not the 201,000 charged.
        assert.ok(Math.abs(Number(settles[0].body.supply_cost_nano_usd) - 84000) <= 2, `supply ${settles[0].body.supply_cost_nano_usd}`);
        // The customer's amount is the same everywhere: the run, its receipt and the Report record (ai.call.recorded)
        // carry each measured call at the price it was charged, 156,000 + 45,000 nano-USD, never the whole usage at
        // the answering model's price (84,000) and never the supply cost.
        const run = await h.db.prepare('SELECT cost_usd FROM runs WHERE id = ?').get(r.body.run.id);
        assert.strictEqual(Math.round(Number(run.cost_usd) * 1e9), 201000);
        const receipt = await h.db.prepare('SELECT body FROM ai_receipts WHERE run_id = ?').get(r.body.run.id);
        assert.ok(receipt, 'the run has its receipt');
        const body = typeof receipt.body === 'string' ? JSON.parse(receipt.body) : receipt.body;
        assert.strictEqual(Math.round(Number(body.cost_usd) * 1e9), 201000);
        const recorded = (await h.db.prepare("SELECT envelope FROM event_outbox WHERE envelope->>'event_type' = 'ai.call.recorded'").all())
            .map((x) => (typeof x.envelope === 'string' ? JSON.parse(x.envelope) : x.envelope).payload)
            .filter((x) => x.run_id === r.body.run.id);
        assert.strictEqual(recorded.length, 1);
        assert.deepStrictEqual([Math.round(recorded[0].list_cost_usd * 1e9), Math.round(recorded[0].charged_usd * 1e9)], [201000, 201000],
            JSON.stringify(recorded[0]));
        assert.deepStrictEqual([recorded[0].input, recorded[0].output, recorded[0].reasoning], [62, 5, 6]);
    } finally {
        await h.stop(); await seam.close(); await billing.close();
        for (const [k, v] of [['EVENTS_URL', saved.url], ['OV_OAUTH_CLIENT_SECRET', saved.secret]]) {
            if (v === undefined) delete process.env[k]; else process.env[k] = v;
        }
    }
});

// The Balance settle counts what each attempt measured, as the run's totals do: the adapter's earlier call that another
// model answered, and an offer whose blank answer was still billed before the next offer answered.
t.test('balance-measured: the settle counts the cut-off call another model answered again, not only the answer', async () => {
    const billing = await fakeBilling();
    const ran = 'gemini-3.8-flash';
    const script = [
        { modelVersion: ran, candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 0, thoughtsTokenCount: 4 } },
        { modelVersion: 'gemini-3-flash', candidates: [{ content: { parts: [{ text: 'what it costs' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 31, candidatesTokenCount: 5, thoughtsTokenCount: 2 } },
    ];
    const seam = await seamServer(() => script.shift() || { status: 500, body: { error: { message: 'unscripted' } } });
    const h = await freshBootWith(billing);
    try {
        const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'gem', kind: 'openai', base_url: seam.url, auth_mode: 'none', default_model: 'gemini-3-flash', capabilities: ['chat', 'generate'],
            provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
        assert.ok(made.status < 300, made.text);
        await h.db.prepare("UPDATE providers SET kind = 'gemini' WHERE key = 'gem'").run();
        for (const model of ['gemini-3-flash', ran]) {
            await h.registry.upsertModel({ provider_key: 'gem', model_key: model, type: 'chat', status: 'active',
                cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' }, metadata: { rate_version: 'retail-1' } }, { actor: 'test' });
        }
        const route = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: {
            primary: { provider: 'gem', model: 'gemini-3-flash' }, fallbacks: [], timeout_ms: 5000 } });
        assert.ok(route.status < 300, route.text);
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: userToken('openvibe.ai'), body: {
            workflow: 'ai.generate', input: { prompt: 'what does this cost me' } } });
        assert.ok(r.status < 300, r.text);
        assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
        const settles = billing.calls.filter((c) => /\/settle$/.test(c.path));
        assert.strictEqual(settles.length, 1);
        // Both calls: 31 + 31 input, and 4 thought tokens plus 5 output and 2 thought tokens.
        assert.deepStrictEqual([settles[0].body.usage.input_tokens, settles[0].body.usage.output_tokens], [62, 11], JSON.stringify(settles[0].body.usage));
    } finally { await h.stop(); await seam.close(); await billing.close(); }
});

t.test('balance-measured: an offer\'s blank answer that was billed is settled with the fallback that answered', async () => {
    const billing = await fakeBilling();
    const script = [
        { id: 'c1', object: 'chat.completion', model: 'm-blank', choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } },
        { id: 'c2', object: 'chat.completion', model: 'm-good', choices: [{ index: 0, message: { role: 'assistant', content: 'the answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } },
    ];
    const seam = await seamServer(() => script.shift() || { status: 500, body: { error: { message: 'unscripted' } } });
    const h = await freshBootWith(billing);
    try {
        for (const [key, model] of [['blank', 'm-blank'], ['good', 'm-good']]) {
            const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
                key, kind: 'openai', base_url: seam.url, auth_mode: 'none', default_model: model, capabilities: ['chat', 'generate'],
                provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
            assert.ok(made.status < 300, made.text);
            await h.registry.upsertModel({ provider_key: key, model_key: model, type: 'chat', status: 'active',
                cost: { in_per_mtok: 1, out_per_mtok: 2, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' }, metadata: { rate_version: 'retail-1' } }, { actor: 'test' });
        }
        const route = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service, body: {
            primary: { provider: 'blank', model: 'm-blank' }, fallbacks: [{ provider: 'good', model: 'm-good' }], timeout_ms: 5000 } });
        assert.ok(route.status < 300, route.text);
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: userToken('openvibe.ai'), body: {
            workflow: 'ai.generate', input: { prompt: 'say something' } } });
        assert.ok(r.status < 300, r.text);
        assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error));
        assert.strictEqual(script.length, 0, 'both offers were asked');
        const rows = await h.db.prepare("SELECT status, provider_key, tokens_in, tokens_out FROM requests WHERE run_id = ? AND status <> 'skipped' ORDER BY seq").all(r.body.run.id);
        assert.deepStrictEqual(rows.map((x) => [x.status, x.provider_key, Number(x.tokens_in), Number(x.tokens_out)]), [['error', 'blank', 20, 3], ['ok', 'good', 20, 5]]);
        const settles = billing.calls.filter((c) => /\/settle$/.test(c.path));
        assert.strictEqual(settles.length, 1);
        assert.deepStrictEqual([settles[0].body.usage.input_tokens, settles[0].body.usage.output_tokens], [40, 8], JSON.stringify(settles[0].body.usage));
    } finally { await h.stop(); await seam.close(); await billing.close(); }
});

t.test('a person whose price is locked lower is charged their locked margin (Billing\'s price book, 12-08)', async () => {
    const billing = await fakeBilling();
    billing.lockedMargin = 1;
    const up = await upstream('ok');
    const h = await freshBootWith(billing);
    try {
        await seed(h, up);
        const set = await request(h.base, 'PATCH', '/api/v1/providers/up', { tok: service, body: { markup_percent: 3 } });
        assert.strictEqual(set.status, 200, set.text);
        await personRun(h);
        const settle = billing.calls.find((c) => /\/settle$/.test(c.path));
        assert.strictEqual(settle.body.retail.nano_usd_per_m.input, '1010000000', 'locked at +1 %, not today\'s +3 %');
        assert.strictEqual(settle.body.retail.version, 'retail-1+m1');
        assert.ok(billing.calls.some((c) => c.path === `/internal/credits/prices/${PERSON}`), 'asked Billing for the person\'s prices');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a Pro member runs an open model on OpenVibe\'s own machines at cost (plan §2.6)', async () => {
    const billing = await fakeBilling();
    billing.membership = 'pro';
    const up = await upstream('ok');
    const h = await freshBootWith(billing);
    try {
        await seed(h, up);   // the offer's provider_access is OWN_DEPLOYMENT
        const set = await request(h.base, 'PATCH', '/api/v1/providers/up', { tok: service, body: { markup_percent: 3 } });
        assert.strictEqual(set.status, 200, set.text);
        await personRun(h);
        const settle = billing.calls.find((c) => /\/settle$/.test(c.path));
        assert.strictEqual(settle.body.retail.nano_usd_per_m.input, '1000000000', 'at cost: no margin');
        assert.strictEqual(settle.body.retail.version, 'retail-1', 'the cost card itself');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a Plus member pays the usual margin on the same offer', async () => {
    const billing = await fakeBilling();
    billing.membership = 'plus';
    const up = await upstream('ok');
    const h = await freshBootWith(billing);
    try {
        await seed(h, up);
        await request(h.base, 'PATCH', '/api/v1/providers/up', { tok: service, body: { markup_percent: 3 } });
        await personRun(h);
        const settle = billing.calls.find((c) => /\/settle$/.test(c.path));
        assert.strictEqual(settle.body.retail.nano_usd_per_m.input, '1030000000', '+3 %');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// The cap counts every attempt of a task (12-12, plan item 17): Codes names the task (task_ref) with each attempt's run token
// budget, so a retried task stops at the person's cap instead of starting again from nothing. A token with no task counts
// alone, as before; a token's task is set once.
t.test('the task cap sums every attempt Codes names for the task; an unnamed token counts alone', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const codes = token('codes', ALL);
        const reg = (jti, body) => request(h.base, 'PUT', `/api/v1/run-budgets/${jti}`, { tok: codes, body });
        const a1 = await reg('run-a1', { budget_usd: 1, task_ref: 'codes:tsk_1' });
        assert.strictEqual(a1.status, 200, a1.text);
        assert.strictEqual(a1.body.task_ref, 'codes:tsk_1');
        assert.strictEqual((await reg('run-a2', { budget_usd: 1, task_ref: 'codes:tsk_1' })).status, 200);
        assert.strictEqual((await reg('run-x1', { budget_usd: 1 })).status, 200);
        assert.strictEqual((await reg('run-x2', { budget_usd: 1 })).status, 200);
        assert.strictEqual((await reg('run-bad', { budget_usd: 1, task_ref: 'not a task' })).status, 422, 'a task_ref is <service>:<id>');
        assert.strictEqual((await reg('run-a1', { budget_usd: 1, task_ref: 'codes:tsk_2' })).status, 409, "a token's task is set once");
        await h.spendConsents.addTaskSpend('run-a1', PERSON, 'codes', 0.3);
        await h.spendConsents.addTaskSpend('run-a2', PERSON, 'codes', 0.2);
        await h.spendConsents.addTaskSpend('run-x1', PERSON, 'codes', 0.3);
        await h.spendConsents.addTaskSpend('run-x2', PERSON, 'codes', 0.2);
        const x1 = await h.spendConsents.taskSpent('run-x1', PERSON);
        const x2 = await h.spendConsents.taskSpent('run-x2', PERSON);
        assert.ok(x1 > 0n && x2 > 0n);
        assert.strictEqual(await h.spendConsents.taskSpent('run-a2', PERSON), x1 + x2, 'the second attempt sees what the first spent');
        assert.strictEqual(await h.spendConsents.taskSpent('run-a1', PERSON), x1 + x2, 'and so does the first');
        assert.strictEqual(await h.spendConsents.taskSpent('run-x2', PERSON), x2, 'a token with no task counts alone');
        assert.strictEqual(await h.spendConsents.taskSpent('run-a2', 'usr_01HZZZZZZZZZZZZZZZZZZZZZZZ'), 0n, "another person's spend on the same task name is not theirs");
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// "You start it, your Vibes pay" (12-11, server/spend-consents.js): the person says yes for one service, with their own
// token; that service's runs for them may then hold their Balance (pay: 'person', or once the free allowance is spent),
// never above their cap a run, never without the yes, never while Credits is off for them.
t.test('a person lets one service spend their Vibes: its runs for them hold their Balance, capped; no yes, no hold', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const me = userToken('openvibe.ai');
        // Only the person writes it; a service cannot say yes for them.
        const byService = await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: service, body: { task_cap_vibes: 50 } });
        assert.ok(byService.status === 401 || byService.status === 403, byService.text);
        const unknown = await request(h.base, 'PUT', '/api/v1/me/spend/nowhere', { tok: me, body: {} });
        assert.strictEqual(unknown.status, 404, unknown.text);
        const tooMuch = await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 1000000 } });
        assert.strictEqual(tooMuch.status, 422, tooMuch.text);
        const yes = await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 50 } });
        assert.strictEqual(yes.status, 200, yes.text);
        assert.strictEqual(yes.body.task_cap_vibes, 50);
        assert.strictEqual(yes.body.task_cap_usd, 0.5, '100 Vibes = $1');
        const listed = await request(h.base, 'GET', '/api/v1/me/spend', { tok: me });
        assert.deepStrictEqual(listed.body.services.map((x) => [x.service, x.task_cap_vibes]), [['live', 50]]);
        assert.strictEqual(listed.body.credits_on, true);

        // The service asks for a paid run for them: their Balance holds it, at most their cap.
        const run = (body) => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: service, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, ...body } });
        const paid = await run({ pay: 'person', max_cost_usd: 5 });
        assert.ok(paid.status < 300, paid.text);
        assert.strictEqual(paid.body.run.status, 'succeeded', JSON.stringify(paid.body.run.error));
        const holds = billing.calls.filter((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(holds.length, 1);
        assert.deepStrictEqual(holds[0].body.subject, { type: 'user', id: PERSON }, 'their own Balance');
        assert.strictEqual(holds[0].body.for_service, 'live', 'the hold names the service their yes paid for (their wallet line shows it)');
        assert.ok(contractsLib.validate('billing.credit-hold-create-request@1', holds[0].body).valid, 'a hold Billing takes');
        assert.ok(BigInt(holds[0].body.max_nano_usd || holds[0].body.held_nano_usd || '0') <= 500000000n, `never above their cap of 50 Vibes: ${JSON.stringify(holds[0].body)}`);

        // A harness that cannot add a body field (Codes' Claude Code) asks in a header on the compatible routes.
        const viaHeader = await chat(h, { tok: service, headers: { 'x-openvibe-pay': 'person' }, body: { x_openvibe: { on_behalf_of: { type: 'user', id: PERSON } } } });
        assert.strictEqual(viaHeader.status, 200, viaHeader.text);
        assert.deepStrictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds')[1].body.subject, { type: 'user', id: PERSON });
        // Without pay: 'person' (and no free capacity), the answer says they may pay.
        const asked = await run({});
        assert.strictEqual(asked.body.run.error.code, 'ai.free_unavailable');
        assert.match(asked.body.run.error.detail, /ask again with pay: 'person'/);

        // Another service they never said yes to: no hold.
        const other = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: token('codes', ALL), body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'x' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person' } });
        assert.strictEqual(other.body.run.error.code, 'ai.free_unavailable');

        // The cap is per task (the run token), not per call: a task that has spent it is refused (12-11).
        const jti = JSON.parse(Buffer.from(service.split('.')[1], 'base64url').toString()).jti;
        await h.spendConsents.addTaskSpend(jti, PERSON, 'live', 0.6);   // $0.60 with the margin is past the 50 Vibes cap
        const capped = await run({ pay: 'person' });
        assert.strictEqual(capped.body.run ? capped.body.run.error && capped.body.run.error.code : capped.body.code, 'ai.task_cap_reached', JSON.stringify(capped.body).slice(0, 300));
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 2, 'no hold past the task cap');
        // No: the yes is gone, so is the hold.
        const no = await request(h.base, 'DELETE', '/api/v1/me/spend/live', { tok: me });
        assert.strictEqual(no.status, 200, no.text);
        const after = await run({ pay: 'person' });
        assert.strictEqual(after.body.run.error.code, 'ai.free_unavailable');
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 2, 'the two holds of the yes, none after');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// 12-13 (the owner turned Codes on at "$5 a day"): a yes may carry a daily cap beside the per-task one; every task of the
// service for them today counts, and the hold is never above what is left of the day.
t.test('a daily cap bounds what one service spends of their Vibes in a day, every task counted', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up);
        const me = userToken('openvibe.ai');
        const bad = await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 50, day_cap_vibes: 1000001 } });
        assert.strictEqual(bad.status, 422, bad.text);
        const yes = await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 50, day_cap_vibes: 100 } });
        assert.strictEqual(yes.status, 200, yes.text);
        assert.strictEqual(yes.body.day_cap_vibes, 100);
        const kept = await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 60 } });
        assert.strictEqual(kept.body.day_cap_vibes, 100, 'left out, the daily cap stays');
        const listed = await request(h.base, 'GET', '/api/v1/me/spend', { tok: me });
        assert.deepStrictEqual(listed.body.services.map((x) => [x.service, x.task_cap_vibes, x.day_cap_vibes]), [['live', 60, 100]]);

        const run = (body) => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: service, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, ...body } });
        // Another task today spent $0.63 with the margin: 37 Vibes are left of the day, under the 60 a task.
        await h.spendConsents.addTaskSpend('run-day-1', PERSON, 'live', 0.6);
        const paid = await run({ pay: 'person', max_cost_usd: 5 });
        assert.strictEqual(paid.body.run.status, 'succeeded', JSON.stringify(paid.body.run.error));
        const hold = billing.calls.filter((c) => c.path === '/internal/credits/holds')[0];
        assert.ok(BigInt(hold.body.max_nano_usd || hold.body.held_nano_usd || '0') <= 370000000n, `held at most what is left of the day: ${JSON.stringify(hold.body)}`);

        // More of today's tasks: past the 100 Vibes a day, refused before any hold.
        await h.spendConsents.addTaskSpend('run-day-2', PERSON, 'live', 0.5);
        const capped = await run({ pay: 'person' });
        assert.strictEqual(capped.body.run ? capped.body.run.error && capped.body.run.error.code : capped.body.code, 'ai.day_cap_reached', JSON.stringify(capped.body).slice(0, 300));
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 1, 'no hold past the daily cap');
        // Another service's spend today is not this one's.
        assert.strictEqual(await h.spendConsents.daySpent(PERSON, 'codes'), 0n);

        // 0 takes the daily cap away: the per-task cap alone, as before.
        const none = await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 60, day_cap_vibes: 0 } });
        assert.strictEqual(none.body.day_cap_vibes, null);
        const again = await run({ pay: 'person', max_cost_usd: 5 });
        assert.notStrictEqual(again.body.run && again.body.run.error && again.body.run.error.code, 'ai.day_cap_reached');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// 12-24: runs a service starts together for one person share what is left of the cap. A run the yes pays holds its whole
// limit from the moment it is admitted (under a lock on the task, and on the person and service for the daily cap), so a
// second run started while the first is still running sees that limit as spent; the run's end turns the hold into what
// it really spent, and a run that breaks before any answer gives it all back.
t.test('runs started together for one person share the cap: their limits add up to at most the cap', async () => {
    const billing = await fakeBilling();
    const up = await upstream('gate');
    const h = await bootWith(billing);
    try {
        // Output at $5 per million tokens: a hold is as large as its run's limit lets it be (within one token).
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100 } })).status, 200);
        const CAP = 1000000000n;   // 100 Vibes = $1
        const task = token('live', ALL);   // one run token: one task
        const run = (tok, body = {}) => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_cost_usd: 5, ...body } });
        const holdsMade = () => billing.calls.filter((c) => c.path === '/internal/credits/holds');
        const TOKEN = 5000000n;   // nano-USD a token of output
        const amountOf = (c) => BigInt(String(c.body.max_nano_usd));
        const sum = (xs) => xs.reduce((x, y) => x + y, 0n);
        const codeOf = (r) => (r.body.run ? r.body.run.error && r.body.run.error.code : r.body.code);

        // The first run is admitted and waits at the provider; the second starts on the same task meanwhile.
        const first = run(task);
        await up.until(1);
        const second = await run(task);
        assert.strictEqual(codeOf(second), 'ai.task_cap_reached', `the first run holds the whole cap: ${second.text.slice(0, 300)}`);
        up.open();
        const firstDone = await first;
        assert.strictEqual(firstDone.body.run.status, 'succeeded', firstDone.text.slice(0, 300));
        const held = holdsMade().map(amountOf);
        assert.strictEqual(held.length, 1, 'one Balance hold: the refused run holds nothing');
        assert.ok(held[0] <= CAP && held[0] > CAP - 2n * TOKEN, `the first run may use the whole cap: ${held[0]}`);
        const charged = [...billing.settlements.values()].reduce((a, x) => a + BigInt(x.charge_nano_usd), 0n);
        assert.ok(charged > 0n && charged <= CAP, `charged ${charged} in all`);

        // The run's end turns its hold into what it spent: the next run of the task gets the rest of the cap.
        const spent = await h.spendConsents.taskSpent(JSON.parse(Buffer.from(task.split('.')[1], 'base64url').toString()).jti, PERSON);
        assert.ok(spent >= charged && spent < CAP / 10n, `the task counts what it spent (${spent}, charged ${charged}), not the hold`);
        const third = await run(task);
        assert.strictEqual(third.body.run.status, 'succeeded', third.text.slice(0, 300));
        const rest = amountOf(holdsMade().at(-1));
        assert.ok(rest <= CAP - spent && rest > CAP - spent - 2n * TOKEN, `the rest of the cap: ${rest} of ${CAP - spent}`);

        // Two runs started at the very same moment on one task: one of them holds the cap, the other is refused.
        const pair = token('live', ALL);
        const before = holdsMade().length;
        const [a, b] = await Promise.all([run(pair), run(pair)]);
        assert.deepStrictEqual([a, b].map((r) => (r.body.run && r.body.run.status === 'succeeded' ? 'ok' : codeOf(r))).sort(), ['ai.task_cap_reached', 'ok'],
            `${a.text.slice(0, 200)} / ${b.text.slice(0, 200)}`);
        assert.ok(sum(holdsMade().slice(before).map(amountOf)) <= CAP, 'what both may be charged stays within the cap');

        // A run that breaks before any answer gives its hold back at once.
        up.kind = 'fail';
        const broken = token('live', ALL);
        const failed = await run(broken);
        assert.notStrictEqual(failed.body.run && failed.body.run.status, 'succeeded');
        up.kind = 'gate';
        const after = await run(broken);
        assert.strictEqual(after.body.run.status, 'succeeded', after.text.slice(0, 300));
        const again = amountOf(holdsMade().at(-1));
        assert.ok(again <= CAP && again > CAP - 2n * TOKEN, `the whole cap again: ${again}`);
    } finally { up.open(); await h.stop(); await up.close(); await billing.close(); }
});

t.test('runs of two tasks started together share the daily cap', async () => {
    const billing = await fakeBilling();
    const up = await upstream('gate');
    const h = await bootWith(billing);
    try {
        // Output at $5 per million tokens: a hold is as large as its run's limit lets it be (within one token).
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100, day_cap_vibes: 150 } })).status, 200);
        const run = (tok) => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_cost_usd: 5 } });
        const first = run(token('live', ALL));
        await up.until(1);
        const second = run(token('live', ALL));   // another task, the same day
        // The second is admitted with what is left of the day (50 Vibes), then waits at the provider too.
        await up.until(2);
        const third = await run(token('live', ALL));
        assert.strictEqual(third.body.run ? third.body.run.error && third.body.run.error.code : third.body.code, 'ai.day_cap_reached', third.text.slice(0, 300));
        up.open();
        await Promise.all([first, second]);
        const held = billing.calls.filter((c) => c.path === '/internal/credits/holds').map((c) => BigInt(String(c.body.max_nano_usd))).sort((x, y) => (x < y ? -1 : 1));
        assert.strictEqual(held.length, 2, JSON.stringify(held.map(String)));
        assert.ok(held[0] + held[1] <= 1500000000n, `within the day's 150 Vibes: ${held.join(' + ')}`);
        assert.ok(held[0] > 500000000n - 10000000n && held[1] > 1000000000n - 10000000n, `a task's 100 Vibes, then the 50 left of the day: ${held.join(', ')}`);
    } finally { up.open(); await h.stop(); await up.close(); await billing.close(); }
});

t.test('a yes taken back or lowered a moment ago binds the next run, even while the old yes is still cached', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100 } })).status, 200);
        const run = () => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: token('live', ALL), body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_cost_usd: 5 } });
        const holdsMade = () => billing.calls.filter((c) => c.path === '/internal/credits/holds');
        assert.strictEqual((await run()).body.run.status, 'succeeded');   // the yes is now cached for 30 s
        await h.db.prepare("UPDATE spend_consents SET task_cap_nano = 300000000 WHERE subject = ? AND service = 'live'").run(PERSON);
        const lowered = await run();
        assert.strictEqual(lowered.body.run.status, 'succeeded', lowered.text.slice(0, 300));
        assert.ok(BigInt(String(holdsMade().at(-1).body.max_nano_usd)) <= 300000000n, 'the lowered cap of 30 Vibes');
        await h.db.prepare("DELETE FROM spend_consents WHERE subject = ? AND service = 'live'").run(PERSON);
        const before = holdsMade().length;
        const gone = await run();
        assert.strictEqual(gone.body.run ? gone.body.run.error && gone.body.run.error.code : gone.body.code, 'ai.spend_not_allowed', gone.text.slice(0, 300));
        assert.strictEqual(holdsMade().length, before, 'no hold on their Balance');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// Review point 4 of 12-24 (a token with no jti would make each run its own task): the pinned contracts' verifier refuses
// such a token at the door (identity.service-token-claims@1 requires jti), so no run it asks for is stored or held.
t.test('a service token with no jti is refused before any run, so it never holds their caps', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100 } })).status, 200);
        const now = Math.floor(Date.now() / 1000);
        const head = b64({ alg: 'RS256', typ: 'JWT' });
        const claims = b64({ iss: ISSUER, sub: 'svc:live', actor_type: 'service', aud: ['openvibe.ai'], cap: ALL, ns: ['*'], iat: now, exp: now + 300 });
        const bare = `${head}.${claims}.${crypto.sign('RSA-SHA256', Buffer.from(`${head}.${claims}`), privateKey).toString('base64url')}`;
        const run = () => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: bare, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_cost_usd: 5 } });
        const [a, b] = await Promise.all([run(), run()]);
        assert.deepStrictEqual([a, b].map((r) => [r.status, r.body.code]), [[401, 'token.invalid_claims'], [401, 'token.invalid_claims']]);
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).n), 0, 'no run is stored');
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 0, 'their Balance is never held');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds').get()).n), 0, 'nothing held of their caps');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// Every way a paid run ends turns its hold into what it spent, once: the answer written while Stop wrote the run's end
// first, Stop while it still waited in the queue, and the restart that failed it.
t.test('a run stopped while its answer is written counts what it spent and holds nothing more', async () => {
    const billing = await fakeBilling();
    const up = await upstream('gate');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100 } })).status, 200);
        const task = token('live', ALL);
        const jti = JSON.parse(Buffer.from(task.split('.')[1], 'base64url').toString()).jti;
        const first = request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: task, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_cost_usd: 5 } });
        await up.until(1);
        const { run_id: id } = await h.db.prepare('SELECT run_id FROM spend_task_holds').get();
        // Stop's write lands after the run last looked whether it was stopped, before its own end is written.
        await h.db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'run.cancelled', error_detail = 'cancelled by caller', finished_at = ? WHERE id = ?").run(new Date().toISOString(), id);
        up.open();
        await first;
        assert.strictEqual((await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(id)).status, 'cancelled');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 0, 'the hold is settled');
        const spent = await h.spendConsents.taskSpent(jti, PERSON);
        assert.ok(spent > 0n && spent < 1000000000n / 10n, `the task counts the answer it got, not the whole cap: ${spent}`);
    } finally { up.open(); await h.stop(); await up.close(); await billing.close(); }
});

t.test('a paid run stopped while it waits in the queue gives its hold back at once', async () => {
    const billing = await fakeBilling();
    const up = await upstream('gate');
    const h = await bootWith(billing, { AI_MAX_CONCURRENT_RUNS: '1' });
    try {
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100, day_cap_vibes: 150 } })).status, 200);
        const body = { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_cost_usd: 5 };
        // Kept from rejecting while the test fails: the stop in finally ends its request.
        const first = request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: token('live', ALL), body }).catch((err) => ({ body: { run: { status: String(err) } } }));
        await up.until(1);
        const queued = await request(h.base, 'POST', '/api/v1/runs', { tok: token('live', ALL), body });
        assert.strictEqual(queued.body.run.status, 'queued', queued.text.slice(0, 300));
        const id = queued.body.run.id;
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 1, 'the queued run holds the 50 Vibes left of the day');
        const stopped = await request(h.base, 'POST', `/api/v1/runs/${id}/cancel`, { tok: token('live', ALL) });
        assert.strictEqual(stopped.body.run.status, 'cancelled', stopped.text.slice(0, 300));
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 0, 'its hold is given back now, not ten minutes later');
        // So another task of today may use what it held at once.
        const next = request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: token('live', ALL), body });
        up.open();
        assert.strictEqual((await first).body.run.status, 'succeeded');
        assert.strictEqual((await next).body.run.status, 'succeeded', 'the day had room again');
    } finally { up.open(); await h.stop(); await up.close(); await billing.close(); }
});

// AI#1131's reading: the yes is read again when a run is stored, but a run admitted then queued still ran and was charged
// when the person took their yes back while it waited. The queued run now asks again right before it starts.
t.test('a paid run waiting in the queue when the person takes their yes back never runs and is not charged', async () => {
    const billing = await fakeBilling();
    const up = await upstream('gate');
    const h = await bootWith(billing, { AI_MAX_CONCURRENT_RUNS: '1' });
    try {
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100 } })).status, 200);
        const body = { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_cost_usd: 5 };
        const first = request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: token('live', ALL), body }).catch((err) => ({ body: { run: { status: String(err) } } }));
        await up.until(1);
        const task = token('live', ALL);
        const jti = JSON.parse(Buffer.from(task.split('.')[1], 'base64url').toString()).jti;
        const queued = await request(h.base, 'POST', '/api/v1/runs', { tok: task, body });
        assert.strictEqual(queued.body.run.status, 'queued', queued.text.slice(0, 300));
        const id = queued.body.run.id;
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 1, 'the queued run holds its limit');
        const holdsBefore = billing.calls.filter((c) => c.path === '/internal/credits/holds').length;
        assert.strictEqual((await request(h.base, 'DELETE', '/api/v1/me/spend/live', { tok: me })).status, 200);
        up.open();
        assert.strictEqual((await first).body.run.status, 'succeeded', 'the run that had started before the no ends as it was');
        const entry = h.runs.inflight.get(id);
        if (entry) await entry.promise;
        const run = await h.db.prepare('SELECT status, error_code FROM runs WHERE id = ?').get(id);
        assert.deepStrictEqual({ status: run.status, code: run.error_code }, { status: 'failed', code: 'ai.spend_not_allowed' }, 'the queued run stopped when its turn came');
        assert.strictEqual(up.calls, 1, 'it never reached the provider');
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, holdsBefore, 'their Balance was never held for it');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 0, 'its hold on the cap is given back');
        assert.strictEqual(await h.spendConsents.taskSpent(jti, PERSON), 0n, 'nothing goes on their task');
    } finally { up.open(); await h.stop(); await up.close(); await billing.close(); }
});

// A run the locked admission refuses (its yes was taken back a moment ago, or runs started together took the cap) is not
// stored, so it is not counted either: the quotas' request counters and the files it carried stay as they were.
t.test('a paid run refused when it is stored is not counted against the quotas', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100 } })).status, 200);
        const run = (input = { messages: [{ role: 'user', content: 'review this' }] }) => request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: token('live', ALL), body: {
            workflow: 'ai.complete', input, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_cost_usd: 5 } });
        assert.strictEqual((await run()).body.run.status, 'succeeded');   // the yes is now cached for 30 s
        const counted = async () => {
            const r = await h.db.prepare('SELECT COALESCE(SUM(requests), 0) AS n, COALESCE(SUM(files), 0) AS f FROM usage_counters').get();
            return { requests: Number(r.n), files: Number(r.f) };
        };
        const before = await counted();
        await h.db.prepare("DELETE FROM spend_consents WHERE subject = ? AND service = 'live'").run(PERSON);
        const gone = await run({ messages: [{ role: 'user', content: 'review this' }], files: [{ id: 'med_01ARZ3NDEKTSV4RRFFQ69G5F01', name: 'a.txt', size: 12 }] });
        assert.strictEqual(gone.status, 402, gone.text.slice(0, 300));
        assert.strictEqual(gone.body.code, 'ai.spend_not_allowed', gone.text.slice(0, 300));
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).n), 1, 'the refused run is not stored');
        assert.deepStrictEqual(await counted(), before, 'nor counted');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// A paid stream stopped part way is charged what it had streamed (Billing settles the partial usage): that charge stays on
// the person's cap too, so the hold it gives back is never more than what the run did not spend.
t.test('a paid stream stopped part way counts what Billing charged for it on the cap', async () => {
    const billing = await fakeBilling();
    const up = await upstream('slow');
    const h = await bootWith(billing);
    const controller = new AbortController();
    let reader = null;
    try {
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 5000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 100 } })).status, 200);
        const task = token('live', ALL);
        const jti = JSON.parse(Buffer.from(task.split('.')[1], 'base64url').toString()).jti;
        const res = await fetch(`${h.base}/v1/chat/completions`, { method: 'POST', signal: controller.signal,
            headers: { Authorization: `Bearer ${task}`, 'Content-Type': 'application/json', 'x-openvibe-pay': 'person' },
            body: JSON.stringify({ stream: true, max_tokens: 2000, messages: [{ role: 'user', content: 'stream please' }], x_openvibe: { on_behalf_of: { type: 'user', id: PERSON } } }) });
        assert.strictEqual(res.status, 200, await (res.ok ? Promise.resolve('') : res.text()));
        const runId = res.headers.get('x-openvibe-run-id');
        reader = res.body.getReader();
        let seen = '';
        while (!seen.includes('the upstream')) {
            const { value, done } = await reader.read();
            if (done) break;
            seen += Buffer.from(value).toString();
        }
        assert.ok(seen.includes('the upstream'), `the answer began streaming: ${seen.slice(-300)}`);
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(runId)).n), 1, 'the run holds its limit');
        const stopped = await request(h.base, 'POST', `/api/v1/runs/${runId}/cancel`, { tok: task });
        assert.ok(stopped.status < 300, stopped.text);
        await reader.cancel().catch(() => {});
        const entry = h.runs.inflight.get(runId);
        if (entry) await entry.promise;
        assert.strictEqual(billing.settlements.size, 1, 'the partial stream is charged');
        const charged = BigInt([...billing.settlements.values()][0].charge_nano_usd);
        assert.ok(charged > 0n, 'something was streamed and charged');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(runId)).n), 0, 'the hold is settled');
        const spent = await h.spendConsents.taskSpent(jti, PERSON);
        assert.ok(spent >= charged, `the cap counts what they were charged (${charged}), not ${spent}`);
        assert.ok(await h.spendConsents.daySpent(PERSON, 'live') >= charged, 'and so does the day');
    } finally {
        controller.abort();
        if (reader) await reader.cancel().catch(() => {});
        await up.close();
        const inflight = [...h.runs.inflight.values()];
        for (const entry of inflight) { entry.controller.abort(); if (typeof entry.release === 'function') entry.release(); }
        await Promise.allSettled(inflight.map((entry) => entry.promise));
        await h.stop(); await billing.close();
    }
});

// AI#960 review of 576a3a7c, point 2: a successful stream measured fewer output tokens than its characters project (80
// characters, 10 measured tokens). Billing debits the frozen settle (the measured usage); the cap counted the larger
// projection, so the next paid run of the task was given less than was left, or refused. The cap counts the frozen charge.
t.test('a paid stream that succeeds counts the frozen settle on the cap, not its streamed projection, and the next run gets the rest', async () => {
    const billing = await fakeBilling();
    const up = await upstream('wordy');
    const h = await bootWith(billing);
    try {
        // Output at $400 per million tokens: 10 tokens are about 41 % of a 1 Vibe cap, the 20 projected about 82 %.
        await seed(h, up, { cost: { in_per_mtok: 1, out_per_mtok: 400 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 1 } })).status, 200);
        const CAP = 10000000n;   // 1 Vibe = $0.01
        const task = token('live', ALL);
        const jti = JSON.parse(Buffer.from(task.split('.')[1], 'base64url').toString()).jti;
        const counted = (nano) => BigInt(Math.ceil((Number(nano) / 1e9) * 1.05 * 1e9));   // spend-consents' margin
        const res = await fetch(`${h.base}/v1/chat/completions`, { method: 'POST',
            headers: { Authorization: `Bearer ${task}`, 'Content-Type': 'application/json', 'x-openvibe-pay': 'person' },
            body: JSON.stringify({ stream: true, max_tokens: 2000, messages: [{ role: 'user', content: 'stream please' }], x_openvibe: { on_behalf_of: { type: 'user', id: PERSON } } }) });
        assert.strictEqual(res.status, 200);
        const runId = res.headers.get('x-openvibe-run-id');
        const text = await res.text();
        assert.ok(text.includes('twenty characters!!'), text.slice(0, 300));
        const entry = h.runs.inflight.get(runId);
        if (entry) await entry.promise;
        const run = await h.db.prepare('SELECT status FROM runs WHERE id = ?').get(runId);
        assert.strictEqual(run.status, 'succeeded');
        const settle = billing.calls.filter((c) => c.path.endsWith('/settle'));
        assert.strictEqual(settle.length, 1);
        assert.strictEqual(settle[0].body.usage.output_tokens, 10, 'the settle is the measured output');
        const charged = BigInt([...billing.settlements.values()][0].charge_nano_usd);
        const projected = chargeOf({ ...settle[0].body.usage, output_tokens: 20 }, settle[0].body.retail);
        assert.ok(projected > charged, `the projection (${projected}) is above the debit (${charged})`);
        const spent = await h.spendConsents.taskSpent(jti, PERSON);
        assert.strictEqual(spent, counted(charged), `the task counts the ${charged} nano-USD debit with the margin, not the projection's ${counted(projected)}`);
        assert.strictEqual(await h.spendConsents.daySpent(PERSON, 'live'), counted(charged), 'and so does the day');

        // The next paid run of the task holds what is left of the cap after the debit, not after the projection.
        const second = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: task, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'review this' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person', max_tokens: 2000 } });
        assert.strictEqual(second.body.run && second.body.run.status, 'succeeded', second.text.slice(0, 300));
        const holds = billing.calls.filter((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(holds.length, 2);
        const left = CAP - counted(charged);
        const held = BigInt(String(holds[1].body.max_nano_usd));
        const oneToken = chargeOf({ input_tokens: 0, cached_read_tokens: 0, cache_write_tokens: 0, output_tokens: 1 }, settle[0].body.retail);
        assert.ok(held <= left && held > left - oneToken, `the second run holds what is left of the cap (${left}), within a token: ${held}`);
        assert.ok(held > CAP - counted(projected), 'more than a cap that counted the projection would have left');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

t.test('a paid run the restart failed counts what it spent and holds nothing more', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    try {
        const id = 'run_01JAB2C3D4E5F6G7H8J9K0RSTA';
        const now = new Date().toISOString();
        await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, on_behalf_of, input, input_hash, options, created_at, started_at)
            VALUES (?, 'ai.complete', 1, 'running', 'service', 'live', ?, '{}', 'h', ?, ?, ?)`).run(id, JSON.stringify({ type: 'user', id: PERSON }), JSON.stringify({ person_pays: true }), now, now);
        await h.db.prepare("INSERT INTO spend_task_holds (run_id, jti, task_ref, subject, service, hold_nano, created_at) VALUES (?, 'tok_restart', NULL, ?, 'live', 1000000000, ?)").run(id, PERSON, now);
        await h.db.prepare("INSERT INTO requests (run_id, operation, provider_key, status, cost_usd, created_at) VALUES (?, 'chat', 'up', 'ok', 0.5, ?)").run(id, now);
        assert.strictEqual(await h.spendConsents.taskSpent('tok_restart', PERSON), 1000000000n, 'the running run holds the cap');
        assert.strictEqual(await h.runs.recoverInterrupted(), 1);
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM spend_task_holds WHERE run_id = ?').get(id)).n), 0, 'the hold is settled');
        assert.strictEqual(await h.spendConsents.taskSpent('tok_restart', PERSON), 525000000n, 'what its answer cost, with the margin');
        assert.strictEqual(await h.spendConsents.daySpent(PERSON, 'live'), 525000000n, 'and on the day');
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

// 12-24: a run their yes paid for that is cancelled after it streamed (the service may cancel its own run) is charged for
// what it used, and that charge goes on the task and day totals, so the next run of the task gets only the rest of the cap.
t.test('a paid run cancelled after streaming counts on the task cap: the next run gets only the rest', async () => {
    const billing = await fakeBilling();
    const up = await upstream('slow');
    const h = await bootWith(billing);
    const svc = token('live', ALL);
    const jti = JSON.parse(Buffer.from(svc.split('.')[1], 'base64url').toString()).jti;
    const CAP = 500000000n;   // 50 Vibes
    const controller = new AbortController();
    let reader = null;
    try {
        await seed(h, up, { cost: { in_per_mtok: 100, out_per_mtok: 1000 } });
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 50 } })).status, 200);
        const res = await fetch(`${h.base}/v1/chat/completions`, { method: 'POST', signal: controller.signal,
            headers: { Authorization: `Bearer ${svc}`, 'Content-Type': 'application/json', 'x-openvibe-pay': 'person' },
            body: JSON.stringify({ stream: true, max_tokens: 4096, messages: [{ role: 'user', content: 'stream please' }], x_openvibe: { on_behalf_of: { type: 'user', id: PERSON } } }) });
        assert.strictEqual(res.status, 200, await (res.status === 200 ? Promise.resolve('') : res.text()));
        const runId = res.headers.get('x-openvibe-run-id');
        reader = res.body.getReader();
        let got = '';
        while (!/the upstream/.test(got)) {
            const { value, done } = await reader.read();
            if (done) break;
            got += Buffer.from(value).toString();
        }
        assert.match(got, /the upstream/, `the stream went on before the cancel: ${got.slice(0, 300)}`);
        const firstHold = billing.calls.filter((c) => c.path === '/internal/credits/holds')[0];
        assert.deepStrictEqual(firstHold.body.subject, { type: 'user', id: PERSON }, 'their Balance pays');
        const first = BigInt(firstHold.body.max_nano_usd);
        assert.ok(first <= CAP && first > CAP - 2000000n, `the first run may hold the whole cap (${first})`);
        const cancelled = await request(h.base, 'POST', `/api/v1/runs/${runId}/cancel`, { tok: svc });
        assert.ok(cancelled.status < 300, cancelled.text);
        await reader.cancel().catch(() => {});
        let spent = 0n;
        for (let i = 0; i < 500 && spent === 0n; i++) {
            await new Promise((r) => setTimeout(r, 20));
            spent = await h.spendConsents.taskSpent(jti, PERSON);
        }
        assert.strictEqual(billing.settlements.size, 1, 'the cancelled run was charged for what it used');
        const charge = BigInt([...billing.settlements.values()][0].charge_nano_usd);
        assert.ok(charge > 0n, 'a charge for the streamed output');
        assert.ok(spent >= charge, `the task total grew by at least the charge (${spent} for ${charge})`);
        assert.ok(spent < CAP, `still under the cap (${spent})`);
        assert.strictEqual(await h.spendConsents.daySpent(PERSON, 'live'), spent, 'and so did the day total');

        // The next run of the same task may hold only what is left of the cap.
        up.kind = 'ok';
        const next = await chat(h, { tok: svc, headers: { 'x-openvibe-pay': 'person' }, body: { max_tokens: 4096, x_openvibe: { on_behalf_of: { type: 'user', id: PERSON } } } });
        assert.strictEqual(next.status, 200, next.text);
        const secondHold = billing.calls.filter((c) => c.path === '/internal/credits/holds')[1];
        const second = BigInt(secondHold.body.max_nano_usd);
        assert.ok(first > CAP - spent, `the cancelled run spent more than a rounding of the cap (${spent})`);
        assert.ok(second <= CAP - spent && second > 0n, `only the rest of the cap: held ${second}, ${CAP - spent} left`);
        // Once the task has spent the cap, the next run is refused before any hold.
        await h.db.prepare('UPDATE spend_task_spend SET spent_nano = ? WHERE jti = ?').run(String(CAP), jti);
        const holdsBefore = billing.calls.filter((c) => c.path === '/internal/credits/holds').length;
        const capped = await chat(h, { tok: svc, headers: { 'x-openvibe-pay': 'person' }, body: { x_openvibe: { on_behalf_of: { type: 'user', id: PERSON } } } });
        assert.strictEqual(capped.status, 402, capped.text);
        assert.strictEqual(capped.body.error.code, 'ai.task_cap_reached');
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, holdsBefore);
    } finally {
        controller.abort();
        if (reader) await reader.cancel().catch(() => {});
        await up.close();
        const inflight = [...h.runs.inflight.values()];
        for (const entry of inflight) {
            entry.controller.abort();
            if (typeof entry.release === 'function') entry.release();
        }
        await Promise.allSettled(inflight.map((entry) => entry.promise));
        await billing.close();
    }
});

// The run is counted once: a step that breaks after the answer was counted sends the run down the failure path, which must
// not count it again.
t.test('a paid run counted on its task is not counted again when a later step breaks', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing);
    const svc = token('live', ALL);
    const jti = JSON.parse(Buffer.from(svc.split('.')[1], 'base64url').toString()).jti;
    const settle = h.spendConsents.settle;
    const account = h.quotas.account;
    const settles = [];
    let broke = 0;
    try {
        await seed(h, up);
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: userToken('openvibe.ai'), body: { task_cap_vibes: 50 } })).status, 200);
        // The success path counts the run in the commit of its end (its hold becomes what it spent), then a step after that
        // count throws, which sends the run down the failure path.
        h.spendConsents.settle = (...args) => { settles.push(args[4]); return settle(...args); };
        h.quotas.account = (...args) => {
            if (broke++ === 0) throw new Error('a step after the count broke');
            return account(...args);
        };
        const r = await chat(h, { tok: svc, headers: { 'x-openvibe-pay': 'person' }, body: { x_openvibe: { on_behalf_of: { type: 'user', id: PERSON } } } });
        assert.strictEqual(r.status, 200, r.text);
        const id = runIdOf(r);
        const entry = h.runs.inflight.get(id);
        if (entry) await entry.promise;
        assert.ok(broke >= 1, 'the step after the count did break');
        assert.strictEqual(billing.settlements.size, 1);
        assert.strictEqual(settles.length, 1, `counted once (${JSON.stringify(settles)})`);
        const { cost_usd: cost } = await h.db.prepare('SELECT cost_usd FROM runs WHERE id = ?').get(id);
        assert.ok(Number(cost) > 0, 'the run cost something');
        assert.strictEqual(await h.spendConsents.taskSpent(jti, PERSON), BigInt(Math.ceil(Number(cost) * 1.05 * 1e9)), 'its cost once, with the margin');
    } finally { h.spendConsents.settle = settle; h.quotas.account = account; await h.stop(); await up.close(); await billing.close(); }
});

t.test('with Credits off for them a yes never charges', async () => {
    const billing = await fakeBilling();
    const up = await upstream('ok');
    const h = await bootWith(billing, { AI_CREDITS: '0' });
    try {
        await seed(h, up);
        const me = userToken('openvibe.ai');
        const yes = await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: {} });
        assert.strictEqual(yes.status, 200, yes.text);
        assert.strictEqual(yes.body.task_cap_vibes, 100, 'the default cap: 100 Vibes = $1');
        assert.strictEqual((await request(h.base, 'GET', '/api/v1/me/spend', { tok: me })).body.credits_on, false);
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: service, body: {
            workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'x' }] }, on_behalf_of: { type: 'user', id: PERSON }, pay: 'person' } });
        assert.notStrictEqual(r.body.run.status, 'succeeded', 'no paid capacity for a run nobody can charge');
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 0);
        assert.strictEqual(up.calls, 0);
    } finally { await h.stop(); await up.close(); await billing.close(); }
});

async function teardown() {
    if (sharedStop) { const stop = sharedStop; sharedStop = null; await stop().catch(() => {}); }
    if (billingServer) await new Promise((r) => { billingServer.closeAllConnections?.(); billingServer.close(() => r()); });
    if (upstreamServer) await new Promise((r) => { upstreamServer.closeAllConnections?.(); upstreamServer.close(() => r()); });
}
const realExit = process.exit.bind(process);
process.exit = (code) => { teardown().finally(() => realExit(code)); };

t.test('mounted community workflow binds each Balance receipt to that run and exact selected seller, for both payer kinds', async () => {
    const billing = await fakeBilling();
    const owner = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
    const machine = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
    const selected = [];
    let seller;
    const community = {
        enabled: true,
        execute: async (args) => {
            selected.push({ runId: args.ctx.runId, projectId: args.ctx.projectId || null });
            return seller.execute(args);
        },
        markSpendable: (info) => seller.markSpendable(info),
        kudosBonus: (subject) => seller.kudosBonus(subject),
        queuePriority: (subject) => seller.queuePriority(subject),
    };
    const h = await boot({ env: brokeredEnv(billing, { AI_COMMUNITY: '1' }), community });
    try {
        const offer = {
            offer_id: 'ai:' + machine, machine_id: machine, owner, models: ['fixture-model'],
            hours: { start: '00:00', end: '23:59', tz: 'UTC' }, concurrency: 1, ready: true,
            price: { in_per_million: 10, out_per_million: 30 }, audience: 'everyone', health: { status: 'up' },
        };
        seller = require('../server/community').createCommunity({
            db: h.db,
            machines: { enabled: true, chat: async ({model,messages}) => {
                const last = messages.at(-1).content;
                const text = last.includes('OPENVIBE-CANARY') ? 'OPENVIBE-CANARY-7F3A' : last.includes('17 + 25') ? '42' : 'You said: '+last;
                return { text, message: { role: 'assistant',content: text }, model, usage: { input:10,output:5 }, finish:'stop' };
            } },
            config: { networkInternalUrl:'http://fixture.invalid', console:{ clientId:'ai' },
                community:{ enabled:true, refreshMs:1000, canaryMaxAgeMs:21600000, spotRate:0, canaryTimeoutMs:5000, trustDays:7, dailyEarningCapMicro:1e8 } },
            clock: { now:()=>Date.parse('2026-11-06T12:00:00Z') }, random:()=>0, env:{}, tokens:{getToken:async()=> 'mounted-test-only'},
            log:{warn(){},error(){}},
            fetchImpl: async (url) => {
                const selectedUrl = new URL(url);
                if (selectedUrl.pathname === '/internal/identity/resolve') return json(200,{subject:{id:selectedUrl.searchParams.get('subject_id')}});
                assert.equal(selectedUrl.pathname, '/internal/ai/offers');
                return json(200,{offers:[offer]});
            },
        });
        assert.ok(await seller.verify((await seller.offers())[0], 'fixture-model'));
        const cases = [
            { tok:userToken('openvibe.ai'), principal:{type:'user',id:PERSON}, project:null },
            { tok:producer, principal:{type:'app',id:APP}, project:PRJ },
        ];
        const ids = [];
        for (const e of cases) {
            const response = e.project
                ? await chat(h, {tok:e.tok,headers:{'x-openvibe-community':'1'}})
                : await request(h.base,'POST','/api/v1/runs?wait=5000',{tok:e.tok,body:{
                    workflow:'ai.complete', options:{ community:true }, input:{messages:[{role:'user',content:'licensed catalog lesson'}]},
                }});
            assert.ok(response.status<300,response.text);
            if (!e.project) assert.equal(response.body.run.status,'succeeded',response.text);
            const id=e.project ? runIdOf(response) : response.body.run.id;
            assert.ok(id,response.text);
            ids.push(id);
            assert.deepEqual(selected.at(-1),{runId:id,projectId:e.project});
            const queue=await h.db.prepare('SELECT hold_id, status, receipt_binding FROM credit_settle_queue WHERE run_id = ?').get(id);
            const row=await h.db.prepare('SELECT settle_run_id,offer_id,earning_status,credits_micro,charge_id FROM community_usage WHERE settle_run_id = ?').get(id);
            assert.equal(queue.status,'sent');
            assert.equal(row.offer_id,offer.offer_id);
            assert.equal(row.earning_status,'spendable');
            assert.equal(Number(row.credits_micro),250);
            const paid=[...billing.settlements.values()].find(r=>r.hold_id===queue.hold_id);
            assert.deepEqual(paid.subject,e.principal);
            assert.equal(paid.project_id,e.project);
            assert.equal(row.charge_id,paid.journal_id);
        }
        assert.equal(new Set(ids).size,2);
        assert.equal(billing.settlements.size,2);
    } finally { await h.stop(); }
});

// AI#960 review of 9c579e99, point 2: a paid community answer measures no provider cost (its price is the seller's card), so
// the task and day totals of a person's yes counted nothing for it and the next run of the task got the whole cap again.
// Two runs of one task: each one's Balance debit is on the task, and the second run holds only what is left.
t.test('a service spending their Vibes on paid community answers counts each debit on the task cap, run after run', async () => {
    const billing = await fakeBilling();
    const owner = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
    const machine = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
    let seller;
    const community = {
        enabled: true,
        execute: (args) => seller.execute(args),
        markSpendable: (info) => seller.markSpendable(info),
        kudosBonus: (subject) => seller.kudosBonus(subject),
        queuePriority: (subject) => seller.queuePriority(subject),
    };
    const h = await boot({ env: brokeredEnv(billing, { AI_COMMUNITY: '1' }), community });
    try {
        const offer = {
            offer_id: 'ai:' + machine, machine_id: machine, owner, models: ['fixture-model'],
            hours: { start: '00:00', end: '23:59', tz: 'UTC' }, concurrency: 1, ready: true,
            price: { in_per_million: 10, out_per_million: 30 }, audience: 'everyone', health: { status: 'up' },
        };
        seller = require('../server/community').createCommunity({
            db: h.db,
            machines: { enabled: true, chat: async ({ model, messages }) => {
                const last = messages.at(-1).content;
                const text = last.includes('OPENVIBE-CANARY') ? 'OPENVIBE-CANARY-7F3A' : last.includes('17 + 25') ? '42' : 'You said: ' + last;
                return { text, message: { role: 'assistant', content: text }, model, usage: { input: 10, output: 5 }, finish: 'stop' };
            } },
            config: { networkInternalUrl: 'http://fixture.invalid', console: { clientId: 'ai' },
                community: { enabled: true, refreshMs: 1000, canaryMaxAgeMs: 21600000, spotRate: 0, canaryTimeoutMs: 5000, trustDays: 7, dailyEarningCapMicro: 1e8 } },
            clock: { now: () => Date.parse('2026-11-06T12:00:00Z') }, random: () => 0, env: {}, tokens: { getToken: async () => 'mounted-test-only' },
            log: { warn() {}, error() {} },
            fetchImpl: async (url) => {
                const u = new URL(url);
                if (u.pathname === '/internal/identity/resolve') return json(200, { subject: { id: u.searchParams.get('subject_id') } });
                return json(200, { offers: [offer] });
            },
        });
        assert.ok(await seller.verify((await seller.offers())[0], 'fixture-model'));
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 1 } })).status, 200);
        const CAP = 10000000n;   // 1 Vibe = $0.01
        const task = token('live', ALL);
        const jti = JSON.parse(Buffer.from(task.split('.')[1], 'base64url').toString()).jti;
        const run = () => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: task, body: {
            workflow: 'ai.complete', options: { community: true }, input: { messages: [{ role: 'user', content: 'licensed catalog lesson' }] },
            on_behalf_of: { type: 'user', id: PERSON }, pay: 'person' } });
        const holdsMade = () => billing.calls.filter((c) => c.path === '/internal/credits/holds');
        const debited = () => [...billing.settlements.values()].reduce((a, x) => a + BigInt(x.charge_nano_usd), 0n);

        const first = await run();
        assert.strictEqual(first.body.run.status, 'succeeded', first.text.slice(0, 300));
        const answeredBy = await h.db.prepare('SELECT provider_key, cost_usd FROM runs WHERE id = ?').get(first.body.run.id);
        assert.strictEqual(answeredBy.provider_key, `community:${machine}`, 'the paid community machine answered');
        const one = debited();
        assert.ok(one > 0n, 'their Balance was debited for the community answer');
        const afterOne = await h.spendConsents.taskSpent(jti, PERSON);
        assert.ok(afterOne >= one, `the task counts the ${one} nano-USD debit, not the answer's zero provider cost: ${afterOne}`);

        const second = await run();
        assert.strictEqual(second.body.run.status, 'succeeded', second.text.slice(0, 300));
        const held = holdsMade().map((c) => BigInt(String(c.body.max_nano_usd)));
        assert.strictEqual(held.length, 2);
        assert.ok(held[1] <= CAP - afterOne, `the second run holds only what is left of the cap: ${held[1]} of ${CAP - afterOne}`);
        const two = debited();
        assert.ok(two > one);
        const afterTwo = await h.spendConsents.taskSpent(jti, PERSON);
        assert.ok(afterTwo >= two, `both debits are on the task: ${afterTwo} for ${two}`);
        assert.strictEqual(await h.db.prepare('SELECT COUNT(*)::int AS n FROM spend_task_holds').get().then((x) => x.n), 0, 'no hold left behind');
    } finally { await h.stop(); }
});

// AI#960 review of 9c579e99, point 3: a live viewer reply pays only for accepted answers. A metered HTTP provider that marks
// its unusable reply synthetic measured tokens the run's own usage leaves out, yet the Balance session still settled them:
// the hold must go back, nothing charged, nothing on the task.
t.test('a metered viewer reply the provider marked synthetic and nothing accepted releases its hold and charges nothing', async () => {
    const billing = await fakeBilling();
    let replyText = 'Reply: NULL';
    const seam = await seamServer(() => ({ text: replyText, synthetic: true, model: 'viewer-m', usage: { input: 31, output: 2 } }));
    const h = await freshBootWith(billing);
    try {
        const made = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key: 'seam', kind: 'openai', base_url: seam.url, auth_mode: 'none', default_model: 'viewer-m', capabilities: ['chat', 'generate'],
            provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered' } });
        assert.ok(made.status < 300, made.text);
        // The registry's API does not offer the seam kind; a stored row is how the pool builds that adapter.
        await h.db.prepare("UPDATE providers SET kind = 'http' WHERE key = 'seam'").run();
        await h.registry.upsertModel({ provider_key: 'seam', model_key: 'viewer-m', type: 'chat', status: 'active',
            cost: { in_per_mtok: 1000, out_per_mtok: 2000, source: 'urn:openvibe:ai:test', verified_at: '2026-01-01' }, metadata: { rate_version: 'retail-1' } }, { actor: 'test' });
        const route = await request(h.base, 'POST', '/api/v1/routes/live.chat/versions', { tok: service, body: {
            primary: { provider: 'seam', model: 'viewer-m' }, fallbacks: [], timeout_ms: 5000 } });
        assert.ok(route.status < 300, route.text);
        const me = userToken('openvibe.ai');
        assert.strictEqual((await request(h.base, 'PUT', '/api/v1/me/spend/live', { tok: me, body: { task_cap_vibes: 50 } })).status, 200);
        const task = token('live', ALL);
        const jti = JSON.parse(Buffer.from(task.split('.')[1], 'base64url').toString()).jti;
        const r = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: task, body: {
            workflow: 'live.viewers.reply', input: { stable: 'roster', bot: 'goose', streamer_line: 'hey' },
            on_behalf_of: { type: 'user', id: PERSON }, pay: 'person' } });
        assert.ok(r.status < 300, r.text);
        assert.strictEqual(seam.calls, 1, 'the provider answered once');
        assert.strictEqual(r.body.run.status, 'failed', JSON.stringify(r.body.run).slice(0, 300));
        const holds = billing.calls.filter((c) => c.path === '/internal/credits/holds');
        assert.strictEqual(holds.length, 1, 'the run held their Balance');
        assert.deepStrictEqual(billing.calls.filter((c) => /\/settle$/.test(c.path)).map((c) => c.body.usage), [], 'no settle for usage nothing accepted');
        assert.strictEqual(billing.releases.length, 1, 'the hold went back');
        assert.strictEqual(billing.balance, 10_000_000_000n, 'nothing charged');
        assert.strictEqual(await h.spendConsents.taskSpent(jti, PERSON), 0n, 'nothing on the task');
        const queued = await h.db.prepare('SELECT COUNT(*)::int AS n FROM credit_settle_queue WHERE run_id = ?').get(r.body.run.id);
        assert.strictEqual(queued.n, 0, 'no settle staged for later either');

        // The twin path: an empty synthetic reply is a failed attempt in the pool (its spend kept on an error row), not an
        // answer the workflow refused. Nothing accepted there either.
        replyText = '';
        const empty = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: task, body: {
            workflow: 'live.viewers.reply', input: { stable: 'roster', bot: 'goose', streamer_line: 'hey again' },
            on_behalf_of: { type: 'user', id: PERSON }, pay: 'person' } });
        assert.ok(empty.status < 300, empty.text);
        assert.strictEqual(seam.calls, 2);
        assert.strictEqual(empty.body.run.status, 'failed', JSON.stringify(empty.body.run).slice(0, 300));
        assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, 2);
        assert.strictEqual(billing.calls.filter((c) => /\/settle$/.test(c.path)).length, 0, 'no settle for the empty synthetic reply');
        assert.strictEqual(billing.releases.length, 2, 'its hold went back too');
        assert.strictEqual(billing.balance, 10_000_000_000n);
        assert.strictEqual(await h.spendConsents.taskSpent(jti, PERSON), 0n);
    } finally { await h.stop(); await seam.close(); await billing.close(); }
});

t.run();
