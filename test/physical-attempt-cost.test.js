'use strict';
// Mounted AI with its actual router, real databases, and fixed fixture-only providers/Billing.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { randomBytes } = require('node:crypto');
const person = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7';
const { request, token, trimProviders, tmpDir, publicKey, silent, ALL } = require('./helpers');
const { load } = require('../server/config');
const { start } = require('../server');
const { testDb } = require('./db');
const service = token('actor', ALL);
const project = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const app = token('app', ['ai.app.run'], { sub: 'app:app_01JAB2C3D4E5F6G7H8J9K0MNPQ', actorType: 'app',
    ns: [project, `app.${project}.*`], extra: { project_id: project, env: 'production' } });
const billingUrl = 'http://127.0.0.1:7794';
const providerUrl = 'http://127.0.0.1:7795';
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const price = { in_per_mtok: 1, out_per_mtok: 2, cached_per_mtok: 0.5 };
const ok = (req, { text = 'ordinary answer', tier = 'standard', input = 18, output = 7, reasoning = 1, finish = 'stop' } = {}) => ({
    model: req.model, service_tier: tier, choices: [{ message: { role: 'assistant', content: text }, finish_reason: finish }],
    usage: { prompt_tokens: input, completion_tokens: output, completion_tokens_details: { reasoning_tokens: reasoning } },
});

async function main() {
    let h;
    const offers = new Map(), holds = [], paid = [], providerCalls = [], releaseCalls = [];
    const snapshot = () => ({ held: holds.length, paid: paid.length, called: providerCalls.length, released: releaseCalls.length });
    let settlementUnavailable = false;
    let onDebit;
    let modifiedOffer;
    let refuseBound = null;
    const commits = new Map();
    const fetchImpl = async (input, init = {}) => {
        const u = new URL(input);
        if (u.origin === billingUrl && u.pathname === '/oauth/token') {
            return json(200, { access_token: 'fixture-billing', token_type: 'Bearer', expires_in: 300, scope: new URLSearchParams(init.body).get('scope') });
        }
        if (u.origin === billingUrl) {
            const body = JSON.parse(init.body || '{}');
            if (u.pathname === '/internal/credits/holds') {
                if (body.max_nano_usd === refuseBound) return json(402, { code: 'billing.insufficient_funds', detail: 'fixture refusal' });
                const id = `hld_${String(holds.length + 1).padStart(26, '0')}`;
                holds.push({ id, ...body });
                return json(201, { hold_id: id, held_nano_usd: body.max_nano_usd, available_nano_usd: '1000000000', lease_expires_at: new Date(Date.now() + 300000).toISOString() });
            }
            if (/\/settle$/.test(u.pathname)) {
                paid.push({ hold: u.pathname.split('/')[4], ...body });
                const perM = body.retail.nano_usd_per_m;
                const charge = ['input', 'cached_read', 'cache_write', 'output'].reduce((n, key) =>
                    n + (BigInt(body.usage[key + '_tokens']) * BigInt(perM[key]) + 999999n) / 1000000n, 0n);
                const prior = commits.get(body.idempotency_key);
                if (prior != null) assert.equal(prior, String(charge), 'a retry cannot change a committed charge');
                commits.set(body.idempotency_key, String(charge));
                if (onDebit) await onDebit(paid.at(-1).hold);
                if (settlementUnavailable) return json(503, { code: 'billing.fixture_unavailable' });
                return json(201, { charge_nano_usd: String(charge), released_nano_usd: '0', journal_id: 'fixture', shortfall_nano_usd: '0' });
            }
            if (/\/release$/.test(u.pathname)) {
                releaseCalls.push(body);
                return json(200, { hold_id: u.pathname.split('/')[4], released_nano_usd: '0' });
            }
            if (u.pathname.startsWith('/internal/credits/prices/')) return json(404, { code: 'fixture_unavailable' });
            return json(404, { code: 'fixture_not_found' });
        }
        if (u.origin !== providerUrl) return json(503, { error: { message: 'all other network disabled in fixture' } });
        const m = /^\/([^/]+)\/v1\/chat\/completions$/.exec(u.pathname);
        assert.ok(m, u.pathname);
        const spec = offers.get(m[1]);
        const body = JSON.parse(init.body);
        providerCalls.push({ key: m[1], body });
        if (init.redirect === 'error') {
            const attempt = await h.db.prepare(`SELECT state, reserved_nano, billing_hold_id FROM ai_physical_attempts
                WHERE provider_key = ? AND model_key = ? AND state = 'dispatched'`).get(m[1], body.model);
            assert.ok(attempt, 'the real provider request is preceded by a persisted dispatch');
            if (Number(attempt.reserved_nano) > 0) {
                assert.equal(holds.at(-1)?.id, attempt.billing_hold_id, 'the real Balance hold already exists at HTTP dispatch');
                assert.equal(holds.at(-1)?.max_nano_usd, String(attempt.reserved_nano), 'hold is the full high-tier bound');
            }
        }
        return spec.answer(body, h, init);
    };
    let machineCalls = 0;
    const machineModels = { chat: async () => {
        machineCalls++;
        return { text: 'machine answer', model: 'fixture-local', usage: { input: 1, output: 1 } };
    } };
    const env = { AI_CREDENTIALS_KEY: randomBytes(32).toString('hex'), AI_LOCAL_LLM_MACHINE: 'dev_01M78BBJ86HVWY7Y66DJ394GZC', AI_LOCAL_LLM_MACHINE_SUBJECT: person,
        AI_LOCAL_LLM_MACHINE_MODEL: 'fixture-local', AI_PHYSICAL_ATTEMPT_CAP: '1', AI_CREDITS: '1', AI_MODEL_CATALOG: '1', AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        AI_GOVERN_TIERS: '1', AI_GOVERN_POLICY_JSON: JSON.stringify({ 'ai-token': { free: {} }, 'ai-usd': { free: {} } }),
        OV_BILLING_INTERNAL_URL: billingUrl, OV_NETWORK_INTERNAL_URL: billingUrl,
        OV_OAUTH_CLIENT_ID: 'ai', OV_OAUTH_CLIENT_SECRET: 'fixture', USAGE_SAMPLES: 'off' };
    // A direct migrated fixture, then exactly one genuine listening AI process. Don't
    // require the separate provider-registry seed snapshot just to construct a test route.
    const fixture = await testDb();
    const mode = { NODE_ENV: 'test', PORT: '0', OV_NETWORK_PUBLIC_KEY: publicKey, AI_QUOTA_SERVICE_RPM: '0',
        AI_QUOTA_SERVICE_RPD: '0', AI_MEDIA_ANALYSIS_DIR: path.join(tmpDir(), 'media'), ...env };
    try {
        // Keep emitted usage events in the fixture outbox for inspection.
        require('../server/events').init(fixture.db, { eventsUrl: billingUrl, networkUrl: billingUrl, clientSecret: 'fixture', fetchImpl, log: silent });
        h = await start({ config: load(mode), env: mode, db: fixture.db, machineModels, fetchImpl,
            credentialFetch: async () => json(200, { data: [{ id: 'fixture-model' }] }), log: silent });
    } catch (err) {
        await fixture.close();
        throw err;
    }
    h.base = 'http://127.0.0.1:' + h.server.address().port;
    await trimProviders(h, ['openvibe']);
    const define = async (key, options = {}) => {
        const model = options.model || `fixture-${key}`;
        const spec = { model, answer: options.answer || (req => json(200, ok(req))) };
        offers.set(key, spec);
        const a = await request(h.base, 'POST', '/api/v1/providers', { tok: service, body: {
            key, kind: 'openai', base_url: `${providerUrl}/${key}/v1`, auth_mode: 'none', default_model: model,
            capabilities: ['chat'], provider_access: 'OWN_DEPLOYMENT', billing_profile: 'metered',
            metadata: { ...(options.metadata || {}), ...(options.tierRates ? { tier_rates: options.tierRates } : {}) },
        } });
        assert.ok(a.status < 300, a.text);
        const b = await request(h.base, 'POST', '/api/v1/models', { tok: service, body: {
            provider_key: key, model_key: model, type: 'chat', context_window: options.context || 2048, cost: options.cost || price,
            metadata: { rate_version: 'fixture-existing-table-v1', ...(options.modelMetadata || {}), ...(options.retail ? { owner_override: { cost: options.retail } } : {}), ...(options.attested !== false ? {
                physical_meter: { protocol: 'openai-text-v1', request_fee: false, tiers: options.tiers || ['standard'] },
            } : {}) },
        } });
        assert.ok(b.status < 300, b.text);
        return { provider: key, model };
    };
    const pin = async (...list) => {
        const a = await request(h.base, 'POST', '/api/v1/routes/default.chat/versions', { tok: service,
            body: { primary: list[0], fallbacks: list.slice(1), timeout_ms: 5000 } });
        assert.ok(a.status < 300, a.text);
    };
    const post = (params = {}, headers = {}, path = '/v1/chat/completions/capped', tok = app) =>
        request(h.base, 'POST', path, { tok, headers, body: { messages: [{ role: 'user', content: 'Write a polite greeting.' }],
            max_tokens: 8, ...params } });
    const runId = r => r.headers.get('x-openvibe-run-id');
    const summary = r => JSON.parse(r.headers.get('x-openvibe-physical-cost'));
    const usageEvent = async id => (await h.db.prepare(`SELECT envelope->'payload' AS payload FROM event_outbox
        WHERE envelope->>'event_type' = 'ai.call.recorded' AND envelope->'subject'->>'id' = ?`).get(id)).payload;
    const attempts = (r) => h.db.prepare('SELECT * FROM ai_physical_attempts WHERE run_id = ? ORDER BY seq').all(runId(r));
    const check = async (name, cb) => {
        try { await cb(); console.log('PASS', name); }
        catch (err) { failures.push(name); console.error('FAIL', name, err); }
    };
    const failures = [];
    try {
        await check('settle both real reasoning requests, each with its own highest-tier hold', async () => {
            let i = 0;
            await pin(await define('reason', { model: 'gpt-5-mini', tiers: ['standard', 'flex', 'priority'], tierRates: { flex: 0.5, priority: 2 },
                answer: req => json(200, ++i === 1 ? ok(req, { text: '', output: 121, reasoning: 121, finish: 'length' }) : ok(req, { tier: 'flex' })) }));
            const before = snapshot();
            const headers = { 'Idempotency-Key': 'physical-fixture-reason' };
            const r = await post({ max_cost_usd: '0.060', max_tokens: 1 }, headers);
            assert.equal(r.status, 200, r.text);
            const rows = await attempts(r);
            assert.deepEqual(providerCalls.slice(before.called).map(x => x.body.max_completion_tokens), [4352, 12544]);
            assert.deepEqual(holds.slice(before.held).map(x => x.max_nano_usd), ['21504000', '54272000']);
            assert.deepEqual(paid.slice(before.paid).map(x => x.usage.output_tokens), [121, 7]);
            assert.equal(new Set(paid.slice(before.paid).map(x => x.idempotency_key)).size, 2);
            assert.deepEqual(rows.map(x => [x.state, x.actual_tier, String(x.actual_nano)]), [['settled', 'standard', '260000'], ['settled', 'flex', '16000']]);
            assert.equal(summary(r).spent_nano_usd, '276000');
            assert.equal(r.body.usage.completion_tokens, 128);
            assert.equal(r.body.usage.prompt_tokens, 36);
            assert.equal(r.body.x_openvibe.physical_cost.attempts, 2);
            assert.equal((await post({ max_cost_usd: '0.060', max_tokens: 1 }, headers)).headers.get('x-openvibe-replayed'), '1');
            assert.equal(snapshot().called, before.called + 2, 'idempotency replay sends nothing');
            assert.equal((await post({ max_cost_usd: '0.060', max_tokens: 1 }, headers, '/v1/chat/completions')).status, 409, 'ordinary and capped requests cannot alias');
            const event = await usageEvent(runId(r));
            assert.deepEqual([event.output, event.reasoning], [6, 122]);
        });
        await check('a reasoning retry that grew at the wire is stopped without a second request', async () => {
            await pin({ provider: 'reason', model: 'gpt-5-mini' });
            offers.get('reason').answer = req => json(200, ok(req, { text: '', output: 121, reasoning: 121, finish: 'length' }));
            const before = snapshot();
            const r = await post({ max_cost_usd: '0.03', max_tokens: 1 });
            assert.equal(r.status, 402, r.text);
            assert.equal(r.body.error.code, 'billing.physical_cap');
            assert.equal(snapshot().called, before.called + 1);
            assert.equal(snapshot().held, before.held + 1);
            assert.equal(summary(r).spent_nano_usd, '260000');
        });
        await check('a failed capped run is not recovered with fresh input as an uncapped provider request', async () => {
            // Main's fresh-input recovery (#974) replays a run that kept no input; a capped completion keeps none, so
            // its own refusal must come first, or the replay would reach the provider without the physical cap.
            const create = h.runs.create;
            let input;
            h.runs.create = (body, ...rest) => { input = body.input; return create(body, ...rest); };
            let r;
            try { r = await post({ max_cost_usd: '0.03', max_tokens: 1 }); } finally { h.runs.create = create; }
            assert.equal(r.body.error?.code, 'billing.physical_cap', r.text);
            const row = await h.db.prepare('SELECT status, options FROM runs WHERE id = ?').get(runId(r));
            const opts = typeof row.options === 'string' ? JSON.parse(row.options) : row.options;
            assert.equal(row.status, 'failed');
            assert.equal(opts.input_retained, false, 'a capped completion keeps no input, so only fresh-input recovery could replay it');
            assert.ok(opts.input_binding && input, 'the fresh input below is the one the run was bound to');
            const before = snapshot();
            const again = await request(h.base, 'POST', `/api/v1/runs/${runId(r)}/retry`, { tok: service, body: { input } });
            assert.equal(again.status, 409, again.text);
            assert.equal(again.body.code, 'run.not_retryable', again.text);
            assert.deepEqual(snapshot(), before, 'no hold, provider request, settle or release');
            assert.equal((await h.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE retry_of = ?').get(runId(r))).n * 1, 0, 'no recovery run');
        });
        await check('a failed paid retry debits the task and daily consent before another request', async () => {
            const jti = JSON.parse(Buffer.from(service.split('.')[1], 'base64url')).jti;
            await h.spendConsents.put(person, 'actor', { task_cap_vibes: 3, day_cap_vibes: 3 });
            // Leave just enough for the first 21,504,000-nano hold. Its actual
            // debit makes an identical hold too large for the next request.
            await h.spendConsents.addTaskSpend(jti, person, 'actor', 0.008);
            const prior = await h.spendConsents.taskSpent(jti, person);
            const params = { max_cost_usd: '1', max_tokens: 1, x_openvibe: { on_behalf_of: { type: 'user', id: person } } };
            const ask = () => post(params, { 'x-openvibe-pay': 'person' }, undefined, service);
            const first = await ask();
            assert.equal(first.body.error?.code, 'billing.physical_cap', first.text);
            assert.equal(summary(first).spent_nano_usd, '260000');
            assert.equal(await h.spendConsents.taskSpent(jti, person), prior + 260000n);
            assert.equal(await h.spendConsents.daySpent(person, 'actor'), prior + 260000n);
            const before = snapshot();
            const next = await ask();
            assert.equal(next.body.error?.code, 'billing.physical_cap', next.text);
            assert.equal(summary(next).cap, String(30000000n - prior - 260000n));
            assert.deepEqual(snapshot(), before);
        });
        await check('managed admission applies with a stored personal key', async () => {
            const stored = await request(h.base, 'PUT', '/api/v1/me/credentials/openai', {
                tok: token('person', ALL, { sub: person, actorType: 'user' }),
                body: { provider: 'openai', key: randomBytes(24).toString('hex') },
            });
            assert.equal(stored.status, 200);
            const quota = { scope_type: 'global', scope_id: '*', window: 'day', max_requests: 0 };
            await h.quotas.upsert(quota);
            const before = snapshot();
            const admit = h.tiers.admit;
            let admissions = 0;
            h.tiers.admit = (...args) => { admissions++; return admit(...args); };
            try {
                const r = await post({ max_cost_usd: '0.03', on_behalf_of: { type: 'user', id: person } },
                    { 'x-openvibe-pay': 'person' }, undefined, service);
                assert.equal(r.status, 429, r.text);
                assert.equal(r.body.error.code, 'quota.exceeded');
                assert.equal(admissions, 1);
                assert.deepEqual(snapshot(), before);
            } finally {
                h.tiers.admit = admit;
                await h.quotas.upsert({ ...quota, status: 'disabled' });
            }
        });
        await check('managed admission applies when the person allowed this service their key', async () => {
            // Since main's L55 C3 a service uses a person's key only with their grant; a capped run still never does.
            const allowed = await request(h.base, 'PUT', '/api/v1/me/key-apps/actor', {
                tok: token('person', ALL, { sub: person, actorType: 'user' }), body: { provider: 'openai' } });
            assert.equal(allowed.status, 200, allowed.text);
            const quota = { scope_type: 'global', scope_id: '*', window: 'day', max_requests: 0 };
            await h.quotas.upsert(quota);
            const before = snapshot();
            const admit = h.tiers.admit;
            let admissions = 0;
            h.tiers.admit = (...args) => { admissions++; return admit(...args); };
            try {
                const r = await post({ max_cost_usd: '0.03', on_behalf_of: { type: 'user', id: person } },
                    { 'x-openvibe-pay': 'person' }, undefined, service);
                assert.equal(r.status, 429, r.text);
                assert.equal(r.body.error.code, 'quota.exceeded');
                assert.equal(admissions, 1);
                assert.deepEqual(snapshot(), before);
            } finally {
                h.tiers.admit = admit;
                await h.quotas.upsert({ ...quota, status: 'disabled' });
                await request(h.base, 'DELETE', '/api/v1/me/key-apps/actor', { tok: token('person', ALL, { sub: person, actorType: 'user' }) });
            }
        });
        await check('a configured Link adapter never receives a capped prompt', async () => {
            await pin(await define('local'));
            assert.ok((await h.pool.adapter('local')).adapter.machine);
            const before = snapshot();
            const r = await post({ max_cost_usd: '1' });
            assert.equal(machineCalls, 0);
            assert.equal(r.body.error?.code, 'billing.physical_rate_unavailable', r.text);
            assert.deepEqual(snapshot(), before);
        });
        await check('a capped request on the host local model sends nothing and counts no local model call', async () => {
            // Main's local model share (#1005) counts a call only when one is sent to the model. The capped refusal
            // takes the local slot's ticket and gives it back unsent: the caller holds the slot, never a call.
            await pin(await define('hostlocal', { metadata: { local: true } }));
            const before = snapshot();
            const r = await post({ max_cost_usd: '1' });
            assert.equal(r.body.error?.code, 'billing.physical_rate_unavailable', r.text);
            assert.deepEqual(snapshot(), before);
            const shared = h.pool.localShare();
            assert.ok(shared.some(row => row.caller === 'app'), JSON.stringify(shared));
            assert.ok(shared.every(row => row.calls === 0), JSON.stringify(shared));
        });
        await check('a 400-nano charge survives usage event publication', async () => {
            await pin(await define('tiny', { cost: { in_per_mtok: 0, cached_per_mtok: 0, out_per_mtok: 0.1 },
                answer: req => json(200, ok(req, { output: 4 })) }));
            const r = await post({ max_cost_usd: '0.001' });
            assert.equal(r.status, 200, r.text);
            assert.equal(summary(r).spent_nano_usd, '400');
            assert.equal((await usageEvent(runId(r))).charged_usd, 0.0000004);
        });
        await check('two measured models keep the exact ledger charge in the usage event', async () => {
            // Main's per-call money (a run whose measured calls ran on two models) rounds to the micro-dollar; a capped
            // run's record still carries exactly what its attempt ledger settled.
            const tiny = { in_per_mtok: 0, cached_per_mtok: 0, out_per_mtok: 0.1 };
            const failing = await define('tiny-500', { cost: tiny, answer: req => json(500, { error: { message: 'fixture failure' }, ...ok(req, { output: 4 }) }) });
            const answering = await define('tiny-ok', { cost: tiny, answer: req => json(200, ok(req, { output: 4 })) });
            await pin(failing, answering);
            const r = await post({ max_cost_usd: '0.001' });
            assert.equal(r.status, 200, r.text);
            assert.deepEqual((await attempts(r)).map(a => [a.provider_key, a.state, String(a.actual_nano)]),
                [['tiny-500', 'settled', '400'], ['tiny-ok', 'settled', '400']]);
            assert.equal(summary(r).spent_nano_usd, '800');
            assert.equal((await usageEvent(runId(r))).charged_usd, 0.0000008);
        });
        await check('a capped run cannot buy advisor calls outside max_cost_usd', async () => {
            await pin({ provider: 'tiny', model: 'fixture-tiny' });
            const before = snapshot();
            const routed = await post({ max_cost_usd: '0.001', advisor: true });
            assert.equal(routed.status, 400, routed.text);
            assert.equal(routed.body.error.code, 'input.invalid');
            await assert.rejects(h.runs.create({ workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hi' }], max_cost_usd: '0.001' },
                advisor: true }, { kind: 'service', sub: 'svc:actor', subject: { type: 'service', id: 'actor' }, ns: ['*'] }, { strictCost: true }),
            err => err.status === 422 && err.code === 'input.invalid' && /advisor/.test(err.message));
            assert.deepEqual(snapshot(), before, 'no hold and no provider request');
            const r = await post({ max_cost_usd: '0.001' });
            assert.equal(r.status, 200, r.text);
            // A capped row that carries an advisor policy (written before this refusal existed) still cannot spend on advice.
            const row = await h.db.prepare('SELECT options FROM runs WHERE id = ?').get(runId(r));
            await h.db.prepare('UPDATE runs SET options = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.options),
                advisor_policy: { enabled: true, max_uses: 3, max_words: 100, effort: 'high' } }), runId(r));
            const mid = snapshot();
            const advice = await request(h.base, 'POST', `/api/v1/runs/${runId(r)}/advice`, { tok: app,
                body: { transcript: [{ role: 'user', content: 'Write a polite greeting.' }], question: 'What next?' } });
            assert.equal(advice.status, 409, advice.text);
            assert.equal(advice.body.code, 'advisor.not_enabled');
            assert.deepEqual(snapshot(), mid, 'advice sends nothing and holds nothing');
        });
        for (const host of ['api.openvibe.exchange', 'ai.openvibe.services']) {
            await check(host + ' proxies the exact capped POST with the ordinary admission controls', async () => {
                const conf = fs.readFileSync(path.join(__dirname, '../deploy/nginx', host + '.conf'), 'utf8');
                const location = route => conf.split('location = ' + route + ' {')[1]?.split('\n    }')[0].trim();
                const ordinary = location('/v1/chat/completions');
                assert.match(ordinary, /limit_except POST/);
                assert.equal(location('/v1/chat/completions/capped'), ordinary);
            });
        }
        await check('Flex refusal and standard fallback reserve separately at the highest possible tier', async () => {
            let sent = 0;
            await pin(await define('flex', { tiers: ['standard', 'flex', 'priority'], tierRates: { flex: 0.5, priority: 2 }, answer: req => {
                if (++sent === 1) return json(429, { ...ok(req, { tier: 'flex', input: 0, output: 0, reasoning: 0 }),
                    error: { code: 'resource_unavailable', message: 'Flex service tier has no capacity' } });
                return json(200, ok(req, { tier: 'standard' }));
            } }));
            const before = snapshot();
            const r = await post({ max_cost_usd: '0.008256', service_tier: 'flex' });
            assert.equal(r.status, 200, r.text);
            assert.deepEqual(providerCalls.slice(before.called).map(x => x.body.service_tier ?? 'standard'), ['flex', 'standard']);
            assert.deepEqual(holds.slice(before.held).map(x => x.max_nano_usd), ['4128000', '4128000']);
            assert.deepEqual((await attempts(r)).map(x => [x.requested_tier, x.actual_tier, String(x.actual_nano)]),
                [['flex', 'flex', '0'], ['standard', 'standard', '32000']]);
        });
        await check('a refused Balance hold releases its reservation before trying the cheaper funded offer', async () => {
            const first = await define('unfunded', { cost: { in_per_mtok: 2, out_per_mtok: 3, cached_per_mtok: 1 } });
            const second = await define('funded');
            await pin(first, second);
            refuseBound = '4120000';
            const before = snapshot();
            try {
                const r = await post({ max_cost_usd: '0.004120' });
                assert.equal(r.status, 200, r.text);
                assert.deepEqual(providerCalls.slice(before.called).map(x => x.key), ['funded']);
                assert.deepEqual((await attempts(r)).map(x => x.state), ['released', 'settled']);
                assert.equal(summary(r).held_nano_usd, '0');
            } finally { refuseBound = null; }
        });
        await check('a missing meter and an expensive offer are skipped before a priced exact fit', async () => {
            const unknown = await define('unknown', { cost: { in_per_mtok: 1, out_per_mtok: 0 } });
            const costly = await define('costly', { cost: { in_per_mtok: 2, out_per_mtok: 3, cached_per_mtok: 1 } });
            const cheap = await define('cheap');
            await pin(unknown, costly, cheap);
            const before = snapshot();
            const r = await post({ max_cost_usd: '0.002064' });
            assert.equal(r.status, 200, r.text);
            assert.deepEqual(providerCalls.slice(before.called).map(x => x.key), ['cheap']);
            assert.equal(holds.at(-1).max_nano_usd, '2064000');
            assert.equal((await attempts(r)).length, 1);
            // Main's rule (#995): every attempt names its offer by the router's stable 'provider:model', a physical skip too.
            const run = await h.runs.get(runId(r));
            assert.deepEqual(run.explain.attempts.map(a => [a.offer, a.status, a.error]), [
                ['unknown:fixture-unknown', 'skipped', 'billing.physical_rate_unavailable'],
                ['costly:fixture-costly', 'skipped', 'billing.physical_cap'],
                ['cheap:fixture-cheap', 'ok', null],
            ]);
        });
        await check('a priced zero is not the same as unknown or a legacy default', async () => {
            const noProof = await define('noproof', { attested: false });
            await pin(noProof);
            const before = snapshot();
            const refused = await post({ max_cost_usd: '0' });
            assert.equal(refused.status, 402, refused.text);
            assert.equal(refused.body.error.code, 'billing.physical_rate_unavailable');
            assert.deepEqual(snapshot(), before);
            const legacy = await post({}, {}, '/v1/chat/completions');
            assert.equal(legacy.status, 200, legacy.text);
            assert.equal(providerCalls.at(-1).key, 'noproof');
            const zero = await define('zero', { cost: { in_per_mtok: 0, out_per_mtok: 0, cached_per_mtok: 0 } });
            await pin(zero);
            const prior = snapshot();
            const response = await post({ max_cost_usd: '0' });
            assert.equal(response.status, 200, response.text);
            assert.equal(summary(response).spent_nano_usd, '0');
            assert.equal(snapshot().held, prior.held);
            assert.deepEqual((await attempts(response)).map(r => [r.state, String(r.actual_nano)]), [['settled', '0']]);
        });
        await check('zero supply with a retail override needs room and a funded hold before dispatch', async () => {
            await pin(await define('zero-supply', { cost: { in_per_mtok: 0, out_per_mtok: 0, cached_per_mtok: 0 }, retail: price }));
            const before = snapshot();
            const refused = await post({ max_cost_usd: '0' });
            assert.equal(refused.body.error?.code, 'billing.physical_cap');
            assert.deepEqual(snapshot(), before);
            const funded = await post({ max_cost_usd: '0.002064' });
            assert.equal(funded.status, 200, funded.text);
            const [row] = await attempts(funded);
            assert.deepEqual([String(row.supply_nano), String(row.actual_nano)], ['0', '32000']);
            assert.equal(holds.at(-1).max_nano_usd, '2064000');
            assert.equal(commits.get(paid.at(-1).idempotency_key), '32000');
            assert.equal(summary(funded).spent_nano_usd, '32000');
        });
        for (const [key, name, amend] of [
            ['cache-unknown', 'conflicting cache counters', payload => Object.assign(payload.usage, {
                prompt_tokens_details: { cached_tokens: 4 }, prompt_cache_hit_tokens: 18, prompt_cache_miss_tokens: 0,
            })],
            ['tier-unknown', 'an ambiguous returned tier', payload => { payload.service_tier = 'auto'; }],
        ]) {
            await check('hold the full liability for ' + name, async () => {
                await pin(await define(key, {
                    tiers: ['standard', 'priority'], tierRates: { priority: 2 },
                    answer: req => { const payload = ok(req); amend(payload); return json(200, payload); },
                }));
                const before = snapshot();
                const r = await post({ max_cost_usd: '0.004128' });
                assert.equal(r.body.error?.code, 'billing.charge_unknown');
                const [row] = await attempts(r);
                assert.equal(row.state, 'unknown');
                assert.equal(row.actual_nano, null);
                assert.equal(summary(r).held_nano_usd, '4128000');
                assert.deepEqual(snapshot(), { ...before, held: before.held + 1, called: before.called + 1 });
            });
        }
        for (const local of [true, false]) {
            await check('cancellation after debit reconciles usage with ' + (local ? 'local abort' : 'a concurrent database cancellation'), async () => {
                await pin(await define(local ? 'cancel-local' : 'cancel-remote', {
                    tiers: ['standard', 'priority'], tierRates: { priority: 2 },
                    answer: (req, _h, init) => {
                        wire = init.signal;
                        const payload = ok(req, { tier: 'priority' });
                        payload.usage.prompt_tokens_details = { cached_tokens: 4 };
                        payload.usage.prompt_cache_hit_tokens = 4;
                        payload.usage.prompt_cache_miss_tokens = 14;
                        return json(200, payload);
                    },
                }));
                let cancelledRun;
                let cancelling = null;
                let wire = null;
                onDebit = async holdId => {
                    const { run_id: id } = await h.db.prepare('SELECT run_id FROM ai_physical_attempts WHERE billing_hold_id = ?').get(holdId);
                    if (local) {
                        // Main's cancel rule: the active worker owns the measured attempts, so a cancel aborts it and
                        // answers once the worker has committed. Billing's reply waits only until the worker is aborted.
                        cancelling = request(h.base, 'POST', `/api/v1/runs/${id}/cancel`, { tok: service });
                        if (!wire.aborted) await new Promise(resolve => wire.addEventListener('abort', resolve, { once: true }));
                    } else {
                        // A second worker can commit cancellation without aborting this worker's controller.
                        await h.db.prepare("UPDATE runs SET status = 'cancelled', error_code = 'run.cancelled', finished_at = ? WHERE id = ? AND status = 'running'")
                            .run(new Date().toISOString(), id);
                        cancelledRun = await h.runs.get(id);
                    }
                };
                const before = snapshot();
                let r;
                try { r = await post({ max_cost_usd: '0.004128' }); } finally { onDebit = null; }
                if (local) {
                    const cancel = await cancelling;
                    assert.equal(cancel.status, 200, cancel.text);
                    cancelledRun = cancel.body.run;
                    assert.equal(cancelledRun.status, 'cancelled');
                }
                assert.equal(r.body.error?.code, 'run.cancelled');
                const run = await h.runs.get(runId(r));
                assert.equal(run.finished_at, cancelledRun.finished_at);
                assert.equal(run.status, 'cancelled');
                assert.equal(run.output, null);
                assert.deepEqual([run.usage.cost_usd, run.usage.tokens_in, run.usage.tokens_out, run.usage.attempts], [0.000060, 18, 7, 1]);
                assert.equal(cancelledRun.usage.cost_usd, run.usage.cost_usd, 'the debit is visible before finalization resumes');
                assert.deepEqual(run.explain.physical_cost, summary(r));
                assert.equal(summary(r).spent_nano_usd, '60000');
                const receipt = await h.db.prepare('SELECT body FROM ai_receipts WHERE run_id = ?').get(run.id);
                assert.equal(receipt.body.cost_usd, run.usage.cost_usd);
                assert.equal(receipt.body.attempts, 1);
                assert.equal(receipt.body.usage.tokens_in, 18);
                assert.equal(receipt.body.usage.tokens_out, 6);
                assert.equal(receipt.body.usage.tokens_reasoning, 1);
                const { payload } = await h.db.prepare(`SELECT envelope->'payload' AS payload FROM event_outbox
                    WHERE envelope->>'event_type' = 'ai.call.recorded' AND envelope->'subject'->>'id' = ?`).get(run.id);
                assert.deepEqual([payload.outcome, payload.charged_usd, payload.input, payload.cache_read, payload.output, payload.reasoning, payload.attempts],
                    ['cancelled', run.usage.cost_usd, 14, 4, 6, 1, 1]);
                assert.deepEqual(snapshot(), { ...before, held: before.held + 1, called: before.called + 1, paid: before.paid + 1 });
            });
        }
        await check('a time/response-uncertain first attempt holds its budget and cannot dispatch an over-cap fallback', async () => {
            const unsure = await define('unsure', { answer: () => json(503, { error: { message: 'outcome unknown' } }) });
            const backup = await define('backup');
            await pin(unsure, backup);
            const before = snapshot();
            const response = await post({ max_cost_usd: '0.002064' });
            assert.equal(response.status, 402, response.text);
            assert.equal(response.body.error.code, 'billing.physical_cap');
            assert.deepEqual(providerCalls.slice(before.called).map(x => x.key), ['unsure']);
            const [row] = await attempts(response);
            assert.equal(row.state, 'unknown');
            assert.equal(row.actual_nano, null);
            assert.equal(summary(response).held_nano_usd, '2064000');
            assert.equal(snapshot().released, before.released);
            assert.equal(snapshot().paid, before.paid);
        });
        await check('a changed table cannot replace the in-flight attempt tariff; an unknown answering tier is held', async () => {
            modifiedOffer = await define('versioned', { answer: async req => {
                await h.db.prepare('UPDATE models SET cost_out_per_mtok = 10 WHERE provider_key = ?').run('versioned');
                return json(200, ok(req));
            } });
            await pin(modifiedOffer);
            const base = await post({ max_cost_usd: '0.002064' });
            assert.equal(base.status, 200, base.text);
            const [prior] = await attempts(base);
            assert.equal(String(prior.actual_nano), '32000');
            assert.equal(prior.tariff.tiers.standard.supply.output, '2000000000');
            offers.get('versioned').answer = req => json(200, ok(req, { tier: 'priority' }));
            const next = await post({ max_cost_usd: '0.002128' });
            assert.equal(next.status, 503, next.text);
            assert.equal(next.body.error.code, 'billing.charge_unknown');
            const [row] = await attempts(next);
            assert.equal(row.state, 'unknown');
            assert.equal(row.tariff.tiers.standard.supply.output, '10000000000');
            assert.notEqual(row.tariff.version, prior.tariff.version);
        });
        await check('a gateway model whose own access evidence is withdrawn gets no further capped request', async () => {
            // Main's rule (#1060): a gateway's agreement is not every model's, so its model is resold only with its own
            // evidence. The capped ledger re-reads the offer on every wire attempt; the reasoning retry is one.
            let i = 0;
            const gateway = await define('gateway', { model: 'gpt-5-mini', metadata: { access_per_model: true },
                modelMetadata: { access_evidence: { source: 'https://example.com/terms/gpt-5-mini', checked: '2026-01-05' } },
                answer: async req => {
                    if (++i > 1) return json(200, ok(req));
                    const row = await h.db.prepare('SELECT metadata FROM models WHERE provider_key = ?').get('gateway');
                    const meta = JSON.parse(row.metadata);
                    delete meta.access_evidence;
                    await h.db.prepare('UPDATE models SET metadata = ? WHERE provider_key = ?').run(JSON.stringify(meta), 'gateway');
                    return json(200, ok(req, { text: '', output: 121, reasoning: 121, finish: 'length' }));
                } });
            await pin(gateway);
            const before = snapshot();
            const r = await post({ max_cost_usd: '0.060', max_tokens: 1 });
            assert.equal(r.status, 402, r.text);
            assert.equal(r.body.error.code, 'billing.physical_rate_unavailable');
            assert.deepEqual(providerCalls.slice(before.called).map(x => x.key), ['gateway'], 'no request after the evidence went');
            assert.deepEqual((await attempts(r)).map(a => a.state), ['settled'], 'the answered attempt is still charged');
            assert.equal(snapshot().paid, before.paid + 1);
        });
        await check('charged result is durable and does not get another provider when Billing acknowledgement is lost', async () => {
            const paidOffer = await define('outbox');
            await pin(paidOffer);
            const before = snapshot();
            settlementUnavailable = true;
            try {
                const r = await post({ max_cost_usd: '0.002064' });
                assert.equal(r.status, 503, r.text);
                assert.equal(r.body.error.code, 'billing.physical_settlement_pending');
                assert.equal(snapshot().called, before.called + 1);
                assert.equal((await attempts(r))[0].state, 'settled');
                assert.equal(summary(r).spent_nano_usd, '32000');
                const pending = await h.db.prepare('SELECT id, status FROM credit_settle_queue WHERE id = ?').get(`ai-settle:${runId(r)}:physical:1`);
                assert.equal(pending?.status, 'queued', 'this exact failed Balance report is kept for idempotent retry');
            } finally { settlementUnavailable = false; }
            const bill = paid.at(-1);
            const committed = commits.size;
            const drained = await h.credits.drainSettlements({ force: true });
            assert.equal(drained.sent, 1);
            assert.equal(paid.at(-1).idempotency_key, bill.idempotency_key);
            assert.equal(commits.size, committed, 'an already committed charge is not paid again after lost acknowledgement');
        });
        await check('a capped attempt on a slow offer is never cut for the next offer: it keeps its time and settles', async () => {
            // Main's rule (#1083, #1086): a person who waits gets the next model once an offer is measured slow, but only
            // when the next offer would really be called, and a hook that holds money inside the attempt cannot be asked
            // ahead. The capped ledger is one: the next attempt needs its own tariff and reserve against what is left of
            // max_cost_usd, and a cut attempt's reserve stays held as unknown. So no cut is armed and the slow one answers.
            const LIMIT = 4321;
            const slowOffer = await define('slowcap');
            const next = await define('nextcap');
            await pin(slowOffer, next);
            const route = await h.registry.resolveRoute('default.chat');
            const realNow = Date.now, realSetTimeout = global.setTimeout, limitWas = h.config.routing.firstAnswerMs;
            let skew = 0, fire = null;
            Date.now = () => realNow() + skew;
            h.config.routing.firstAnswerMs = LIMIT;
            // This is about the cut, not the order: a slow offer stays first here (providers/slow-offers.js createRouteSpeed).
            const pauseWas = h.config.routing.stepBackPauseMs;
            h.config.routing.stepBackPauseMs = 0;
            try {
                // Measured slow: four ordinary answers that each took (by the clock) longer than the limit.
                offers.get('slowcap').answer = req => { skew += 2 * LIMIT; return json(200, ok(req)); };
                for (let i = 0; i < 4; i++) {
                    const out = await h.pool.execute(route, 'complete', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 8 }, { routeKey: route.key, latencyClass: 'interactive' });
                    assert.equal(out.provider, 'slowcap');
                }
                // The capped attempt: dispatched, 200 headers; a first-answer limit armed for it is reached while its body is read.
                offers.get('slowcap').answer = (req, _h, init) => new Response(new ReadableStream({ async pull(controller) {
                    if (fire) await fire();
                    if (init.signal.aborted) return controller.error(init.signal.reason || new DOMException('aborted', 'AbortError'));
                    controller.enqueue(new TextEncoder().encode(JSON.stringify(ok(req))));
                    controller.close();
                } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
                global.setTimeout = (fn, ms, ...rest) => {
                    if (ms !== LIMIT) return realSetTimeout(fn, ms, ...rest);
                    fire = fn;
                    return realSetTimeout(() => {}, 2 ** 31 - 1);
                };
                const before = snapshot();
                const r = await post({ max_cost_usd: '1' });
                global.setTimeout = realSetTimeout;
                assert.equal(fire, null, 'no first-answer limit is armed on a capped attempt');
                assert.equal(r.status, 200, r.text);
                assert.equal(r.body.choices[0].message.content, 'ordinary answer');
                assert.deepEqual(providerCalls.slice(before.called).map(x => x.key), ['slowcap'], 'the next offer is never dispatched');
                assert.deepEqual((await attempts(r)).map(x => x.state), ['settled']);
                assert.equal(summary(r).attempts, 1);
            } finally {
                global.setTimeout = realSetTimeout;
                Date.now = realNow;
                h.config.routing.stepBackPauseMs = pauseWas;
                h.config.routing.firstAnswerMs = limitWas;
            }
        });
        await check('a missing cap or streaming mode never sends a provider request', async () => {
            const before = snapshot();
            assert.equal((await post()).status, 400);
            assert.equal((await post({ max_cost_usd: '1', stream: true })).status, 400);
            assert.equal((await post({}, {}, '/v1/chat/completions/CAPPED/')).status, 400);
            assert.equal((await post({ max_cost_usd: '1', files: ['fixture'] })).status, 400);
            assert.equal((await post({ max_cost_usd: '0.0000000001' })).status, 400);
            assert.deepEqual(snapshot(), before);
        });
        // The person's yes holds a paid run's limit from its admission (12-24, spend_task_holds). A capped physical run
        // moves each settled attempt's exact charge from that hold onto the task and day totals, and every end of the
        // run gives back only what is left, so the charge is counted once, at its exact amount.
        const consentRun = () => {
            const tok = token('actor', ALL);
            const jti = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url')).jti;
            const ask = (params = {}) => post({ max_tokens: 8, ...params, x_openvibe: { on_behalf_of: { type: 'user', id: person } } },
                { 'x-openvibe-pay': 'person' }, undefined, tok);
            return { tok, jti, ask };
        };
        const holdOf = async id => {
            const row = await h.db.prepare('SELECT hold_nano FROM spend_task_holds WHERE run_id = ?').get(id);
            return row ? String(row.hold_nano) : null;
        };
        let paidRunId = null;
        await check('a paid capped answer counts its exact charge once on the task and day caps and leaves no hold', async () => {
            await h.spendConsents.put(person, 'actor', { task_cap_vibes: 100, day_cap_vibes: 1000 });
            await pin(await define('consent-once'));
            const { jti, ask } = consentRun();
            const day = await h.spendConsents.daySpent(person, 'actor');
            const r = await ask({ max_cost_usd: '0.05' });
            assert.equal(r.status, 200, r.text);
            assert.equal(summary(r).spent_nano_usd, '32000');
            paidRunId = runId(r);
            assert.equal(await holdOf(paidRunId), null, 'the run end gave its hold back');
            assert.equal(await h.spendConsents.taskSpent(jti, person), 32000n, 'the charge is counted once, not again at the run end');
            assert.equal(await h.spendConsents.daySpent(person, 'actor'), day + 32000n);
        });
        await check('a paid capped run is bounded by the limit its locked admission held', async () => {
            assert.ok(paidRunId, 'needs the answered run above');
            const { jti, ask } = consentRun();
            const admit = h.spendConsents.admit;
            // Another run of the task takes all but 1,000,000 nano-USD of the cap between the early check and the lock.
            h.spendConsents.admit = async (args) => {
                await h.db.prepare('INSERT INTO spend_task_holds (run_id, jti, task_ref, subject, service, hold_nano, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)')
                    .run(paidRunId, jti, person, 'actor', String(1000000000n - 1000000n), new Date().toISOString());
                return admit(args);
            };
            const before = snapshot();
            let r;
            try { r = await ask({ max_cost_usd: '0.5' }); } finally {
                h.spendConsents.admit = admit;
                await h.db.prepare('DELETE FROM spend_task_holds WHERE run_id = ?').run(paidRunId);
            }
            assert.equal(r.body.error?.code, 'billing.physical_cap', r.text);
            assert.equal(summary(r).cap, '1000000');
            const row = await h.db.prepare('SELECT options FROM runs WHERE id = ?').get(runId(r));
            assert.equal(JSON.parse(row.options).strict_cost_cap_nano, '1000000');
            assert.equal(snapshot().called, before.called, 'no attempt beyond the admitted limit is sent');
            assert.equal(await holdOf(runId(r)), null);
            assert.equal(await h.spendConsents.taskSpent(jti, person), 0n);
        });
        await check('a paid capped run stopped by another worker counts each attempt once', async () => {
            const { tok, jti, ask } = consentRun();
            let i = 0, during = null, afterStop = null;
            await pin(await define('consent-stop', { model: 'gpt-5-mini', tiers: ['standard', 'flex', 'priority'], tierRates: { flex: 0.5, priority: 2 },
                answer: async req => {
                    if (++i === 1) return json(200, ok(req, { text: '', output: 121, reasoning: 121, finish: 'length' }));
                    const { run_id: id } = await h.db.prepare("SELECT run_id FROM ai_physical_attempts WHERE provider_key = 'consent-stop' AND state = 'dispatched'").get();
                    during = { spent: await h.spendConsents.taskSpent(jti, person), hold: await holdOf(id) };
                    // Stop reaches a worker that is not running this run: it ends the run and settles the hold there.
                    const here = h.runs.inflight.get(id);
                    h.runs.inflight.delete(id);
                    try {
                        const stop = await request(h.base, 'POST', `/api/v1/runs/${id}/cancel`, { tok });
                        assert.equal(stop.status, 200, stop.text);
                    } finally { h.runs.inflight.set(id, here); }
                    afterStop = { spent: await h.spendConsents.taskSpent(jti, person), hold: await holdOf(id) };
                    return json(200, ok(req, { tier: 'flex' }));
                } }));
            const day = await h.spendConsents.daySpent(person, 'actor');
            const r = await ask({ max_cost_usd: '0.060', max_tokens: 1 });
            assert.equal(r.body.error?.code, 'run.cancelled', r.text);
            assert.equal(i, 2);
            assert.deepEqual(during, { spent: 60000000n, hold: String(60000000n - 260000n) }, 'a settled attempt moves from the hold, it is not added on top');
            assert.deepEqual(afterStop, { spent: 260000n, hold: null }, 'Stop gives back what is left of the hold and adds no logged attempt again');
            assert.equal(summary(r).spent_nano_usd, '276000');
            assert.equal(await h.spendConsents.taskSpent(jti, person), 276000n);
            assert.equal(await h.spendConsents.daySpent(person, 'actor'), day + 276000n);
        });
        assert.deepEqual(failures, []);
    } finally {
        try { await h.close(); } finally { await fixture.close(); }
    }
}
main().catch(err => { console.error(err); process.exitCode = 1; });
