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
    } finally { f.server.close(); }
});

t.run();
