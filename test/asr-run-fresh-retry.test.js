'use strict';
// A piece the shared node failed once is really asked again (12-05): Run answers a known idempotency key with that job,
// however it ended, so a piece that failed at 04:11 (the node's worker not ready) got the same failed job back on every
// later ask and no VOD was transcribed for a day. The first ask is named by the audio (a decoded piece is answered
// from its job), the retry is named afresh. The fake Run below keeps keys the way Run does (jobs/store.js ON CONFLICT).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAsrRun } = require('../server/providers/asr-run');

const ASR = { url: 'http://127.0.0.1:4920', subject: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56', project: 'prj_01M7A6T4Y2ZNWTMM8VR6HW5T17' };
const tokens = { getToken: async () => 'tok-run', invalidate() {} };

function fakeRun(outcome) {
    const byKey = new Map();
    const jobs = new Map();
    const keys = [];
    let n = 0;
    const fetchImpl = async (url, o = {}) => {
        if (o.method === 'POST') {
            const key = JSON.parse(o.body).idempotency_key;
            keys.push(key);
            if (!byKey.has(key)) { const id = `job_${n++}`; byKey.set(key, id); jobs.set(id, outcome(id)); }
            return { status: 200, json: async () => ({ job: { id: byKey.get(key), state: 'queued' } }) };
        }
        const id = /jobs\/(job_\d+)$/.exec(url)[1];
        return { status: 200, json: async () => jobs.get(id) };
    };
    return { fetchImpl, keys };
}
const ok = (id) => ({ id, state: 'succeeded', result: { code: 0, stderr: 'tok t0= 1 t1= 2 "x"' } });
const dead = (id) => ({ id, state: 'failed', error: { code: 'run.job.worker_failed' } });

(async () => {
    const wav = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ov-asr-retry-')), 'p.wav');
    fs.writeFileSync(wav, Buffer.alloc(4000, 1));
    let clock = 1796440000000;
    const make = (run) => createAsrRun({ config: { asrRun: ASR }, fetchImpl: run.fetchImpl, tokens, now: () => (clock += 10), sleep: async () => {}, log: { warn() {} } });

    // Yesterday's failure is in Run under the audio's name; today's retry runs as a new job and decodes.
    const run = fakeRun((id) => (id === 'job_0' ? dead(id) : ok(id)));
    const r = await make(run).decode(wav, { timeoutMs: 30000 });
    assert.strictEqual(r.ok, true, 'the piece decodes on the second, freshly named ask');
    assert.strictEqual(run.keys.length, 2);
    assert.match(run.keys[0], /^ai-asr:[0-9a-f]{32}$/, 'first ask: named by the audio');
    assert.ok(run.keys[1].startsWith(`${run.keys[0]}:`) && run.keys[1] !== run.keys[0], 'retry: a new name');

    // A decoded piece asked again is answered from its job: one ask.
    const again = fakeRun(ok);
    const asr = make(again);
    assert.strictEqual((await asr.decode(wav, { timeoutMs: 30000 })).ok, true);
    assert.strictEqual((await asr.decode(wav, { timeoutMs: 30000 })).ok, true);
    assert.deepStrictEqual(again.keys.length, 2);
    assert.strictEqual(again.keys[0], again.keys[1], 'the same audio keeps its first name');

    // Both asks fail: a failure (and the cooldown), as before.
    const down = fakeRun(dead);
    const d = await make(down).decode(wav, { timeoutMs: 30000 });
    assert.strictEqual(d.ok, false);
    assert.match(d.error, /run\.job\.worker_failed/);
    // A busy node (its worker at max_jobs: Run ends the job failed, detail "bot:not_ready") is waited for, not a miss.
    const busyDead = (id) => ({ id, state: 'failed', error: { code: 'run.job.worker_failed', detail: 'bot:not_ready' } });
    const busy = fakeRun((id) => (['job_0', 'job_1'].includes(id) ? busyDead(id) : ok(id)));
    const warns = [];
    const asrBusy = createAsrRun({ config: { asrRun: ASR }, fetchImpl: busy.fetchImpl, tokens, now: () => (clock += 10), sleep: async () => {}, log: { warn: (m) => warns.push(m) } });
    const b = await asrBusy.decode(wav, { timeoutMs: 30000 });
    assert.strictEqual(b.ok, true, 'decoded once the node had room');
    assert.strictEqual(busy.keys.length, 3, 'asked again under new names until it ran');
    assert.strictEqual(new Set(busy.keys).size, 3);
    assert.deepStrictEqual(warns, [], 'a busy node is not a miss: no cooldown');
    assert.strictEqual(asrBusy.configured(), true, 'and the node stays in use');
    // Busy the whole time: this piece fails, still without the five-minute cooldown.
    const always = fakeRun(busyDead);
    const asrAlways = createAsrRun({ config: { asrRun: ASR }, fetchImpl: always.fetchImpl, tokens, now: () => (clock += 10), sleep: async () => {}, log: { warn() {} } });
    const a = await asrAlways.decode(wav, { timeoutMs: 30000 });
    assert.strictEqual(a.ok, false);
    assert.strictEqual(a.busy, true, 'busy all the time comes back marked busy, for the caller to decode here');
    assert.strictEqual(asrAlways.configured(), true, 'no cooldown for a busy node');
    console.log('asr-run fresh retry: a piece the node failed once runs again under a new name');
})().catch((e) => { console.error(e); process.exit(1); });
