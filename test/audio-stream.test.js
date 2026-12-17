'use strict';
// The one live-speech interface (M30 step 1): /v1/audio/stream over WebSocket — hello/ready,
// PCM16 segments buffered to segmentMs, WAV segments as sent, flush, serialized cues, auth.
const assert = require('assert');
const http = require('http');
const WebSocket = require('ws');
const express = require('express');
const { attachAudioStream, _wavHeaderPcm16 } = require('../server/api/audio-stream');

const auth = {
    verify: async (token) => (token === 'good'
        ? { ok: true, claims: { cap: ['ai.run.create'] } }
        : { ok: false, code: 'token.bad_signature', reason: 'nope' }),
};

function startServer(transcribeSegment) {
    const server = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
    attachAudioStream(server, { auth, log: { warn: () => {} }, transcribeSegment, enabled: true });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `ws://127.0.0.1:${server.address().port}/v1/audio/stream` })));
}

function collect(ws) {
    const frames = [];
    const waiters = [];
    ws.on('message', (data) => {
        const f = JSON.parse(String(data));
        frames.push(f);
        for (let i = waiters.length - 1; i >= 0; i--) {
            if (waiters[i].pred(f)) { waiters[i].resolve(f); waiters.splice(i, 1); }
        }
    });
    return {
        frames,
        waitFor: (pred, ms = 4000) => {
            const hit = frames.find(pred);
            if (hit) return Promise.resolve(hit);
            return new Promise((resolve, reject) => {
                const w = { pred, resolve };
                waiters.push(w);
                setTimeout(() => reject(new Error(`timed out waiting for frame; got ${JSON.stringify(frames)}`)), ms);
            });
        },
    };
}

const pcm = (bytes) => Buffer.alloc(bytes);
const cuesOf = (frames) => frames.filter((f) => f.type === 'cue');

(async () => {
    let segCalls = 0;
    const stub = async ({ engine }) => {
        segCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return { segments: [{ start: 0.2, end: 0.7, text: 'hello world' }, { start: 0.8, end: 0.9, text: '' }], engine: engine === 'deepgram' ? 'deepgram' : 'whisper', language: 'en' };
    };
    const { server, url } = await startServer(stub);
    try {
        // Unauthenticated upgrade is refused before any socket opens.
        await new Promise((resolve, reject) => {
            const ws = new WebSocket(url);
            ws.on('error', (e) => resolve());
            ws.on('open', () => reject(new Error('unauthenticated stream opened')));
            setTimeout(() => reject(new Error('unauthenticated upgrade hung')), 3000);
        });

        // PCM16: chunks buffer to 1 s segments; cues land serialized, in stream order.
        const ws = new WebSocket(url, { headers: { Authorization: 'Bearer good' } });
        const box = collect(ws);
        await new Promise((r) => ws.on('open', r));
        ws.send(JSON.stringify({ type: 'hello', language: 'en', format: 'pcm16', sampleRate: 16000, segmentMs: 1000 }));
        const ready = await box.waitFor((f) => f.type === 'ready');
        assert.deepStrictEqual([ready.engine, ready.language, ready.segmentMs, ready.format], ['whisper', 'en', 1000, 'pcm16']);
        ws.send(pcm(16000));            // half a segment: nothing yet
        await new Promise((r) => setTimeout(r, 120));
        assert.strictEqual(segCalls, 0, 'no transcribe until a full segment buffered');
        ws.send(pcm(16000));            // segment complete
        ws.send(pcm(32000));            // segment 2 complete at once
        ws.send(pcm(16000));            // segment 3 partial
        ws.send(JSON.stringify({ type: 'flush' }));
        await box.waitFor((f) => f.type === 'flushed');
        const cues = cuesOf(box.frames);
        assert.strictEqual(cues.length, 3, `one cue per segment, empties dropped (${JSON.stringify(cues)})`);
        assert.deepStrictEqual(cues.map((c) => [c.fromMs, c.toMs]), [[200, 700], [1200, 1700], [2200, 2700]], 'segment offsets accumulate');
        assert.ok(cues.every((c) => c.final === true && c.engine === 'whisper' && c.text === 'hello world'));
        ws.send(JSON.stringify({ type: 'bye' }));
        await new Promise((r) => ws.on('close', r));

        // WAV mode: one message is one segment, duration from the WAV header.
        const ws2 = new WebSocket(url, { headers: { Authorization: 'Bearer good' } });
        const box2 = collect(ws2);
        await new Promise((r) => ws2.on('open', r));
        ws2.send(JSON.stringify({ type: 'hello', format: 'wav', engine: 'deepgram' }));
        const ready2 = await box2.waitFor((f) => f.type === 'ready');
        assert.strictEqual(ready2.engine, 'deepgram');
        const wav = Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]);
        ws2.send(wav);
        const cue2 = await box2.waitFor((f) => f.type === 'cue');
        assert.deepStrictEqual([cue2.fromMs, cue2.toMs, cue2.engine], [200, 700, 'deepgram']);
        ws2.close();

        // Audio before hello is an error frame, not a crash.
        const ws3 = new WebSocket(url, { headers: { Authorization: 'Bearer good' } });
        const box3 = collect(ws3);
        await new Promise((r) => ws3.on('open', r));
        ws3.send(pcm(100));
        const err = await box3.waitFor((f) => f.type === 'error');
        assert.strictEqual(err.code, 'audio.hello_first');
        ws3.close();
        // The Express-visible route (openapi inventory): enabled -> 426 upgrade-required;
    // disabled (the default) -> 503 speech_stream.disabled.
    {
        const app = express();
        const srv = http.createServer(app);
        attachAudioStream(srv, { auth, log: { warn: () => {} }, app, enabled: true, transcribeSegment: async () => ({ text: '', engine: 'whisper' }) });
        await new Promise((r) => srv.listen(0, '127.0.0.1', r));
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/v1/audio/stream`);
        assert.strictEqual(res.status, 426, 'enabled: a plain GET answers 426 Upgrade Required');
        await new Promise((r) => srv.close(r));

        const app2 = express();
        const srv2 = http.createServer(app2);
        attachAudioStream(srv2, { auth, log: { warn: () => {} }, app: app2, transcribeSegment: async () => ({ text: '', engine: 'whisper' }) });
        await new Promise((r) => srv2.listen(0, '127.0.0.1', r));
        const res2 = await fetch(`http://127.0.0.1:${srv2.address().port}/v1/audio/stream`);
        assert.strictEqual(res2.status, 503, 'disabled by default: a plain GET answers 503');
        const body2 = await res2.json();
        assert.strictEqual(body2.code, 'speech_stream.disabled', 'the disabled answer names itself');
        await new Promise((r) => srv2.close(r));
    }

    console.log('audio-stream: auth, hello/ready, pcm buffering + offsets, wav segments, flush, protocol errors');
    } finally {
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
