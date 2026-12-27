'use strict';
// The one live-speech interface (M30 step 1): /v1/audio/stream over WebSocket — hello/ready,
// PCM16 segments buffered to segmentMs, WAV segments as sent, flush, serialized cues, auth.
const assert = require('assert');
const { deadline } = require('./helpers/waits');
const http = require('http');
const WebSocket = require('ws');
const express = require('express');
const { spawnSync } = require('node:child_process');
const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0;
const { attachAudioStream, defaultTranscribeSegment, wavDurationMs, quotaCtxForClaims, deepgramUsdPerMinute, _wavHeaderPcm16 } = require('../server/api/audio-stream');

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
            let waiter;
            const next = new Promise(resolve => {
                waiter = { pred, resolve };
                waiters.push(waiter);
            });
            return deadline(next, ms, () => { throw new Error(`timed out waiting for frame; got ${JSON.stringify(frames)}`); }).finally(() => {
                const i = waiters.indexOf(waiter);
                if (i !== -1) waiters.splice(i, 1);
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
        await deadline(new Promise((resolve, reject) => {
            const ws = new WebSocket(url);
            ws.on('error', (e) => resolve());
            ws.on('open', () => reject(new Error('unauthenticated stream opened')));
        }), 3000, () => { throw new Error('unauthenticated upgrade hung'); });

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
        assert.deepStrictEqual(cues.map((c) => [c.fromMs, c.toMs]), [[200, 700], [1200, 1700], [2200, 2500]], 'segment offsets accumulate; the flushed 500 ms partial clips its cue at its end (09:48)');
        assert.ok(cues.every((c) => c.final === true && c.engine === 'whisper' && c.text === 'hello world'));
        ws.send(JSON.stringify({ type: 'bye' }));
        await new Promise((r) => ws.on('close', r));

        if (!HAS_FFMPEG) {
            console.log('audio-stream wav deepgram segment: skipped (no ffmpeg)');
        } else {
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
        }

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

    // WAV duration reads the fmt byte-rate field (09:48): 32000 data bytes at 16 kHz PCM16 = 1 s.
    assert.strictEqual(wavDurationMs(Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)])), 1000, 'the byte rate is read from its own header field');

    // Quota context from socket claims (09:48): person and service scopes match runs.
    assert.deepStrictEqual(quotaCtxForClaims({ sub: 'usr_00000000000000000000000001' }),
        { requesterType: 'user', requesterId: 'usr_00000000000000000000000001', workflowKey: 'audio.stream', actorKey: 'user:usr_00000000000000000000000001' });
    assert.deepStrictEqual(quotaCtxForClaims({ sub: 'svc:live' }),
        { requesterType: 'service', requesterId: 'live', workflowKey: 'audio.stream' });

    // Paid Deepgram never spends without budget admission (09:48).
    {
        let dgCalls = 0; let settled = null;
        const factory = () => ({ transcribe: async () => { dgCalls++; return { segments: [], model: 'nova', usage: { input: 0, output: 0, cached: 0 } }; } });
        // The paid lane validates duration against the audio file itself (10:40), so the
        // fixture is a real measured 10 s WAV, not a fictional path.
        const fsSeg = require('node:fs');
        const osSeg = require('node:os');
        const pathSeg = require('node:path');
        const segDir = fsSeg.mkdtempSync(pathSeg.join(osSeg.tmpdir(), 'ov-audio-seg-'));
        const segFile = pathSeg.join(segDir, 'seg.wav');
        fsSeg.writeFileSync(segFile, Buffer.concat([_wavHeaderPcm16(16000, 320000), pcm(320000)]));
        const segArg = { filePath: segFile, language: 'en', engine: 'deepgram', claims: { sub: 'usr_00000000000000000000000001' }, seconds: 10 };
        const noHook = defaultTranscribeSegment({ deepgramApiKey: 'test-key' }, { warn: () => {} }, { deepgramFactory: factory });
        await assert.rejects(() => noHook(segArg), (e) => e.code === 'audio.budget_unavailable', 'no admission hook: the paid lane refuses');
        assert.strictEqual(dgCalls, 0, 'no Deepgram call without admission');
        if (!HAS_FFMPEG) {
            console.log('audio-stream paid admission settle: skipped (no ffmpeg)');
        } else {
        const denying = defaultTranscribeSegment({ deepgramApiKey: 'test-key' }, { warn: () => {} }, {
            deepgramFactory: factory,
            admitPaidSegment: async () => { const e = new Error('quota'); e.code = 'quota.exceeded'; throw e; },
        });
        await assert.rejects(() => denying(segArg), (e) => e.code === 'quota.exceeded', 'a denied admission stops the segment');
        assert.strictEqual(dgCalls, 0, 'no Deepgram call when admission denies');
        const admitting = defaultTranscribeSegment({ deepgramApiKey: 'test-key' }, { warn: () => {} }, {
            deepgramFactory: factory,
            admitPaidSegment: async ({ seconds }) => ({ seconds }),
            settlePaidSegment: async (st) => { settled = st; },
        });
        await admitting(segArg);
        assert.strictEqual(dgCalls, 1, 'an admitted segment calls the provider once');
        assert.ok(settled && settled.result && settled.result.model === 'nova', 'the admitted segment settles its accounting');
        }
        fsSeg.rmSync(segDir, { recursive: true, force: true });
    }

    // Back-to-back WAVs reserve their spans at enqueue: cues never overlap (09:48).
    {
        const slow = async () => { await new Promise((r) => setTimeout(r, 150)); return { segments: [{ start: 0, end: 0.5, text: 'seg' }], engine: 'whisper', language: 'en' }; };
        const s2 = await startServer(slow);
        try {
            const wsx = new WebSocket(s2.url, { headers: { Authorization: 'Bearer good' } });
            const boxx = collect(wsx);
            await new Promise((r) => wsx.on('open', r));
            wsx.send(JSON.stringify({ type: 'hello', format: 'wav' }));
            await boxx.waitFor((f) => f.type === 'ready');
            const w = Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]);   // 1 s each
            wsx.send(w); wsx.send(w);
            wsx.send(JSON.stringify({ type: 'flush' }));
            await boxx.waitFor((f) => f.type === 'flushed');
            const cs = cuesOf(boxx.frames);
            assert.strictEqual(cs.length, 2, 'both WAV segments cue');
            assert.ok(cs[1].fromMs >= cs[0].toMs, `consecutive WAV cues do not overlap (${JSON.stringify(cs.map((c) => [c.fromMs, c.toMs]))})`);
            assert.strictEqual(cs[1].fromMs, 1000, 'the second WAV starts after the first WAV duration');
            wsx.close();
        } finally { s2.server.close(); }
    }

    // Queued audio bytes are capped: a flood behind a slow transcriber is refused (09:48).
    {
        const slow2 = async () => { await new Promise((r) => setTimeout(r, 250)); return { segments: [{ start: 0, end: 0.1, text: 'x' }], engine: 'whisper', language: 'en' }; };
        const s3 = await startServer(slow2);
        try {
            const wsy = new WebSocket(s3.url, { headers: { Authorization: 'Bearer good' } });
            const boxy = collect(wsy);
            await new Promise((r) => wsy.on('open', r));
            // The error frame arrives via the socket's own send path; collect() only parses
            // text frames, and the refusal also closes the socket.
            wsy.send(JSON.stringify({ type: 'hello', format: 'wav' }));
            await boxy.waitFor((f) => f.type === 'ready');
            const big = Buffer.concat([_wavHeaderPcm16(16000, 1024 * 1024), pcm(1024 * 1024)]);
            for (let i = 0; i < 30; i++) wsy.send(big);
            const errToo = await boxy.waitFor((f) => f.type === 'error' && f.code === 'audio.too_large', 8000);
            assert.ok(errToo, 'a queued-bytes flood is refused with audio.too_large');
            wsy.close();
        } finally { s3.server.close(); }
    }

    if (!HAS_FFMPEG) {
        console.log('audio-stream deepgram settle pricing: skipped (no ffmpeg)');
    } else {
    // Deepgram settles ACTUAL duration-based cost, not $0 (09:57): 1 s at the catalog minute price.
    // The estimate is reserved BEFORE dispatch and reconciled after (10:13).
    {
        let settledOpts = null; let reservedCtx = null; let reserveOpts = null; const order = [];
        const fakeQuotas = {
            reserve: async (ctx, opts) => { reservedCtx = ctx; reserveOpts = opts; order.push('reserve'); return []; },
            account: async (ctx, reserved, opts) => { settledOpts = opts; order.push('account'); },
        };
        const dgFactory = () => ({ transcribe: async () => { order.push('deepgram'); return { segments: [{ start: 0, end: 0.5, text: 'paid' }], model: 'nova-3', language: 'en' }; } });
        const server4 = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
        attachAudioStream(server4, { auth, log: { warn: () => {} }, enabled: true, config: { deepgramApiKey: 'test-key' }, quotas: fakeQuotas, deepgramFactory: dgFactory });
        await new Promise((r) => server4.listen(0, '127.0.0.1', r));
        const url4 = `ws://127.0.0.1:${server4.address().port}/v1/audio/stream`;
        try {
            const wsd = new WebSocket(url4, { headers: { Authorization: 'Bearer good' } });
            const boxd = collect(wsd);
            await new Promise((r) => wsd.on('open', r));
            wsd.send(JSON.stringify({ type: 'hello', format: 'wav', engine: 'deepgram' }));
            await boxd.waitFor((f) => f.type === 'ready');
            wsd.send(Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]));   // exactly 1 s
            await boxd.waitFor((f) => f.type === 'cue');
            assert.ok(settledOpts, 'the paid segment settles its quota account');
            assert.ok(Math.abs(settledOpts.cost - deepgramUsdPerMinute() / 60) < 1e-12, `settled cost is duration-priced at the catalog minute rate (got ${settledOpts.cost})`);
            assert.ok(reserveOpts && Math.abs(reserveOpts.costUsd - deepgramUsdPerMinute() / 60) < 1e-12, `the reservation carries the derived 1s estimate (got ${reserveOpts && reserveOpts.costUsd})`);
            assert.deepStrictEqual(order, ['reserve', 'deepgram', 'account'], 'dollars reserved before dispatch, reconciled after');
            assert.ok(Math.abs(settledOpts.reservedCostUsd - deepgramUsdPerMinute() / 60) < 1e-12, 'settle reconciles against the reserved estimate');
            assert.notStrictEqual(settledOpts.writeUsage, false, 'settle writes daily spend (no writeUsage:false)');
            assert.strictEqual(reservedCtx.workflowKey, 'audio.stream', 'the reservation rides the stream workflow key');
            wsd.close();
        } finally { server4.close(); }
    }
    }

    // Pending control work is bounded by coalescing (09:57): a flush/bye flood behind a slow
    // segment collapses to one flushed send and one close, never an unbounded chain.
    {
        const slow3 = async () => { await new Promise((r) => setTimeout(r, 300)); return { segments: [{ start: 0, end: 0.1, text: 'x' }], engine: 'whisper', language: 'en' }; };
        const s5 = await startServer(slow3);
        try {
            const wsz = new WebSocket(s5.url, { headers: { Authorization: 'Bearer good' } });
            const boxz = collect(wsz);
            await new Promise((r) => wsz.on('open', r));
            wsz.send(JSON.stringify({ type: 'hello', format: 'pcm16', sampleRate: 16000, segmentMs: 1000 }));
            await boxz.waitFor((f) => f.type === 'ready');
            wsz.send(pcm(32000));
            for (let i = 0; i < 10; i++) wsz.send(JSON.stringify({ type: 'flush' }));
            for (let i = 0; i < 5; i++) wsz.send(JSON.stringify({ type: 'bye' }));
            await boxz.waitFor((f) => f.type === 'flushed', 8000);
            let onClose;
            try {
                await deadline(new Promise(r => {
                    if (wsz.readyState === 3) r();
                    else { onClose = r; wsz.once('close', r); }
                }), 4000, () => undefined);
            } finally { if (onClose) wsz.off('close', onClose); }
            assert.strictEqual(boxz.frames.filter((f) => f.type === 'flushed').length, 1, 'a flush flood coalesces to one pending flushed send');
            assert.ok(!boxz.frames.some((f) => f.type === 'error'), 'coalescing bounds control work without refusing the socket');
            try { wsz.close(); } catch { /* */ }
        } finally { s5.server.close(); }
    }

    // Empty audio is refused before any provider work (10:13): zero-length frames and
    // header-only WAVs never reach a transcriber.
    {
        let stubCalls = 0;
        const counting = async () => { stubCalls++; return { segments: [], engine: 'whisper', language: 'en' }; };
        const s6 = await startServer(counting);
        try {
            const wse = new WebSocket(s6.url, { headers: { Authorization: 'Bearer good' } });
            const boxe = collect(wse);
            await new Promise((r) => wse.on('open', r));
            wse.send(JSON.stringify({ type: 'hello', format: 'wav' }));
            await boxe.waitFor((f) => f.type === 'ready');
            const emptyErrs = () => boxe.frames.filter((f) => f.type === 'error' && f.code === 'audio.empty').length;
            wse.send(Buffer.alloc(0));
            await boxe.waitFor((f) => f.type === 'error' && f.code === 'audio.empty');
            wse.send(Buffer.concat([_wavHeaderPcm16(16000, 0)]));   // header only: zero audio bytes
            await new Promise((resolve, reject) => {
                const t0 = Date.now();
                const iv = setInterval(() => {
                    if (emptyErrs() >= 2) { clearInterval(iv); resolve(); }
                    else if (Date.now() - t0 > 4000) { clearInterval(iv); reject(new Error('second empty refusal never arrived')); }
                }, 20);
            });
            assert.strictEqual(emptyErrs(), 2, 'both empty forms refused as audio.empty');
            assert.strictEqual(stubCalls, 0, 'no transcribe work for empty audio');
            wse.close();
        } finally { s6.server.close(); }
    }

    // An underivable duration never reaches the paid lane (10:13): no reservation, no spend.
    {
        let dgCalls = 0; let reserveCalls = 0;
        const fakeQ = { reserve: async () => { reserveCalls++; return []; }, account: async () => {} };
        const dgF = () => ({ transcribe: async () => { dgCalls++; return { segments: [], model: 'nova-3', language: 'en' }; } });
        const server6 = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
        attachAudioStream(server6, { auth, log: { warn: () => {} }, enabled: true, config: { deepgramApiKey: 'test-key' }, quotas: fakeQ, deepgramFactory: dgF });
        await new Promise((r) => server6.listen(0, '127.0.0.1', r));
        const url6 = `ws://127.0.0.1:${server6.address().port}/v1/audio/stream`;
        try {
            const wsg = new WebSocket(url6, { headers: { Authorization: 'Bearer good' } });
            const boxg = collect(wsg);
            await new Promise((r) => wsg.on('open', r));
            wsg.send(JSON.stringify({ type: 'hello', format: 'wav', engine: 'deepgram' }));
            await boxg.waitFor((f) => f.type === 'ready');
            wsg.send(Buffer.from('definitely not a wav file........'));
            const err = await boxg.waitFor((f) => f.type === 'error' && f.code === 'audio.bad_segment');
            assert.ok(err, 'an underivable duration refuses the paid segment');
            assert.strictEqual(dgCalls, 0, 'no provider spend on an unpriceable segment');
            assert.strictEqual(reserveCalls, 0, 'no reservation for an unpriceable segment');
            wsg.close();
        } finally { server6.close(); }
    }

    // Segment-job count is bounded, not only bytes (10:13): a flood of tiny segments is refused.
    {
        const slow4 = async () => { await new Promise((r) => setTimeout(r, 250)); return { segments: [{ start: 0, end: 0.1, text: 'x' }], engine: 'whisper', language: 'en' }; };
        const s7 = await startServer(slow4);
        try {
            const wsj = new WebSocket(s7.url, { headers: { Authorization: 'Bearer good' } });
            const boxj = collect(wsj);
            await new Promise((r) => wsj.on('open', r));
            wsj.send(JSON.stringify({ type: 'hello', format: 'wav' }));
            await boxj.waitFor((f) => f.type === 'ready');
            const tiny = Buffer.concat([_wavHeaderPcm16(16000, 32), pcm(32)]);
            for (let i = 0; i < 40; i++) wsj.send(tiny);
            const err = await boxj.waitFor((f) => f.type === 'error' && f.code === 'audio.too_large', 8000);
            assert.ok(err, 'a tiny-segment flood hits the job-count bound');
            wsj.close();
        } finally { s7.server.close(); }
    }

    // Queued segments never run after the socket closes (10:13).
    {
        let calls = 0;
        const slow5 = async () => { calls++; await new Promise((r) => setTimeout(r, 250)); return { segments: [{ start: 0, end: 0.1, text: 'x' }], engine: 'whisper', language: 'en' }; };
        const s8 = await startServer(slow5);
        try {
            const wsc = new WebSocket(s8.url, { headers: { Authorization: 'Bearer good' } });
            const boxc = collect(wsc);
            await new Promise((r) => wsc.on('open', r));
            wsc.send(JSON.stringify({ type: 'hello', format: 'wav' }));
            await boxc.waitFor((f) => f.type === 'ready');
            const oneSeg = Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]);
            wsc.send(oneSeg);
            await new Promise((r) => setTimeout(r, 60));   // first segment in flight
            wsc.send(oneSeg); wsc.send(oneSeg);            // two more queued behind it
            wsc.close();
            await new Promise((r) => setTimeout(r, 800));
            assert.strictEqual(calls, 1, 'queued segments are cancelled on close, only the in-flight one ran');
        } finally { s8.server.close(); }
    }

    // Each flush keeps its own boundary (10:13): audio between two flushes puts the second
    // ack after its own segment, never coalesced into the first flush's ack.
    {
        const segStub = async () => { await new Promise((r) => setTimeout(r, 40)); return { segments: [{ start: 0, end: 0.1, text: 'seg' }], engine: 'whisper', language: 'en' }; };
        const s9 = await startServer(segStub);
        try {
            const wsf = new WebSocket(s9.url, { headers: { Authorization: 'Bearer good' } });
            const boxf = collect(wsf);
            await new Promise((r) => wsf.on('open', r));
            wsf.send(JSON.stringify({ type: 'hello', format: 'pcm16', sampleRate: 16000, segmentMs: 1000 }));
            await boxf.waitFor((f) => f.type === 'ready');
            wsf.send(pcm(16000));                          // half of segment A
            wsf.send(JSON.stringify({ type: 'flush' }));   // remainder A + ack A queued
            wsf.send(pcm(16000));                          // half of segment B (intervening audio)
            wsf.send(JSON.stringify({ type: 'flush' }));   // remainder B + ack B must not coalesce into ack A
            await boxf.waitFor((f) => boxf.frames.filter((x) => x.type === 'flushed').length >= 2, 8000);
            const kinds = boxf.frames.filter((f) => f.type === 'cue' || f.type === 'flushed').map((f) => f.type);
            assert.deepStrictEqual(kinds, ['cue', 'flushed', 'cue', 'flushed'], `each flush completes after its own segment (got ${JSON.stringify(kinds)})`);
            wsf.close();
        } finally { s9.server.close(); }
    }

    if (!HAS_FFMPEG) {
        console.log('audio-stream normalized send pricing: skipped (no ffmpeg)');
    } else {
    // The paid lane sends a NORMALIZED file and prices exactly what it sends (10:56):
    // header == bytes after ffmpeg, so the reservation on measured seconds cannot be
    // billed differently from what was reserved.
    {
        let settledOpts = null; let reserveOpts = null; let sentPath = null; let sentMeasuredMs = null;
        const fakeQuotas2 = {
            reserve: async (ctx, opts) => { reserveOpts = opts; return []; },
            account: async (ctx, reserved, opts) => { settledOpts = opts; },
        };
        const dgFactory2 = () => ({ transcribe: async ({ filePath }) => { sentPath = filePath; sentMeasuredMs = wavDurationMs(require('node:fs').readFileSync(filePath)); return { segments: [{ start: 0, end: 1, text: 'paid2' }], model: 'nova-3', language: 'en' }; } });
        const server7 = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
        attachAudioStream(server7, { auth, log: { warn: () => {} }, enabled: true, config: { deepgramApiKey: 'test-key' }, quotas: fakeQuotas2, deepgramFactory: dgFactory2 });
        await new Promise((r) => server7.listen(0, '127.0.0.1', r));
        const url7 = `ws://127.0.0.1:${server7.address().port}/v1/audio/stream`;
        try {
            const ws7 = new WebSocket(url7, { headers: { Authorization: 'Bearer good' } });
            const box7 = collect(ws7);
            await new Promise((r) => ws7.on('open', r));
            ws7.send(JSON.stringify({ type: 'hello', format: 'wav', engine: 'deepgram' }));
            await box7.waitFor((f) => f.type === 'ready');
            ws7.send(Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]));   // measured 1.0 s
            const cue = await box7.waitFor((f) => f.type === 'cue');
            assert.ok(cue, 'the paid segment cues');
            assert.ok(sentPath && sentPath.endsWith('.norm.wav'), 'the provider receives the normalized file');
            assert.strictEqual(sentMeasuredMs, 1000, 'the sent file measures exactly the reserved 1 s');
            assert.ok(Math.abs(reserveOpts.costUsd - deepgramUsdPerMinute() / 60) < 1e-12, 'reservation priced on the normalized measured 1 s');
            assert.ok(Math.abs(settledOpts.cost - deepgramUsdPerMinute() / 60) < 1e-12, 'settle prices the measured duration');
            assert.ok(Math.abs(settledOpts.reservedCostUsd - deepgramUsdPerMinute() / 60) < 1e-12, 'reconciled against the 1 s estimate');
            ws7.close();
        } finally { server7.close(); }
    }
    }

    if (!HAS_FFMPEG) {
        console.log('audio-stream ambiguous hold: skipped (no ffmpeg)');
    } else {
    // An ambiguous provider failure KEEPS the reservation held (10:56): a 503 after
    // submission is not proof of no charge, so nothing is given back.
    {
        const accountCalls = [];
        const fakeQuotas3 = {
            reserve: async () => [],
            account: async (ctx, reserved, opts) => { accountCalls.push(opts); },
        };
        const dgFactory3 = () => ({ transcribe: async () => { const e = new Error('deepgram down'); e.code = 'provider.http'; e.status = 503; throw e; } });
        const server8 = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
        attachAudioStream(server8, { auth, log: { warn: () => {} }, enabled: true, config: { deepgramApiKey: 'test-key' }, quotas: fakeQuotas3, deepgramFactory: dgFactory3 });
        await new Promise((r) => server8.listen(0, '127.0.0.1', r));
        const url8 = `ws://127.0.0.1:${server8.address().port}/v1/audio/stream`;
        try {
            const ws8 = new WebSocket(url8, { headers: { Authorization: 'Bearer good' } });
            const box8 = collect(ws8);
            await new Promise((r) => ws8.on('open', r));
            ws8.send(JSON.stringify({ type: 'hello', format: 'wav', engine: 'deepgram' }));
            await box8.waitFor((f) => f.type === 'ready');
            ws8.send(Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]));
            const err = await box8.waitFor((f) => f.type === 'error');
            assert.ok(err, 'the segment fails');
            assert.strictEqual(accountCalls.length, 0, 'an ambiguous failure keeps the hold for reconciliation (no release, no settle)');
            ws8.close();
        } finally { server8.close(); }
    }
    }

    if (!HAS_FFMPEG) {
        console.log('audio-stream confirmed release: skipped (no ffmpeg)');
    } else {
    // Confirmed non-dispatch releases the reservation in full (10:56): provider.input
    // proves the provider was never called.
    {
        const accountCalls = [];
        const fakeQuotas4 = {
            reserve: async () => [],
            account: async (ctx, reserved, opts) => { accountCalls.push(opts); },
        };
        const dgFactory4 = () => ({ transcribe: async () => { const e = new Error('unreadable audio'); e.code = 'provider.input'; throw e; } });
        const server9 = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
        attachAudioStream(server9, { auth, log: { warn: () => {} }, enabled: true, config: { deepgramApiKey: 'test-key' }, quotas: fakeQuotas4, deepgramFactory: dgFactory4 });
        await new Promise((r) => server9.listen(0, '127.0.0.1', r));
        const url9 = `ws://127.0.0.1:${server9.address().port}/v1/audio/stream`;
        try {
            const ws9 = new WebSocket(url9, { headers: { Authorization: 'Bearer good' } });
            const box9 = collect(ws9);
            await new Promise((r) => ws9.on('open', r));
            ws9.send(JSON.stringify({ type: 'hello', format: 'wav', engine: 'deepgram' }));
            await box9.waitFor((f) => f.type === 'ready');
            ws9.send(Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]));
            const err = await box9.waitFor((f) => f.type === 'error');
            assert.ok(err, 'the segment fails');
            assert.strictEqual(accountCalls.length, 1, 'the confirmed-unbilled reservation is reconciled once');
            assert.strictEqual(accountCalls[0].cost, 0, 'no cost settles for a confirmed non-dispatch');
            assert.strictEqual(accountCalls[0].writeUsage, false, 'no daily usage for a confirmed non-dispatch');
            assert.ok(Math.abs(accountCalls[0].reservedCostUsd - deepgramUsdPerMinute() / 60) < 1e-12, 'the full estimate comes back out');
            ws9.close();
        } finally { server9.close(); }
    }
    }

    // No measured normalized audio -> no paid dispatch (11:17): with ffmpeg unreachable the
    // segment is refused before admission, and the provider is never called.
    {
        let reserveCalls = 0; let transcribeCalls = 0;
        const fakeQuotas5 = {
            reserve: async () => { reserveCalls++; return []; },
            account: async () => {},
        };
        const dgFactory5 = () => ({ transcribe: async () => { transcribeCalls++; return { segments: [], model: 'nova-3', language: 'en' }; } });
        const server10 = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
        attachAudioStream(server10, { auth, log: { warn: () => {} }, enabled: true, config: { deepgramApiKey: 'test-key' }, quotas: fakeQuotas5, deepgramFactory: dgFactory5 });
        await new Promise((r) => server10.listen(0, '127.0.0.1', r));
        const url10 = `ws://127.0.0.1:${server10.address().port}/v1/audio/stream`;
        const savedPath = process.env.PATH;
        try {
            const ws10 = new WebSocket(url10, { headers: { Authorization: 'Bearer good' } });
            const box10 = collect(ws10);
            await new Promise((r) => ws10.on('open', r));
            ws10.send(JSON.stringify({ type: 'hello', format: 'wav', engine: 'deepgram' }));
            await box10.waitFor((f) => f.type === 'ready');
            process.env.PATH = '';
            try {
                ws10.send(Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]));
                const err = await box10.waitFor((f) => f.type === 'error');
                assert.ok(err, 'the segment fails');
                assert.strictEqual(err.code, 'audio.bad_segment', `unmeasurable normalization refuses the paid lane (got ${err.code}: ${err.message})`);
            } finally { process.env.PATH = savedPath; }
            assert.strictEqual(transcribeCalls, 0, 'the provider is never called without measured normalized audio');
            assert.strictEqual(reserveCalls, 0, 'no reservation is taken for a refused segment');
            ws10.close();
        } finally { process.env.PATH = savedPath; server10.close(); }
    }

    if (!HAS_FFMPEG) {
        console.log('audio-stream quota-refusal temp lifetime: skipped (no ffmpeg)');
    } else {
    // Admission fails after normalization. Inspect only this socket fixture's file while
    // the socket is still open, and leave an unrelated normalized file alone.
    {
        const fsx = require('node:fs');
        const osx = require('node:os');
        const pathx = require('node:path');
        const unrelated = fsx.mkdtempSync(pathx.join(osx.tmpdir(), 'ov-audio-stream-unrelated-'));
        const sentinel = pathx.join(unrelated, 'other.norm.wav');
        const sentinelBytes = Buffer.from('unrelated fixture audio');
        const quotaErr = Object.assign(new Error('quota exceeded for service stream: $1 per day'), { code: 'quota.exceeded', status: 429 });
        let normalizedPath;
        let ws11;
        const transcribe = defaultTranscribeSegment({ deepgramApiKey: 'test-key' }, { warn: () => {} }, {
            admitPaidSegment: async () => {
                assert.ok(fsx.existsSync(normalizedPath), 'admission was reached with normalized audio');
                fsx.writeFileSync(sentinel, sentinelBytes);
                throw quotaErr;
            },
            deepgramFactory: () => assert.fail('a denied segment must not construct the provider'),
        });
        const server11 = http.createServer((req, res) => { res.writeHead(200); res.end('ok'); });
        attachAudioStream(server11, {
            auth, log: { warn: () => {} }, enabled: true,
            transcribeSegment: (args) => {
                normalizedPath = `${args.filePath}.norm.wav`;
                return transcribe(args);
            },
        });
        try {
            await new Promise((r) => server11.listen(0, '127.0.0.1', r));
            const url11 = `ws://127.0.0.1:${server11.address().port}/v1/audio/stream`;
            ws11 = new WebSocket(url11, { headers: { Authorization: 'Bearer good' } });
            const box11 = collect(ws11);
            await new Promise((r) => ws11.on('open', r));
            ws11.send(JSON.stringify({ type: 'hello', format: 'wav', engine: 'deepgram' }));
            await box11.waitFor((f) => f.type === 'ready');
            ws11.send(Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]));
            const err = await box11.waitFor((f) => f.type === 'error');
            assert.deepStrictEqual(err, { type: 'error', code: quotaErr.code, message: quotaErr.message });
            assert.strictEqual(ws11.readyState, WebSocket.OPEN, 'the socket has not cleaned up its whole directory');
            assert.ok(normalizedPath && !fsx.existsSync(normalizedPath), 'no normalized temp file survives a refusal at admission');
            assert.deepStrictEqual(fsx.readFileSync(sentinel), sentinelBytes, 'unrelated normalized audio remains untouched');
        } finally {
            if (ws11) ws11.terminate();
            server11.close();
            fsx.rmSync(unrelated, { recursive: true, force: true });
        }
    }
    }

    // Duration validation happens before paid admission (10:40): a claimed span that
    // disagrees with the audio itself never reaches the ledger.
    {
        const fs = require('node:fs');
        const os = require('node:os');
        const pathMod = require('node:path');
        const tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), 'ov-audio-stream-'));
        const filePath = pathMod.join(tmpDir, 'seg.wav');
        fs.writeFileSync(filePath, Buffer.concat([_wavHeaderPcm16(16000, 32000), pcm(32000)]));   // measured 1.0 s
        let admitted = 0;
        const transcribeSeg = defaultTranscribeSegment({ deepgramApiKey: 'k' }, { warn: () => {} }, {
            admitPaidSegment: async () => { admitted++; return {}; },
            settlePaidSegment: async () => {},
            deepgramFactory: () => ({ transcribe: async () => ({ segments: [], model: 'nova-3' }) }),
        });
        await assert.rejects(() => transcribeSeg({ filePath, language: 'en', engine: 'deepgram', claims: { sub: 'user:1' }, seconds: 30 }),
            (e) => e.code === 'audio.bad_segment', 'a 30 s claim on 1 s of audio is refused');
        assert.strictEqual(admitted, 0, 'no admission happens before validation passes');
        if (!HAS_FFMPEG) {
            console.log('audio-stream duration-validation dispatch: skipped (no ffmpeg)');
        } else {
            const okResult = await transcribeSeg({ filePath, language: 'en', engine: 'deepgram', claims: { sub: 'user:1' }, seconds: 1 });
            assert.strictEqual(admitted, 1, 'a consistent claim admits');
            assert.strictEqual(okResult.engine, 'deepgram');
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    console.log('audio-stream: auth, hello/ready, pcm buffering + offsets, wav segments, flush, protocol errors');
    } finally {
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
