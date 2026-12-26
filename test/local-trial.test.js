'use strict';
/**
 * The local hardware trial (plan new 243): real tasks on the server under test, judged on success, tool calls, speed,
 * the $500 point and total cost against DeepSeek Flash's API price; never a purchase approval. The server here is a
 * local fake that streams like llama.cpp, so no test reaches the network.
 */
const assert = require('assert');
const http = require('http');
const { suite } = require('./helpers');
const { TASKS, runTrial, judge, hourlyCost } = require('../server/local-trial');
const { main } = require('../scripts/local-hardware-trial');

const ANSWERS = {
    'chat-classify': 'question',
    'title-extract': '{"game": "Celeste", "language": "Spanish"}',
    'chat-summary': 'The raid from Kiko landed, the chat welcomed the raiders and a requested song is next.',
    'rule-check': 'yes',
};
const taskOf = (body) => TASKS.find((t) => t.messages[0].content === body.messages[0].content);

function fakeServer({ badTools = false } = {}) {
    const seen = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', async () => {
            const body = JSON.parse(raw);
            seen.push(body);
            const task = taskOf(body);
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
            if (task.kind === 'tool') {
                send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: badTools ? 'set_name' : 'set_title', arguments: '{"title": "Late' } }] } }] });
                await new Promise((r) => setTimeout(r, 20));
                send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ' night jazz"}' } }] }, finish_reason: 'tool_calls' }] });
            } else {
                const text = ANSWERS[task.id];
                send({ choices: [{ index: 0, delta: { role: 'assistant', content: text.slice(0, 4) } }] });
                await new Promise((r) => setTimeout(r, 20));
                send({ choices: [{ index: 0, delta: { content: text.slice(4) }, finish_reason: 'stop' }] });
            }
            send({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 20 } });
            res.end('data: [DONE]\n\n');
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}

const MACHINE = { price_usd: 480, watts: 210, idle_watts: 35, usd_per_kwh: 0.3 };

const t = suite('local-trial');

t.test('the total cost per working hour spreads the price over the life and pays for idle power too', () => {
    assert.strictEqual(Math.round(hourlyCost({ price_usd: 876, watts: 100, idle_watts: 0, usd_per_kwh: 0.5, busy_hours_per_day: 24 }) * 1e6), 83333);
    // 12 busy hours: half the hours carry the price, and each busy hour also pays one idle hour of 50 W.
    assert.strictEqual(Math.round(hourlyCost({ price_usd: 876, watts: 100, idle_watts: 50, usd_per_kwh: 0.5, busy_hours_per_day: 12 }) * 1e6), 66667 + 75000);
});

t.test('a machine that does the real tasks fast and cheap at $480 qualifies, and the purchase is still not approved', async () => {
    const f = await fakeServer();
    try {
        const trial = await runTrial({ url: f.url + '/v1/', model: 'qwen-test', repeats: 3, concurrency: 2 });
        assert.strictEqual(trial.attempts.length, TASKS.length * 3);
        assert.ok(f.seen.every((b) => b.stream === true && b.stream_options.include_usage === true && b.temperature === 0));
        assert.ok(f.seen.some((b) => Array.isArray(b.tools)), 'the tool task offers its tool');
        const v = judge(trial, { hardware: MACHINE, targetTps: 60 });
        assert.deepStrictEqual(v.reasons, []);
        assert.strictEqual(v.qualifies, true);
        assert.strictEqual(v.purchase_approved, false);
        assert.match(v.note, /owner's approval/);
        assert.strictEqual(v.measured.success_rate, 1);
        assert.strictEqual(v.measured.tool_call_validity, 1);
        assert.ok(v.measured.decode_tps_p50 > 60 && v.measured.ttft_p50_ms >= 0 && v.measured.sustained_tps > 0);
        assert.strictEqual(v.cost.api, 'DeepSeek Flash');
        assert.strictEqual(v.cost.api_usd_per_completed_task, (50 * 0.15 + 20 * 0.6) / 1e6);
        assert.ok(v.cost.local_usd_per_completed_task < v.cost.api_usd_per_completed_task);

        const dear = judge(trial, { hardware: { ...MACHINE, price_usd: 900 }, targetTps: 60 });
        assert.strictEqual(dear.qualifies, false);
        assert.ok(dear.reasons.some((r) => /\$900, above the \$500 point/.test(r)));

        const slow = judge(trial, { hardware: MACHINE, targetTps: 1e9 });
        assert.ok(slow.reasons.some((r) => /below the 1000000000 target/.test(r)));

        const power = judge(trial, { hardware: { ...MACHINE, watts: 1000, usd_per_kwh: 10000 }, targetTps: 60 });
        assert.ok(power.reasons.some((r) => /more than \$0\.0000195 from DeepSeek Flash/.test(r)), power.reasons.join('; '));
    } finally { f.server.close(); }
});

t.test('wrong tool calls, too few repeats and missing measurements do not qualify', async () => {
    const f = await fakeServer({ badTools: true });
    try {
        const trial = await runTrial({ url: f.url, model: 'm', repeats: 1 });
        const v = judge(trial, { hardware: { price_usd: 400 } });
        assert.strictEqual(v.qualifies, false);
        assert.strictEqual(v.purchase_approved, false);
        assert.strictEqual(v.measured.tool_call_validity, 0);
        for (const want of [/watts, idle_watts, usd_per_kwh/, /target in tokens per second/, /at least 3 times \(ran 1\)/, /4 of 5 tasks succeeded, below 90%/, /valid tool calls 0%/]) {
            assert.ok(v.reasons.some((r) => want.test(r)), `${want} in ${v.reasons.join('; ')}`);
        }
        assert.strictEqual(v.cost.local_usd_per_completed_task, null);
    } finally { f.server.close(); }
});

t.test('a thinking model\'s decode speed is timed from its first thought, not from its answer', async () => {
    // llama.cpp and vLLM stream a thinking model's thoughts as reasoning_content and count them in completion_tokens:
    // 30 tokens from 100 ms to 1010 ms is about 33 tokens/s, under a 60 target, however fast the answer itself arrives.
    let clock = 0;
    const realNow = Date.now;
    const fetchImpl = async (url, init) => {
        const task = taskOf(JSON.parse(init.body));
        const enc = new TextEncoder();
        const frame = (obj) => enc.encode(`data: ${JSON.stringify(obj)}\n\n`);
        const answer = task.kind === 'tool'
            ? { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'set_title', arguments: '{"title": "Late night jazz"}' } }] }
            : { content: ANSWERS[task.id] };
        async function* body() {
            const start = clock;
            clock = start + 100; yield frame({ choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'The user wants' } }] });
            clock = start + 1000; yield frame({ choices: [{ index: 0, delta: answer, finish_reason: 'stop' }] });
            clock = start + 1010; yield frame({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 30 } });
            yield enc.encode('data: [DONE]\n\n');
        }
        return { ok: true, status: 200, body: body() };
    };
    Date.now = () => clock;
    let trial;
    try { trial = await runTrial({ url: 'http://candidate.test', repeats: 3, fetchImpl }); } finally { Date.now = realNow; }
    assert.ok(trial.attempts.every((a) => a.ok && a.ttft_ms === 100), JSON.stringify(trial.attempts[0]));
    const v = judge(trial, { hardware: MACHINE, targetTps: 60 });
    assert.strictEqual(v.measured.decode_tps_p50, 33);
    assert.strictEqual(v.qualifies, false);
    assert.ok(v.reasons.some((r) => /decodes 33 tokens\/s, below the 60 target/.test(r)), v.reasons.join('; '));
});

// A stepped clock and an injected fetch: `script(task, at)` yields [ms after the start, frame] pairs for each answer.
async function scripted(script) {
    let clock = 0;
    const realNow = Date.now;
    const enc = new TextEncoder();
    const fetchImpl = async (url, init) => {
        const task = taskOf(JSON.parse(init.body));
        async function* body() {
            const start = clock;
            for (const [at, obj] of script(task)) { clock = start + at; yield enc.encode(`data: ${JSON.stringify(obj)}\n\n`); }
            yield enc.encode('data: [DONE]\n\n');
        }
        return { ok: true, status: 200, body: body() };
    };
    Date.now = () => clock;
    try { return await runTrial({ url: 'http://candidate.test', repeats: 3, fetchImpl }); } finally { Date.now = realNow; }
}
const answerOf = (task) => (task.kind === 'tool'
    ? { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'set_title', arguments: '{"title": "Late night jazz"}' } }] }
    : { content: ANSWERS[task.id] });
const CHEAP = { price_usd: 100, watts: 120, idle_watts: 10, usd_per_kwh: 0.01 };

t.test('an answer cut off at max_tokens, or one that never finished, is not a done task', async () => {
    for (const end of [{ finish_reason: 'length' }, {}]) {
        const trial = await scripted((task) => [
            [100, { choices: [{ index: 0, delta: answerOf(task) }] }],
            [400, { choices: [{ index: 0, delta: { content: ' and' }, ...end }] }],
            [401, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 256 } }],
        ]);
        assert.ok(trial.attempts.every((a) => a.ok === false), JSON.stringify(trial.attempts[0]));
        const v = judge(trial, { hardware: CHEAP, targetTps: 60 });
        assert.strictEqual(v.qualifies, false, JSON.stringify(end));
        assert.ok(v.reasons.includes('no task succeeded'), v.reasons.join('; '));
    }
});

t.test('an answer held back and sent in one burst has no decode speed, so a slow machine cannot pass on it', async () => {
    // Made at 20 tokens/s (1000 ms for 20 tokens), delivered in one read at the end, as through a buffering proxy.
    const trial = await scripted((task) => [
        [1000, { choices: [{ index: 0, delta: answerOf(task) }] }],
        [1001, { choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }] }],
        [1001, { choices: [], usage: { prompt_tokens: 50, completion_tokens: 20 } }],
    ]);
    assert.ok(trial.attempts.every((a) => a.ok && a.decode_tps === null), JSON.stringify(trial.attempts[0]));
    const v = judge(trial, { hardware: CHEAP, targetTps: 60 });
    assert.strictEqual(v.measured.decode_tps_p50, null);
    assert.strictEqual(v.qualifies, false);
    assert.ok(v.reasons.some((r) => /decodes an unknown number of tokens\/s, below the 60 target/.test(r)), v.reasons.join('; '));
});

t.test('a password in the address is refused before any request, and never echoed', async () => {
    let called = 0;
    const fetchImpl = async () => { called++; throw new TypeError('Request cannot be constructed from a URL that includes credentials: http://op:hunter2@127.0.0.1/v1/chat/completions'); };
    await assert.rejects(() => runTrial({ url: 'http://op:hunter2@127.0.0.1:8080', fetchImpl }), (err) => /user or password/.test(err.message) && !/hunter2/.test(err.message));
    assert.strictEqual(called, 0);
    // The operator script: the refusal reaches its error line (exit 2), with no password in it and no verdict printed.
    const said = [];
    await assert.rejects(() => main(['--url', 'http://op:hunter2@127.0.0.1:8080', '--json'], (l) => said.push(l)), (err) => !/hunter2/.test(err.message));
    assert.deepStrictEqual(said, []);
    // fetch drops tabs and line breaks from the address and keeps a space in the user part, so each of these still
    // carries the password: refused before any request, and the refusal does not repeat the address.
    for (const hidden of ['http://op\t:hunter2@127.0.0.1:8080', 'http://op:hun\nter2@127.0.0.1:8080', 'http://o p:hunter2@127.0.0.1:8080',
        'http://op:hunter2\r@127.0.0.1:8080', 'http://op:hunter2@127.0.0.1:8080\n']) {
        await assert.rejects(() => runTrial({ url: hidden, fetchImpl }), (err) => !/hunter2/.test(err.message), JSON.stringify(hidden));
        assert.strictEqual(called, 0, JSON.stringify(hidden));
        const out = [];
        await assert.rejects(() => main(['--url', hidden, '--json'], (l) => out.push(l)), (err) => !/hunter2/.test(err.message));
        assert.deepStrictEqual(out, [], JSON.stringify(hidden));
    }
    // An @ after the host is part of the path, not a user.
    const trial = await runTrial({ url: 'http://127.0.0.1:8080/x@y', repeats: 1, fetchImpl });
    assert.strictEqual(called, TASKS.length);
    assert.ok(trial.attempts.every((a) => a.ok === false));
});

t.test('partial-usage-refuses: a server that leaves out a token count, or sends one that is not a number, is not priced and does not qualify', async () => {
    for (const usage of [{ completion_tokens: 20 }, { prompt_tokens: 50 }, { prompt_tokens: 50, completion_tokens: 'many' }, { prompt_tokens: null, completion_tokens: 20 },
        { prompt_tokens: '50', completion_tokens: 20 }, { prompt_tokens: -50, completion_tokens: 20 }, {}]) {
        const trial = await scripted((task) => [
            [100, { choices: [{ index: 0, delta: answerOf(task) }] }],
            [300, { choices: [{ index: 0, delta: { content: ' ' }, finish_reason: 'stop' }] }],
            [301, { choices: [], usage }],
        ]);
        const label = JSON.stringify(usage);
        assert.ok(trial.attempts.every((a) => a.ok), label);
        assert.ok(trial.attempts.every((a) => a.tokens_in === null || a.tokens_out === null), `${label}: ${JSON.stringify(trial.attempts[0])}`);
        assert.ok(trial.attempts.every((a) => a.tokens_in !== 0 && a.tokens_out !== 0), `${label}: an absent count is unknown, not 0`);
        const v = judge(trial, { hardware: CHEAP, targetTps: 1 });
        assert.strictEqual(v.qualifies, false, label);
        assert.ok(v.reasons.includes('the server did not report token counts for every task'), `${label}: ${v.reasons.join('; ')}`);
        assert.strictEqual(v.cost.api_usd_per_completed_task, null, label);
    }
    // One task in the run without counts is enough: the API price is not averaged over the tasks that did report.
    const trial = { repeats: 3, concurrency: 1, wall_ms: 1000, attempts: TASKS.flatMap((tk) => [1, 2, 3].map(() => ({ task: tk.id, kind: tk.kind, ok: true, ttft_ms: 10, latency_ms: 100, tokens_in: 50, tokens_out: 20, decode_tps: 222 }))) };
    trial.attempts[0] = { ...trial.attempts[0], tokens_in: null };
    const v = judge(trial, { hardware: MACHINE, targetTps: 60 });
    assert.strictEqual(v.qualifies, false);
    assert.strictEqual(v.cost.api_usd_per_completed_task, null);
});

t.test('a life or busy day that spreads the price over nothing, or less, is refused and not priced', () => {
    const trial = { repeats: 3, concurrency: 1, wall_ms: 1000, attempts: TASKS.flatMap((tk) => [1, 2, 3].map(() => ({ task: tk.id, kind: tk.kind, ok: true, ttft_ms: 10, latency_ms: 100, tokens_in: 50, tokens_out: 20, decode_tps: 222 }))) };
    assert.deepStrictEqual(judge(trial, { hardware: MACHINE, targetTps: 60 }).reasons, []);
    for (const [extra, want] of [[{ life_months: -36 }, /life_months above 0/], [{ life_months: 0 }, /life_months above 0/],
        [{ busy_hours_per_day: 0 }, /busy_hours_per_day above 0 and at most 24/], [{ busy_hours_per_day: -8 }, /busy_hours_per_day/], [{ busy_hours_per_day: 25 }, /busy_hours_per_day/]]) {
        const v = judge(trial, { hardware: { ...MACHINE, ...extra }, targetTps: 60 });
        assert.strictEqual(v.qualifies, false, JSON.stringify(extra));
        assert.ok(v.reasons.some((r) => want.test(r)), `${want} in ${v.reasons.join('; ')}`);
        assert.strictEqual(v.cost.local_usd_per_completed_task, null);
    }
    // Half an hour of work a day carries the price over half an hour, not a whole one.
    assert.strictEqual(Math.round(hourlyCost({ price_usd: 876, watts: 0, idle_watts: 0, usd_per_kwh: 0.5, busy_hours_per_day: 0.5 }) * 1e3), Math.round(876 / (36 * 730 * 0.5 / 24) * 1e3));
});

t.test('a server that cannot be reached is recorded as failed attempts, not a crash', async () => {
    const f = await fakeServer();
    const url = f.url;
    await new Promise((r) => f.server.close(r));
    const trial = await runTrial({ url, repeats: 3, timeoutMs: 2000 });
    assert.ok(trial.attempts.every((a) => a.ok === false && a.error));
    assert.ok(judge(trial, { hardware: MACHINE, targetTps: 60 }).reasons.includes('no task succeeded'));
    await assert.rejects(() => runTrial({ url: 'file:///etc/passwd' }), /http\(s\) address/);
});

t.test('the operator script prints the verdict and exits 0 only when it qualifies', async () => {
    const f = await fakeServer();
    try {
        const args = ['--url', f.url, '--model', 'qwen-test', '--price-usd', '480', '--watts', '210', '--idle-watts', '35', '--usd-per-kwh', '0.3', '--target-tps', '60'];
        const lines = [];
        assert.strictEqual(await main(args, (l) => lines.push(l)), 0);
        assert.match(lines[0], /^Qualifies: qwen-test, 15 of 15 tasks done/);
        assert.ok(lines.some((l) => /never approves it/.test(l)));
        const dear = [];
        assert.strictEqual(await main([...args, '--price-usd', '650', '--json'], (l) => dear.push(l)), 1);
        const json = JSON.parse(dear.join('\n'));
        assert.strictEqual(json.purchase_approved, false);
        assert.strictEqual(json.attempts.length, 15);
        assert.strictEqual(await main(['--url', f.url, '--watts', 'lots'], () => {}), 2);
        assert.strictEqual(await main([], () => {}), 2);
        // An empty measurement is not a machine that draws nothing or costs nothing.
        for (const empty of ['--watts=', '--price-usd= ', '--usd-per-kwh=']) {
            const said = [];
            assert.strictEqual(await main([...args, empty], (l) => said.push(l)), 2, empty);
            assert.match(said[0], /not a number: --/);
        }
    } finally { f.server.close(); }
});

t.run();
