'use strict';
// Read-aloud in a voice on the person's own computer (plan 141; bot.command@1 1.2.0's speech value, Link ai 0.7.0):
// POST /v1/audio/speech with voice machine:<id> goes through OpenVibe.Bot as the person to their own machine.
//
//   - off by default: without AI_MACHINE_VOICES=1 the voice is unknown, as before, and Bot is never asked;
//   - the Frame (svc:network) naming the person, or the person's own token: the command goes as them (X-OV-Subject)
//     to a machine of theirs that is on, says ai.speech and lists the voice and the model; the sound comes back as it
//     is, no run is made and nothing is charged;
//   - refused before Bot: another service, no person, two different people, more than 1000 characters, a speed of 3;
//   - Bot down, or answering its machine list with something else, is an error, never "no machines" and never an
//     OpenVibe voice; a machine that fails or answers in
//     another voice hands over to the next; none left is an error;
//   - two at once: the busy machine's "not ready" is an error for that one only;
//   - the page left: the command to Bot is cancelled and nothing is sent.
//
// The real server/machines.js runs against a fake Bot on a local port; no test reaches the internet.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { boot, token, suite, ALL, privateKey, ISSUER } = require('./helpers');
const { createMachineModels } = require('../server/machines');

const t = suite('speech-own-machine');
const FRAN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP4';
const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP5';
const DESK = 'dev_01M5YGM39VC2RRGDQPRD6D4SHD';
const LAPTOP = 'dev_01M5YGM39VC2RRGDQPRD6D4SHE';
const OFF = 'dev_01M5YGM39VC2RRGDQPRD6D4SHF';
const NOSPEECH = 'dev_01M5YGM39VC2RRGDQPRD6D4SHG';
const WAV = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt fake-wav-bytes');
const network = token('network', ALL);
const chat = token('chat', ALL);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function personToken(id) {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: id, subject_id: id, aud: ['openvibe.ai'], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

const ai = (models, extra = {}) => ({ ready: true, models, speech: true, voices: ['af_heart', 'bm_george'], ...extra });
const bot = { lists: 0, commands: [], aborted: 0, down: false, answer: null, machines: [] };
const ack = (cmd) => ({ result: 'ack', data: { model: cmd.value.model, voice: cmd.value.voice, mime_type: 'audio/wav', audio: WAV.toString('base64') } });

async function fakeBot() {
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
            if (bot.down) return send(500, { code: 'internal.error', title: 'down' });
            if (req.method === 'GET' && req.url === '/api/v1/machines') {
                bot.lists += 1;
                if (bot.listRaw != null) { res.writeHead(200, { 'Content-Type': bot.listRaw.type }); return res.end(bot.listRaw.body); }
                return send(200, { machines: bot.machines });
            }
            const m = /^\/api\/v1\/machines\/(dev_[0-9A-Z]+)\/commands$/.exec(req.url);
            if (req.method !== 'POST' || !m) return send(404, {});
            const cmd = JSON.parse(raw);
            const seen = { machine: m[1], subject: req.headers['x-ov-subject'], auth: req.headers.authorization, ...cmd };
            bot.commands.push(seen);
            const out = bot.answer ? bot.answer(seen) : ack(seen);
            if (out === 'hold') { res.on('close', () => { if (!res.writableEnded) bot.aborted += 1; }); return undefined; }
            if (out && out.then) return out.then((o) => send(200, o));
            return send(out.status || 200, out.status ? out.body : out);
        });
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    bot.url = `http://127.0.0.1:${server.address().port}`;
    bot.close = () => new Promise((ok) => { server.closeAllConnections?.(); server.close(() => ok()); });
}

let h;
const machinesFor = () => createMachineModels({ config: { bot: { url: bot.url } }, tokens: { getToken: async () => 'bot-token' } });
const speak = (body, { tok = network, signal } = {}) => fetch(`${h.base}/v1/audio/speech`, {
    method: 'POST', signal, headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const forFran = (extra = {}) => ({ model: 'kokoro', input: 'The build passed.', voice: 'machine:af_heart', on_behalf_of: { type: 'user', id: FRAN }, ...extra });
const runCount = async () => Number((await h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).n);

t.test('off by default: a machine voice is unknown, and Bot is never asked', async () => {
    await fakeBot();
    bot.machines = [{ id: DESK, online: true, computer: { ai: ai(['llama3.1:8b', 'kokoro']) } }];
    h = await boot({ machineModels: machinesFor() });
    const r = await speak(forFran());
    assert.strictEqual(r.status, 404, await r.text());
    assert.deepStrictEqual([bot.lists, bot.commands.length], [0, 0]);
    await h.stop();
});

t.test('switched on: the Frame\'s request for the person is read on their own machine, with no run and no charge', async () => {
    h = await boot({ env: { AI_MACHINE_VOICES: '1' }, machineModels: machinesFor() });
    bot.machines = [
        { id: NOSPEECH, online: true, computer: { ai: { ready: true, models: ['kokoro'], voices: ['af_heart'] } } },
        { id: OFF, online: false, computer: { ai: ai(['kokoro']) } },
        { id: DESK, online: true, ai_models: false, computer: { ai: ai(['kokoro']) } },
        { id: LAPTOP, online: true, computer: { ai: ai(['llama3.1:8b', 'kokoro']) } },
    ];
    const before = await runCount();
    const r = await speak(forFran({ speed: 1.25 }));
    assert.strictEqual(r.status, 200, await r.clone().text());
    assert.strictEqual(r.headers.get('content-type'), 'audio/wav');
    assert.strictEqual(r.headers.get('cache-control'), 'no-store');
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(WAV), 'the machine\'s sound, as it is');
    assert.strictEqual(bot.commands.length, 1, 'only the machine that is on, lets their AI use it and has the voice');
    const c = bot.commands[0];
    assert.deepStrictEqual([c.machine, c.subject, c.auth, c.kind], [LAPTOP, FRAN, 'Bearer bot-token', 'ai']);
    assert.deepStrictEqual(c.value, { model: 'kokoro', input: 'The build passed.', voice: 'af_heart', speed: 1.25 }, 'no volume, no format, nothing else');
    assert.strictEqual(await runCount(), before, 'no run, so no price and no receipt');
    // The person's own token reads on their own machine too; the speed left out is the machine's 1.
    const own = await speak({ model: 'kokoro', input: 'Hello.', voice: 'machine:bm_george' }, { tok: personToken(FRAN) });
    assert.strictEqual(own.status, 200, await own.clone().text());
    assert.deepStrictEqual([bot.commands[1].subject, bot.commands[1].value], [FRAN, { model: 'kokoro', input: 'Hello.', voice: 'bm_george' }]);
});

t.test('refused before Bot: another service, no person, two people, too long, too fast', async () => {
    const asked = bot.commands.length;
    const lists = bot.lists;
    for (const [body, tok, status] of [
        [forFran(), chat, 403],
        [forFran({ on_behalf_of: undefined }), network, 400],
        [forFran({ on_behalf_of: { type: 'service', id: 'svc:chat' } }), network, 400],
        [forFran({ x_openvibe: { on_behalf_of: { type: 'user', id: OTHER } } }), network, 403],
        [forFran({ on_behalf_of: { type: 'user', id: OTHER } }), personToken(FRAN), 403],
        [forFran({ input: 'a'.repeat(1001) }), network, 400],
        [forFran({ speed: 3 }), network, 400],
        [forFran({ response_format: 'flac' }), network, 400],
    ]) {
        const r = await speak(body, { tok });
        assert.strictEqual(r.status, status, `${JSON.stringify(body).slice(0, 160)}: ${await r.text()}`);
    }
    assert.deepStrictEqual([bot.commands.length, bot.lists], [asked, lists], 'Bot was never asked');
});

t.test('Bot down is an error, never "no machines"; a wrong or failed answer goes to the next machine; none left fails', async () => {
    bot.down = true;
    let r = await speak(forFran());
    bot.down = false;
    assert.strictEqual(r.status, 503);
    assert.notStrictEqual((await r.json()).error.code, 'machine.none', 'a failed lookup is not "no machines"');
    // Bot not there at all: the same, and nothing else reads it.
    const gone = createMachineModels({ config: { bot: { url: 'http://127.0.0.1:9' } }, tokens: { getToken: async () => 'bot-token' } });
    await assert.rejects(gone.speak({ subject: FRAN, model: 'kokoro', voice: 'af_heart', input: 'Hi.' }), (err) => err.status === 503 && err.code === 'machine.unreachable');
    bot.machines = [{ id: DESK, online: true, computer: { ai: ai(['kokoro']) } }, { id: LAPTOP, online: true, computer: { ai: ai(['kokoro']) } }];
    // The desk answers in another voice: not this reading. The laptop reads it.
    bot.answer = (cmd) => (cmd.machine === DESK ? { ...ack(cmd), data: { ...ack(cmd).data, voice: 'bm_george' } } : ack(cmd));
    const asked = bot.commands.length;
    r = await speak(forFran());
    assert.strictEqual(r.status, 200, await r.clone().text());
    assert.deepStrictEqual(bot.commands.slice(asked).map((c) => c.machine), [DESK, LAPTOP]);
    // Nothing usable from any: an empty sound, a nack, then an error from Bot.
    for (const answer of [(cmd) => ({ ...ack(cmd), data: { ...ack(cmd).data, audio: '' } }), () => ({ result: 'nack', reason: 'not_ready' }), () => ({ status: 502, body: { code: 'bot.machine_failed' } })]) {
        bot.answer = answer;
        r = await speak(forFran());
        assert.strictEqual(r.status, 503, await r.clone().text());
        assert.strictEqual((await r.json()).error.code, 'machine.none');
    }
    // A voice no machine lists, or a model it does not: nothing is sent.
    bot.answer = null;
    const before = bot.commands.length;
    for (const body of [forFran({ voice: 'machine:gc_wave_queen' }), forFran({ model: 'tts-1' })]) {
        r = await speak(body);
        assert.strictEqual(r.status, 503);
    }
    assert.strictEqual(bot.commands.length, before);
});

t.test('Bot answering the machine list with something else is an error, never "no machines"', async () => {
    bot.machines = [{ id: DESK, online: true, computer: { ai: ai(['kokoro']) } }];
    const asked = bot.commands.length;
    try {
        for (const raw of [{ type: 'text/html', body: '<html><body>502 Bad Gateway</body></html>' }, { type: 'application/json', body: '{}' },
            { type: 'application/json', body: '{"machines":"dev_01M5YGM39VC2RRGDQPRD6D4SHD"}' }, { type: 'application/json', body: 'null' }]) {
            bot.listRaw = raw;
            const r = await speak(forFran());
            const e = (await r.json()).error;
            assert.strictEqual(r.status, 503, raw.body);
            assert.strictEqual(e.code, 'machine.failed', `${raw.body}: ${JSON.stringify(e)}`);
            assert.ok(!/is on with|filter/.test(e.message), `${raw.body}: ${e.message}`);
        }
        bot.listRaw = null;
        assert.strictEqual(bot.commands.length, asked, 'nothing was sent');
        // The same list read for a chat on machine any: Bot's broken answer is not "none of your machines".
        bot.listRaw = { type: 'text/html', body: '<html></html>' };
        await assert.rejects(machinesFor().chat({ machine: 'any', subject: FRAN, model: 'kokoro', messages: [{ role: 'user', content: 'Hi.' }] }),
            (err) => err.status === 502 && err.code === 'machine.failed');
    } finally { bot.listRaw = null; }
});

t.test('two at once: the busy machine says not ready to the second only', async () => {
    bot.machines = [{ id: DESK, online: true, computer: { ai: ai(['kokoro']) } }];
    let busy = false;
    bot.answer = (cmd) => {
        if (busy) return { result: 'nack', reason: 'not_ready' };
        busy = true;
        return new Promise((ok) => setTimeout(() => { busy = false; ok(ack(cmd)); }, 150));
    };
    const [a, b] = await Promise.all([speak(forFran({ input: 'One.' })), speak(forFran({ input: 'Two.' }))]);
    assert.deepStrictEqual([a.status, b.status].sort(), [200, 503]);
    bot.answer = null;
});

t.test('the page left: the command to Bot is cancelled and nothing is sent', async () => {
    bot.answer = () => 'hold';
    const left = new AbortController();
    const asked = bot.commands.length;
    const pending = speak(forFran({ input: 'Long.' }), { signal: left.signal }).catch((err) => err);
    for (let i = 0; i < 50 && bot.commands.length === asked; i++) await new Promise((ok) => setTimeout(ok, 20));
    assert.strictEqual(bot.commands.length, asked + 1, 'the command reached Bot');
    left.abort();
    assert.strictEqual((await pending).name, 'AbortError');
    for (let i = 0; i < 50 && bot.aborted === 0; i++) await new Promise((ok) => setTimeout(ok, 20));
    assert.strictEqual(bot.aborted, 1, 'AI stopped waiting for the machine');
    bot.answer = null;
});

t.test('shutdown', async () => { await h.stop(); await bot.close(); });

t.run();
