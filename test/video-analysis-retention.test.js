'use strict';
// Retention (runs.prune, the hourly housekeeping): a video analysis goes with its run. The row (the video's input,
// transcript, captions, summary and named people) is deleted with the run, and its keyframe JPEGs leave the work
// directory, as do the frames of an analysis whose row an older release already removed. A newer run's analysis and
// frames stay, and a folder in the work directory that is not a run's is never touched.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, suite, tmpDir } = require('./helpers');

const t = suite('video-analysis-retention');
const dir = tmpDir();
const OLD = 'run_01JZ0000000000000000000AGE';
const NEW = 'run_01JZ0000000000000000000NEW';
const ORPHAN = 'run_01JZ0000000000000000000GNE';
let h;

const frame = (name) => {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    fs.writeFileSync(path.join(dir, name, 'frame-000.jpg'), 'jpeg');
};

t.test('a pruned run takes its video analysis and its keyframes with it; a newer one stays', async () => {
    h = await boot({ env: { AI_VIDEO_ANALYSIS_DIR: dir } });
    const now = new Date().toISOString();
    for (const [id, finished] of [[OLD, '2000-01-01T00:00:00.000Z'], [NEW, now]]) {
        await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, output, created_at, finished_at)
            VALUES (?, 'video.analyze', 1, 'succeeded', 'service', 'live', '{}', ?, '{}', ?, ?)`).run(id, id, finished, finished);
        await h.db.prepare(`INSERT INTO video_analyses (id, run_id, status, input, report, created_at, updated_at)
            VALUES (?, ?, 'succeeded', ?, ?, ?, ?)`).run(id, id, JSON.stringify({ media_id: 'med_x' }), JSON.stringify({ summary: 'what was said' }), finished, finished);
        frame(id);
    }
    frame(ORPHAN);
    fs.mkdirSync(path.join(dir, 'operator-notes'));

    assert.strictEqual(await h.runs.prune(30), 1);
    const left = (await h.db.prepare('SELECT id FROM video_analyses WHERE id IN (?, ?) ORDER BY id').all(OLD, NEW)).map((r) => r.id);
    assert.deepStrictEqual(left, [NEW], 'the old analysis goes with its run');
    assert.strictEqual(fs.existsSync(path.join(dir, OLD)), false, 'its keyframes are removed');
    assert.strictEqual(fs.existsSync(path.join(dir, ORPHAN)), false, 'frames whose analysis is already gone are removed');
    assert.strictEqual(fs.existsSync(path.join(dir, NEW, 'frame-000.jpg')), true, 'a newer analysis keeps its frames');
    assert.strictEqual(fs.existsSync(path.join(dir, 'operator-notes')), true, 'a folder that is not a run\'s is left alone');
});

// Born before this change: the release before it pruned runs and never their analyses, so an analysis whose run is
// already gone (owner_id NULL when a service started it) keeps the video's transcript and report for ever. The next
// prune removes it and its frames; an analysis whose run is still there is left alone.
t.test('an analysis whose run an older release already pruned goes at the next prune, with its frames', async () => {
    const GONE = 'run_01JZ0000000000000000000PRN';
    const KEPT = 'run_01JZ0000000000000000000KPT';
    const at = '2000-01-01T00:00:00.000Z';
    const now = new Date().toISOString();
    await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, input, input_hash, created_at)
        VALUES (?, 'video.analyze', 1, 'running', 'service', 'live', '{}', ?, ?)`).run(KEPT, KEPT, now);
    for (const [id, when] of [[GONE, at], [KEPT, now]]) {
        await h.db.prepare(`INSERT INTO video_analyses (id, run_id, status, input, report, created_at, updated_at)
            VALUES (?, ?, 'succeeded', ?, ?, ?, ?)`).run(id, id, JSON.stringify({ media_id: 'med_y' }), JSON.stringify({ summary: 'who said what' }), when, when);
        frame(id);
    }
    await h.runs.prune(30);
    const left = (await h.db.prepare('SELECT id FROM video_analyses WHERE id IN (?, ?) ORDER BY id').all(GONE, KEPT)).map((r) => r.id);
    assert.deepStrictEqual(left, [KEPT], 'the analysis with no run left goes');
    assert.strictEqual(fs.existsSync(path.join(dir, GONE)), false, 'and its keyframes');
    assert.strictEqual(fs.existsSync(path.join(dir, KEPT, 'frame-000.jpg')), true, 'a working run keeps its analysis and frames');
});

t.run(() => h && h.stop());
