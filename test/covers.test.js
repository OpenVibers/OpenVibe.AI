'use strict';
/**
 * The cover kit (12-11; the owner: "use as many screenshots as we can … combined AI analysis of all of them plus the blog
 * text … more artistic and consistent … a multipurpose modular reusable system … SDK and API enabled for all users"):
 * one brief over a numbered contact sheet of every screenshot, the house drawing, the drawn background when no image
 * model is on, the caller charged for the runs it caused, and the route's checks.
 */
const assert = require('assert');
const express = require('express');
const sharp = require('sharp');
const { createCovers, readRequest, normalizeBrief } = require('../server/covers');
const { coverRoutes } = require('../server/covers/routes');
const { paletteOf, drawnArt, MOTIFS } = require('../server/covers/compose');

const png = (color, w = 1280, h = 800) => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();

(async () => {
    const shots = [await png('#334455'), await png('#556677', 390, 800), await png('#778899')];
    const data = shots.map((b) => `data:image/png;base64,${b.toString('base64')}`);
    const fetcher = { loadImage: async (ref) => ({ mediaType: 'image/png', base64: ref.data_url.split(',')[1] }) };

    const asked = [];
    let briefAnswer = { status: 'succeeded', output: { hero: 2, supporting: [1, 9, 2], focus: { x: 0.1, y: 0.05, w: 0.8, h: 0.9 }, palette: ['#ff3366', '#33ccff', '#f0f0f0'], motif: 'waves', subject: 'A space for game night', mood: 'warm, playful', alt: 'Three screens of a game night app' }, usage: { cost_usd: 0.0004 } };
    const runs = {
        create: async (body) => { asked.push(body); return { id: `run_${asked.length}`, workflow: body.workflow }; },
        wait: async (created) => {
            if (created.workflow === 'ai.cover_brief') { if (briefAnswer instanceof Error) throw briefAnswer; return { id: created.id, ...briefAnswer }; }
            return { id: created.id, status: 'failed', usage: { cost_usd: 0, attempts: 0 }, error: { code: 'route.unavailable' } };
        },
    };
    const kit = createCovers({ runs, fetcher, log: null });

    // 1. A wide cover from three screenshots: one brief over all of them, the drawn background (no image model on).
    const out = await kit.make({ title: 'Game night on Space', text: 'We made a sign-up sheet for game night.', images: data.map((d, i) => ({ data_url: d, caption: i === 1 ? 'the phone view' : '' })) }, { sub: 'usr_x' });
    const meta = await sharp(Buffer.from(out.image.b64, 'base64')).metadata();
    assert.deepStrictEqual([meta.format, meta.width, meta.height], ['webp', 1600, 900]);
    assert.strictEqual(asked[0].workflow, 'ai.cover_brief', 'the brief first');
    assert.ok(/^data:image\/jpeg;base64,/.test(asked[0].input.image.data_url), 'one contact sheet of every screenshot');
    const sheet = await sharp(Buffer.from(asked[0].input.image.data_url.split(',')[1], 'base64')).metadata();
    assert.ok(sheet.width > sheet.height, 'the sheet tiles the shots side by side');
    assert.strictEqual(asked[0].input.count, 3);
    assert.strictEqual(asked[0].input.captions, '2: the phone view');
    assert.ok(/game night/.test(asked[0].input.text));
    assert.strictEqual(asked[1].workflow, 'ai.image', 'the art is asked of an image model');
    assert.ok(/No text/.test(asked[1].input.prompt), 'the art never has words');
    assert.strictEqual(out.art, 'drawn', 'no image model: the drawn background');
    assert.deepStrictEqual([out.brief.hero, out.brief.supporting], [2, [1]], 'out-of-range and duplicate shots dropped');
    assert.strictEqual(out.brief.motif, 'waves');
    assert.ok(out.brief.palette[2] !== '#f0f0f0' && /^#[0-9a-f]{6}$/.test(out.brief.palette[2]), 'a light base is made deep');
    assert.strictEqual(out.cost_usd, 0.0004, 'the caller pays for the runs it caused');
    assert.deepStrictEqual(out.runs, ['run_1', 'run_2']);

    // 2. A brief that fails still makes a cover: the first shot, the house colours. art: 'drawn' asks no image model.
    asked.length = 0;
    briefAnswer = new Error('provider down');
    const plain = await kit.make({ title: 'Release notes', images: [{ data_url: data[0] }], art: 'drawn', size: '1080x1350' }, { sub: 'usr_x' });
    assert.deepStrictEqual([plain.brief.hero, plain.brief.supporting, plain.brief.motif], [1, [], 'nodes']);
    assert.deepStrictEqual(plain.brief.palette, paletteOf(null));
    assert.deepStrictEqual(asked.map((a) => a.workflow), ['ai.cover_brief']);
    assert.strictEqual((await sharp(Buffer.from(plain.image.b64, 'base64')).metadata()).height, 1350);

    // 3. A caller's own palette and motif win over the brief; art: 'ai' says when no image model drew it.
    briefAnswer = { status: 'succeeded', output: { hero: 1, supporting: [], focus: { x: 0, y: 0, w: 1, h: 1 }, palette: ['#111111', '#222222', '#000000'], motif: 'bars', subject: '', mood: '', alt: '' }, usage: { cost_usd: 0 } };
    const mine = await kit.make({ title: 'Ours', images: [{ data_url: data[0] }], palette: ['#2dd4bf', '#8b5cf6'], motif: 'orbit', art: 'ai' }, { sub: 'usr_x' });
    assert.deepStrictEqual(mine.brief.palette.slice(0, 2), ['#2dd4bf', '#8b5cf6']);
    assert.strictEqual(mine.brief.motif, 'orbit');
    assert.ok(/no image model/.test(mine.art_note));

    // 3b. art: 'ai' says what happened to the image run, and a run still going when the cover stops waiting is
    //     cancelled and its cost counted; one whose cancel does not take is listed as pending, its cost unknown.
    {
        let image = null; const cancelled = []; let cancelAnswer = null;
        const slow = {
            create: async (body) => ({ id: body.workflow === 'ai.image' ? 'run_img' : 'run_brief', workflow: body.workflow }),
            wait: async (created) => (created.workflow === 'ai.image' ? { id: created.id, ...image } : { id: created.id, status: 'succeeded', output: {}, usage: { cost_usd: 0.001 } }),
            cancel: async (id) => { cancelled.push(id); if (cancelAnswer instanceof Error) throw cancelAnswer; return { id, ...cancelAnswer }; },
            get: async (id) => ({ id, status: 'running', usage: { cost_usd: 0 } }),
        };
        const slowKit = createCovers({ runs: slow, fetcher, log: null });
        const ask = () => slowKit.make({ title: 'Slow art', images: [{ data_url: data[0] }], art: 'ai' }, { sub: 'usr_x', subject: { type: 'user', id: 'usr_x' } });

        image = { status: 'running', usage: { cost_usd: 0 } };
        cancelAnswer = { status: 'cancelled', usage: { cost_usd: 0.04, attempts: 1 }, error: { code: 'run.cancelled' } };
        const late = await ask();
        assert.deepStrictEqual(cancelled, ['run_img'], 'the image run still going is cancelled');
        assert.strictEqual(late.art, 'drawn');
        assert.ok(/did not answer in time/.test(late.art_note) && !/no image model/.test(late.art_note), late.art_note);
        assert.strictEqual(late.cost_usd, 0.041, 'the cancelled image run\'s cost is in the cover\'s cost');
        assert.strictEqual(late.cost_pending, undefined);

        cancelled.length = 0;
        image = { status: 'failed', usage: { cost_usd: 0.002, attempts: 1 }, error: { code: 'provider.unavailable' } };
        const failed = await ask();
        assert.deepStrictEqual(cancelled, [], 'a run that ended is not cancelled');
        assert.ok(/failed \(provider\.unavailable\)/.test(failed.art_note) && !/no image model/.test(failed.art_note), failed.art_note);
        assert.strictEqual(failed.cost_usd, 0.003);

        image = { status: 'running', usage: { cost_usd: 0 } };
        cancelAnswer = Object.assign(new Error('could not tell'), { code: 'run.cancel_unavailable' });
        const stuck = await ask();
        assert.deepStrictEqual(stuck.cost_pending, ['run_img'], 'a run whose cancel did not take is pending');
        assert.ok(/still running/.test(stuck.art_note), stuck.art_note);
        assert.strictEqual(stuck.cost_usd, 0.001, 'only the known cost');

        // A wait that fails after the image run was made (its lookup errored) says nothing about the run: it is stopped,
        // and when that does not take either its cost is pending, never read as nothing.
        {
            const stopped = [];
            const broken = { ...slow,
                create: async (body) => ({ run: { id: body.workflow === 'ai.image' ? 'run_img2' : 'run_brief2' }, workflow: body.workflow }),
                wait: async (created) => { if (created.workflow === 'ai.image') throw new Error('the database did not answer'); return { id: created.run.id, status: 'succeeded', output: {}, usage: { cost_usd: 0.001 } }; },
                cancel: async (id) => { stopped.push(id); return { id, status: 'cancelled', usage: { cost_usd: 0.04, attempts: 1 }, error: { code: 'run.cancelled' } }; },
            };
            const made = await createCovers({ runs: broken, fetcher, log: null }).make({ title: 'Lost wait', images: [{ data_url: data[0] }], art: 'ai' }, { sub: 'usr_x', subject: { type: 'user', id: 'usr_x' } });
            assert.deepStrictEqual(stopped, ['run_img2'], 'the run whose wait failed is stopped');
            assert.deepStrictEqual(made.runs, ['run_brief2', 'run_img2'], 'and listed');
            assert.strictEqual(made.cost_usd, 0.041, 'its settled cost is counted');
            const stuckKit = createCovers({ runs: { ...broken, cancel: async () => { throw new Error('the database did not answer'); }, get: async () => { throw new Error('the database did not answer'); } }, fetcher, log: null });
            const lost = await stuckKit.make({ title: 'Lost wait', images: [{ data_url: data[0] }], art: 'ai' }, { sub: 'usr_x', subject: { type: 'user', id: 'usr_x' } });
            assert.deepStrictEqual(lost.cost_pending, ['run_img2'], 'a run nobody could read or stop is pending, its cost unknown');
            assert.strictEqual(lost.art, 'drawn');
        }

        const app = express();
        app.use(express.json({ limit: '20mb' }));
        app.use(coverRoutes({ runs: slow, auth: { appOrCap: () => (req, _res, next) => { req.principal = { sub: 'usr_x', subject: { type: 'user', id: 'usr_x' } }; next(); } }, config: {}, log: { error() {}, warn() {} }, fetcher }));
        const srv = app.listen(0);
        try {
            const res = await fetch(`http://127.0.0.1:${srv.address().port}/v1/images/covers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Slow art', images: [{ data_url: data[0] }], art: 'ai' }) });
            const body = await res.json();
            assert.strictEqual(res.status, 200);
            assert.strictEqual(body.x_openvibe.cost_usd, null, 'a pending cost is never told as known');
            assert.deepStrictEqual(body.x_openvibe.cost_pending, ['run_img']);
            assert.strictEqual(body.x_openvibe.cost_known_usd, 0.001);
            assert.ok(/still running/.test(body.art_note));
        } finally {
            srv.close();
        }
    }

    // 4. The request's checks.
    const refused = (b) => { try { readRequest(b); return null; } catch (e) { return e.code || e.message; } };
    assert.strictEqual(refused({ images: [{ data_url: data[0] }] }), 'input.invalid', 'a title');
    assert.strictEqual(refused({ title: 'x', images: [] }), 'input.invalid', 'a screenshot');
    assert.strictEqual(refused({ title: 'x', images: Array(9).fill({ data_url: data[0] }) }), 'input.invalid', 'at most 8');
    assert.strictEqual(refused({ title: 'x', images: [{ data_url: data[0] }], size: '999x999' }), 'input.invalid');
    assert.strictEqual(refused({ title: 'x', images: [{ data_url: data[0] }], palette: ['red'] }), 'input.invalid');
    assert.strictEqual(refused({ title: 'x', images: [{ media: { media_id: 'med_01M9JS0C7GE1YTGB9J5WM5T8TZ' } }] }), null, 'a Media reference');
    assert.strictEqual(refused({ title: 'x', images: [{ file: '/etc/passwd' }] }), 'input.invalid', 'nothing but url, data_url or media');

    // 5. The brief's numbers are cleaned whatever the model says; the drawn art is the same for the same seed.
    const nb = normalizeBrief({ hero: 0, focus: { x: 2, w: 0.1 } }, { count: 2 });
    assert.deepStrictEqual([nb.hero, nb.supporting, nb.focus.x, nb.focus.w], [1, [2], 1, 0.4]);
    assert.strictEqual(drawnArt({ width: 400, height: 200, motif: 'grid', seed: 's' }), drawnArt({ width: 400, height: 200, motif: 'grid', seed: 's' }));
    for (const motif of MOTIFS) await sharp(Buffer.from(drawnArt({ width: 320, height: 180, motif, seed: motif }))).png().toBuffer();

    // 6. The route: a bad request is refused before anything runs; a good one answers the cover and its cost.
    const app = express();
    app.use(express.json({ limit: '20mb' }));
    const auth = { appOrCap: () => (req, _res, next) => { req.principal = { sub: 'usr_x' }; next(); } };
    briefAnswer = { status: 'succeeded', output: { hero: 1, supporting: [], focus: { x: 0, y: 0, w: 1, h: 1 }, palette: [], motif: 'spark', subject: 'x', mood: '', alt: '' }, usage: { cost_usd: 0.0002 } };
    app.use(coverRoutes({ runs, auth, config: {}, log: { error() {}, warn() {} }, fetcher }));
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
        asked.length = 0;
        const bad = await fetch(`${base}/v1/images/covers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ images: [] }) });
        assert.strictEqual(bad.status, 400);
        assert.strictEqual(asked.length, 0, 'nothing ran');
        const good = await fetch(`${base}/v1/images/covers`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Hello', images: [{ data_url: data[0] }], art: 'drawn' }) });
        const body = await good.json();
        assert.strictEqual(good.status, 200, JSON.stringify(body).slice(0, 300));
        assert.strictEqual(body.object, 'image.cover');
        assert.strictEqual(body.image.mime, 'image/webp');
        assert.ok(body.image.b64_json.length > 1000);
        assert.strictEqual(body.x_openvibe.cost_usd, 0.0002);
        assert.strictEqual(body.brief.motif, 'spark');
    } finally {
        srv.close();
    }

    console.log('covers: one brief over every screenshot, the house drawing, the runs charged');
})().catch((e) => { console.error(e); process.exit(1); });
