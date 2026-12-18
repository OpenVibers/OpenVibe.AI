'use strict';
// live.media.transcribe with a stable Media object reference (media_id): the run input stores no signed URL, so the
// same idempotency key replays across re-signing; access is resolved at processing time as the run's person, and a
// withdrawal before processing fails the run without transcribing.
const assert = require('assert');
const http = require('http');
const { boot, request, token, suite, ALL } = require('./helpers');

const t = suite('transcribe-media-ref');
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
const MED = 'med_0123456789ABCDEFGHJKMNPQRS';
const tok = token('live', ALL, { extra: { on_behalf_of: PERSON } });
let h; let media; let base; let allowed = true; let denyOnDownload = false; let accessUnavailable = false; let seq = 0; const calls = []; const accessCalls = []; const deniedViewers = new Set(); let successRunId = null; let successText = '';

t.test('boot with internal Media origin and an access-checking object store stand-in', async () => {
    media = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' }); res.end(Buffer.alloc(4096, 1)); });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${media.address().port}`;
    const mediaStore = {
        configured: () => true,
        publicUrl: () => base,
        async put() { throw new Error('not used'); },
        async access(id, opts = {}) {
            accessCalls.push({ id: String(id), owner: opts.owner || null });
            if (accessUnavailable) throw Object.assign(new Error('Media access unavailable'), { status: 503, code: 'media.unavailable' });
            return allowed && !deniedViewers.has(opts.owner || null);
        },
        async downloadUrl(id, opts = {}) {
            calls.push({ id: String(id), owner: opts.owner || null, seq: ++seq });
            if (!allowed) throw Object.assign(new Error('not readable'), { status: 404, code: 'media.not_readable' });
            if (denyOnDownload) { denyOnDownload = false; allowed = false; }
            return `${base}/media/${encodeURIComponent(id)}?exp=${seq}&sig=signature-${seq}`;
        },
    };
    h = await boot({ env: { OV_MEDIA_INTERNAL_URL: base, AI_FREE_PROVIDERS: 'stub', AI_STUB_FALLBACK: 'true', AI_ABUSE_NETWORK: '0', AI_ABUSE_SALT: 'media-ref-test-salt', AI_ABUSE_RATE_PER_MIN: '1000', AI_PROVIDER_RETRIES: '0' }, mediaStore });
});

t.test('a stable media_id is resolved at processing time, stores no signed URL and replays idempotently', async () => {
    const body = { workflow: 'live.media.transcribe', input: { media_id: MED, language: 'en', start_sec: 0, seconds: 30 }, idempotency_key: 'idem-media-ref-1' };
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body });
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error || r.body));
    successRunId = r.body.run.id;
    successText = r.body.run.output.text;
    const row = await h.db.prepare('SELECT input, on_behalf_of FROM runs WHERE id = ?').get(r.body.run.id);
    assert.ok(row.input.includes(`"media_id":"${MED}"`), 'the run keeps the stable object reference');
    assert.ok(!row.input.includes('media_url') && !row.input.includes(base) && !row.input.includes('sig='), 'no signed URL is stored in the input');
    assert.deepStrictEqual(JSON.parse(row.on_behalf_of), { type: 'user', id: PERSON });
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual([calls[0].id, calls[0].owner], [MED, PERSON], 'processing-time access was resolved as the run person');

    // The signed URL differs on every access (exp/sig): the same idempotency key must still replay, not conflict.
    const again = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body });
    assert.ok([200, 201].includes(again.status), `replay status ${again.status}: ${again.text}`);
    assert.strictEqual(again.body.run.id, r.body.run.id, 'the idempotent request replayed its run');
    assert.strictEqual(again.body.run.status, 'succeeded');
    assert.strictEqual(calls.length, 1, 'a replay does not touch Media again');
});

t.test('access withdrawn before processing, idempotent replay or a cache hit fails without returning output', async () => {
    allowed = false;
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body: { workflow: 'live.media.transcribe', input: { media_id: MED, language: 'en' } } });
    const run = r.body.run || {};
    assert.strictEqual(run.status, 'failed', JSON.stringify(r.body));
    assert.strictEqual(run.error && run.error.code, 'media.not_readable', JSON.stringify(run.error));
    assert.strictEqual(calls.length, 2);
    assert.strictEqual(calls[1].owner, PERSON, 'processing-time access was asked as the run person again');

    // An idempotent replay of the earlier succeeded run must recheck current access too.
    const replayBody = { workflow: 'live.media.transcribe', input: { media_id: MED, language: 'en', start_sec: 0, seconds: 30 }, idempotency_key: 'idem-media-ref-1' };
    const replayDenied = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body: replayBody });
    assert.strictEqual(replayDenied.body.code, 'media.not_readable', `denied idempotent replay: ${replayDenied.text.slice(0, 200)}`);
    assert.ok(accessCalls.length >= 1 && accessCalls.every((c) => c.owner === PERSON), 'revalidation asks Media access as the run person');

    // A cached answer for the same input is not returned before current access is checked either.
    const origGet = h.cache.get;
    h.cache.get = async () => ({ output: { text: 'stale cached transcript', segments: [] }, run_id: 'run_previous', model_key: 'stub-1' });
    try {
        const cachedDenied = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok, body: { workflow: 'live.media.transcribe', input: { media_id: MED, language: 'en' } } });
        assert.strictEqual(cachedDenied.body.code, 'media.not_readable', `cached result withheld: ${cachedDenied.text.slice(0, 200)}`);
        assert.ok(!cachedDenied.text.includes('stale cached transcript'));
    } finally { h.cache.get = origGet; }

    // The ordinary run poll, run history list and person receipt also withhold stored transcript output.
    const poll = await request(h.base, 'GET', `/api/v1/runs/${successRunId}`, { tok });
    assert.strictEqual(poll.status, 200, poll.text.slice(0, 200));
    assert.strictEqual(poll.body.run.output, null, 'the poll withholds the transcript after access withdrawal');
    assert.ok(!poll.text.includes(successText));
    const history = await request(h.base, 'GET', '/api/v1/runs?workflow=live.media.transcribe', { tok });
    assert.strictEqual(history.status, 200, history.text.slice(0, 200));
    const listed = (history.body.runs || []).find((x) => x.id === successRunId);
    assert.ok(listed, 'the run is still listed');
    assert.strictEqual(listed.output, null, 'the history list withholds the transcript after access withdrawal');
    assert.ok(!history.text.includes(successText));
    const receipt = await h.runs.getReceipt(successRunId);
    assert.strictEqual(receipt.output, null, 'a person receipt omits the protected transcript');
});

t.test('billing attribution and the verified Media viewer are independent on every path', async () => {
    allowed = true;
    // A service token with no verified person billing a run for PERSON must not let the worker read Media as PERSON.
    const plain = token('live', ALL);
    const before = calls.length, beforeAccess = accessCalls.length;
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=20000', { tok: plain, body: { workflow: 'live.media.transcribe', input: { media_id: MED, language: 'en' }, on_behalf_of: { type: 'user', id: PERSON } } });
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error || r.body));
    const row = await h.db.prepare('SELECT on_behalf_of, options FROM runs WHERE id = ?').get(r.body.run.id);
    assert.deepStrictEqual(JSON.parse(row.on_behalf_of), { type: 'user', id: PERSON }, 'billing attribution stays on the run');
    assert.strictEqual(JSON.parse(row.options).media_viewer, null, 'the verified viewer is stored separately and is nobody for a service token without a claim');
    assert.strictEqual(calls[before].owner, null, 'processing-time Media access uses the verified viewer, never the billing person');
    assert.ok(accessCalls.slice(beforeAccess).every((c) => c.owner === null), 'polling and replay recheck Media access as the same verified viewer');

    // An app token granted for a person keeps project attribution and billing (on_behalf_of null), with the verified
    // person stored separately as the Media viewer for processing, replay and polling.
    const projectId = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
    const appTok = token('app', ['ai.app.run'], { sub: 'app:app_01JAB2C3D4E5F6G7H8J9K0MNPQ', actorType: 'app', ns: [projectId, 'app.p01jab2c3d4e5f6g7h8j9k0mnpq.*'], extra: { project_id: projectId, env: 'production', on_behalf_of: PERSON } });
    const beforeApp = calls.length, beforeAppAccess = accessCalls.length;
    const appRun = await request(h.base, 'POST', '/v1/audio/transcribe', { tok: appTok, headers: { 'idempotency-key': 'app-viewer-separation-1' }, body: { object_id: MED, lang: 'en' } });
    assert.strictEqual(appRun.status, 200, `app request failed ${appRun.status}: ${appRun.text.slice(0, 300)}`);
    assert.ok(appRun.body && appRun.body.run_id, JSON.stringify(appRun.body));
    assert.strictEqual(appRun.body.object_id, MED);
    const appRow = await h.db.prepare('SELECT on_behalf_of, attribution, options FROM runs WHERE id = ?').get(appRun.body.run_id);
    assert.strictEqual(appRow.on_behalf_of, null, 'an app run is not attributed to the person');
    assert.deepStrictEqual(JSON.parse(appRow.attribution), { service: 'network', type: 'project', id: projectId });
    assert.strictEqual(JSON.parse(appRow.options).media_viewer, PERSON, 'the app token person is bound as the verified Media viewer');
    assert.strictEqual(calls[beforeApp].owner, PERSON, 'processing resolved Media as the verified viewer');
    assert.ok(accessCalls.slice(beforeAppAccess).every((c) => c.owner === PERSON), 'replay and polling use the same verified viewer');

    // A same-app reader (same project requester, a different verified person) is gated as THAT current reader on both
    // the single-run poll and the run list, never reauthorized as the stored original viewer.
    const OTHER = require('openvibe-contracts').ids.newId('user');
    const appTokB = token('app', ['ai.app.run'], { sub: 'app:app_01JAB2C3D4E5F6G7H8J9K0MNPQ', actorType: 'app', ns: [projectId, 'app.p01jab2c3d4e5f6g7h8j9k0mnpq.*'], extra: { project_id: projectId, env: 'production', on_behalf_of: OTHER } });
    deniedViewers.add(OTHER);
    const beforeReader = accessCalls.length;
    const pollB = await request(h.base, 'GET', `/api/v1/runs/${appRun.body.run_id}`, { tok: appTokB });
    assert.strictEqual(pollB.status, 200, pollB.text.slice(0, 200));
    assert.strictEqual(pollB.body.run.output, null, 'the current reader without Media access gets no transcript');
    assert.ok(!pollB.text.includes(appRun.body.text), 'and the transcript text is not in the response');
    assert.ok(accessCalls.slice(beforeReader).some((c) => c.owner === OTHER), 'the poll rechecked Media access as the current reader');
    const listBefore = accessCalls.length;
    const listTokB = token('live', ALL, { extra: { on_behalf_of: OTHER } });
    const listB = await request(h.base, 'GET', '/api/v1/runs?workflow=live.media.transcribe', { tok: listTokB });
    assert.strictEqual(listB.status, 200, listB.text.slice(0, 200));
    const listedB = (listB.body.runs || []).find((x) => x.id === successRunId);
    assert.ok(listedB, 'the run is still listed for the service requester');
    assert.strictEqual(listedB.output, null, 'the shared run history gates output as the current reader too');
    assert.ok(accessCalls.slice(listBefore).some((c) => c.owner === OTHER), 'the list rechecked Media access as the current reader');
    deniedViewers.delete(OTHER);

    // Authority/availability failure while checking access is an error, distinct from object denial (output null).
    accessUnavailable = true;
    const down = await request(h.base, 'GET', `/api/v1/runs/${appRun.body.run_id}`, { tok: appTokB });
    assert.strictEqual(down.status, 503, `Media access outage stays a 503: ${down.status} ${down.text.slice(0, 120)}`);
    assert.strictEqual(down.body.code, 'media.unavailable');
    accessUnavailable = false;
    const stranger = await request(h.base, 'GET', `/api/v1/runs/${appRun.body.run_id}`, { tok: token('live', ['ai.run.read']) });
    assert.strictEqual(stranger.status, 404, 'a caller without authority over the app project cannot read the run');
});

t.test('a transcript withheld by the current Media check is an access error, never a 200 with empty captions', async () => {
    allowed = true;
    denyOnDownload = true;   // initial check passes; access is withdrawn while processing resolves the bytes
    const r = await request(h.base, 'POST', '/v1/audio/transcribe', { tok, body: { object_id: MED, lang: 'en' }, headers: { 'idempotency-key': 'withdraw-during-processing-1' } });
    assert.strictEqual(r.status, 404, `${r.status}: ${r.text.slice(0, 200)}`);
    assert.strictEqual(r.body.error && r.body.error.code, 'media.not_readable', JSON.stringify(r.body));
    assert.strictEqual(r.body.segments, undefined, 'no empty captions are served as success');
});

t.test('done', async () => { await h.stop(); media.close(); });

t.run();
