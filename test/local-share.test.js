'use strict';
// One local model shared by every app (plan new 243): each caller's time on it is counted on /metrics, and with
// AI_LOCAL_LLM_CALLER_BUDGETS a caller that has used its seconds is skipped on the local offer while others are served.
const assert = require('assert');
const nodeHttp = require('http');
const { boot, request, token, suite, seamServer } = require('./helpers');
const { createLocalShare, parseBudgets, callerOf } = require('../server/budget/local-share');

const t = suite('local-share');
const games = token('games', ['ai.run.create', 'ai.run.read'], { ns: ['ai.*'] });
const chat = token('chat', ['ai.run.create', 'ai.run.read'], { ns: ['ai.*'] });
const answer = { model: 'qwen-test', choices: [{ message: { content: 'a hero' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } };

function get(base, p) {
    return new Promise((resolve, reject) => nodeHttp.get(base + p, (res) => {
        let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject));
}
const metric = (text, re) => { const m = text.match(re); return m ? Number(m[1]) : null; };

t.test('the budget spec, callers and windows', () => {
    assert.deepStrictEqual([...parseBudgets('search=600, live=1.5,*=30,bad,=4,x=y')], [['search', 600], ['live', 1.5], ['*', 30]]);
    assert.strictEqual(callerOf({ requesterType: 'service', requesterId: 'Search' }), 'search');
    assert.strictEqual(callerOf({ requesterType: 'user', requesterId: 'usr_123' }), 'person', 'a person is never named');
    assert.strictEqual(callerOf({ requesterType: 'app', requesterId: 'app:app_1' }), 'app');
    assert.strictEqual(callerOf({}), 'other');

    let now = 0;
    const off = createLocalShare({ now: () => now });
    assert.strictEqual(off.enabled, false);
    off.record({ requesterType: 'service', requesterId: 'search' }, 10 ** 9);
    assert.strictEqual(off.admit({ requesterType: 'service', requesterId: 'search' }).ok, true, 'no budget: everyone is admitted');

    const share = createLocalShare({ budgets: 'search=2,*=1', windowSeconds: 60, now: () => now });
    const search = { requesterType: 'service', requesterId: 'search' };
    const person = { requesterType: 'user', requesterId: 'usr_1' };
    share.record(search, 1500);
    assert.strictEqual(share.admit(search).ok, true);
    share.record(search, 600);
    const refused = share.admit(search);
    assert.strictEqual(refused.ok, false);
    assert.match(refused.why, /search has used its 2 s/);
    assert.strictEqual(share.admit(person).ok, true, 'one caller over its budget leaves the others alone');
    now += 60000;
    assert.strictEqual(share.admit(search).ok, true, 'a new window starts afresh');
    const row = share.snapshot().find((r) => r.caller === 'search');
    assert.deepStrictEqual(row, { caller: 'search', calls: 2, seconds: 2.1, refused: 1, window_seconds: 0, budget_seconds: 2 });
});

let h; let llm;
t.test('boot with one local model and a budget for games', async () => {
    llm = await seamServer(async () => { await new Promise((r) => setTimeout(r, 150)); return answer; });
    h = await boot({ env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        AI_LOCAL_LLM_URL: `${llm.url}/v1`, AI_LOCAL_LLM_MODEL: 'qwen-test',
        AI_LOCAL_LLM_CALLER_BUDGETS: 'games=0.1',
    } });
});

const pinned = (tok, prompt) => request(h.base, 'POST', '/api/v1/generate?wait=5000', { tok, body: {
    prompt, route: { provider: 'local', model: 'qwen-test' }, max_tokens: 20, options: { cache: false },
} });

t.test('a caller over its budget is skipped on the local model; another caller is still served', async () => {
    const first = await pinned(games, 'pick a hero');
    assert.strictEqual(first.status, 201, first.text);
    assert.strictEqual(first.body.run.provenance.provider, 'local');
    const calls = llm.calls;

    const second = await pinned(games, 'pick another hero');
    assert.strictEqual(llm.calls, calls, 'the local model was not called for games again');
    assert.notStrictEqual(second.body.run && second.body.run.status, 'succeeded', second.text);
    assert.match(JSON.stringify(second.body), /games has used its 0\.1 s of the local model/);

    const other = await pinned(chat, 'name this chat');
    assert.strictEqual(other.status, 201, other.text);
    assert.strictEqual(other.body.run.provenance.provider, 'local');
    assert.strictEqual(llm.calls, calls + 1);
});

t.test('/metrics counts each caller’s local model time and refusals', async () => {
    const m = await get(h.base, '/metrics');
    assert.strictEqual(m.status, 200);
    assert.strictEqual(metric(m.body, /\nai_local_model_calls\{caller="games"\} (\d+)\n/), 1);
    assert.strictEqual(metric(m.body, /\nai_local_model_calls\{caller="chat"\} (\d+)\n/), 1);
    assert.ok(metric(m.body, /\nai_local_model_seconds\{caller="games"\} ([\d.]+)\n/) >= 0.1);
    assert.strictEqual(metric(m.body, /\nai_local_model_budget_refused\{caller="games"\} (\d+)\n/), 1);
    assert.strictEqual(metric(m.body, /\nai_local_model_budget_refused\{caller="chat"\} (\d+)\n/), 0);
});

t.test('shutdown', async () => {
    await h.stop();
    await llm.close();
});

t.run();
