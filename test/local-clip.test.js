'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const http = require('node:http');
const { createMachineModels } = require('../server/machines');
const { boot, request, token, seamServer } = require('./helpers');

const MODEL = 'local/clip-vit-b-32';
const MACHINE = 'dev_01M78BBJ86HVWY7Y66DJ394GZC';
const OWNER = 'usr_01KKT9AC60KM7CRTB3WN1Z8P56';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const IMAGE = { image: 'data:image/png;base64,' + PNG };
const SCOPE = ['ai.complete', 'ai.embed.clip'];
const service = (slug = 'vision', ns = SCOPE) => token(slug, ['ai.run.create'], { ns });
const v = (first) => [first, ...Array(511).fill(0)];
const instances = { AI_CLIP_MACHINE: MACHINE, AI_CLIP_MACHINE_SUBJECT: OWNER };

test('Vision gets an exact, no-retention vector through only the existing authenticated Bot transport', async () => {
    const frames = [];
    let mode = 'ok';
    const fixture = await seamServer(async (body, req) => {
        if (req.url === '/oauth/token') return { access_token: 'bot-fixture', token_type: 'Bearer', expires_in: 600 };
        if (req.url !== '/api/v1/machines/' + MACHINE + '/commands') throw new Error('unexpected provider dispatch');
        frames.push({ value: body.value, subject: req.headers['x-ov-subject'], auth: req.headers.authorization });
        if (mode === 'outage') return { status: 503, body: { detail: PNG } }; // an upstream must not be able to echo bytes
        if (mode === 'wrong-model') return { result: 'ack', data: { model: 'different', embeddings: [v(1)] } };
        if (mode === 'missing-model') return { result: 'ack', data: { embeddings: [v(1)] } };
        if (mode === 'wrong-vector') return { result: 'ack', data: { model: MODEL, embeddings: [[0, null]] } };
        return { result: 'ack', data: { model: MODEL, embeddings: [v(body.value.input[0].image ? 1 : 2)] } };
    });
    const logs = [];
    const h = await boot({ env: { ...instances, OV_BOT_INTERNAL_URL: fixture.url, OV_NETWORK_INTERNAL_URL: fixture.url,
        OV_OAUTH_CLIENT_SECRET: 'fixture', AI_DEBUG_RAW_LOG: '1' }, log: Object.fromEntries(['log', 'error', 'warn'].map(name => [name, (...args) => logs.push(args.join(' '))])) });
    try {
        const post = (body, tok = service(), headers = {}) => request(h.base, 'POST', '/v1/embeddings', { body, tok, headers });
        const counts = async () => {
            const out = {};
            for (const table of ['runs', 'requests', 'cache_entries', 'event_outbox', 'usage_sample_outbox', 'exchange_key_requests']) {
                out[table] = Number((await h.testdb.db.prepare('SELECT count(*) AS n FROM ' + table).get()).n);
            }
            return out;
        };
        const initial = await counts();
        for (let i = 0; i < 2; i++) {
            const answer = await post({ model: MODEL, input: [IMAGE, { text: 'private words' }] });
            assert.equal(answer.status, 200, answer.text);
            assert.equal(answer.headers.get('cache-control'), 'no-store');
            assert.equal(answer.body.model, MODEL);
            assert.deepEqual(answer.body.data.map(d => [d.index, d.embedding]), [[0, v(1)], [1, v(2)]]);
            assert.deepEqual(answer.body.x_openvibe, { provider: 'local', cost_usd: 0,
                privacy: { label: 'private', retention: 'none', training: false, region: null, trust: 'own_deployment', known: true } });
            assert.equal(answer.body.id, undefined);
            assert.equal(answer.headers.get('x-openvibe-replayed'), null);
        }
        assert.deepEqual(frames.map(f => f.value), [
            { model: MODEL, input: [{ image: PNG }] },
            { model: MODEL, input: [{ text: 'private words' }] },
            { model: MODEL, input: [{ image: PNG }] },
            { model: MODEL, input: [{ text: 'private words' }] },
        ]);
        assert.ok(frames.every(f => f.subject === OWNER && f.auth === 'Bearer bot-fixture'));
        for (mode of ['outage', 'wrong-model', 'missing-model', 'wrong-vector']) {
            const failed = await post({ model: MODEL, input: [IMAGE] });
            assert.equal(failed.status, 503, mode + ': ' + failed.text);
            assert.equal(failed.body.code, 'clip.unavailable');
            assert.ok(!failed.text.includes(PNG));
        }
        assert.equal(frames.length, 8, 'not retried or sent to another provider');
        assert.deepEqual(await counts(), initial, 'neither request nor output is persisted');
        assert.ok(!logs.join('\n').includes(PNG) && !logs.join('\n').includes('private words'));
    } finally { await h.stop(); await fixture.close(); }
});

test('private CLIP validates the caller and every item before the machine is touched', async () => {
    const asked = [];
    const h = await boot({ env: instances, machineModels: { enabled: true, embed: async (x) => { asked.push(x); return { vectors: [v(1)], model: MODEL }; } } });
    try {
        const post = (body, tok = service(), headers = {}) => request(h.base, 'POST', '/v1/embeddings', { body, tok, headers });
        const good = { model: MODEL, input: [IMAGE] };
        assert.equal((await post(good, null)).status, 401);
        assert.equal((await post(good, 'ovx_not-a-service-key')).status, 401);
        assert.equal((await post(good, service('live'))).status, 403);
        assert.equal((await post(good, service('vision', ['ai.complete']))).status, 403);
        assert.equal((await post(good, service('vision', ['ai.embed']))).status, 403);
        assert.equal((await post(good, token('vision', ['ai.run.read'], { ns: SCOPE }))).status, 403);
        assert.equal((await post({ model: 'shared/text-embedding-3-small', input: 'private words' })).status, 403);
        const generic = await request(h.base, 'POST', '/api/v1/runs', { tok: service(), body: { workflow: 'ai.embed', input: { input: ['private words'] } } });
        assert.equal(generic.status, 403);
        const key = await require('../server/platform/keys').createKeys({ db: h.db }).create(OWNER, { name: 'fixture', monthly_cap_usd: 1, allowed_models: [] });
        const presets = require('../server/exchange/compat-presets').createCompatPresets(h.db);
        await presets.put(OWNER, { name: 'private-clip', model: MODEL });
        await presets.put(OWNER, { name: 'mixed-clip', model: 'elsewhere', models: [MODEL] });
        for (const name of ['private-clip', 'mixed-clip']) {
            const denied = await post({ model: '@preset/' + name, input: [IMAGE] }, key.secret, { 'Idempotency-Key': 'fixture-' + name });
            assert.equal(denied.status, 403, denied.text);
            assert.equal(denied.body.code || denied.body.error?.code, 'clip.private_model');
        }
        for (const table of ['runs', 'exchange_key_usage', 'exchange_key_requests']) {
            assert.equal(Number((await h.db.prepare('SELECT count(*) AS n FROM ' + table).get()).n), 0, table);
        }
        const oversizedDimensions = Buffer.from(PNG, 'base64');
        oversizedDimensions.writeUInt32BE(50000, 16);
        oversizedDimensions.writeUInt32BE(50000, 20);
        for (const input of [
            [], Array(9).fill(IMAGE), [true], [{ text: ' ' }], [{ text: 'x'.repeat(2001) }],
            [{ image: 'https://public.example/not-fetched.jpg' }], [{ image_url: 'https://public.example/not-fetched.jpg' }],
            [{ image: PNG, text: 'mixed object' }], [{ image: 'ab===' }], [{ image: 'AA==' }],
            [{ image: 'data:image/jpeg;base64,' + PNG }], [{ image: oversizedDimensions.toString('base64') }],
        ]) assert.equal((await post({ model: MODEL, input })).status, 400, JSON.stringify(input).slice(0, 120));
        const big = Buffer.alloc(256 * 1024 + 1).toString('base64');
        assert.equal((await post({ model: MODEL, input: [{ image: big }] })).status, 413);
        for (const patch of [
            { model: MODEL + ':free' }, { model: MODEL, models: [MODEL, 'elsewhere'] }, { model: 'unrelated', models: [MODEL] },
            { provider: { allow_fallbacks: true } }, { store: true }, { encoding_format: 'base64' }, { dimensions: 1 },
        ]) assert.equal((await post({ ...good, ...patch })).status, 400);
        assert.equal((await post(good, service(), { 'Idempotency-Key': 'private-try-001' })).status, 400);
        assert.deepEqual(asked, []);
        assert.equal((await post(good)).status, 200);
        assert.equal(asked[0].privatePayload, true);
        assert.ok(asked[0].signal instanceof AbortSignal);
        await h.registry.upsertProvider({ key: 'clip', status: 'disabled' });
        assert.equal((await post(good)).status, 503);
        assert.equal(asked.length, 1);
    } finally { await h.stop(); }
});

test('an unconfigured or non-loopback private machine fails closed', async () => {
    const h = await boot({ env: { ...instances, OV_BOT_INTERNAL_URL: 'https://public.example/' },
        machineModels: { enabled: true, embed: async () => assert.fail('no external or fallback call') } });
    try {
        const r = await request(h.base, 'POST', '/v1/embeddings', { body: { model: MODEL, input: [IMAGE] }, tok: service() });
        assert.equal(r.status, 503);
        assert.equal(r.body.code, 'clip.unavailable');
    } finally { await h.stop(); }
});

test('the private Bot transport refuses redirects with the image payload', async () => {
    const paths = [];
    const server = http.createServer((req, res) => {
        paths.push(req.url);
        req.resume();
        res.writeHead(307, { location: '/alternative' }).end();
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
        const machines = createMachineModels({ config: { bot: { url: 'http://127.0.0.1:' + server.address().port } },
            tokens: { getToken: async () => 'fixture' } });
        await assert.rejects(machines.embed({ machine: MACHINE, subject: OWNER, model: MODEL,
            input: [IMAGE], privatePayload: true }), e => e.code === 'machine.unreachable');
        assert.deepEqual(paths, ['/api/v1/machines/' + MACHINE + '/commands']);
    } finally { server.closeAllConnections(); server.close(); }
});
