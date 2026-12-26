'use strict';
// 12-09: signed-in Vibe on openvibe/auto answered "AI answered 422" with no receipt. Vibe's Compare sends ai.complete the
// room's temperature, and Chat reads its numeric column back as text ("1"), which ai.complete refuses with 422 before
// any run exists. A request refused with 422 once its workflow is known now leaves a refusal receipt: no run, no
// provider call, nothing charged, never the input; the problem and the X-OpenVibe-Receipt-Id header name it. The same
// key keeps the same receipt, a corrected retry with that key still runs, and a receipt that cannot be written leaves
// the refusal as it was.
const assert = require('assert');
const { boot, request, token, suite, ALL, silent } = require('./helpers');

const t = suite('runs-refusal-receipt');
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPY';
const OTHER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPZ';
const chat = token('chat', ['ai.run.create', 'ai.run.read']);
const other = token('blog', ['ai.run.create', 'ai.run.read']);
const staff = token('ops', ALL);
// What Vibe's Compare sent on 12-09 (OpenVibe.Chat server/ai/client.js complete()).
const VIBE = (extra = {}) => ({ workflow: 'ai.complete', on_behalf_of: { type: 'user', id: PERSON }, options: { cache: 'none' },
    input: { model: 'openvibe/auto', messages: [{ role: 'user', content: 'a secret question' }], max_tokens: 2048, temperature: '1' }, ...extra });
let h;
const runCount = async () => Number((await h.db.prepare('SELECT COUNT(*) AS n FROM runs').get()).n);
const receiptRows = async (id) => Number((await h.db.prepare('SELECT COUNT(*) AS n FROM ai_receipts WHERE id = ?').get(id)).n);

t.test('boot', async () => { h = await boot(); });

t.test("the 12-09 request is refused with 422, and the refusal has a receipt; no run was made", async () => {
    const before = await runCount();
    const res = await fetch(`${h.base}/api/v1/runs?wait=5000`, { method: 'POST', headers: { Authorization: `Bearer ${chat}`, 'Content-Type': 'application/json' }, body: JSON.stringify(VIBE()) });
    const body = await res.json();
    assert.strictEqual(res.status, 422);
    assert.strictEqual(body.code, 'input.invalid');
    assert.match(body.detail, /\/temperature/);
    assert.match(String(body.receipt_id), /^rcpt_[0-9A-HJKMNP-TV-Z]{26}$/, JSON.stringify(body));
    assert.strictEqual(res.headers.get('x-openvibe-receipt-id'), body.receipt_id);
    assert.strictEqual(await runCount(), before, 'a refusal makes no run');

    const read = await request(h.base, 'GET', `/v1/receipts/${body.receipt_id}`, { tok: chat });
    assert.strictEqual(read.status, 200, JSON.stringify(read.body));
    const r = read.body.receipt;
    assert.strictEqual(r.status, 'refused');
    assert.strictEqual(r.run_id, null);
    assert.strictEqual(r.workflow, 'ai.complete');
    assert.deepStrictEqual([r.refusal.code, /\/temperature/.test(r.refusal.detail)], ['input.invalid', true]);
    assert.deepStrictEqual([r.cost_usd, r.fee_usd, r.attempts, r.paid_by, r.offer.provider], [0, 0, 0, 'nobody', null]);
    assert.deepStrictEqual(r.owner, { type: 'user', id: PERSON });
    assert.ok(!JSON.stringify(read.body).includes('a secret question'), 'the receipt never carries the input');
    // Another service may not read it.
    assert.strictEqual((await request(h.base, 'GET', `/v1/receipts/${body.receipt_id}`, { tok: other })).status, 404);
});

t.test('the stream path and the OpenAI-compatible path name the same kind of receipt', async () => {
    const stream = await fetch(`${h.base}/api/v1/runs?stream=1&wait=5000`, { method: 'POST', headers: { Authorization: `Bearer ${chat}`, 'Content-Type': 'application/json' }, body: JSON.stringify(VIBE()) });
    const problem = await stream.json();
    assert.strictEqual(stream.status, 422);
    assert.match(String(problem.receipt_id), /^rcpt_/);
    assert.strictEqual(stream.headers.get('x-openvibe-receipt-id'), problem.receipt_id);

    const compat = await fetch(`${h.base}/v1/chat/completions`, { method: 'POST', headers: { Authorization: `Bearer ${staff}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'openvibe', messages: [{ role: 'user', content: 'hi' }], temperature: '1' }) });
    const err = await compat.json();
    // The OpenAI shape answers a refused request 400 (gatewaySafe); its receipt is in the header.
    assert.strictEqual(compat.status, 400, JSON.stringify(err));
    assert.match(String(compat.headers.get('x-openvibe-receipt-id')), /^rcpt_/, JSON.stringify(err));
    assert.strictEqual((await request(h.base, 'GET', `/v1/receipts/${compat.headers.get('x-openvibe-receipt-id')}`, { tok: staff })).body.receipt.status, 'refused');

    const messages = await fetch(`${h.base}/v1/messages`, { method: 'POST', headers: { Authorization: `Bearer ${staff}`, 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'openvibe', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], temperature: '1' }) });
    const said = await messages.json();
    assert.ok(messages.status >= 400 && messages.status < 500, `${messages.status} ${JSON.stringify(said)}`);
    assert.match(String(messages.headers.get('x-openvibe-receipt-id')), /^rcpt_/, JSON.stringify(said));
});

t.test('twice with one key, at once: one receipt; without a key each refusal has its own', async () => {
    const send = (key) => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: chat, body: VIBE(key ? { idempotency_key: key } : {}) });
    const [a, b] = await Promise.all([send('vibe-turn-0001'), send('vibe-turn-0001')]);
    assert.deepStrictEqual([a.status, b.status], [422, 422]);
    assert.strictEqual(a.body.receipt_id, b.body.receipt_id);
    assert.strictEqual(await receiptRows(a.body.receipt_id), 1);
    const [c, d] = await Promise.all([send(null), send(null)]);
    assert.notStrictEqual(c.body.receipt_id, d.body.receipt_id);
    // Another caller's refusal with the same key is not the same receipt.
    const e = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: other, body: VIBE({ idempotency_key: 'vibe-turn-0001' }) });
    assert.notStrictEqual(e.body.receipt_id, a.body.receipt_id);
});

t.test('a refusal does not hold the key: the corrected request with the same key runs', async () => {
    const fixed = VIBE({ idempotency_key: 'vibe-turn-0001' });
    fixed.input = { ...fixed.input, temperature: 1 };
    const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: chat, body: fixed });
    assert.ok([201, 202].includes(res.status), `${res.status} ${JSON.stringify(res.body).slice(0, 300)}`);
    assert.match(res.body.run.id, /^run_/);
});

t.test("a person's own token naming someone else: the receipt is the person's own, never the other's", async () => {
    const person = token('dana', ['ai.run.create', 'ai.run.read'], { sub: PERSON, actorType: 'user' });
    const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: person, body: VIBE({ on_behalf_of: { type: 'user', id: OTHER } }) });
    assert.strictEqual(res.status, 422, JSON.stringify(res.body));
    const r = (await request(h.base, 'GET', `/v1/receipts/${res.body.receipt_id}`, { tok: staff })).body.receipt;
    assert.deepStrictEqual(r.owner, { type: 'user', id: PERSON });
});

t.test('no receipt when the workflow is unknown or the refusal is not a 422', async () => {
    const unknown = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: chat, body: { workflow: 'no.such.workflow', input: {} } });
    assert.strictEqual(unknown.status, 404);
    assert.strictEqual(unknown.body.receipt_id, undefined);
    const replay = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: chat, body: { ...VIBE({ idempotency_key: 'vibe-turn-0001' }), workflow: 'ai.chat' } });
    assert.strictEqual(replay.status, 409);
    assert.strictEqual(replay.body.receipt_id, undefined);
});

t.test("a recovery create inside its caller's transaction (pending) is refused plainly: no receipt that would roll back", async () => {
    const receiptsBefore = Number((await h.db.prepare('SELECT COUNT(*) AS n FROM ai_receipts').get()).n);
    const principal = { kind: 'service', sub: 'svc:chat', subject: { type: 'service', id: 'chat' }, ns: ['*'], caps: new Set(['ai.run.create', 'ai.run.read']) };
    const pending = [];
    let refused = null;
    try { await h.runs.create(VIBE(), principal, { pending }); } catch (err) { refused = err; }
    assert.ok(refused, 'the request is refused');
    assert.deepStrictEqual([refused.status, refused.code], [422, 'input.invalid']);
    assert.strictEqual(refused.extra && refused.extra.receipt_id, undefined);
    assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM ai_receipts').get()).n), receiptsBefore);
    // The same request outside a transaction still has its receipt.
    let plain = null;
    try { await h.runs.create(VIBE(), principal); } catch (err) { plain = err; }
    assert.match(String(plain && plain.extra && plain.extra.receipt_id), /^rcpt_/);
});

t.test('distinct-owner-receipt-isolation: one service, one key, two people: two receipts, each its own person\'s', async () => {
    const send = (who) => request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: chat, body: VIBE({ idempotency_key: 'vibe-turn-0002', on_behalf_of: { type: 'user', id: who } }) });
    const a = await send(PERSON);
    const b = await send(OTHER);
    assert.deepStrictEqual([a.status, b.status], [422, 422]);
    assert.match(String(a.body.receipt_id), /^rcpt_/);
    assert.match(String(b.body.receipt_id), /^rcpt_/);
    assert.notStrictEqual(a.body.receipt_id, b.body.receipt_id, 'two owners never share one refusal receipt');
    const owner = async (id) => (await request(h.base, 'GET', `/v1/receipts/${id}`, { tok: staff })).body.receipt.owner;
    assert.deepStrictEqual(await owner(a.body.receipt_id), { type: 'user', id: PERSON });
    assert.deepStrictEqual(await owner(b.body.receipt_id), { type: 'user', id: OTHER });
    // Each person reads their own refusal and never the other's.
    const asOther = token('wiki', ['ai.run.read'], { extra: { on_behalf_of: OTHER } });
    assert.strictEqual((await request(h.base, 'GET', `/v1/receipts/${b.body.receipt_id}`, { tok: asOther })).status, 200);
    assert.strictEqual((await request(h.base, 'GET', `/v1/receipts/${a.body.receipt_id}`, { tok: asOther })).status, 404);
    // The same person again with the same key still keeps their one receipt.
    assert.strictEqual((await send(OTHER)).body.receipt_id, b.body.receipt_id);

    // A refusal receipt id already held by another requester or owner is never rewritten, taken over or handed out.
    const held = (await h.db.prepare('SELECT * FROM ai_receipts WHERE id = ?').get(a.body.receipt_id));
    const taken = await h.receipts.recordRefusal({ id: a.body.receipt_id, run_id: null, status: 'refused', created_at: new Date().toISOString() },
        { requester: { type: 'service', id: 'chat' }, owner: { type: 'user', id: OTHER } });
    assert.strictEqual(taken, null);
    const after = await h.db.prepare('SELECT * FROM ai_receipts WHERE id = ?').get(a.body.receipt_id);
    assert.deepStrictEqual([after.owner_id, String(after.body)], [held.owner_id, String(held.body)]);
});

// DDL for the test only. On PostgreSQL (npm run test:pg) the service's runtime role may only read and write rows
// ("must be owner of table ai_receipts"), so the statement runs as the schema's owner (h.testdb.directUrl); PGlite's
// single handle is the owner already.
async function asOwner(sql) {
    if (!h.testdb || !h.testdb.directUrl) return await h.db.exec(sql);
    const owner = require('openvibe-sdk/db').createDb({ url: h.testdb.directUrl, service: 'ai-test-owner', max: 1, log: silent });
    try { await owner.exec(sql); } finally { await owner.close(); }
}

t.test('a receipt that cannot be written leaves the refusal as it was', async () => {
    await asOwner('ALTER TABLE ai_receipts RENAME TO ai_receipts_away');
    try {
        const res = await request(h.base, 'POST', '/api/v1/runs?wait=5000', { tok: chat, body: VIBE() });
        assert.strictEqual(res.status, 422);
        assert.strictEqual(res.body.code, 'input.invalid');
        assert.strictEqual(res.body.receipt_id, undefined);
    } finally {
        await asOwner('ALTER TABLE ai_receipts_away RENAME TO ai_receipts');
    }
});

t.test('close', async () => { await h.stop(); });
t.run();
