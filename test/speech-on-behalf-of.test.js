'use strict';
// An app's speech run is its project's (OpenVibe.AI#1034 review, point 3): POST /v1/audio/speech refused an app's
// x_openvibe.on_behalf_of but forwarded a top-level on_behalf_of, so an app could name any person and place its run in
// that person's Action Center. Both are refused now, on this route and, through runs.create, on the other Exchange
// routes that forward the same field; a person still runs only for themselves, and a service may still name a person.
// No provider is reached: the stub answers, and the refusals come before any run.
const assert = require('assert');
const { boot, request, token, suite, ALL } = require('./helpers');

const t = suite('speech-on-behalf-of');
const service = token('exchange', ALL);
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const app = token('app', ['ai.app.run'], { sub: `app:app_${PRJ.slice(4)}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env: 'production' } });
const VICTIM = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP1';
const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP2';
const person = token('dana', ALL, { sub: OTHER, actorType: 'user' });
let h;

const runsOf = async (id) => (await h.runs.listOnBehalfOf(id)).length;
const countRuns = async () => Number((await h.db.prepare('SELECT count(*)::int n FROM runs').get()).n);

t.test('boot', async () => { h = await boot({}); });

t.test('an app naming a person at the top level of /v1/audio/speech is refused, and nothing lands in their Action Center', async () => {
    const before = await countRuns();
    const r = await request(h.base, 'POST', '/v1/audio/speech', { tok: app, body: { model: 'tts-1', input: 'hello', voice: 'gc_neural_chad', on_behalf_of: { type: 'user', id: VICTIM } } });
    assert.deepStrictEqual([r.status, r.body && r.body.error && r.body.error.code], [403, 'capability.denied'], r.text.slice(0, 300));
    const ext = await request(h.base, 'POST', '/v1/audio/speech', { tok: app, body: { model: 'tts-1', input: 'hello', voice: 'gc_neural_chad', x_openvibe: { on_behalf_of: { type: 'user', id: VICTIM } } } });
    assert.deepStrictEqual([ext.status, ext.body.error.code], [403, 'capability.denied'], 'the extension was already refused');
    assert.strictEqual(await countRuns(), before, 'no run was made');
    assert.strictEqual(await runsOf(VICTIM), 0, 'nothing in the named person\'s Action Center');
});

t.test('the same field on /v1/chat/completions is refused for an app too (runs.create)', async () => {
    const before = await countRuns();
    const r = await request(h.base, 'POST', '/v1/chat/completions', { tok: app, body: { model: 'openvibe', messages: [{ role: 'user', content: 'x' }], on_behalf_of: { type: 'user', id: VICTIM } } });
    assert.deepStrictEqual([r.status, r.body && r.body.error && r.body.error.code], [403, 'capability.denied'], r.text.slice(0, 300));
    assert.strictEqual(await countRuns(), before, 'no run was made');
    assert.strictEqual(await runsOf(VICTIM), 0);
});

t.test('an app without on_behalf_of still speaks, as its project', async () => {
    const r = await request(h.base, 'POST', '/v1/audio/speech', { tok: app, body: { model: 'tts-1', input: 'hello', voice: 'gc_neural_chad' } });
    assert.notStrictEqual(r.status, 403, r.text.slice(0, 300));
    assert.strictEqual(await runsOf(VICTIM), 0);
});

t.test('a person may not name someone else; a service may name the person it acts for', async () => {
    const mine = await request(h.base, 'POST', '/v1/audio/speech', { tok: person, body: { model: 'tts-1', input: 'hello', voice: 'gc_neural_chad', on_behalf_of: { type: 'user', id: VICTIM } } });
    assert.deepStrictEqual([mine.status, mine.body && mine.body.error && mine.body.error.code], [403, 'capability.denied'], mine.text.slice(0, 300));
    assert.strictEqual(await runsOf(VICTIM), 0);
    const svc = await request(h.base, 'POST', '/v1/audio/speech', { tok: service, body: { model: 'tts-1', input: 'hello', voice: 'gc_neural_chad', on_behalf_of: { type: 'user', id: VICTIM } } });
    assert.notStrictEqual(svc.status, 403, svc.text.slice(0, 300));
    assert.strictEqual(await runsOf(VICTIM), 1, 'a service run for a person is theirs');
});

t.test('shutdown', async () => { if (h) await h.stop(); });
t.run();
