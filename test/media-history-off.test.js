'use strict';
/**
 * A person whose ai.preferences say history: false has the stored input of each run cleared when it runs (runs.js), so
 * the run no longer says which Media object it read. The Media recheck must still find it: a transcript or a video
 * analysis of a video deleted or made private since is withheld from the account export (runs.json,
 * video-analyses.json) and from the API reads (GET /api/v1/runs/:id, GET /api/v1/video-analyses/:id), like the same
 * run with its input kept. The new run keeps the Media id in options.media_id; a video analysis cleared before that is
 * found through its analysis row, and a transcript cleared before that, which names nothing to ask about, is left out of
 * the export rather than written unchecked.
 */
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, silent, ALL } = require('./helpers');
const accountData = require('../server/account-data');

const t = suite('media-history-off');
const ADA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
const GONE = 'med_0123456789ABCDEFGHJKMNPQRT';
const AT = '2026-12-24T10:00:00.000Z';
const tok = token('live', ALL, { extra: { on_behalf_of: ADA } });
const live = token('live', ALL);

const media = { gone: new Set(), asked: [] };
let h; let network; let server; let base;

t.test('boot with a stub Network (history: false for her) and Media', async () => {
    network = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            res.setHeader('content-type', 'application/json');
            if (req.url === '/oauth/token') return res.end(JSON.stringify({ access_token: 'svc-ai', token_type: 'Bearer', expires_in: 300 }));
            const m = req.url.match(/^\/internal\/modules\/ai\.preferences\/(usr_[0-9A-Z]+)$/);
            if (m && m[1] === ADA) return res.end(JSON.stringify({ namespace: 'ai.preferences', revision: 1, data: { history: false } }));
            res.statusCode = 404; res.end('{}');
        });
    });
    await new Promise((r) => network.listen(0, '127.0.0.1', r));
    server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' }); res.end(Buffer.alloc(4096, 1)); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
    const mediaStore = {
        configured: () => true,
        publicUrl: () => base,
        async put() { throw new Error('not used'); },
        async access(id, { owner = null } = {}) {
            media.asked.push({ id: String(id), owner });
            return owner === ADA && !media.gone.has(String(id));
        },
        async downloadUrl(id, { owner = null } = {}) {
            if (owner !== ADA || media.gone.has(String(id))) throw Object.assign(new Error('not readable'), { status: 404, code: 'media.not_readable' });
            return `${base}/media/${encodeURIComponent(id)}?exp=1&sig=s`;
        },
    };
    h = await boot({ mediaStore, env: {
        OV_MEDIA_INTERNAL_URL: base, AI_FREE_PROVIDERS: 'stub', AI_STUB_FALLBACK: 'true', AI_ABUSE_NETWORK: '0', AI_ABUSE_SALT: 'media-history-off-salt',
        AI_ABUSE_RATE_PER_MIN: '1000', AI_PROVIDER_RETRIES: '0', OV_OAUTH_CLIENT_SECRET: 'x'.repeat(40), OV_NETWORK_INTERNAL_URL: `http://127.0.0.1:${network.address().port}`,
    } });
});

const exportOf = async () => {
    const part = await accountData.create({ db: h.db, runs: h.runs, log: silent }).exportPart(ADA);
    return Object.fromEntries(part.files.map((f) => [f.name, f.content]));
};
const byId = (rows) => Object.fromEntries((rows || []).map((r) => [r.id, r]));

let transcriptId = null;
let urlRunId = null;
t.test('her transcript keeps no input, but still names the Media object it read', async () => {
    media.gone = new Set();
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body: { workflow: 'live.media.transcribe', input: { media_id: GONE, language: 'en', start_sec: 0, seconds: 30 } } });
    assert.strictEqual(r.body.run && r.body.run.status, 'succeeded', JSON.stringify(r.body));
    assert.ok(r.body.run.output && typeof r.body.run.output.text === 'string', 'the run answers while the video is readable');
    transcriptId = r.body.run.id;
    const row = await h.db.prepare('SELECT input, options FROM runs WHERE id = ?').get(transcriptId);
    assert.strictEqual(row.input, 'null', 'history: false kept no input');
    assert.strictEqual(JSON.parse(row.options).media_id, GONE, 'the Media id is kept for the recheck');
    // A transcript of a recording by URL names no Media object: nothing to ask, and its words stay hers.
    const u = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body: { workflow: 'live.media.transcribe', input: { media_url: `${base}/v/1`, language: 'en', start_sec: 0, seconds: 30 } } });
    assert.strictEqual(u.body.run && u.body.run.status, 'succeeded', JSON.stringify(u.body));
    urlRunId = u.body.run.id;
    const urow = await h.db.prepare('SELECT input, options FROM runs WHERE id = ?').get(urlRunId);
    assert.strictEqual(urow.input, 'null');
    assert.ok(Object.prototype.hasOwnProperty.call(JSON.parse(urow.options), 'media_id') && JSON.parse(urow.options).media_id === null, 'it says it named none');
});

t.test('once the video is deleted, neither the export nor the run read carries the transcript', async () => {
    media.gone = new Set([GONE]); media.asked.length = 0;
    const got = await request(h.base, 'GET', `/api/v1/runs/${transcriptId}`, { tok });
    assert.strictEqual(got.status, 200, got.text);
    assert.strictEqual(got.body.run.output, null, 'GET /api/v1/runs/:id withholds it');
    const files = await exportOf();
    const runs = byId(files['runs.json']);
    assert.strictEqual(runs[transcriptId].output, null, 'runs.json withholds it');
    assert.strictEqual(runs[transcriptId].withheld, true);
    assert.ok(media.asked.some((a) => a.id === GONE && a.owner === ADA), 'Media was asked as her: ' + JSON.stringify(media.asked));
    assert.ok(runs[urlRunId].output && typeof runs[urlRunId].output === 'string' && runs[urlRunId].output.includes('text'), 'the URL transcript names no Media object and stays');
    assert.notStrictEqual(runs[urlRunId].withheld, true);
});

t.test('a video analysis cleared before the Media id was kept is found through its analysis row', async () => {
    await h.db.exec("DELETE FROM video_analyses WHERE id LIKE 'mho_%'");
    await h.db.exec("DELETE FROM runs WHERE id LIKE 'mho_%'");
    // What history: false left behind before this change: no input, no options.media_id.
    const run = (id, workflow) => h.db.exec(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, on_behalf_of, input, input_hash, output, options, created_at, finished_at)
        VALUES ($1, $2, 1, 'succeeded', 'service', 'live', $3, 'null', $4, $5, $6, $7, $7)`,
    [id, workflow, JSON.stringify({ type: 'user', id: ADA }), 'h-' + id, JSON.stringify({ summary: 'gone words', text: 'gone words' }), JSON.stringify({ media_viewer: ADA, input_retained: false, history: false }), AT]);
    await run('mho_video', 'video.analyze');
    await h.db.exec(`INSERT INTO video_analyses (id, run_id, owner_type, owner_id, status, media_id, depth, input, steps, frames, report, created_at, updated_at)
        VALUES ('mho_video', 'mho_video', 'user', $1, 'succeeded', $2, 'quick', $3, '[]', '[]', $4, $5, $5)`,
    [ADA, GONE, JSON.stringify({ media_id: GONE, depth: 'quick' }), JSON.stringify({ summary: 'gone words' }), AT]);
    await run('mho_transcript', 'live.media.transcribe');
    media.gone = new Set([GONE]);
    const files = await exportOf();
    const vas = byId(files['video-analyses.json']);
    assert.strictEqual(vas.mho_video.report, null, 'video-analyses.json withholds the report');
    assert.strictEqual(vas.mho_video.withheld, true);
    const runs = byId(files['runs.json']);
    assert.strictEqual(runs.mho_video.output, null, 'runs.json withholds the analysis run');
    assert.strictEqual(runs.mho_transcript.output, null, 'a cleared transcript that names nothing to ask is not written unchecked');
    assert.strictEqual(runs.mho_transcript.withheld, true);
    assert.ok(!JSON.stringify(files).includes('gone words'), 'nothing of the deleted video is anywhere in the export');
    // The API twins: the analysis read and the run read.
    const va = await request(h.base, 'GET', '/api/v1/video-analyses/mho_video', { tok: live });
    assert.strictEqual(va.status, 200, va.text);
    assert.strictEqual(va.body.video_analysis.report, null, 'GET /api/v1/video-analyses/:id withholds the report');
    const vr = await request(h.base, 'GET', '/api/v1/runs/mho_video', { tok: live });
    assert.strictEqual(vr.status, 200, vr.text);
    assert.strictEqual(vr.body.run.output, null, 'GET /api/v1/runs/:id withholds the analysis');
    // While the video is still hers to read, all of it is there.
    media.gone = new Set();
    const again = await exportOf();
    assert.ok(byId(again['video-analyses.json']).mho_video.report, 'readable again, exported again');
    assert.ok(byId(again['runs.json']).mho_video.output, 'and its run');
});

t.test('shutdown', async () => {
    if (h) await h.stop();
    for (const s of [network, server]) if (s) await new Promise((r) => s.close(r));
});
t.run();
