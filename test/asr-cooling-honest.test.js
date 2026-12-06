'use strict';
// The shared node's pause after a miss (12-05: 1,361 of 1,636 failed AI calls in a day were refusals during it).
// The 5-minute pause exists so this host decodes instead; with no local fallback (production) it only refused every
// piece, so it lasts 30 s there. A refusal during the pause is not a provider failure.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAsrRun, COOL_MS, COOL_NO_FALLBACK_MS } = require('../server/providers/asr-run');

const ASR = { url: 'http://127.0.0.1:4920', subject: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56', project: 'prj_01M7A6T4Y2ZNWTMM8VR6HW5T17' };
const tokens = { getToken: async () => 'tok-run', invalidate() {} };
const dead = async (url, o = {}) => (o.method === 'POST'
    ? { status: 200, json: async () => ({ job: { id: 'job_1', state: 'queued' } }) }
    : { status: 200, json: async () => ({ id: 'job_1', state: 'failed', error: { code: 'run.job.worker_failed' } }) });

(async () => {
    const wav = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ov-asr-cool-')), 'p.wav');
    fs.writeFileSync(wav, Buffer.alloc(4000, 1));
    assert.strictEqual(COOL_NO_FALLBACK_MS, 30000);

    for (const [fallback, pause] of [[false, COOL_NO_FALLBACK_MS], [true, COOL_MS]]) {
        let clock = 1796440000000;
        const asr = createAsrRun({ config: { asrRun: { ...ASR, localFallback: fallback } }, fetchImpl: dead, tokens,
            now: () => clock, sleep: async (ms) => { clock += ms; }, log: { warn() {} } });
        const r = await asr.decode(wav, { timeoutMs: 30000 });
        assert.strictEqual(r.ok, false, 'both asks failed: a miss');
        assert.strictEqual(asr.configured(), false, 'the pause starts');
        clock += pause - 1000;
        assert.strictEqual(asr.configured(), false, `still paused just before ${pause / 1000} s`);
        clock += 2000;
        assert.strictEqual(asr.configured(), true, `back after ${pause / 1000} s (local fallback ${fallback ? 'on' : 'off'})`);
    }
    console.log('asr cooling: 30 s without a local fallback, 5 min with one: passed');
})().catch((e) => { console.error(e); process.exit(1); });
