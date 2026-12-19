'use strict';
// Spoken translation (media brain item 162): POST /v1/audio/translate-voice translates one line
// through ai.translate-line and, when a voice is named, speaks the translation through ai.speak.
// The tests pin validation before any run, the two-run cascade, the voice pin, the single-run
// text-only form, attribution rules, failure mapping and the workflow registration.
const assert = require('assert');
const http = require('http');
const express = require('express');
const { speechRouter } = require('../server/api/speech');
const { workflows, templates } = require('../server/workflows/core');

async function startWorld({ failWorkflow = null, pendingWorkflow = null, emptyTranslation = false } = {}) {
    const created = [];
    let seq = 0;
    const runs = {
        async create(body, principal, opts = {}) {
            const id = `run_${++seq}`;
            created.push({ id, body, principal, opts });
            return { created: true, id };
        },
        async wait(c) {
            const rec = created.find((x) => x.id === c.id);
            const wf = rec.body.workflow;
            if (pendingWorkflow === wf) return { id: c.id, status: 'running', usage: { attempts: 1, cost_usd: 0 } };
            if (failWorkflow === wf) return { id: c.id, status: 'failed', error: { code: 'run.failed', detail: 'boom' }, usage: { attempts: 1, cost_usd: 0 } };
            if (wf === 'ai.translate-line') {
                return { id: c.id, status: 'succeeded', output: { text: emptyTranslation ? '' : `[${rec.body.input.to}] ${rec.body.input.text}` }, usage: { attempts: 1, cost_usd: 0.001 } };
            }
            if (wf === 'ai.speak') {
                return { id: c.id, status: 'succeeded', output: { audio: Buffer.from(`audio:${rec.body.input.text}`).toString('base64'), mime_type: `audio/${rec.body.input.response_format}` }, usage: { attempts: 1, cost_usd: 0.002 } };
            }
            throw new Error(`unexpected workflow ${wf}`);
        },
        async explained(run) { return run; },
    };
    let principal = { kind: 'service', subject: { type: 'service', id: 'ai' } };
    const auth = { appOrCap: () => (req, _res, next) => { req.principal = principal; req.ov = {}; next(); } };
    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use(speechRouter({ runs, auth, config: { runs: { maxWaitMs: 1000 } }, log: { warn: () => {} } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (body, headers = {}) => {
        const r = await fetch(base + '/v1/audio/translate-voice', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
    };
    return { created, call, setPrincipal: (p) => { principal = p; }, close: () => new Promise((r) => server.close(r)) };
}

(async () => {
    assert.ok(workflows.some((w) => w.key === 'ai.translate-line' && w.namespace === 'ai' && w.steps[0].template === 'ai.translate-line'), 'the ai.translate-line workflow is registered');
    assert.ok(templates.some((x) => x.key === 'ai.translate-line'), 'the ai.translate-line template is registered');

    const w = await startWorld();
    try {
        // Text-only: one run, no voice or audio in the answer.
        let r = await w.call({ text: 'hello world', to: 'es', from: 'en' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.text, '[es] hello world');
        assert.strictEqual(r.body.to, 'es');
        assert.strictEqual(r.body.from, 'en');
        assert.strictEqual(r.body.audio, undefined, 'no voice named, no audio');
        assert.strictEqual(w.created.length, 1);
        assert.strictEqual(w.created[0].body.workflow, 'ai.translate-line');
        assert.strictEqual(w.created[0].body.input.text, 'hello world');
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.match(String(r.headers.get('x-openvibe-receipt-id') || ''), /^rcpt_/);

        // With a voice: translate then speak the translation, with the voice pinned in the exact hint.
        r = await w.call({ text: 'good morning', to: 'pt-BR', voice: 'gc_neural_chad', response_format: 'wav', speed: 1.25 });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.body.text, '[pt-BR] good morning');
        assert.strictEqual(r.body.voice, 'gc_neural_chad');
        assert.strictEqual(r.body.mime_type, 'audio/wav');
        assert.strictEqual(Buffer.from(r.body.audio, 'base64').toString(), 'audio:[pt-BR] good morning', 'the spoken text is the translation');
        assert.deepStrictEqual(r.body.runs, { translate: 'run_2', speak: 'run_3' });
        assert.strictEqual(r.headers.get('x-openvibe-run-id'), 'run_3');
        const speakRun = w.created[2];
        assert.strictEqual(speakRun.body.workflow, 'ai.speak');
        assert.strictEqual(speakRun.body.input.text, '[pt-BR] good morning');
        assert.strictEqual(speakRun.body.input.response_format, 'wav');
        assert.strictEqual(speakRun.body.input.speed, 1.25);
        assert.deepStrictEqual(speakRun.opts.exact, { id: 'voice:gc_neural_chad', offers: [{ provider: 'google-tts', model: 'gc_neural_chad' }] });
        assert.strictEqual(speakRun.body.input.max_cost_usd, undefined);

        // Validation refuses before any run.
        const before = w.created.length;
        for (const [body, status] of [
            [{ text: '', to: 'es' }, 400],
            [{ text: 'x'.repeat(4097), to: 'es' }, 400],
            [{ text: 'hi' }, 400],
            [{ text: 'hi', to: 'not a language tag' }, 400],
            [{ text: 'hi', to: 'es', from: 'klingon-ish **' }, 400],
            [{ text: 'hi', to: 'es', voice: 'no-such-voice' }, 404],
            [{ text: 'hi', to: 'es', voice: 'gc_neural_chad', response_format: 'flac' }, 400],
            [{ text: 'hi', to: 'es', voice: 'gc_neural_chad', speed: 9 }, 400],
        ]) {
            r = await w.call(body);
            assert.strictEqual(r.status, status, `${JSON.stringify(body).slice(0, 80)} -> ${r.status}`);
            assert.ok(r.body && r.body.error && r.body.error.code, 'OpenAI-shaped error');
        }
        assert.strictEqual(w.created.length, before, 'no run was created for refused requests');

        // A user token may only translate for themselves; an app token never names a person.
        w.setPrincipal({ kind: 'user', subject: { id: 'usr_0123456789ABCDEFGHJKMNPQRS', type: 'user' } });
        r = await w.call({ text: 'hi', to: 'fr', x_openvibe: { on_behalf_of: { id: 'usr_99999999999999999999999999' } } });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(w.created.length, before, 'refused attribution created no run');
        r = await w.call({ text: 'hi', to: 'fr', x_openvibe: { on_behalf_of: { id: 'usr_0123456789ABCDEFGHJKMNPQRS' } } });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(w.created[w.created.length - 1].body.on_behalf_of.id, 'usr_0123456789ABCDEFGHJKMNPQRS');
        w.setPrincipal({ kind: 'app', app: { id: 'app_1' }, project: { id: 'prj_1', owner: { type: 'project', id: 'prj_1' } } });
        r = await w.call({ text: 'hi', to: 'fr', x_openvibe: { on_behalf_of: { id: 'usr_0123456789ABCDEFGHJKMNPQRS' } } });
        assert.strictEqual(r.status, 403);
    } finally { await w.close(); }

    // A failed translation is mapped and stops before speech; a failed speech run maps after translation.
    {
        const f = await startWorld({ failWorkflow: 'ai.translate-line' });
        try {
            const r = await f.call({ text: 'hi', to: 'es', voice: 'gc_neural_chad' });
            assert.strictEqual(r.status, 503);
            assert.strictEqual(r.body.error.code, 'run.failed');
            assert.strictEqual(f.created.length, 1, 'no speech run after a failed translation');
        } finally { await f.close(); }
        const s = await startWorld({ failWorkflow: 'ai.speak' });
        try {
            const r = await s.call({ text: 'hi', to: 'es', voice: 'gc_neural_chad' });
            assert.strictEqual(r.status, 503);
            assert.strictEqual(s.created.length, 2, 'translation ran before the failed speech');
        } finally { await s.close(); }
    }
    // Pending and empty translation outputs are never reported as a finished translation.
    {
        const p = await startWorld({ pendingWorkflow: 'ai.translate-line' });
        try {
            const r = await p.call({ text: 'hi', to: 'es' });
            assert.strictEqual(r.status, 504);
            assert.strictEqual(r.body.error.code, 'run.timeout');
        } finally { await p.close(); }
        const e = await startWorld({ emptyTranslation: true });
        try {
            const r = await e.call({ text: 'hi', to: 'es' });
            assert.strictEqual(r.status, 502);
            assert.strictEqual(r.body.error.code, 'run.failed');
        } finally { await e.close(); }
    }

    console.log('audio-translate-voice: workflow+templates registered, text-only and translate+speech cascade, voice pin, validation before runs, attribution, failure/pending/empty mapping');
})().catch((e) => { console.error(e); process.exit(1); });
