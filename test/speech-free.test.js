'use strict';
// Free speech (12-28, the owner: "Using this device's voice until the free AI allowance starts again. why? the google and
// amazon tts and etc should work"). Chat asks POST /v1/audio/speech for the person it reads to, with no key of theirs: the
// voice's own provider reads it on the network's account, held before each call by the speech day cap (kind_spend_caps
// kind `speech`), the provider's own caps (provider_spend_caps) and the person's characters a day. Each cap stops the next
// line and not one earlier, twenty lines at once never pass it, a rank with no daily cap passes the share but not the caps,
// and each refusal says what is true with its own code and reset. Text free use is unchanged.
//
// No test reaches the internet or spends money: local fakes stand in for Google, Polly and ElevenLabs, and count calls.
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL, fixedClock } = require('./helpers');
const { sourcesFor } = require('../server/free-tier');
const { createOwnerConfig } = require('../server/owner-config');

const t = suite('speech-free');
const service = token('chat', ALL);
const ops = token('network', ALL);
const person = (n) => `usr_01JAB2C3D4E5F6G7H8J9K0M${String(n).padStart(3, '0')}`;
const LINE = 'ten chars!';            // 10 characters: a Standard voice ($4 per million) is 40 000 nano-USD a line
const STD = 0.00004;

async function fake(answer) {
    const state = { calls: 0 };
    const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { state.calls++; answer(res); }); });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    state.url = `http://127.0.0.1:${server.address().port}`;
    state.close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
    return state;
}
const google = () => fake((res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ audioContent: Buffer.from('ID3 google').toString('base64') })); });
const polly = () => fake((res) => { res.writeHead(200, { 'Content-Type': 'audio/mpeg' }); res.end(Buffer.from('ID3 polly')); });
const eleven = () => fake((res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ voices: [] })); });

let h, g, p, e, oc;
const bootWith = async (extra = {}) => {
    h = await boot({ clock: fixedClock('2026-12-28T10:00:00.000Z'), env: {
        AI_FREE_PROVIDERS: 'stub', AI_STUB_FALLBACK: 'true', AI_FREE_DAILY_TOKENS: '4', AI_FREE_SPEECH_CHARS_PER_DAY: '30',
        AI_ABUSE_NETWORK: '0', AI_ABUSE_SALT: 'speech-free-salt', AI_ABUSE_RATE_PER_MIN: '1000', AI_POW_REQUIRED: '0', AI_PROVIDER_RETRIES: '0',
        AI_GOOGLE_TTS_API_KEY: 'test-google-key', AI_GOOGLE_TTS_BASE_URL: g.url,
        AI_POLLY_ACCESS_KEY_ID: 'test-polly-key', AI_POLLY_SECRET_ACCESS_KEY: 'test-polly-secret', AI_POLLY_REGION: 'us-east-1', AI_POLLY_BASE_URL: p.url,
        AI_ELEVENLABS_API_KEY: 'test-eleven-key', AI_ELEVENLABS_BASE_URL: e.url,
        ...extra,
    } });
    oc = createOwnerConfig({ db: h.db, registry: h.registry });
};
const speak = (who, { voice = 'gc_smooth_operator', input = LINE } = {}) =>
    request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input, voice, on_behalf_of: { type: 'user', id: who } } });
const midnight = '2026-12-29T00:00:00.000Z';

t.test('boot: fakes that count calls, a person\'s share of 30 characters a day', async () => {
    [g, p, e] = await Promise.all([google(), polly(), eleven()]);
    await bootWith();
});

t.test('the speech cap is seeded at $1.00 a day, and free speech sources join only a held speech call', async () => {
    assert.deepStrictEqual((await oc.getKindCaps()).filter((r) => r.kind === 'speech').map((r) => [r.daily_usd, r.monthly_usd]), [[1, null]]);
    const freeUse = h.config.freeUse;
    assert.deepStrictEqual(freeUse.speechProviders, ['google-tts', 'gemini-tts', 'polly']);
    assert.ok(sourcesFor(freeUse, 'speak', { speechHeld: true }).has('google-tts'));
    for (const op of ['chat', 'complete', 'image', 'transcribe']) assert.ok(!sourcesFor(freeUse, op, { speechHeld: true }).has('google-tts'), op);
    assert.ok(!sourcesFor(freeUse, 'speak', {}).has('polly'), 'never without the hold');
});

t.test('a line by a person with no key gets a cloud voice, with its receipt, held and then spent', async () => {
    const r = await speak(person(1));
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.strictEqual(g.calls, 1, 'Google read it');
    assert.ok(r.headers.get('x-openvibe-run-id') && r.headers.get('x-openvibe-receipt-id'));
    const rows = await h.db.prepare('SELECT provider_key, chars, usd_nano, state FROM speech_free_holds WHERE subject = ?').all(person(1));
    assert.deepStrictEqual(rows.map((x) => [x.provider_key, Number(x.chars), Number(x.usd_nano), x.state]), [['google-tts', 10, 40000, 'spent']]);
    const run = await h.db.prepare('SELECT status, cost_usd FROM runs WHERE id = ?').get(r.headers.get('x-openvibe-run-id'));
    assert.strictEqual(run.status, 'succeeded');
    assert.ok(Math.abs(Number(run.cost_usd) - STD) < 1e-12, `the run costs the voice's price: ${run.cost_usd}`);
    const tokens = await h.db.prepare('SELECT tokens FROM abuse_daily_usage WHERE subject = ?').get(`user:${person(1)}`);
    assert.ok(!tokens || Number(tokens.tokens) === 0, 'speech does not eat the text allowance');
});

t.test('the person\'s share stops the next line and not one earlier: ai.allowance_spent, again at UTC midnight', async () => {
    assert.strictEqual((await speak(person(1))).status, 200);
    assert.strictEqual((await speak(person(1))).status, 200, 'the 30th character still passes');
    const before = g.calls;
    const r = await speak(person(1));
    assert.deepStrictEqual([r.status, r.body.error.code], [402, 'ai.allowance_spent'], r.text.slice(0, 300));
    assert.strictEqual(r.body.retry_at, midnight);
    assert.strictEqual(r.body.error.message, 'Your free cloud voice reading for today is used (30 of 30 characters). It starts again at midnight UTC.');
    assert.strictEqual(g.calls, before, 'no provider call');
    assert.strictEqual((await speak(person(2))).status, 200, 'someone else still reads');
});

t.test('the speech day cap stops the next line and not one earlier: ai.speech_cap_reached for everybody, until midnight', async () => {
    const s = await h.db.prepare("SELECT COALESCE(SUM(usd_nano), 0)::bigint AS n FROM speech_free_holds WHERE state = 'spent'").get();
    const spent = Number(s.n) / 1e9;
    const set = await request(h.base, 'POST', '/api/v1/admin/console/speech/budget', { tok: ops, body: { daily_usd: spent + 2 * STD } });
    assert.strictEqual(set.status, 200, set.text);
    assert.strictEqual(set.body.budget.kind, 'speech');
    assert.strictEqual((await speak(person(3))).status, 200);
    assert.strictEqual((await speak(person(4))).status, 200, 'the last line the cap allows');
    const before = g.calls;
    const r = await speak(person(5));
    assert.deepStrictEqual([r.status, r.body.error.code], [429, 'ai.speech_cap_reached'], r.text.slice(0, 300));
    assert.deepStrictEqual([r.body.retry_at, r.body.speech_cap], [midnight, { refused: 'cap', cap: 'speech', window: 'day' }]);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    assert.strictEqual(g.calls, before, 'no provider call');
    const read = await request(h.base, 'GET', '/api/v1/admin/console/speech/budget', { tok: ops });
    assert.strictEqual(read.status, 200, read.text);
    assert.ok(Math.abs(read.body.budget.today_usd - (spent + 2 * STD)) < 1e-12, JSON.stringify(read.body));
});

t.test('a dearer voice over the cap names a plain one of the same language that would pass, and does not switch', async () => {
    const s = await h.db.prepare("SELECT COALESCE(SUM(usd_nano), 0)::bigint AS n FROM speech_free_holds WHERE state = 'spent'").get();
    await oc.setKindCap({ kind: 'speech', daily_usd: Number(s.n) / 1e9 + 2 * STD }, { actor: 'test' });
    const before = g.calls;
    const r = await speak(person(6), { voice: 'gc_neural_chad' });   // $16 a million: 160 000 nano-USD, over the 80 000 left
    assert.deepStrictEqual([r.status, r.body.error.code], [429, 'ai.speech_cap_reached'], r.text.slice(0, 300));
    assert.ok(r.body.cheaper_voice, 'a cheaper voice is named');
    const { VOICES } = require('../server/providers/speech');
    assert.strictEqual(VOICES[r.body.cheaper_voice].price_per_million_chars_usd, 4);
    assert.strictEqual(VOICES[r.body.cheaper_voice].locale.split('-')[0], 'en');
    assert.strictEqual(g.calls, before, 'nothing was read in another voice');
    assert.strictEqual((await speak(person(6))).status, 200, 'the plain voice passes');
});

t.test('twenty lines at once never pass the cap', async () => {
    const s = await h.db.prepare("SELECT COALESCE(SUM(usd_nano), 0)::bigint AS n FROM speech_free_holds WHERE state = 'spent'").get();
    await oc.setKindCap({ kind: 'speech', daily_usd: Number(s.n) / 1e9 + 5 * STD }, { actor: 'test' });
    const before = g.calls;
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => speak(person(100 + i))));
    const codes = all.map((r) => (r.status === 200 ? 'ok' : r.body.error.code));
    assert.strictEqual(codes.filter((c) => c === 'ok').length, 5, codes.join(' '));
    assert.strictEqual(codes.filter((c) => c === 'ai.speech_cap_reached').length, 15, codes.join(' '));
    assert.strictEqual(g.calls - before, 5, 'exactly the lines the cap holds reached Google');
    await oc.setKindCap({ kind: 'speech', daily_usd: 1 }, { actor: 'test' });
});

t.test('the provider\'s month cap holds a pinned voice: the next line is refused, until the 1st of next month', async () => {
    await oc.setCap({ provider_key: 'polly', daily_usd: null, monthly_usd: 2 * STD }, { actor: 'test' });
    assert.strictEqual((await speak(person(7), { voice: 'pl_joanna_std' })).status, 200);
    const second = await speak(person(8), { voice: 'pl_joanna_std' });
    assert.strictEqual(second.status, 200, second.text.slice(0, 300));
    assert.strictEqual(p.calls, 2);
    const r = await speak(person(9), { voice: 'pl_joanna_std' });
    assert.deepStrictEqual([r.status, r.body.error.code], [429, 'ai.speech_cap_reached'], r.text.slice(0, 300));
    assert.deepStrictEqual([r.body.retry_at, r.body.speech_cap], ['2027-01-01T00:00:00.000Z', { refused: 'cap', cap: 'polly', window: 'month' }]);
    assert.strictEqual(p.calls, 2, 'no third call to Polly');
    assert.strictEqual((await speak(person(9))).status, 200, 'another provider\'s voice still reads');
});

t.test('a voice outside the free speech sources is "no free voice can take it", never "allowance spent"', async () => {
    const r = await speak(person(10), { voice: 'eleven_voice' });
    assert.deepStrictEqual([r.status, r.body.error.code], [402, 'ai.free_unavailable'], r.text.slice(0, 300));
    assert.strictEqual(e.calls, 0);
});

t.test('text free use is unchanged: the stub answers, tokens count, the next run is refused by the token allowance', async () => {
    const who = person(11);
    const before = g.calls + p.calls;
    const acting = token('exchange', ALL, { extra: { on_behalf_of: who } });
    const body = { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hello on my allowance' }] } };
    const first = await request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: acting, body });
    assert.strictEqual(first.body.run.status, 'succeeded', first.text.slice(0, 300));
    assert.strictEqual(first.body.run.provenance.provider, 'stub');
    const second = await request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: acting, body });
    assert.deepStrictEqual([second.status, second.body.code], [402, 'ai.allowance_spent']);
    assert.strictEqual(g.calls + p.calls, before, 'no voice provider for text');
    assert.strictEqual((await speak(who)).status, 200, 'their text allowance being spent does not stop a line');
});

t.test('a rank with no daily cap (the owner, admins) passes the share but not the caps', async () => {
    const owner = person(12);
    const admit = h.abuse.admit;
    h.abuse.admit = async (args) => {
        const a = await admit(args);
        return a && a.subject === owner ? { ...a, exempt: 'rank' } : a;
    };
    try {
        for (let i = 0; i < 4; i++) assert.strictEqual((await speak(owner)).status, 200, `line ${i + 1}, past the 30 characters a day`);
        const s = await h.db.prepare("SELECT COALESCE(SUM(usd_nano), 0)::bigint AS n FROM speech_free_holds WHERE state = 'spent'").get();
        await oc.setKindCap({ kind: 'speech', daily_usd: Number(s.n) / 1e9 }, { actor: 'test' });
        const before = g.calls;
        const r = await speak(owner);
        assert.deepStrictEqual([r.status, r.body.error.code], [429, 'ai.speech_cap_reached'], r.text.slice(0, 300));
        assert.strictEqual(g.calls, before);
    } finally { h.abuse.admit = admit; }
});

t.test('a person\'s share is money too: a dear voice cannot use up everybody\'s day, and a plainer one is named', async () => {
    const { createFreeSpeech } = require('../server/speech-free');
    await oc.setKindCap({ kind: 'speech', daily_usd: 1 }, { actor: 'test' });
    const speech = createFreeSpeech({ db: h.db, config: { freeUse: { speechCharsPerDay: 6000, speechUsdPerDay: 0.15 } }, clock: { now: () => Date.parse('2026-12-28T10:00:00Z') } });
    const line = (n) => speech.begin({ runId: `dear${n}`, subject: person(40) }).reserve({ model: 'gc_studio_m', provider: 'google-tts', characters: 300 });   // $160 a million: $0.048
    for (const n of [1, 2, 3]) await line(n);
    await assert.rejects(line(4), (err) => err.code === 'ai.allowance_spent' && /plainer voice lasts longer/.test(err.message || err.detail)
        && err.extra.explain.speech_free.cheaper_voice && err.extra.explain.speech_free.usd_per_day === 0.15);
    await speech.begin({ runId: 'plain', subject: person(40) }).reserve({ model: 'gc_smooth_operator', provider: 'google-tts', characters: 300 });
    await speech.begin({ runId: 'rank', subject: person(40), unlimited: true }).reserve({ model: 'gc_studio_m', provider: 'google-tts', characters: 300 });
});

t.test('over midnight: the day is the one when the lock is held, and a line still running counts toward the new day too', async () => {
    const { createFreeSpeech } = require('../server/speech-free');
    let now = Date.parse('2027-01-30T23:59:59Z');
    const config = { freeUse: { speechCharsPerDay: 1e9, speechUsdPerDay: 100 } };
    const speech = createFreeSpeech({ db: h.db, config, clock: { now: () => now } });
    const polly = (id) => { const run = speech.begin({ runId: id, subject: person(41) }); return { run, go: () => run.reserve({ model: 'pl_joanna_std', provider: 'polly', characters: 10 }) }; };
    await oc.setCap({ provider_key: 'polly', daily_usd: STD, monthly_usd: null }, { actor: 'test' });
    const late = polly('late');
    await late.go();
    assert.strictEqual(await h.db.value("SELECT day FROM speech_free_holds WHERE run_id = 'late'"), '2027-01-30');
    now = Date.parse('2027-01-31T00:00:01Z');
    await assert.rejects(polly('early').go(), { code: 'ai.speech_cap_reached' }, 'the line of 23:59:59 is still running: Polly may book it today');
    await late.run.settle(false);
    await polly('early2').go();
    assert.strictEqual(await h.db.value("SELECT day FROM speech_free_holds WHERE run_id = 'early2'"), '2027-01-31');
    // Two at once around midnight, the clock moving while the second waits for the lock.
    await oc.setCap({ provider_key: 'polly', daily_usd: null, monthly_usd: null }, { actor: 'test' });
    now = Date.parse('2027-01-31T23:59:59.999Z');
    const ticking = createFreeSpeech({ db: h.db, config, clock: { now: () => now++ } });
    await Promise.all(['t1', 't2', 't3'].map((id) => ticking.begin({ runId: id, subject: person(42) }).reserve({ model: 'pl_joanna_std', provider: 'polly', characters: 10 })));
    const days = (await h.db.prepare("SELECT day, created_at FROM speech_free_holds WHERE run_id IN ('t1', 't2', 't3')").all());
    assert.deepStrictEqual(days.map((r) => r.day === r.created_at.slice(0, 10)), [true, true, true], 'each line is on the day of its own moment');
    assert.deepStrictEqual([...new Set(days.map((r) => r.day))].sort(), ['2027-01-31', '2027-02-01']);
});

// A line a person pays for with their own Vibes is theirs, never OpenVibe's: also when their history is off, where the
// run's options are rewritten by Postgres (server/runs.js) and come back as `"person_pays": true`, with a space.
t.test('speech a person paid for stays out of the speech day cap, with their history off too', async () => {
    const { createFreeSpeech } = require('../server/speech-free');
    await oc.setKindCap({ kind: 'speech', daily_usd: 0.01 }, { actor: 'test' });
    const at = '2027-03-10T01:00:00.000Z';
    const speech = createFreeSpeech({ db: h.db, config: { freeUse: { speechCharsPerDay: 1e9, speechUsdPerDay: 100 } }, clock: { now: () => Date.parse('2027-03-10T10:00:00Z') } });
    const spoken = async (id, options, cost, historyOff) => {
        await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, options, input, input_hash, created_at, finished_at)
            VALUES (?, 'ai.speak', 1, 'succeeded', 'service', 'chat', ?, '{}', ?, ?, ?)`).run(id, JSON.stringify(options), id, at, at);
        // The same rewrite runs.js makes when the person's history is off.
        if (historyOff) await h.db.prepare("UPDATE runs SET input = 'null', cache_key = NULL, options = (COALESCE(options, '{}')::jsonb || jsonb_build_object('input_retained', false, 'history', false))::text WHERE id = ?").run(id);
        await h.db.prepare("INSERT INTO requests (run_id, operation, provider_key, model_key, status, cost_usd, created_at) VALUES (?, 'speak', 'google-tts', 'gc_smooth_operator', 'ok', ?, ?)").run(id, cost, at);
    };
    await spoken('run_01JZ00000000000000000SPK01', { person_pays: true }, 0.02, true);
    await spoken('run_01JZ00000000000000000SPK02', { person_pays: true }, 0.02, false);
    await spoken('run_01JZ00000000000000000SPK03', {}, 0.005, false);
    assert.match(await h.db.value("SELECT options FROM runs WHERE id = 'run_01JZ00000000000000000SPK01'"), /"person_pays": true/, 'the history-off run carries the spaced form');
    const line = (id) => speech.begin({ runId: id, subject: person(43) }).reserve({ model: 'gc_smooth_operator', provider: 'google-tts', characters: 10 });
    await line('paid1');
    // OpenVibe's own speech still counts: another $0.005 of it fills the day.
    await spoken('run_01JZ00000000000000000SPK04', {}, 0.005, false);
    await assert.rejects(line('paid2'), { code: 'ai.speech_cap_reached' });
    await oc.setKindCap({ kind: 'speech', daily_usd: 1 }, { actor: 'test' });
});

t.test('account deletion keeps the network\'s spend under its caps, with no subject', async () => {
    const mine = Number(await h.db.value('SELECT COUNT(*)::int FROM speech_free_holds WHERE subject = $1', [person(1)]));
    assert.strictEqual(mine, 3);
    const { extraErase } = require('../server/account-data');
    const erased = {};
    await extraErase(h.db, [person(1)], { erased, add: (m, k, n) => { m[k] = (m[k] || 0) + Number(n || 0); } });
    assert.strictEqual(erased.speech_free_holds, 3);
    assert.strictEqual(Number(await h.db.value('SELECT COUNT(*)::int FROM speech_free_holds WHERE subject = $1', [person(1)])), 0);
    assert.ok(Number(await h.db.value('SELECT COUNT(*)::int FROM speech_free_holds WHERE subject IS NULL')) >= 3, 'the rows stay, so the caps still count them');
});

t.test('shutdown', async () => {
    if (h) await h.stop();
    await Promise.all([g, p, e].filter(Boolean).map((x) => x.close()));
});
t.run();
