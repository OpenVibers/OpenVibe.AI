'use strict';
/**
 * The account export asks Media before it writes a video analysis or a transcript of a Media object (audit 12-24): one
 * the person has since deleted or made private keeps its steps and its receipt, never its report, frames or words; in
 * video-analyses.json and in runs.json alike. Media is asked as the run's verified viewer, again on every export, and a
 * Media that cannot answer fails the export (so the event is retried) instead of writing what it was not asked about.
 */
const assert = require('assert');
const { boot, suite, silent } = require('./helpers');
const accountData = require('../server/account-data');

const t = suite('account-data-media');
const ADA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
const SHARED = 'med_0123456789ABCDEFGHJKMNPQRS';
const GONE = 'med_0123456789ABCDEFGHJKMNPQRT';
const OLD = 'med_0123456789ABCDEFGHJKMNPQRV';
const AT = '2026-12-24T10:00:00.000Z';

// OpenVibe.Media: what it says about each video now, and who it was asked as.
const media = { gone: new Set([GONE]), down: false, asked: [] };
const mediaStore = {
    async access(id, { owner } = {}) {
        media.asked.push({ id, owner });
        if (media.down) throw Object.assign(new Error('Media is down'), { status: 503 });
        return owner === ADA && !media.gone.has(id);
    },
};

let h = null;
async function service() {
    if (!h) h = await boot({ mediaStore });
    return h;
}

async function seed(db) {
    await db.exec("DELETE FROM video_analyses WHERE id LIKE 'vam_%'");
    await db.exec("DELETE FROM runs WHERE id LIKE 'vam_%'");
    const run = (id, workflow, input, output, options = { media_viewer: ADA }) => db.exec(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, on_behalf_of, input, input_hash, output, options, created_at)
        VALUES ($1, $2, 1, 'succeeded', 'service', 'live', $3, $4, $5, $6, $7, $8)`,
    [id, workflow, JSON.stringify({ type: 'user', id: ADA }), JSON.stringify(input), 'h-' + id, JSON.stringify(output), JSON.stringify(options), AT]);
    const analysis = (id, mediaId, input, words) => db.exec(`INSERT INTO video_analyses (id, run_id, owner_type, owner_id, status, media_id, depth, input, steps, frames, report, created_at, updated_at)
        VALUES ($1, $1, 'user', $2, 'succeeded', $3, 'quick', $4, '[{"key":"report"}]', $5, $6, $7, $7)`,
    [id, ADA, mediaId, JSON.stringify(input), JSON.stringify([{ t: 5, caption: words }]), JSON.stringify({ summary: words, keyframes: [{ t: 5, caption: words }], transcript: { text: words } }), AT]);
    // A video she still shares, one she deleted, and one whose run will be pruned.
    await run('vam_shared', 'video.analyze', { media_id: SHARED, depth: 'quick' }, { summary: 'shared words' });
    await analysis('vam_shared', SHARED, { media_id: SHARED, depth: 'quick' }, 'shared words');
    await run('vam_gone', 'video.analyze', { media_id: GONE, depth: 'quick' }, { summary: 'gone words' });
    await analysis('vam_gone', GONE, { media_id: GONE, depth: 'quick' }, 'gone words');
    await analysis('vam_old', OLD, { media_id: OLD, depth: 'quick' }, 'old words');
    await run('vam_old', 'video.analyze', { media_id: OLD, depth: 'quick' }, { summary: 'old words' });
    // A transcript of the deleted video, and a chat run that names no Media object.
    await run('vam_transcript', 'live.media.transcribe', { media_id: GONE }, { text: 'gone transcript' });
    await run('vam_chat', 'chat', { prompt: 'hello' }, { text: 'chat answer' }, {});
}

const exportOf = async (svc) => {
    const part = await accountData.create({ db: svc.db, runs: svc.runs, log: silent }).exportPart(ADA);
    return Object.fromEntries(part.files.map((f) => [f.name, f.content]));
};
const byId = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));

t.test('a deleted or private video leaves its report and words out of the export; a shared one stays', async () => {
    const svc = await service();
    await seed(svc.db);
    media.gone = new Set([GONE]); media.down = false; media.asked.length = 0;
    const files = await exportOf(svc);
    const vas = byId(files['video-analyses.json']);
    assert.ok(vas.vam_shared.report && vas.vam_shared.report.summary === 'shared words', 'the shared video keeps its report');
    assert.strictEqual(vas.vam_shared.withheld, false);
    assert.strictEqual(vas.vam_gone.report, null, 'the deleted video has no report');
    assert.strictEqual(vas.vam_gone.withheld, true);
    assert.strictEqual(vas.vam_gone.status, 'succeeded', 'its status stays');
    assert.strictEqual(vas.vam_gone.media_id, GONE, 'it still says which video it was');
    const runs = byId(files['runs.json']);
    assert.strictEqual(runs.vam_gone.output, null, 'the run of the deleted video has no output');
    assert.strictEqual(runs.vam_gone.withheld, true);
    assert.strictEqual(runs.vam_transcript.output, null, 'the transcript of the deleted video has no words');
    assert.ok(String(runs.vam_shared.output).includes('shared words'), 'the shared run keeps its output');
    assert.ok(String(runs.vam_chat.output).includes('chat answer'), 'a run with no Media object is not asked about');
    const all = JSON.stringify(files);
    assert.ok(!all.includes('gone words') && !all.includes('gone transcript'), 'nothing of the deleted video is anywhere in the export');
    assert.ok(!Object.values(files['video-analyses.json']).some((va) => 'frames' in va), 'the frames column is never exported');
    assert.ok(media.asked.length >= 4 && media.asked.every((a) => a.owner === ADA), 'Media is asked as her, the run\'s verified viewer: ' + JSON.stringify(media.asked));
    assert.ok(!media.asked.some((a) => a.id === undefined), 'every check names a video');
});

t.test('an analysis whose run was pruned is asked about as nobody, so a private video is left out', async () => {
    const svc = await service();
    await seed(svc.db);
    media.gone = new Set(); media.down = false; media.asked.length = 0;
    let vas = byId((await exportOf(svc))['video-analyses.json']);
    assert.ok(vas.vam_old.report, 'readable while shared');
    assert.ok(media.asked.some((a) => a.id === OLD && a.owner === ADA), 'Media was asked as her while the run is there');
    // Its run row went (pruned): nobody is the viewer, so only a video anyone may read would stay. Hers does not.
    await svc.db.exec("DELETE FROM runs WHERE id = 'vam_old'");
    media.asked.length = 0;
    vas = byId((await exportOf(svc))['video-analyses.json']);
    assert.strictEqual(vas.vam_old.report, null);
    assert.deepStrictEqual(media.asked.filter((a) => a.id === OLD).map((a) => a.owner), [null]);
});

t.test('asked again on every export: a video deleted after one export is left out of the next', async () => {
    const svc = await service();
    await seed(svc.db);
    media.gone = new Set(); media.down = false;
    let files = await exportOf(svc);
    assert.ok(byId(files['video-analyses.json']).vam_gone.report, 'first export, still shared');
    media.gone = new Set([GONE]);
    files = await exportOf(svc);
    assert.strictEqual(byId(files['video-analyses.json']).vam_gone.report, null, 'the retried export asks again');
    assert.strictEqual(byId(files['runs.json']).vam_gone.output, null);
});

t.test('Media that cannot answer fails the export instead of writing the analysis', async () => {
    const svc = await service();
    await seed(svc.db);
    media.gone = new Set(); media.down = true;
    await assert.rejects(exportOf(svc), (err) => err && (err.code === 'media.unavailable' || err.status === 503));
    media.down = false;
    // A service without the runs service to ask through cannot vouch for a Media analysis either.
    await assert.rejects(accountData.create({ db: svc.db, log: silent }).exportPart(ADA), /Media access cannot be checked/);
});

t.test('shutdown', async () => { if (h) await h.stop(); });
t.run();
