'use strict';
// video.analyze: the AI reads a video (plan Z.9 step 4).
//
//   - the frame times: the scene cuts and one frame every 30 s, spread over the video and capped by the depth
//   - the words keep the times the speech provider gave them
//   - a name is kept only when the video shows or says it
//   - the explicit rule: nudity is fine, sex acts and a child with nudity are not
//   - a whole run on a stubbed ffprobe and ffmpeg: the seven steps in order, the output that matches
//     ai.video-analysis@1, and the receipt
//   - a video without sound: no transcript, and the run says so
//   - a URL that Media does not host is refused before a run is made
//   - a download stopped while it writes ends at once, so a stopped run or a shutdown is not held by it
//   - a write to the disk that fails ends the download with a named reason: the service keeps running, and a
//     short file is never taken for the whole video
//   - a video Media may not read: Media decides, and the run fails with that reason
//   - Media is asked as the token's verified person, never the body's on_behalf_of: on the download, the frame
//     uploads, the frames route, an idempotent retry and a run made before the viewer was stored
//   - a video deleted or made private later: the analysis, its list, its state, its frames (in Media or on this
//     host) and its run hold back the report, the transcript and the frames; Media that cannot answer is an error.
//     A video named by attachment or Media URL too: Media is asked with a HEAD on the address the run read
//   - the price: per minute of video and per depth
//   - the cost: every speech-to-text window and every try of a frame asked again is in the run's cost
//   - a real run on the real ffprobe and ffmpeg (skipped without them)
//
// No test reaches the internet: the model that reads the frames and writes the analysis is a local HTTP
// seam, the speech route is answered by the deterministic stub, and ffprobe and ffmpeg are stubbed.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeHttp = require('http');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const { boot, request, token, suite, seamServer, ALL } = require('./helpers');
const schemas = require('../server/schemas');
const va = require('../server/video-analysis');
const { classifyText } = require('../server/video-analysis/explicit');
const { createSource } = require('../server/video-analysis/source');
const { REPORT, FRAME_CAPS, DEPTHS } = require('../server/video-analysis/schema');

const HAS_FFMPEG = spawnSync('ffprobe', ['-version']).status === 0 && spawnSync('ffmpeg', ['-version']).status === 0;
const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'media-analysis.mp4'));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

/** A ffprobe and ffmpeg that answer without a video: the facts, the cuts, and the files they were asked for. */
function fakeTools({ duration = 60, cuts = [], audio = true, probeFails = false } = {}) {
    const calls = [];
    const spawnImpl = (bin, args) => {
        calls.push({ bin: String(bin), args: args.map(String) });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => {
            if (probeFails) { child.emit('close', 1); return; }
            if (String(bin).includes('ffprobe')) {
                const streams = [{ codec_type: 'video', codec_name: 'h264', width: 1280, height: 720, avg_frame_rate: '30000/1001', side_data_list: [{ rotation: 90 }] }];
                if (audio) streams.push({ codec_type: 'audio', codec_name: 'aac', sample_rate: 48000, channels: 2 });
                child.stdout.emit('data', JSON.stringify({ format: { duration: String(duration), size: '123456' }, streams }));
            } else if (args.includes('-filter:v')) {
                child.stderr.emit('data', cuts.map((t) => 'frame:0 pts:0 pts_time:' + t).join('\n'));
            } else {
                // A frame or an audio window: the file it was asked for.
                const out = args[args.length - 1];
                try { fs.writeFileSync(out, PNG); } catch (e) { /* the run notices the missing file */ }
            }
            child.emit('close', 0);
        });
        return child;
    };
    return { spawnImpl, calls };
}

/** Every word of the request, so the seam knows which call it is answering. */
const allText = (body) => [].concat(body.system || [], body.messages || [])
    .map((m) => (typeof m === 'string' ? m : (typeof m.content === 'string' ? m.content : JSON.stringify(m.content || m.text || '')))).join('\n');

const t = suite('video-analysis');
const tok = token('live', ALL);

/** The local OpenVibe.Media: the video it holds, and 404 for anything else. */
async function mediaServer(bytes = FIXTURE) {
    const server = nodeHttp.createServer((req, res) => {
        if (req.url === '/video.mp4') { res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end(bytes); return; }
        res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return {
        url: 'http://127.0.0.1:' + server.address().port,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
    };
}

/** A seam that answers the two model calls with fixed JSON. */
async function modelSeam() {
    return await seamServer((body) => {
        const text = allText(body);
        if (text.includes('describe one frame')) {
            return { json: { caption: 'A desk with a keyboard and a coffee cup.', text: 'README.md', people: [], objects: ['keyboard'], places: [], explicit: 'fine' } };
        }
        return { json: {
            summary: 'A short screen recording of a developer editing a README file.',
            chapters: [{ start: 0, end: 30, title: 'The README' }],
            entities: [{ name: 'README.md', kind: 'object', evidence: [{ t: 5, from: 'frame' }] }, { name: 'Nobody', kind: 'person', evidence: [{ t: 7, from: 'speech' }] }],
            tags: ['screen recording', 'developer'],
            answer: 'It shows a README file being edited.',
        } };
    });
}

/** A service with the stubbed tools, the model on the seam and Media on the local server. */
async function service({ tools = null, media, seam, env = {}, mediaStore = null } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-video-'));
    const h = await boot({
        ...(tools ? { spawnImpl: tools.spawnImpl } : {}),
        ...(mediaStore ? { mediaStore } : {}),
        env: {
            OV_MEDIA_INTERNAL_URL: media.url, OV_MEDIA_URL: media.url,
            AI_HTTP_SEAM_URL: seam.url, AI_FREE_PROVIDERS: 'http-seam', AI_FREE_DAILY_TOKENS: '100000',
            AI_VIDEO_ANALYSIS_DIR: dir, AI_VIDEO_ANALYSIS_DISK_RESERVE_BYTES: '0',
            ...env,
        },
    });
    // The seam is the model that reads the frames and writes the analysis; the stub still hears the audio.
    await h.registry.upsertProvider({ key: 'http-seam', capabilities: ['chat', 'generate', 'json', 'summarize', 'classify', 'extract', 'enrich', 'vision'], default_model: 'video-fake', billing_profile: 'free', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
    await h.registry.upsertModel({ provider_key: 'http-seam', model_key: 'video-fake', type: 'chat', status: 'active', supports: { json: true, vision: true }, cost: { in_per_mtok: 0, out_per_mtok: 0, cached_per_mtok: 0 } }, { actor: 'test' });
    return { ...h, dir };
}

async function waitFor(base, id, ms = 60000) {
    const started = Date.now();
    for (;;) {
        const r = await request(base, 'GET', '/api/v1/video-analyses/' + id + '/state', { tok });
        const st = r.body && r.body.video_analysis;
        if (st && ['succeeded', 'failed', 'cancelled'].includes(st.status)) return st;
        if (Date.now() - started > ms) return st || null;
        await new Promise((r) => setTimeout(r, 40));
    }
}

t.test('the frame times: the cuts and one every 30 s, capped by the depth', () => {
    const times = va.pickTimes({ sceneTimes: [8, 16, 24], duration: 60, everySec: 30, cap: 12 });
    assert.deepStrictEqual(times, [0, 8, 16, 24, 30]);
    const many = va.pickTimes({ sceneTimes: Array.from({ length: 300 }, (_, i) => i * 2 + 1), duration: 600, everySec: 30, cap: 12 });
    assert.strictEqual(many.length, 12, 'at most 12 frames for a quick run');
    assert.strictEqual(many[0], 0, 'the first frame is kept');
    assert.ok(many[many.length - 1] <= 600);
    assert.deepStrictEqual(FRAME_CAPS, { quick: 12, standard: 32, deep: 96 });
});

t.test('the words keep the times the speech provider gave them', () => {
    const w = va.wordsOf([{ start: 0, end: 2, text: 'hello there', words: [{ start: 0, end: 1, text: 'hello' }, { start: 1, end: 2, text: 'there' }] }], 60);
    assert.deepStrictEqual(w, [{ t0: 60, t1: 61, w: 'hello' }, { t0: 61, t1: 62, w: 'there' }], 'a window\'s words carry the window\'s offset');
    const whole = va.wordsOf([{ start: 3, end: 5, text: 'a sentence' }], 0);
    assert.deepStrictEqual(whole, [{ t0: 3, t1: 5, w: 'a sentence' }], 'a provider with no word times keeps its own times; nothing is invented');
});

t.test('a name is kept only when the video shows or says it', () => {
    const frames = [{ caption: 'A desk with a keyboard.', text: 'README.md' }];
    const transcriptText = 'we open the readme file';
    const kept = va.verifyEntities([
        { name: 'README.md', kind: 'object', evidence: [{ t: 5, from: 'frame' }] },
        { name: 'keyboard', kind: 'object', evidence: [{ t: 6, from: 'frame' }] },
        { name: 'Nobody', kind: 'person', evidence: [{ t: 7, from: 'speech' }] },
        { name: 'readme', kind: 'object', evidence: [{ t: 9, from: 'speech' }] },
        { name: 'README.md', kind: 'object', evidence: [{ t: 900, from: 'frame' }] },
    ], { frames, transcriptText, duration: 60 });
    assert.deepStrictEqual(kept.entities.map((e) => e.name), ['README.md', 'keyboard', 'readme']);
    assert.deepStrictEqual(kept.dropped, ['Nobody (not shown or said)', 'README.md (no time in the video)']);
    const chapters = va.verifyChapters([{ start: 0, end: 30, title: 'One' }, { start: 40, end: 20, title: 'Backwards' }, { start: 100, end: 120, title: 'Past the end' }], 60);
    assert.deepStrictEqual(chapters, [{ start: 0, end: 30, title: 'One' }]);
});

t.test('the explicit rule: nudity is fine, sex acts and a child with nudity are not', () => {
    assert.strictEqual(classifyText('A person stands in the light.').category, 'fine');
    assert.strictEqual(classifyText('A nude body is shown.').category, 'fine', 'nudity is allowed');
    assert.strictEqual(classifyText('The scene shows sexual activity.').category, 'sex_acts');
    assert.strictEqual(classifyText('A child is naked in the same picture.').category, 'minor_sexual');
    assert.strictEqual(classifyText('Kids in swimsuits at the beach.').category, 'fine');
});

t.test('the price: per minute of video and per depth', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools();
    const h = await service({ tools, media, seam });
    try {
        const r = await request(h.base, 'GET', '/api/v1/video-analyses/pricing', {});
        assert.strictEqual(r.status, 200, r.text.slice(0, 200));
        assert.strictEqual(r.body.workflow, 'video.analyze');
        assert.strictEqual(r.body.schema, 'ai.video-analysis@1');
        const byDepth = Object.fromEntries(r.body.depths.map((d) => [d.key, d]));
        assert.deepStrictEqual(Object.keys(byDepth).sort(), [...DEPTHS].sort());
        assert.strictEqual(byDepth.quick.frames, 12);
        assert.strictEqual(byDepth.standard.frames, 32);
        assert.strictEqual(byDepth.deep.frames, 96);
        assert.ok(byDepth.quick.price_usd_per_minute > 0 && byDepth.deep.price_usd_per_minute > byDepth.quick.price_usd_per_minute);
        // A ten minute video: the price is the rate times the minutes, and never under the floor.
        const ten = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick', duration_s: 600 } });
        assert.strictEqual(ten.status, 202, ten.text.slice(0, 300));
        assert.strictEqual(ten.body.price_usd, Math.round(byDepth.quick.price_usd_per_minute * 10 * 1e6) / 1e6);
        const short = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick', duration_s: 5 } });
        assert.strictEqual(short.body.price_usd, byDepth.quick.price_usd_min, 'a short video pays the floor');
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('the cost: every speech-to-text window and every try of a retried frame is on the run and its receipt', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    // 60 s of video, read in two 30 s speech windows; frames at 0, 10 and 30 s.
    const tools = fakeTools({ duration: 60, cuts: [10] });
    const h = await service({ tools, media, seam, env: { AI_VIDEO_ANALYSIS_STT_WINDOW_SEC: '30' } });
    // A stub upstream behind the provider pool's contract: each attempt is logged with what it cost, and the
    // answer carries that cost. The second frame (10 s) answers badly once; the third (30 s) answers badly twice.
    const realExecute = h.pool.execute;
    const PRICE = { transcribe: 0.0125, frame: 0.002, analyse: 0.03 };
    const bad = new Map([['2', 1], ['3', 2]]);
    h.pool.execute = async (route, operation, req, ctx = {}) => {
        const prompt = operation === 'chat' ? allText({ system: (req.system || []).map((x) => x.text), messages: req.messages }) : '';
        const kind = operation === 'transcribe' ? 'transcribe' : (prompt.includes('describe one frame') ? 'frame' : 'analyse');
        const usage = { input: kind === 'transcribe' ? 0 : 100, output: kind === 'transcribe' ? 0 : 20 };
        const cost = PRICE[kind];
        if (ctx.logRequest) await ctx.logRequest({ operation, provider_key: 'paid-stub', model_key: kind + '-model', route_key: route.key, status: 'ok', tokens_in: usage.input, tokens_out: usage.output, cost_usd: cost });
        let result;
        if (kind === 'transcribe') {
            result = { language: 'en', text: 'hello there', segments: [{ start: 1, end: 2, text: 'hello there' }] };
        } else if (kind === 'frame') {
            const at = (prompt.match(/This is frame (\d+) of/) || [])[1];
            const left = bad.get(at) || 0;
            if (left > 0) { bad.set(at, left - 1); result = { text: 'not json at all' }; }
            else result = { json: { caption: 'A desk with a keyboard.', text: 'README.md', people: [], objects: [], places: [], explicit: 'fine' } };
        } else {
            result = { json: { summary: 'A README is edited.', chapters: [{ start: 0, end: 30, title: 'The README' }], entities: [], tags: ['readme'] } };
        }
        return { result, provider: 'paid-stub', model: kind + '-model', usage, cost, synthetic: false };
    };
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick' } });
        assert.strictEqual(created.status, 202, created.text.slice(0, 300));
        const id = created.body.video_analysis.id;
        const state = await waitFor(h.base, id);
        assert.strictEqual(state.status, 'succeeded', JSON.stringify(state.error));
        assert.ok(state.gaps.some((g) => g.includes('30 s could not be read')), 'the frame that answered badly twice is a named gap: ' + JSON.stringify(state.gaps));
        const out = (await request(h.base, 'GET', '/api/v1/video-analyses/' + id, { tok })).body.video_analysis.report;
        assert.ok(schemas.validate(REPORT, out).valid, 'the report still matches ai.video-analysis@1');
        const attempts = await h.db.prepare('SELECT operation, cost_usd, tokens_in, tokens_out FROM requests WHERE run_id = ?').all(id);
        const round = (n) => Math.round(Number(n) * 1e6) / 1e6;
        const sum = round(attempts.reduce((n, a) => n + Number(a.cost_usd), 0));
        assert.strictEqual(attempts.filter((a) => a.operation === 'transcribe').length, 2, 'two speech-to-text windows');
        assert.strictEqual(attempts.filter((a) => a.operation === 'chat').length, 3 + 2 + 1, 'three frames, two asked again, one analysis');
        assert.strictEqual(sum, round(2 * PRICE.transcribe + 5 * PRICE.frame + PRICE.analyse));
        assert.strictEqual(round(out.receipt.cost_usd), sum, 'the receipt counts every provider attempt');
        // The analysis says succeeded from inside its run; the run row (its cost) is written when that run returns.
        const live = h.runs.inflight.get(id);
        assert.strictEqual((await h.runs.wait({ run: { id }, promise: live ? live.promise : null }, 30000)).status, 'succeeded');
        const run = await h.db.prepare('SELECT cost_usd, tokens_in, tokens_out FROM runs WHERE id = ?').get(id);
        assert.strictEqual(round(run.cost_usd), sum, 'the run (and so its settlement) counts every provider attempt');
        assert.strictEqual(Number(run.tokens_in), attempts.reduce((n, a) => n + Number(a.tokens_in), 0), 'and every attempt\'s tokens');
        assert.strictEqual(round(out.receipt.steps.find((s) => s.key === 'transcript').cost_usd), round(2 * PRICE.transcribe), 'the transcript step says what it cost');
        assert.strictEqual(round(out.receipt.steps.reduce((n, s) => n + (s.cost_usd || 0), 0)), sum, 'the steps add up to the total');
    } finally { h.pool.execute = realExecute; await h.stop(); await media.close(); await seam.close(); }
});

t.test('a URL that Media does not host is refused before a run is made', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools();
    const h = await service({ tools, media, seam });
    try {
        const r = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: 'https://example.org/video.mp4', depth: 'quick' } });
        assert.strictEqual(r.status, 422, r.text.slice(0, 300));
        assert.strictEqual(r.body.code, 'input.invalid');
        assert.ok(!tools.calls.length, 'nothing was fetched and no tool ran');
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('a download stopped while it writes ends at once: a stopped run or a shutdown is not held by it', async () => {
    // Media sends 64 KiB of the video and then the rest, so the download is still writing when more of it is
    // waiting to be read. The first write to the disk is slow (300 ms) and the stop comes 100 ms into it. Node's
    // `for await` over a fetch body never settles after that stop; the download must end with it.
    const server = nodeHttp.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.flushHeaders();
        setTimeout(() => { res.write(FIXTURE.subarray(0, 65536)); setTimeout(() => res.end(FIXTURE.subarray(65536)), 20); }, 20);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + server.address().port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-video-dl-'));
    const source = createSource({ config: { media: { internalUrl: url }, videoAnalysis: { reserveBytes: 0 } } });
    const ac = new AbortController();
    const write = fs.WriteStream.prototype._write;
    let slowed = false;
    fs.WriteStream.prototype._write = function (chunk, encoding, cb) {
        if (slowed) return write.call(this, chunk, encoding, cb);
        slowed = true;
        setTimeout(() => ac.abort(), 100);
        return write.call(this, chunk, encoding, (err) => setTimeout(() => cb(err), 300));
    };
    let timer;
    try {
        const outcome = await Promise.race([
            source.download(url + '/video.mp4', { dir, signal: ac.signal, maxBytes: 1e9 }).then(() => 'finished', (err) => 'stopped: ' + (err && err.name)),
            new Promise((r) => { timer = setTimeout(() => r('still waiting after 5 s'), 5000); }),
        ]);
        assert.strictEqual(outcome, 'stopped: AbortError');
        assert.ok(slowed && ac.signal.aborted, 'the stop came while the download was writing');
    } finally {
        clearTimeout(timer);
        fs.WriteStream.prototype._write = write;
        server.closeAllConnections();
        await new Promise((r) => server.close(() => r()));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

t.test('a write to the disk that fails is the download\'s failure: the service keeps running, a short file is not the video', async () => {
    // The room is checked before the download; another run can fill the disk while it is under way. Without a
    // listener the write stream's error stopped the whole service, and a failure on the last write returned the
    // short file as the whole video.
    const server = nodeHttp.createServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'video/mp4' });
        res.end(req.url === '/small.mp4' ? FIXTURE.subarray(0, 1000) : Buffer.concat([FIXTURE, FIXTURE, FIXTURE, FIXTURE]));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + server.address().port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-video-dl-'));
    const source = createSource({ config: { media: { internalUrl: url }, videoAnalysis: { reserveBytes: 0 } } });
    const write = fs.WriteStream.prototype._write;
    const writev = fs.WriteStream.prototype._writev;
    const uncaught = [];
    const onUncaught = (err) => { uncaught.push(err); };
    const listeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', onUncaught);
    let timer;
    const outcome = (p) => Promise.race([
        p.then((got) => 'finished: ' + got.size + ' bytes', (err) => 'failed: ' + (err && err.status) + ' ' + (err && err.code)),
        new Promise((r) => { timer = setTimeout(() => r('still waiting after 5 s'), 5000); }),
    ]).finally(() => clearTimeout(timer));
    const fail = (code) => function (chunk, encoding, cb) { (typeof encoding === 'function' ? encoding : cb)(Object.assign(new Error(code + ': failed'), { code })); };
    try {
        // The disk fills up in the middle of the video.
        let writes = 0;
        fs.WriteStream.prototype._write = function (chunk, encoding, cb) { return ++writes >= 2 ? fail('ENOSPC').call(this, chunk, encoding, cb) : write.call(this, chunk, encoding, cb); };
        fs.WriteStream.prototype._writev = function (chunks, cb) { return ++writes >= 2 ? cb(Object.assign(new Error('ENOSPC: failed'), { code: 'ENOSPC' })) : writev.call(this, chunks, cb); };
        assert.strictEqual(await outcome(source.download(url + '/video.mp4', { dir, signal: new AbortController().signal, maxBytes: 1e9 })), 'failed: 503 media.no_space');
        // The only write fails after the body has been read: the file is short, the download is a failure.
        fs.WriteStream.prototype._write = function (chunk, encoding, cb) { setImmediate(() => cb(Object.assign(new Error('EIO: failed'), { code: 'EIO' }))); };
        fs.WriteStream.prototype._writev = function (chunks, cb) { setImmediate(() => cb(Object.assign(new Error('EIO: failed'), { code: 'EIO' }))); };
        assert.strictEqual(await outcome(source.download(url + '/small.mp4', { dir, signal: new AbortController().signal, maxBytes: 1e9 })), 'failed: 503 media.write_failed');
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(uncaught.map((e) => e.code), [], 'no write error escaped the download');
    } finally {
        fs.WriteStream.prototype._write = write;
        fs.WriteStream.prototype._writev = writev;
        process.removeListener('uncaughtException', onUncaught);
        for (const l of listeners) process.on('uncaughtException', l);
        server.closeAllConnections();
        await new Promise((r) => server.close(() => r()));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

t.test('an answer without a body is refused, and no file is left open for it', async () => {
    // A 204, or any ok answer whose body is null, has no video in it. The download opened its file before it
    // looked at the body, so the body's TypeError left that file open: the run's cleanup removed the name, the
    // descriptor stayed, and each such run brought the service closer to EMFILE.
    const server = nodeHttp.createServer((req, res) => { res.writeHead(204); res.end(); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + server.address().port;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-video-dl-'));
    const openIn = () => fs.readdirSync('/proc/self/fd').filter((fd) => {
        try { return fs.readlinkSync('/proc/self/fd/' + fd).startsWith(dir + path.sep); } catch { return false; }
    });
    const outcome = (p) => p.then((got) => 'finished: ' + got.size + ' bytes', (err) => 'failed: ' + (err && err.status) + ' ' + (err && err.code));
    try {
        const real = createSource({ config: { media: { internalUrl: url }, videoAnalysis: { reserveBytes: 0 } } });
        const stub = createSource({ config: { media: { internalUrl: url }, videoAnalysis: { reserveBytes: 0 } }, fetchImpl: async () => new Response(null, { status: 200 }) });
        const got = [];
        for (const source of [real, stub]) got.push(await outcome(source.download(url + '/video.mp4', { dir, signal: new AbortController().signal, maxBytes: 1e9 })));
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(openIn(), [], 'no file in the work directory is still open');
        assert.deepStrictEqual(got, ['failed: 503 media.unavailable', 'failed: 503 media.unavailable'], 'a 204 and an ok answer with a null body are both refused');
        assert.deepStrictEqual(fs.readdirSync(dir), [], 'and no file was made for them');
    } finally {
        server.closeAllConnections();
        await new Promise((r) => server.close(() => r()));
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

t.test('a run: the seven steps, the schema, and the receipt', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools({ duration: 60, cuts: [8, 16, 24] });
    const h = await service({ tools, media, seam });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick', ask: 'What is on the screen?' } });
        assert.strictEqual(created.status, 202, created.text.slice(0, 400));
        const id = created.body.video_analysis.id;
        const state = await waitFor(h.base, id);
        assert.strictEqual(state.status, 'succeeded', JSON.stringify(state.error));
        const done = await request(h.base, 'GET', '/api/v1/video-analyses/' + id, { tok });
        const out = done.body.video_analysis.report;
        assert.ok(out, 'the report is stored');
        // The output matches the published document.
        const v = schemas.validate(REPORT, out);
        assert.ok(v.valid, JSON.stringify(v.errors));
        assert.strictEqual(out.duration_s, 60);
        assert.strictEqual(out.probe.video.width, 1280);
        assert.strictEqual(out.probe.video.fps, 29.97);
        assert.strictEqual(out.probe.video.rotation, 90);
        assert.strictEqual(out.probe.audio.codec, 'aac');
        // The steps, in order, each one in the receipt.
        assert.deepStrictEqual(out.receipt.steps.map((s) => s.key), ['probe', 'keyframes', 'transcript', 'describe', 'analyse', 'explicit']);
        assert.ok(out.receipt.steps.every((s) => ['done', 'skipped', 'failed'].includes(s.status)));
        assert.ok(out.receipt.steps.find((s) => s.key === 'probe').detail.includes('60 s'));
        assert.ok(typeof out.receipt.cost_usd === 'number' && out.receipt.cost_usd >= 0);
        assert.ok(out.receipt.models.length >= 2, 'the frames were read and the video was written up');
        assert.ok(out.receipt.models.every((m) => ['describe', 'analyse', 'explicit'].includes(m.step)));
        // The frames: at most the cap for the depth, each with what was shown and the text on screen.
        assert.ok(out.keyframes.length > 0 && out.keyframes.length <= 12, 'at most 12 frames for a quick run');
        assert.ok(out.keyframes.every((f) => typeof f.t === 'number' && f.url.includes('/frames/') && f.caption));
        assert.ok(out.keyframes.every((f) => f.text === 'README.md'));
        // The transcript: the words with their times.
        assert.ok(out.transcript.words.length > 0, 'the speech route answered');
        assert.ok(out.transcript.words.every((x) => x.t0 <= x.t1 && typeof x.w === 'string' && x.w));
        assert.ok(out.transcript.text.length > 0);
        // The chapters, the summary, the names that were shown, the tags and the answer.
        assert.ok(out.summary.includes('README'));
        assert.deepStrictEqual(out.chapters, [{ start: 0, end: 30, title: 'The README' }]);
        assert.deepStrictEqual(out.entities.map((e) => e.name), ['README.md'], 'a name the video does not show or say is not kept');
        assert.deepStrictEqual(out.entities[0].evidence, [{ t: 5, from: 'frame' }]);
        assert.deepStrictEqual(out.tags, ['screen recording', 'developer']);
        assert.strictEqual(out.answer, 'It shows a README file being edited.');
        assert.strictEqual(out.explicit.category, 'fine');
        // The tools really ran: ffprobe read the facts and ffmpeg took the frames.
        assert.ok(tools.calls.some((c) => c.bin.includes('ffprobe')));
        assert.strictEqual(tools.calls.filter((c) => c.bin.includes('ffmpeg') && c.args.includes('-frames:v')).length, out.keyframes.length);
        // The frame is served back to the owner alone.
        const frame = await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/0', { tok });
        assert.strictEqual(frame.status, 200, frame.text.slice(0, 200));
        assert.strictEqual(frame.headers.get('content-type'), 'image/jpeg');
        assert.ok(frame.headers.get('cache-control').includes('no-store'));
        // The run's own receipt is on the run row too.
        const run = await request(h.base, 'GET', '/api/v1/runs/' + id, { tok });
        assert.strictEqual(run.body.run.status, 'succeeded');
        assert.ok(run.body.run.usage, 'the run kept its usage');
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('the caps per depth: a long video is read at most 12 frames at quick', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools({ duration: 600, cuts: Array.from({ length: 200 }, (_, i) => i * 3 + 1) });
    const h = await service({ tools, media, seam });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick' } });
        const state = await waitFor(h.base, created.body.video_analysis.id);
        assert.strictEqual(state.status, 'succeeded', JSON.stringify(state.error));
        const done = await request(h.base, 'GET', '/api/v1/video-analyses/' + created.body.video_analysis.id, { tok });
        const out = done.body.video_analysis.report;
        assert.strictEqual(out.keyframes.length, 12, 'twelve frames for a quick run, whatever the length of the video');
        assert.strictEqual(out.keyframes[0].t, 0);
        assert.strictEqual(out.duration_s, 600);
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('a video without sound: no transcript, and the run says so', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools({ duration: 30, cuts: [5], audio: false });
    const h = await service({ tools, media, seam });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick' } });
        const state = await waitFor(h.base, created.body.video_analysis.id);
        assert.strictEqual(state.status, 'succeeded', JSON.stringify(state.error));
        const done = await request(h.base, 'GET', '/api/v1/video-analyses/' + created.body.video_analysis.id, { tok });
        const out = done.body.video_analysis.report;
        assert.deepStrictEqual(out.transcript, { lang: 'und', words: [], text: '' });
        assert.strictEqual(out.probe.audio, null);
        const step = out.receipt.steps.find((s) => s.key === 'transcript');
        assert.strictEqual(step.status, 'skipped');
        assert.ok(state.gaps.some((g) => g.includes('no sound')), JSON.stringify(state.gaps));
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('a video the requester may not read: Media decides, and the run fails with that reason', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools();
    const h = await service({ tools, media, seam });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/missing.mp4', depth: 'quick' } });
        assert.strictEqual(created.status, 202, created.text.slice(0, 300));
        const state = await waitFor(h.base, created.body.video_analysis.id);
        assert.strictEqual(state.status, 'failed');
        assert.strictEqual(state.error.code, 'media.not_readable');
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('a private video: Media is asked as the token\'s verified person, never the body\'s on_behalf_of', async () => {
    const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const VIDEO = 'med_0123456789ABCDEFGHJKMNPQRS';
    const PUBLIC = 'med_0123456789ABCDEFGHJKMNPQRT';
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools({ duration: 30, cuts: [5] });
    // OpenVibe.Media: the video is PERSON's and private, PUBLIC is anyone's, and a frame is readable by whoever kept it.
    const access = []; const uploads = []; let frameSeq = 0; const keptBy = new Map();
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const mediaFetch = async (url, init = {}) => {
        const u = String(url); const hd = init.headers || {};
        if (u === 'http://media.test/api/v1/objects/access') {
            const id = JSON.parse(init.body).objects[0].object_id;
            const viewer = hd['X-OV-Viewer-Subject'] || null;
            access.push({ id, viewer });
            const allowed = id === PUBLIC || (keptBy.has(id) ? keptBy.get(id) === viewer : viewer === PERSON);
            return json({ results: [{ allowed, object_id: id, app_id: 'ai' }] });
        }
        const dl = /\/api\/v2\/ai\/objects\/(med_[0-9A-Z]{26})\/download/.exec(u);
        if (dl) return json({ url: dl[1] === VIDEO || dl[1] === PUBLIC ? media.url + '/video.mp4' : 'https://signed.test/f/' + dl[1] });
        if (u.startsWith('https://signed.test/f/')) return new Response(PNG, { headers: { 'content-type': 'image/jpeg' } });
        if (u === 'http://media.test/api/v2/ai/objects' && init.method === 'POST') {
            const id = 'med_FRAME' + String(++frameSeq).padStart(21, '0');
            uploads.push({ id, subject: hd['X-OV-Subject'] || null });
            keptBy.set(id, hd['X-OV-Subject'] || null);
            return json({ id, upload: { url: '/up/' + id } });
        }
        if (u.startsWith('http://media.test/up/')) return json({});
        if (/\/objects\/med_[0-9A-Z]{26}\/complete$/.test(u)) return json({ object: { mime_type: 'image/jpeg' } });
        return json({}, 404);
    };
    const mediaStore = require('../server/media-store').createMediaStore({
        config: { media: { internalUrl: 'http://media.test', app: 'ai' }, networkInternalUrl: 'http://network.test' },
        env: { OV_OAUTH_CLIENT_SECRET: 'not-a-secret' }, fetchImpl: mediaFetch,
        tokens: { authHeaders: async () => ({ Authorization: 'Bearer ai-service-token' }) },
    });
    const h = await service({ tools, media, seam, mediaStore });
    const body = { media_id: VIDEO, depth: 'quick', on_behalf_of: { type: 'user', id: PERSON } };
    try {
        // A plain service token that names PERSON in the body: Media is asked as nobody, and the run cannot read it.
        const plain = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body });
        assert.strictEqual(plain.status, 202, plain.text.slice(0, 300));
        const denied = await waitFor(h.base, plain.body.video_analysis.id);
        assert.strictEqual(denied.status, 'failed', JSON.stringify(denied));
        assert.strictEqual(denied.error.code, 'media.not_readable');
        assert.ok(access.length >= 1, 'Media was asked');
        assert.ok(access.every((a) => a.viewer !== PERSON), 'no Media access call carries the body\'s person: ' + JSON.stringify(access));
        const row = await h.db.prepare('SELECT on_behalf_of, options FROM runs WHERE id = ?').get(plain.body.video_analysis.id);
        assert.deepStrictEqual(JSON.parse(row.on_behalf_of), { type: 'user', id: PERSON }, 'the run is still for PERSON');
        assert.strictEqual(JSON.parse(row.options).media_viewer, null, 'the verified viewer is nobody');
        const read = await request(h.base, 'GET', '/api/v1/video-analyses/' + plain.body.video_analysis.id, { tok });
        assert.strictEqual(read.body.video_analysis.report, null, 'nothing of the video is there to read');
        assert.strictEqual(uploads.length, 0, 'no frame was taken');

        // A public video from the same token: it is read, and its frames are kept as nobody, never as PERSON.
        const pub = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { ...body, media_id: PUBLIC } });
        const pubDone = await waitFor(h.base, pub.body.video_analysis.id);
        assert.strictEqual(pubDone.status, 'succeeded', JSON.stringify(pubDone.error));
        assert.ok(uploads.length > 0 && uploads.every((u) => u.subject === null), 'no frame is kept as the body\'s person: ' + JSON.stringify(uploads));
        const pubFrame = await request(h.base, 'GET', '/api/v1/video-analyses/' + pub.body.video_analysis.id + '/frames/0', { tok });
        assert.strictEqual(pubFrame.status, 200, pubFrame.text.slice(0, 200));
        uploads.length = 0;

        // A run token that carries PERSON as its claim: Media is asked as PERSON, the frames are PERSON's.
        const asPerson = token('live', ALL, { extra: { on_behalf_of: PERSON } });
        const before = access.length;
        const ok = await request(h.base, 'POST', '/api/v1/video-analyses', { tok: asPerson, body: { ...body, idempotency_key: 'va-viewer-0001' } });
        assert.strictEqual(ok.status, 202, ok.text.slice(0, 300));
        const id = ok.body.video_analysis.id;
        const done = await waitFor(h.base, id);
        assert.strictEqual(done.status, 'succeeded', JSON.stringify(done.error));
        assert.ok(access.slice(before).length >= 1 && access.slice(before).every((a) => a.viewer === PERSON), 'the download (and each read since) was asked as the verified person: ' + JSON.stringify(access.slice(before)));
        assert.ok(uploads.length > 0 && uploads.every((u) => u.subject === PERSON), 'the frames are kept as the verified person: ' + JSON.stringify(uploads));
        const okRow = await h.db.prepare('SELECT options FROM runs WHERE id = ?').get(id);
        assert.strictEqual(JSON.parse(okRow.options).media_viewer, PERSON);
        const frame = await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/0', { tok });
        assert.strictEqual(frame.status, 200, frame.text.slice(0, 200));
        assert.strictEqual(access[access.length - 1].viewer, PERSON, 'the frames route asks as the verified person');

        // The same idempotency key from a token without that person is another viewer: refused, nothing replayed.
        const retry = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { ...body, idempotency_key: 'va-viewer-0001' } });
        assert.strictEqual(retry.status, 409, retry.text.slice(0, 300));
        assert.strictEqual(retry.body.code, 'idempotency.conflict');

        // A run stored before the viewer was: its body's on_behalf_of is not trusted for the frames.
        const opts = JSON.parse(okRow.options); delete opts.media_viewer;
        await h.db.prepare('UPDATE runs SET options = ? WHERE id = ?').run(JSON.stringify(opts), id);
        const old = await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/0', { tok });
        assert.strictEqual(old.status, 404, old.text.slice(0, 200));
        assert.strictEqual(old.body.code, 'media.not_readable');
        assert.strictEqual(access[access.length - 1].viewer, null, 'an older run is asked as nobody');
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('a video its person deletes or makes private later: the stored analysis, its frames and its run hold back what the video showed and said', async () => {
    const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const VIDEO = 'med_0123456789ABCDEFGHJKMNPQRV';
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools({ duration: 30, cuts: [5] });
    // OpenVibe.Media: the video is PERSON's; `video` is what Media says about it now. The frames stay PERSON's.
    let video = 'shared'; const access = []; let frameSeq = 0;
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const mediaFetch = async (url, init = {}) => {
        const u = String(url); const hd = init.headers || {};
        if (u === 'http://media.test/api/v1/objects/access') {
            const id = JSON.parse(init.body).objects[0].object_id;
            const viewer = hd['X-OV-Viewer-Subject'] || null;
            access.push({ id, viewer });
            if (id === VIDEO && video === 'down') return json({ error: 'down' }, 500);
            const allowed = viewer === PERSON && (id !== VIDEO || video === 'shared');
            return json({ results: [{ allowed, object_id: id, app_id: 'ai' }] });
        }
        const dl = /\/api\/v2\/ai\/objects\/(med_[0-9A-Z]{26})\/download/.exec(u);
        if (dl) return json({ url: dl[1] === VIDEO ? media.url + '/video.mp4' : 'https://signed.test/f/' + dl[1] });
        if (u.startsWith('https://signed.test/f/')) return new Response(PNG, { headers: { 'content-type': 'image/jpeg' } });
        if (u === 'http://media.test/api/v2/ai/objects' && init.method === 'POST') {
            const id = 'med_FRAME' + String(++frameSeq).padStart(21, '0');
            return json({ id, upload: { url: '/up/' + id } });
        }
        if (u.startsWith('http://media.test/up/')) return json({});
        if (/\/objects\/med_[0-9A-Z]{26}\/complete$/.test(u)) return json({ object: { mime_type: 'image/jpeg' } });
        return json({}, 404);
    };
    const mediaStore = require('../server/media-store').createMediaStore({
        config: { media: { internalUrl: 'http://media.test', app: 'ai' }, networkInternalUrl: 'http://network.test' },
        env: { OV_OAUTH_CLIENT_SECRET: 'not-a-secret' }, fetchImpl: mediaFetch,
        tokens: { authHeaders: async () => ({ Authorization: 'Bearer ai-service-token' }) },
    });
    const h = await service({ tools, media, seam, mediaStore });
    const asPerson = token('live', ALL, { extra: { on_behalf_of: PERSON } });
    const read = async (id) => ({
        whole: await request(h.base, 'GET', '/api/v1/video-analyses/' + id, { tok }),
        state: await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/state', { tok }),
        list: await request(h.base, 'GET', '/api/v1/video-analyses', { tok: asPerson }),
        frame: await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/0', { tok }),
        run: await request(h.base, 'GET', '/api/v1/runs/' + id, { tok: asPerson }),
    });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok: asPerson, body: { media_id: VIDEO, depth: 'quick' } });
        assert.strictEqual(created.status, 202, created.text.slice(0, 300));
        const id = created.body.video_analysis.id;
        assert.strictEqual((await waitFor(h.base, id)).status, 'succeeded');

        // While the person shares the video, the analysis, its frames and its run read as before.
        let r = await read(id);
        assert.ok(r.whole.body.video_analysis.report && r.whole.body.video_analysis.report.summary, 'the report is there: ' + r.whole.text.slice(0, 300));
        assert.ok(r.whole.body.video_analysis.report.transcript && r.whole.body.video_analysis.report.keyframes.length > 0, 'the transcript and the frames are there');
        assert.strictEqual(r.whole.body.video_analysis.withheld, false);
        assert.ok(r.state.body.video_analysis.frames.length > 0);
        assert.ok(r.list.body.video_analyses.find((x) => x.id === id).report, 'the list has the report');
        assert.strictEqual(r.frame.status, 200, r.frame.text.slice(0, 200));
        assert.ok(r.run.body.run.output && r.run.body.run.output.summary, 'the run has its output');
        assert.ok(access.some((a) => a.id === VIDEO && a.viewer === PERSON), 'Media is asked about the video as the run\'s verified person');

        // The person deletes the video (or stops sharing it): the steps and the status stay, nothing of the video does.
        video = 'gone';
        r = await read(id);
        const whole = r.whole.body.video_analysis;
        assert.strictEqual(r.whole.status, 200, r.whole.text.slice(0, 200));
        assert.strictEqual(whole.status, 'succeeded');
        assert.strictEqual(whole.withheld, true);
        assert.strictEqual(whole.report, null, 'no report, no transcript, no summary');
        assert.deepStrictEqual(whole.frames, [], 'no frames and no captions');
        assert.ok(whole.steps.length > 0, 'the steps are still shown');
        assert.deepStrictEqual(r.state.body.video_analysis.frames, []);
        assert.strictEqual(r.state.body.video_analysis.withheld, true);
        const listed = r.list.body.video_analyses.find((x) => x.id === id);
        assert.strictEqual(listed.report, null, 'the list holds it back too');
        assert.deepStrictEqual(listed.frames, []);
        assert.strictEqual(r.frame.status, 404, 'the frame kept in Media is not served');
        assert.strictEqual(r.frame.body.code, 'media.not_readable');
        assert.strictEqual(r.run.status, 200, r.run.text.slice(0, 200));
        assert.strictEqual(r.run.body.run.output, null, 'the run holds back its output');
        assert.strictEqual((await h.runs.getReceipt(id)).output, null, 'the person\'s receipt page never carries the analysis');

        // A frame kept only on this host is not served either.
        const kept = (await h.db.prepare('SELECT frames FROM video_analyses WHERE id = ?').get(id)).frames;
        const frames = (typeof kept === 'string' ? JSON.parse(kept) : kept).map((f) => ({ ...f, media_id: null }));
        await h.db.prepare('UPDATE video_analyses SET frames = ? WHERE id = ?').run(JSON.stringify(frames), id);
        // (A frame Media keeps leaves no copy here: this one is put back, as a frame Media could not keep would be.)
        fs.mkdirSync(path.join(h.dir, id), { recursive: true });
        fs.writeFileSync(path.join(h.dir, id, 'frame-000.jpg'), PNG);
        const local = await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/0', { tok });
        assert.strictEqual(local.status, 404, local.text.slice(0, 200));
        video = 'shared';
        const back = await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/0', { tok });
        assert.strictEqual(back.status, 200, 'shared again, the copy here is served: ' + back.text.slice(0, 200));

        // Media cannot answer: an error, never the stored analysis.
        video = 'down';
        r = await read(id);
        assert.strictEqual(r.whole.status, 503, r.whole.text.slice(0, 200));
        assert.ok(!r.whole.text.includes('README'), 'nothing of the analysis is in the error');
        assert.strictEqual(r.state.status, 503);
        assert.strictEqual(r.list.status, 503);
        assert.strictEqual(r.frame.status, 503);
        assert.strictEqual(r.run.status, 503);
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('a video named by attachment or Media URL that its person deletes later: Media is asked again, and the report is held back', async () => {
    const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
    const ATTACHMENT = 'att_video_0001';
    // OpenVibe.Media serving one attachment and one Media URL; `video` is what it says about both now.
    let video = 'there'; const asked = [];
    const server = nodeHttp.createServer((req, res) => {
        asked.push(req.method + ' ' + req.url);
        if (video === 'down') { res.writeHead(502); res.end(); return; }
        if (video === 'there' && (req.url === '/a/' + ATTACHMENT + '/video.mp4' || req.url === '/video.mp4')) { res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end(FIXTURE); return; }
        res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const media = { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
    const seam = await modelSeam();
    const h = await service({ tools: fakeTools({ duration: 30, cuts: [5] }), media, seam });
    const asPerson = token('live', ALL, { extra: { on_behalf_of: PERSON } });
    const obo = { type: 'user', id: PERSON };
    const read = async (id) => ({
        whole: await request(h.base, 'GET', '/api/v1/video-analyses/' + id, { tok }),
        state: await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/state', { tok }),
        list: await request(h.base, 'GET', '/api/v1/video-analyses', { tok: asPerson }),
        frame: await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/0', { tok }),
        run: await request(h.base, 'GET', '/api/v1/runs/' + id, { tok: asPerson }),
    });
    const exported = async () => {
        const part = await require('../server/account-data').create({ db: h.db, runs: h.runs, log: { info() {}, warn() {}, error() {} } }).exportPart(PERSON);
        return Object.fromEntries(part.files.map((f) => [f.name, f.content]));
    };
    try {
        const bodies = [
            { attachment_id: ATTACHMENT, depth: 'quick', on_behalf_of: obo, idempotency_key: 'va-attach-0001' },
            { url: media.url + '/video.mp4', depth: 'quick', on_behalf_of: obo, idempotency_key: 'va-url-0001' },
        ];
        const ids = [];
        for (const body of bodies) {
            const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok: asPerson, body });
            assert.strictEqual(created.status, 202, created.text.slice(0, 300));
            ids.push(created.body.video_analysis.id);
            assert.strictEqual((await waitFor(h.base, ids[ids.length - 1])).status, 'succeeded');
        }
        for (const id of ids) {
            const r = await read(id);
            assert.ok(r.whole.body.video_analysis.report && r.whole.body.video_analysis.report.summary, 'the report is there: ' + r.whole.text.slice(0, 300));
            assert.strictEqual(r.whole.body.video_analysis.withheld, false);
            assert.strictEqual(r.frame.status, 200, r.frame.text.slice(0, 200));
            assert.ok(r.run.body.run.output && r.run.body.run.output.summary, 'the run has its output');
        }

        // The person deletes the video in Media: nothing it showed or said is served any more, anywhere.
        video = 'gone'; asked.length = 0;
        for (const id of ids) {
            const r = await read(id);
            const whole = r.whole.body.video_analysis;
            assert.strictEqual(r.whole.status, 200, r.whole.text.slice(0, 200));
            assert.strictEqual(whole.status, 'succeeded');
            assert.strictEqual(whole.withheld, true, 'Media is asked again for ' + JSON.stringify(whole.input));
            assert.strictEqual(whole.report, null, 'no report, no transcript, no summary');
            assert.deepStrictEqual(whole.frames, []);
            assert.ok(whole.steps.length > 0, 'the steps are still shown');
            assert.strictEqual(r.state.body.video_analysis.withheld, true);
            assert.deepStrictEqual(r.state.body.video_analysis.frames, []);
            const listed = r.list.body.video_analyses.find((x) => x.id === id);
            assert.strictEqual(listed.report, null, 'the list holds it back too');
            assert.strictEqual(r.frame.status, 404, r.frame.text.slice(0, 200));
            assert.strictEqual(r.frame.body.code, 'media.not_readable');
            assert.strictEqual(r.run.status, 200, r.run.text.slice(0, 200));
            assert.strictEqual(r.run.body.run.output, null, 'the run holds back its output');
        }
        assert.ok(asked.includes('HEAD /a/' + ATTACHMENT + '/video.mp4') && asked.includes('HEAD /video.mp4'), 'Media is asked with a HEAD on the address the run read: ' + asked.join(', '));
        // The same request again, with its idempotency key: Media's "no" is the answer, never the old analysis.
        const again = await request(h.base, 'POST', '/api/v1/video-analyses', { tok: asPerson, body: bodies[0] });
        assert.strictEqual(again.status, 404, again.text.slice(0, 300));
        assert.strictEqual(again.body.code, 'media.not_readable');
        // The person's account export leaves the report and the run's output out too.
        const files = await exported();
        for (const id of ids) {
            assert.strictEqual(files['video-analyses.json'].find((x) => x.id === id).report, null, 'the export holds back the report');
            assert.strictEqual(files['runs.json'].find((x) => x.id === id).output, null, 'the export holds back the run\'s output');
        }

        // Media cannot answer: an error, never the stored analysis.
        video = 'down';
        const r = await read(ids[0]);
        assert.strictEqual(r.whole.status, 503, r.whole.text.slice(0, 200));
        assert.ok(!r.whole.text.includes('README'), 'nothing of the analysis is in the error');
        assert.strictEqual(r.state.status, 503);
        assert.strictEqual(r.list.status, 503);
        assert.strictEqual(r.frame.status, 503);
        assert.strictEqual(r.run.status, 503);
        await assert.rejects(exported(), 'a failed check is never an export with the report in it');
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('the recheck asks Media itself, not Cloudflare\'s copy, and takes Media\'s hand-off to its storage for a yes', async () => {
    const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPS';
    const ATTACHMENT = 'att_video_0002';
    const listen = async (handler) => {
        const server = nodeHttp.createServer(handler);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
    };
    // Object storage: the URL Media hands out is presigned for GET, so a HEAD on it is refused.
    const storage = await listen((req, res) => {
        if (req.method !== 'GET') { res.writeHead(403, { 'Content-Type': 'application/xml' }); res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>'); return; }
        res.writeHead(200, { 'Content-Type': 'video/mp4' }); res.end(FIXTURE);
    });
    // OpenVibe.Media itself (the internal origin): `attachment` is what it says about the attachment now.
    let attachment = 'there'; const asked = [];
    const answer = (req, res, { edge }) => {
        if (req.url === '/v/vod_0002') { res.writeHead(302, { Location: storage.url + '/b2/vod_0002.mp4?X-Amz-Signature=abc' }); res.end(); return; }
        if (req.url === '/v/vod_elsewhere') { res.writeHead(302, { Location: 'https://elsewhere.test/vod.mp4' }); res.end(); return; }
        if (req.url === '/a/' + ATTACHMENT + '/video.mp4' && (edge || attachment === 'there')) { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'public, max-age=31536000, immutable' }); res.end(FIXTURE); return; }
        res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{}');
    };
    const media = await listen((req, res) => { asked.push('media ' + req.method + ' ' + req.url); answer(req, res, { edge: false }); });
    // Cloudflare in front of the public origin: it still holds the attachment's year-long copy (the purge is not confirmed yet).
    const edge = await listen((req, res) => { asked.push('edge ' + req.method + ' ' + req.url); answer(req, res, { edge: true }); });
    const seam = await modelSeam();
    const h = await service({ tools: fakeTools({ duration: 30, cuts: [5] }), media, seam, env: { OV_MEDIA_URL: edge.url, AI_MEDIA_STORAGE_HOSTS: '127.0.0.1' } });
    const asPerson = token('live', ALL, { extra: { on_behalf_of: PERSON } });
    const obo = { type: 'user', id: PERSON };
    const whole = async (id) => request(h.base, 'GET', '/api/v1/video-analyses/' + id, { tok });
    try {
        const ids = {};
        for (const [name, body] of Object.entries({
            attachment: { attachment_id: ATTACHMENT, depth: 'quick', on_behalf_of: obo },
            offloaded: { url: edge.url + '/v/vod_0002', depth: 'quick', on_behalf_of: obo },
        })) {
            const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok: asPerson, body });
            assert.strictEqual(created.status, 202, created.text.slice(0, 300));
            ids[name] = created.body.video_analysis.id;
            assert.strictEqual((await waitFor(h.base, ids[name])).status, 'succeeded', name);
        }

        // A recording Media has moved to object storage is still there: Media answers the HEAD with its 302 to a
        // GET-presigned URL, and the storage's refusal of a HEAD is not Media's "no".
        asked.length = 0;
        const offloaded = await whole(ids.offloaded);
        assert.strictEqual(offloaded.status, 200, offloaded.text.slice(0, 200));
        assert.strictEqual(offloaded.body.video_analysis.withheld, false, 'a video Media still hands out keeps its report: ' + asked.join(', '));
        assert.ok(offloaded.body.video_analysis.report && offloaded.body.video_analysis.report.summary);
        assert.ok(asked.includes('media HEAD /v/vod_0002'), 'Media itself is asked: ' + asked.join(', '));
        assert.ok(!asked.some((x) => x.startsWith('edge ')), 'never the edge: ' + asked.join(', '));

        // The person deletes the attachment. Media says 404; Cloudflare's copy still answers 200 until the purge lands.
        attachment = 'gone'; asked.length = 0;
        const gone = await whole(ids.attachment);
        assert.strictEqual(gone.status, 200, gone.text.slice(0, 200));
        assert.strictEqual(gone.body.video_analysis.withheld, true, 'Media\'s answer, not the edge\'s: ' + asked.join(', '));
        assert.strictEqual(gone.body.video_analysis.report, null);
        const run = await request(h.base, 'GET', '/api/v1/runs/' + ids.attachment, { tok: asPerson });
        assert.strictEqual(run.body.run.output, null, 'the run holds back its output too');
        assert.ok(asked.includes('media HEAD /a/' + ATTACHMENT + '/video.mp4') && !asked.some((x) => x.startsWith('edge ')), asked.join(', '));

        // A Media redirect to a host that is neither Media nor its storage is no answer: an error, never a "yes".
        const source = createSource({ config: { media: { publicUrl: edge.url, internalUrl: media.url, storageHosts: ['127.0.0.1'] } } });
        await assert.rejects(source.stillThere({ url: edge.url + '/v/vod_elsewhere' }), (err) => err.status === 503);
        assert.strictEqual(await source.stillThere({ url: edge.url + '/v/vod_0002' }), true);
    } finally { await h.stop(); await media.close(); await edge.close(); await storage.close(); await seam.close(); }
});

t.test('a host without ffprobe, and a video it cannot read: the run says why', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    // A host where ffprobe is not installed: the child process cannot even start.
    const missing = () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setImmediate(() => child.emit('error', Object.assign(new Error('spawn ffprobe ENOENT'), { code: 'ENOENT' })));
        return child;
    };
    const h = await service({ tools: { spawnImpl: missing }, media, seam });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick' } });
        const state = await waitFor(h.base, created.body.video_analysis.id);
        assert.strictEqual(state.status, 'failed');
        assert.strictEqual(state.error.code, 'video_analysis.tool_unavailable', 'a named reason, never run.internal');
        assert.ok(!/internal error/i.test(String(state.error.detail || '')), JSON.stringify(state.error));
    } finally { await h.stop(); await media.close(); await seam.close(); }
    // A file ffprobe cannot read: media.unreadable, and named too.
    const media2 = await mediaServer();
    const seam2 = await modelSeam();
    const tools = fakeTools({ probeFails: true });
    const h2 = await service({ tools, media: media2, seam: seam2 });
    try {
        const created = await request(h2.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media2.url + '/video.mp4', depth: 'quick' } });
        const state = await waitFor(h2.base, created.body.video_analysis.id);
        assert.strictEqual(state.status, 'failed');
        assert.strictEqual(state.error.code, 'media.unreadable');
    } finally { await h2.stop(); await media2.close(); await seam2.close(); }
});

t.test('a frame Media keeps leaves no copy on this host; a frame Media could not keep stays and is served', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools({ duration: 30, cuts: [10] });
    // OpenVibe.Media keeps the first frame and refuses the second; the frames route reads the kept one back from it.
    let posts = 0;
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const mediaFetch = async (url, init = {}) => {
        const u = String(url);
        if (u === 'http://media.test/api/v1/objects/access') {
            const id = JSON.parse(init.body).objects[0].object_id;
            return json({ results: [{ allowed: true, object_id: id, app_id: 'ai' }] });
        }
        const dl = /\/api\/v2\/ai\/objects\/(med_[0-9A-Z]{26})\/download/.exec(u);
        if (dl) return json({ url: 'https://signed.test/f/' + dl[1] });
        if (u.startsWith('https://signed.test/f/')) return new Response(PNG, { headers: { 'content-type': 'image/jpeg' } });
        if (u === 'http://media.test/api/v2/ai/objects' && init.method === 'POST') {
            if (++posts > 1) return json({ error: 'full' }, 503);
            return json({ id: 'med_FRAME' + String(posts).padStart(21, '0'), upload: { url: '/up/x' } });
        }
        if (u.startsWith('http://media.test/up/')) return json({});
        if (/\/objects\/med_[0-9A-Z]{26}\/complete$/.test(u)) return json({ object: { mime_type: 'image/jpeg' } });
        return json({}, 404);
    };
    const mediaStore = require('../server/media-store').createMediaStore({
        config: { media: { internalUrl: 'http://media.test', app: 'ai' }, networkInternalUrl: 'http://network.test' },
        env: { OV_OAUTH_CLIENT_SECRET: 'not-a-secret' }, fetchImpl: mediaFetch,
        tokens: { authHeaders: async () => ({ Authorization: 'Bearer ai-service-token' }) },
    });
    const h = await service({ tools, media, seam, mediaStore });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick' } });
        assert.strictEqual(created.status, 202, created.text.slice(0, 300));
        const id = created.body.video_analysis.id;
        const state = await waitFor(h.base, id);
        assert.strictEqual(state.status, 'succeeded', JSON.stringify(state.error));
        assert.ok(state.frames.length >= 2, JSON.stringify(state.frames));
        assert.ok(state.frames[0].media_id && !state.frames[1].media_id, 'Media kept the first frame only: ' + JSON.stringify(state.frames));
        // On this host: only the frames Media holds no copy of; the video and the frame Media keeps are gone.
        const left = fs.readdirSync(path.join(h.dir, id)).sort();
        const expected = state.frames.map((f, i) => (f.media_id ? null : 'frame-' + String(i).padStart(3, '0') + '.jpg')).filter(Boolean);
        assert.deepStrictEqual(left, expected);
        for (const n of [0, 1]) {
            const frame = await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/' + n, { tok });
            assert.strictEqual(frame.status, 200, 'frame ' + n + ': ' + frame.text.slice(0, 200));
        }
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('a run whose frames Media keeps leaves no folder on this host', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools({ duration: 30, cuts: [10] });
    let seq = 0;
    const mediaStore = {
        configured: () => true,
        put: async () => ({ media_id: 'med_FRAME' + String(++seq).padStart(21, '0') }),
        bytes: async () => ({ buffer: PNG, mime: 'image/jpeg' }),
    };
    const h = await service({ tools, media, seam, mediaStore });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick' } });
        assert.strictEqual(created.status, 202, created.text.slice(0, 300));
        const id = created.body.video_analysis.id;
        const state = await waitFor(h.base, id);
        assert.strictEqual(state.status, 'succeeded', JSON.stringify(state.error));
        assert.ok(state.frames.length > 0 && state.frames.every((f) => f.media_id), JSON.stringify(state.frames));
        assert.strictEqual(fs.existsSync(path.join(h.dir, id)), false, 'the run folder is gone');
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('the first use of the work folder removes what older and stopped runs left', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-video-sweep-'));
    const DAY = 86400000;
    const ago = (p, days) => { const at = new Date(Date.now() - days * DAY); fs.utimesSync(p, at, at); };
    const runDir = (id) => { const d = path.join(dir, id); fs.mkdirSync(d); return d; };
    // A run whose video analysis is gone (an erased account, a pruned analysis): its frames and its folder go.
    const old = runDir('run_01JAB2C3D4E5F6G7H8J9K0MNP1');
    fs.writeFileSync(path.join(old, 'frame-000.jpg'), PNG); ago(path.join(old, 'frame-000.jpg'), 40); ago(old, 40);
    // A run a crash stopped two days ago: its video and its audio window go, its frame stays.
    const crashed = runDir('run_01JAB2C3D4E5F6G7H8J9K0MNP2');
    for (const f of ['frame-000.jpg', 'video-1.bin', 'audio-0.wav']) { fs.writeFileSync(path.join(crashed, f), PNG); ago(path.join(crashed, f), 2); }
    // A run still at work: its fresh download stays.
    const busy = runDir('run_01JAB2C3D4E5F6G7H8J9K0MNP3');
    fs.writeFileSync(path.join(busy, 'video-2.bin'), PNG);
    // Something else in the folder that is not a run's: never touched.
    const other = runDir('not-a-run');
    fs.writeFileSync(path.join(other, 'video.bin'), PNG); ago(path.join(other, 'video.bin'), 40); ago(other, 40);
    try {
        const quiet = { log() {}, warn() {}, error() {} };
        // No video analysis row is left for any of these runs.
        const db = { prepare: () => ({ get: async () => undefined, all: async () => [], run: async () => ({}) }) };
        const v = va.createVideoAnalysis({ config: { videoAnalysis: { workDir: dir }, runs: { retentionDays: 30 } }, db, log: quiet });
        v.framePath('run_01JAB2C3D4E5F6G7H8J9K0MNP3', 0);
        await v.sweep();
        assert.strictEqual(fs.existsSync(old), false, 'the run whose analysis is gone is gone');
        assert.deepStrictEqual(fs.readdirSync(crashed), ['frame-000.jpg'], 'the stopped run keeps its frame only');
        assert.deepStrictEqual(fs.readdirSync(busy), ['video-2.bin'], 'a fresh download stays');
        assert.deepStrictEqual(fs.readdirSync(other), ['video.bin'], 'a folder that is not a run\'s stays');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

t.test('a run folder more than a day old keeps the frames its analysis still lists; only a folder whose analysis is gone goes', async () => {
    const media = await mediaServer();
    const seam = await modelSeam();
    const tools = fakeTools({ duration: 30, cuts: [10] });
    // Media keeps no frame: every frame is served from this host.
    const mediaStore = {
        configured: () => true,
        put: async () => { throw Object.assign(new Error('Media is full'), { status: 503 }); },
        bytes: async () => ({ buffer: PNG, mime: 'image/jpeg' }),
    };
    const h = await service({ tools, media, seam, mediaStore });
    const quiet = { log() {}, warn() {}, error() {} };
    const DAY = 86400000;
    const ago = (p, days) => { const at = new Date(Date.now() - days * DAY); fs.utimesSync(p, at, at); };
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick' } });
        assert.strictEqual(created.status, 202, created.text.slice(0, 300));
        const id = created.body.video_analysis.id;
        const state = await waitFor(h.base, id);
        assert.strictEqual(state.status, 'succeeded', JSON.stringify(state.error));
        assert.ok(state.frames.length >= 1 && state.frames.every((f) => !f.media_id), JSON.stringify(state.frames));
        // 40 days later, under a run retention of 60 days: the run and its analysis stay, so the frames it lists stay
        // too, however old their folder is. (A run past its retention takes its analysis and its frames with it:
        // test/video-analysis-retention.test.js.)
        const runDir = path.join(h.dir, id);
        for (const f of fs.readdirSync(runDir)) ago(path.join(runDir, f), 40);
        ago(runDir, 40);
        await h.db.prepare('UPDATE runs SET finished_at = ? WHERE id = ?').run(new Date(Date.now() - 40 * DAY).toISOString(), id);
        assert.strictEqual(await h.runs.prune(60), 0, 'the run is within its retention');
        // A folder whose analysis is gone (an erased account, a pruned analysis): nothing serves it, so it goes.
        const orphan = path.join(h.dir, 'run_01JAB2C3D4E5F6G7H8J9K0MNP9');
        fs.mkdirSync(orphan); fs.writeFileSync(path.join(orphan, 'frame-000.jpg'), PNG); ago(path.join(orphan, 'frame-000.jpg'), 40); ago(orphan, 40);
        // The next start's first run of the work folder.
        const next = va.createVideoAnalysis({ config: h.config, db: h.db, log: quiet });
        next.framePath(id, 0);
        if (next.sweep) await next.sweep();
        assert.strictEqual(fs.existsSync(orphan), false, 'the folder whose analysis is gone was removed');
        for (const n of state.frames.keys()) {
            const frame = await request(h.base, 'GET', '/api/v1/video-analyses/' + id + '/frames/' + n, { tok });
            assert.strictEqual(frame.status, 200, 'frame ' + n + ' of an analysis that still lists it: ' + frame.text.slice(0, 200));
        }
        // A lookup that fails is never "the analysis is gone": the folder stays.
        const failing = { prepare: () => ({ get: async () => { throw new Error('the database did not answer'); }, all: async () => [], run: async () => ({}) }) };
        const broken = va.createVideoAnalysis({ config: h.config, db: failing, log: quiet });
        broken.framePath(id, 0);
        if (broken.sweep) await broken.sweep();
        assert.ok(fs.existsSync(runDir), 'a failed lookup keeps the folder');
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.test('a real run on the real ffprobe and ffmpeg', async () => {
    if (!HAS_FFMPEG) return console.log('video-analysis real run: skipped (no ffmpeg/ffprobe)');
    const media = await mediaServer();
    const seam = await modelSeam();
    const h = await service({ media, seam });
    try {
        const created = await request(h.base, 'POST', '/api/v1/video-analyses', { tok, body: { url: media.url + '/video.mp4', depth: 'quick' } });
        const state = await waitFor(h.base, created.body.video_analysis.id, 180000);
        assert.strictEqual(state.status, 'succeeded', JSON.stringify(state.error));
        const done = await request(h.base, 'GET', '/api/v1/video-analyses/' + created.body.video_analysis.id, { tok });
        const out = done.body.video_analysis.report;
        assert.ok(Math.abs(out.duration_s - 28) < 1, 'the real length of the fixture: ' + out.duration_s);
        assert.strictEqual(out.probe.video.codec, 'h264');
        assert.ok(out.keyframes.length > 0 && out.keyframes.length <= 12);
        const v = schemas.validate(REPORT, out);
        assert.ok(v.valid, JSON.stringify(v.errors));
    } finally { await h.stop(); await media.close(); await seam.close(); }
});

t.run();
