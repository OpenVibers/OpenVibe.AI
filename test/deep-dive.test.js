'use strict';
// Deep dives end to end: the price before the run, the Exchange service allowance, the seven steps with live
// progress, choosing sites (add, drop, start), the report (ai.deep-dive@1) with its captures and receipt, cancel
// stopping the spend, and a caller that may not read someone else's run. Search, research, capture and the Design
// registers are fakes; no test reaches the internet and no outside site is read.
const assert = require('assert');
const { boot, request, token, trimProviders } = require('./helpers');

const ALPHA = '01JAB2C3D4E5F6G7H8J9K0MNPQ';
const USER = `usr_${ALPHA}`;
let media = 0;
const med = () => { media += 1; return `med_${ALPHA.slice(0, 24)}${String(media).padStart(2, '0')}`; };
const json = (body) => ({ ok: true, status: 200, async json() { return body; }, async text() { return JSON.stringify(body); } });
// A page with enough words to be read as a write-up (the design dive's read step, 11-15).
const WORDS = Array.from({ length: 90 }, (_, i) => `panel${i % 9 === 0 ? '.' : ''}`).join(' ');
const html = (title) => ({ ok: true, status: 200, headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) }, async json() { throw new Error('not json'); }, async text() { return `<html><head><title>${title}</title><meta name="description" content="A design reference"></head><body><article><h1>${title}</h1><p>${WORDS}</p></article></body></html>`; } });

function fixtures() {
    const sourceFetch = async (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/v1/rules') return json({ updated: '2026-11-11', areas: [{ id: 'phone', title: 'Phones first' }], rules: [
            { id: 'tap-targets', area: 'phone', rule: 'Controls are big enough for a thumb.', detail: 'At least 44 px.', url: 'https://openvibe.design/rules#tap-targets' },
            { id: 'honest-empty', area: 'honest', rule: 'An empty page says it is empty.', detail: 'No fake rows.', url: 'https://openvibe.design/rules#honest-empty' },
        ] });
        if (u.pathname === '/api/v1/components') return json({ version: 1, components: [{ name: 'action', title: 'Action', summary: 'A button that posts.' }] });
        if (u.hostname === 'api.github.com') return json({ items: [{ full_name: 'acme/robot-ui', html_url: 'https://github.com/acme/robot-ui', description: 'A phone-first robot panel', stargazers_count: 120, homepage: 'https://robot.example', pushed_at: '2026-10-01T00:00:00Z' }] });
        return html(`Reference ${u.pathname}`);
    };
    const research = { async gather() { return {
        sources: [
            // Found first, never read as a write-up (11-16: a code file and a data record were): someone's app notes, a record.
            { url: 'https://raw.githubusercontent.com/someone/app/main/DESIGN.md', title: 'My app: onboarding plan', snippet: 'NexusMind palette.', provider: 'megasource', license: null },
            { url: 'https://www.wikidata.org/wiki/Q94', title: 'Android', snippet: 'A record.', provider: 'megasource', license: null },
            { url: 'https://example.org/robot-panel', title: 'A phone-first robot control panel', snippet: 'One thumb reaches every control.', provider: 'search_fabric', license: null },
            { url: 'https://example.org/dense-dashboard', title: 'A dense operations dashboard', snippet: 'Every robot in one screen.', provider: 'search_fabric' },
        ],
        images: [{ url: 'https://example.org/pic.jpg', source_url: 'https://example.org/pic', title: 'Panel reference', provider: 'openverse', license: 'CC0', author: 'A' }],
        facts: [], providers: { search_fabric: { ok: true, count: 2 } },
    }; } };
    const search = { async search(kind) { return {
        results: kind === 'web'
            ? [{ title: 'A phone-first robot control panel', url: 'https://example.org/robot-panel', snippet: 'A design case study' }]
            : [{ title: 'Reference', url: 'https://example.org/img', snippet: 'x', license: 'CC0' }],
        receipt: { engine: 'openvibe', cost_usd: 0, time_ms: 5 },
    }; } };
    return { sourceFetch, research, search };
}

function fakeCapture({ delayMs = 0, calls = [] } = {}) {
    let n = 0;
    return {
        calls,
        available: () => true,
        async captureSite({ url, extras, signal, viewports = null, themes = null }) {
            calls.push({ url, at: Date.now(), viewports, themes, extras });
            const delay = typeof delayMs === 'function' ? delayMs() : delayMs;
            if (delay) await new Promise((resolve) => { const t = setTimeout(resolve, delay); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });
            if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'run.cancelled' });
            n += 1;
            const combos = [];
            for (const viewport of [390, 1280].filter((v) => !viewports || viewports.includes(v))) {
                const extrasData = extras && viewport === 1280
                    ? { a11y: { violations: [{ id: 'button-name', impact: 'critical', help: 'Buttons must have an accessible name', nodes: 1 }], passes: 5 }, metrics: { lcp_ms: 1200, cls: 0.02, inp_ms: 90, long_tasks: 2 }, menus: [], frames: [] }
                    : null;
                combos.push({
                    viewport, theme: 'light', full_page: true, media_id: med(), width: viewport, height: 2000,
                    crops: [{ id: `crop-${n}-${viewport}`, media_id: med(), y: 0, height: 844 }],
                    title: 'Fixture', final_url: url,
                    dom: { fonts: { families: [{ value: 'Inter', count: 10, share: 1 }], sizes: [{ value: '16px', count: 10, share: 1 }] }, palette: { text: [{ value: '#111111', count: 5 }], backgrounds: [{ value: '#ffffff', count: 5 }], borders: [] }, spacing: [{ value: '8px', count: 4 }], grid: { page_height: 2000 }, navigation: { sticky: true }, outline: [], buttons: [], links: [], components: {}, words: { h1: 'Robot' } },
                    extras: extrasData, captured_at: new Date().toISOString(), cached: false,
                });
            }
            return { url, title: 'Fixture', final_url: url, combos, warnings: [], skipped: null, reason: null, ms: delay || 20 };
        },
    };
}

function env(over = {}) {
    return { AI_DEEP_DIVE: '1', AI_DRILL: '0', AI_DESIGN_URL: 'https://design.invalid', AI_DEEP_DIVE_CHOOSE_WAIT_SEC: '60', AI_FREE_PROVIDERS: 'stub', AI_STUB_FALLBACK: 'true', ...over };
}

async function waitFor(h, id, tok, wanted, tries = 200) {
    let last = null;
    for (let i = 0; i < tries; i++) {
        const r = await request(h.base, 'GET', `/api/v1/deep-dives/${id}/state`, { tok });
        last = r.body && r.body.deep_dive;
        if (last && wanted.includes(last.status)) return last;
        await new Promise((r2) => setTimeout(r2, i < 25 ? 20 : 150));
    }
    return last;
}

// The deep dive marks itself succeeded inside the workflow, and the run engine stores the run's output just after the
// handler returns: a run read in between has no output yet (CI, 11-13: "Cannot read properties of null (reading
// 'schema')"). The run's own record is read once the run itself has finished.
async function waitForRun(h, id, tok, tries = 200) {
    let last = null;
    for (let i = 0; i < tries; i++) {
        last = await request(h.base, 'GET', `/api/v1/runs/${id}`, { tok });
        const run = last.body && last.body.run;
        if (run && ['succeeded', 'failed', 'cancelled'].includes(run.status) && run.output) return last;
        await new Promise((r2) => setTimeout(r2, i < 25 ? 10 : 75));
    }
    return last;
}

(async () => {
    // ── The price, before anyone signs in ──
    const f = fixtures();
    let captureDelayMs = 0;
    const capture = fakeCapture({ delayMs: () => captureDelayMs });
    const h = await boot({ env: env(), research: f.research, search: f.search, capture, deepDiveFetch: f.sourceFetch });
    await trimProviders(h, ['shared', 'local', 'stub']);
    try {
        let r = await request(h.base, 'GET', '/api/v1/deep-dives/depths');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body.depths.map((d) => d.key), ['quick', 'thorough', 'expert']);
        assert.strictEqual(r.body.depths[0].price_usd, 0.2);
        assert.strictEqual(r.body.depths[0].sites, 6);
        assert.strictEqual(r.body.depths[2].sites, 30);

        // Exchange holds only ai.complete on ai.run.create: design.deep_dive is the workflow its page starts.
        const exchange = token('exchange', ['ai.run.create'], { sub: 'svc:exchange', ns: ['ai.complete'] });
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'a phone-first robot control panel', depth: 'quick', on_behalf_of: { type: 'user', id: USER } } });
        assert.strictEqual(r.status, 202);
        assert.ok(/^run_/.test(r.body.deep_dive.id));
        assert.strictEqual(r.body.price_usd, 0.2);
        assert.strictEqual(r.body.held_usd, 0.2);
        const id = r.body.deep_dive.id;

        // A service that does not own the workflow is still refused by the namespace rule.
        const live = token('live', ['ai.run.create'], { sub: 'svc:live', ns: ['live.*'] });
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: live, body: { question: 'x', depth: 'quick' } });
        assert.strictEqual(r.status, 403);

        const done = await waitFor(h, id, exchange, ['succeeded', 'failed', 'cancelled']);
        assert.strictEqual(done.status, 'succeeded', JSON.stringify(done.error));
        assert.strictEqual(done.progress, 1);
        assert.strictEqual(done.steps.length, 8, 'plan, search, read (the general core), choose, capture, analyse, synthesise, report');
        assert.ok(done.steps.every((s) => s.status === 'done'), 'every step ended done');

        // The whole report: ai.deep-dive@1, its sources, captures, analysis, synthesis and receipt.
        r = await request(h.base, 'GET', `/api/v1/deep-dives/${id}`, { tok: exchange });
        assert.strictEqual(r.status, 200);
        const report = r.body.deep_dive.report;
        assert.ok(report, 'the report is readable');
        assert.strictEqual(report.schema, 'ai.deep-dive@1');
        assert.strictEqual(report.input.question, 'a phone-first robot control panel');
        assert.ok(report.sources.length >= 3, 'the sources are dated pages and projects');
        assert.ok(report.captures.length >= 2, 'the captures are there');
        assert.ok(report.captures.every((c) => /^med_/.test(c.media_id) || c.skip), 'a capture is a Media object or a skip');
        assert.ok(report.captures.every((c) => c.crops.every((x) => /^med_/.test(x.media_id))));
        assert.ok(report.analysis.length >= 1 && report.analysis[0].source_id);
        assert.ok(report.analysis[0].evidence.length >= 1 && report.analysis[0].evidence[0].read_at, 'every analysis point cites its evidence');
        assert.ok(report.synthesis.patterns.length >= 1 && report.synthesis.patterns[0].evidence.length >= 1);
        assert.ok(report.recommendations.length >= 1 && report.recommendations[0].evidence.length >= 1);
        assert.ok(report.receipt.models.length >= 4, 'the receipt lists every model call');
        for (const step of ['plan', 'read', 'choose', 'analyse', 'synthesise']) assert.ok(report.receipt.models.some((m) => m.step === step), `the receipt carries the ${step} call`);
        // The general deep dive is its core: the write-ups read as text, with notes and an answer that cites them.
        assert.ok(report.research && report.research.reads.some((r) => r.status === 'read'), 'the write-ups were read');
        assert.ok(report.research.answer.summary.length > 0, 'and answered');
        const sourceIds = new Set(report.sources.map((s) => s.id));
        assert.ok(report.research.reads.every((r) => sourceIds.has(r.source_id)), 'every write-up read is a source the search found');
        assert.ok(!report.research.reads.some((r) => /githubusercontent\.com|wikidata\.org/.test(r.url)), 'a code file or a data record is never read as a write-up');
        assert.ok(report.receipt.captures_count >= 2);
        assert.deepStrictEqual(report.gaps.length >= 0, true);

        // The run's own output is the same document, and the run receipt has the captures beside the model calls.
        r = await waitForRun(h, id, exchange);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.run.output.schema, 'ai.deep-dive@1');
        assert.ok(r.body.requests.some((x) => x.operation === 'capture'), 'the receipt lists captures');

        // Nobody else may read it.
        const other = token('other', ['ai.run.create'], { sub: 'svc:other', ns: ['design.*'] });
        r = await request(h.base, 'GET', `/api/v1/deep-dives/${id}`, { tok: other });
        assert.strictEqual(r.status, 404);
        r = await request(h.base, 'GET', `/api/v1/deep-dives/${id}/shots/${report.captures[0].crops[0].id}`, { tok: exchange });
        assert.strictEqual(r.status, 503); // Media is not configured in this test; the owner check passed.

        // Bad input is refused before a run exists.
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: '', depth: 'quick' } });
        assert.strictEqual(r.status, 422);
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'x', depth: 'forever' } });
        assert.strictEqual(r.status, 422);
        process.stdout.write('deep dive: price, run, report, receipt and owner checks ok\n');

        // ── Choosing sites: Thorough waits, the person adds one and drops one, then Capture starts ──
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'the pricing page of an AI API', depth: 'thorough', on_behalf_of: { type: 'user', id: USER }, options: { sites: 1, writeups: 0, images: { enabled: false } } } });
        assert.strictEqual(r.status, 202);
        const thorough = r.body.deep_dive.id;
        const choosing = await waitFor(h, thorough, exchange, ['choosing', 'failed', 'cancelled']);
        assert.strictEqual(choosing.status, 'choosing', JSON.stringify(choosing.error));
        assert.ok(choosing.candidates.length >= 1, 'the candidates are listed');
        const drop = choosing.candidates[0].url;
        r = await request(h.base, 'POST', `/api/v1/deep-dives/${thorough}/sites`, { tok: exchange, body: { add: ['https://example.org/pricing-extra'], drop: [drop], start: true } });
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.deep_dive.candidates.some((c) => c.url === 'https://example.org/pricing-extra'), 'the added site is a candidate');
        assert.ok(!r.body.deep_dive.candidates.some((c) => c.url === drop), 'the dropped site is gone');
        const after = await waitFor(h, thorough, exchange, ['succeeded', 'failed', 'cancelled']);
        assert.strictEqual(after.status, 'succeeded', JSON.stringify(after.error));
        process.stdout.write('deep dive: choosing sites, add/drop and start ok\n');

        // ── The site limit is the run's own (options.sites), and a list over it is refused, never cut ──
        // The choose wait sleeps on an unref'd timer: this one keeps the process up until its worker is stopped, so
        // a failed check below is reported instead of the process ending quietly.
        const keepAlive = setInterval(() => {}, 250);
        let two = null;
        try {
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'a booking page for a barber', depth: 'thorough', on_behalf_of: { type: 'user', id: USER }, options: { sites: 2, writeups: 0, images: { enabled: false } } } });
        assert.strictEqual(r.status, 202);
        assert.strictEqual(r.body.deep_dive.site_limit, 2, 'the row holds the sites this run captures');
        two = r.body.deep_dive.id;
        const waiting = await waitFor(h, two, exchange, ['choosing', 'failed', 'cancelled']);
        assert.strictEqual(waiting.status, 'choosing', JSON.stringify(waiting.error));
        const extra = ['https://example.org/barber-a', 'https://example.org/barber-b', 'https://example.org/barber-c'];
        r = await request(h.base, 'POST', `/api/v1/deep-dives/${two}/sites`, { tok: exchange, body: { add: extra } });
        assert.strictEqual(r.status, 422, r.text);
        assert.strictEqual(r.body.code, 'deep_dive.too_many_sites');
        // A row made before the API stored the run's limit still has the depth's: the run's own options decide.
        await h.db.prepare('UPDATE deep_dives SET site_limit = 15 WHERE id = ?').run(two);
        r = await request(h.base, 'POST', `/api/v1/deep-dives/${two}/sites`, { tok: exchange, body: { add: extra } });
        assert.strictEqual(r.status, 422, r.text);
        r = await request(h.base, 'GET', `/api/v1/deep-dives/${two}/state`, { tok: exchange });
        assert.ok(!r.body.deep_dive.candidates.some((c) => extra.includes(c.url)), 'nothing was added by a refused change');

        // ── A dive cancelled while its run is still queued says cancelled ──
        const slots = h.config.runs.maxConcurrent;
        h.config.runs.maxConcurrent = 1;   // the choosing dive above holds the only slot
        let queued;
        try {
            r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'a menu for a noodle bar', depth: 'quick', on_behalf_of: { type: 'user', id: USER }, options: { sites: 1, writeups: 0, images: { enabled: false } } } });
            assert.strictEqual(r.status, 202, r.text);
            queued = r.body.deep_dive.id;
            assert.strictEqual(r.body.deep_dive.status, 'queued');
            r = await request(h.base, 'POST', `/api/v1/deep-dives/${queued}/cancel`, { tok: exchange, body: {} });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.body.deep_dive.status, 'cancelled');
        } finally { h.config.runs.maxConcurrent = slots; }
        r = await request(h.base, 'GET', `/api/v1/deep-dives/${queued}/state`, { tok: exchange });
        assert.strictEqual(r.body.deep_dive.status, 'cancelled', 'the page shows the cancel, not queued for good');
        assert.strictEqual(r.body.deep_dive.error.code, 'run.cancelled');
        assert.ok(r.body.deep_dive.finished_at, 'and when it ended');
        r = await request(h.base, 'GET', '/api/v1/deep-dives', { tok: exchange });
        assert.strictEqual(r.body.deep_dives.find((d) => d.id === queued).status, 'cancelled', 'the list says the same');

        // ── A restart while the person chooses: the dive shows the failed run, and a late choice is refused ──
        await h.runs.recoverInterrupted();
        r = await request(h.base, 'GET', `/api/v1/deep-dives/${two}/state`, { tok: exchange });
        assert.strictEqual(r.body.deep_dive.status, 'failed', 'the page shows the restart, not choosing for good');
        assert.strictEqual(r.body.deep_dive.error.code, 'run.interrupted');
        r = await request(h.base, 'POST', `/api/v1/deep-dives/${two}/sites`, { tok: exchange, body: { start: true } });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.body.code, 'deep_dive.ended');
        process.stdout.write('deep dive: the run\'s site limit holds; a cancelled or interrupted run shows as ended\n');
        } finally {
            // This process's worker still waits for the choice; stop it as the restart would have.
            const held = two && h.runs.inflight.get(two);
            if (held) { held.controller.abort(); await held.promise.catch(() => {}); }
            clearInterval(keepAlive);
        }

        // ── A choice that comes once the choose wait has ended is refused, never answered 200 and left uncaptured ──
        // The person's POST lands after the worker has taken the list and before Capture starts (the wait is 0 here).
        {
            const waitSec = h.config.deepDive.chooseWaitSec;
            const prepare = h.db.prepare;
            const question = 'a parking app for a small town';
            const lateUrl = 'https://example.org/parking-late';
            let late = null;
            h.config.deepDive.chooseWaitSec = 0;
            h.db.prepare = function (sql) {
                const st = prepare.call(this, sql);
                if (sql !== 'UPDATE deep_dives SET status = ?, updated_at = ? WHERE id = ?') return st;
                const run = st.run.bind(st);
                st.run = async (...args) => {
                    const row = await prepare.call(h.db, 'SELECT question, candidates FROM deep_dives WHERE id = ?').get(args[2]);
                    if (args[0] === 'running' && !late && row && row.question === question) {
                        const was = (typeof row.candidates === 'string' ? JSON.parse(row.candidates) : row.candidates) || [];
                        late = await request(h.base, 'POST', `/api/v1/deep-dives/${args[2]}/sites`, { tok: exchange, body: { drop: was.map((c) => c.url), add: [lateUrl] } });
                    }
                    return run(...args);
                };
                return st;
            };
            const before = capture.calls.length;
            let id;
            try {
                r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question, depth: 'thorough', on_behalf_of: { type: 'user', id: USER }, options: { sites: 1, writeups: 0, images: { enabled: false } } } });
                assert.strictEqual(r.status, 202, r.text);
                id = r.body.deep_dive.id;
                const done = await waitFor(h, id, exchange, ['succeeded', 'failed', 'cancelled']);
                assert.strictEqual(done.status, 'succeeded', JSON.stringify(done.error));
            } finally { h.db.prepare = prepare; h.config.deepDive.chooseWaitSec = waitSec; }
            assert.ok(late, 'the late choice was sent while the worker went on to Capture');
            assert.strictEqual(late.status, 409, `a choice after the wait ended is refused (${late.text})`);
            assert.strictEqual(late.body.code, 'deep_dive.not_choosing');
            assert.ok(!capture.calls.slice(before).some((c) => c.url === lateUrl), 'and nothing it named was captured');
            process.stdout.write('deep dive: a choice after the choose wait ended is refused, not dropped behind a 200\n');
        }

        // ── Fully configurable (11-15): one site, phone only, light only, Expert extras on Quick, no write-ups, no image
        // search; each option reaches the capture and the report.
        const before = capture.calls.length;
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'a pricing page', depth: 'quick', on_behalf_of: { type: 'user', id: USER },
            options: { sites: 1, viewports: [390], themes: ['light'], extras: true, writeups: 0, images: { enabled: false } } } });
        assert.strictEqual(r.status, 202, JSON.stringify(r.body));
        const optId = r.body.deep_dive.id;
        const optDone = await waitFor(h, optId, exchange, ['succeeded', 'failed', 'cancelled']);
        assert.strictEqual(optDone.status, 'succeeded', JSON.stringify(optDone.error));
        const optCalls = capture.calls.slice(before);
        assert.strictEqual(optCalls.length, 1, 'one site');
        assert.deepStrictEqual([optCalls[0].viewports, optCalls[0].themes, optCalls[0].extras], [[390], ['light'], true], 'the viewports, themes and extras asked for');
        const optReport = (await request(h.base, 'GET', `/api/v1/deep-dives/${optId}`, { tok: exchange })).body.deep_dive.report;
        assert.ok(optReport.captures.every((c) => c.viewport === 390), 'phone only');
        assert.ok(!optReport.receipt.models.some((m) => m.step === 'read' || m.step === 'images'), 'no write-ups read, no image search');
        assert.ok(!optReport.image_sheets && !optReport.research);
        // An option outside its range is refused before a run exists.
        r = await request(h.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'x', depth: 'quick', options: { viewports: [800] } } });
        assert.strictEqual(r.status, 422);
        process.stdout.write('deep dive: options reach the capture and the report; bad options refused\n');

        // ── Cancel stops the spend: a slow capture is interrupted and no later site is called ──
        captureDelayMs = 60000;
        const slow = capture;
        const h2 = h;
        {
        const exchange = token('exchange', ['ai.run.create'], { sub: 'svc:exchange', ns: ['ai.complete'] });
        // Baseline BEFORE launching this run: earlier dives' captures are in the same list, and the first capture of
        // this run may start before the state poll below returns.
        const beforeCapture = slow.calls.length;
        const r = await request(h2.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'onboarding for a crypto wallet', depth: 'quick', on_behalf_of: { type: 'user', id: USER }, options: { sites: 2, viewports: [390], themes: ['light'], writeups: 0, images: { enabled: false } } } });
        assert.strictEqual(r.status, 202);
        const id = r.body.deep_dive.id;
        const capturing = await waitFor(h2, id, exchange, ['running'], 40);
        assert.ok(capturing);
        // Wait until THIS run's first capture is under way, then cancel.
        for (let i = 0; i < 200 && slow.calls.length <= beforeCapture; i++) await new Promise((r2) => setTimeout(r2, 25));
        assert.ok(slow.calls.length > beforeCapture, 'a capture started');
        const c = await request(h2.base, 'POST', `/api/v1/runs/${id}/cancel`, { tok: exchange, body: {} });
        assert.ok([200, 409].includes(c.status));
        const ended = await waitFor(h2, id, exchange, ['cancelled', 'failed', 'succeeded']);
        assert.strictEqual(ended.status, 'cancelled', JSON.stringify(ended.error));
        const calls = slow.calls.length;
        await new Promise((r2) => setTimeout(r2, 100));
        assert.strictEqual(slow.calls.length, calls, 'cancelling stopped every later capture');
        process.stdout.write('deep dive: cancel stops the next capture and model call\n');
        }

        // ── An operator with ai.workflow.manage may cancel someone else's deep dive; a reader without it may not ──
        {
        const exchange = token('exchange', ['ai.run.create'], { sub: 'svc:exchange', ns: ['ai.complete'] });
        const r = await request(h2.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'a checkout for a bike shop', depth: 'quick', on_behalf_of: { type: 'user', id: USER }, options: { sites: 2, viewports: [390], themes: ['light'], writeups: 0, images: { enabled: false } } } });
        assert.strictEqual(r.status, 202);
        const id = r.body.deep_dive.id;
        assert.ok(await waitFor(h2, id, exchange, ['running'], 40));
        const reader = token('reader', ['ai.run.create', 'ai.usage.read'], { sub: 'svc:reader' });
        const refused = await request(h2.base, 'POST', `/api/v1/deep-dives/${id}/cancel`, { tok: reader, body: {} });
        assert.strictEqual(refused.status, 404, `no ai.workflow.manage, no cancel (${refused.text})`);
        const ops = token('ops', ['ai.run.create', 'ai.usage.read', 'ai.workflow.manage'], { sub: 'svc:ops' });
        const c = await request(h2.base, 'POST', `/api/v1/deep-dives/${id}/cancel`, { tok: ops, body: {} });
        assert.strictEqual(c.status, 200, `the operator override reaches the run (${c.text})`);
        assert.strictEqual(c.body.deep_dive.status, 'cancelled');
        const ended = await waitFor(h2, id, exchange, ['cancelled', 'failed', 'succeeded']);
        assert.strictEqual(ended.status, 'cancelled', JSON.stringify(ended.error));
        process.stdout.write('deep dive: an operator cancels another caller\'s dive; a reader cannot\n');
        }
        captureDelayMs = 0;

        // ── A synthesis model that does not answer still leaves a report, assembled from the analyses ──
        const h3 = h;
        h.config.deepDive.synthesisRoute = 'no.such.route';
        {
        const exchange = token('exchange', ['ai.run.create'], { sub: 'svc:exchange', ns: ['ai.complete'] });
        const r = await request(h3.base, 'POST', '/api/v1/deep-dives', { tok: exchange, body: { question: 'a stream overlay deck', depth: 'quick', on_behalf_of: { type: 'user', id: USER }, options: { sites: 2, writeups: 0, images: { enabled: false } } } });
        assert.strictEqual(r.status, 202);
        const id = r.body.deep_dive.id;
        const done = await waitFor(h3, id, exchange, ['succeeded', 'failed', 'cancelled']);
        assert.strictEqual(done.status, 'succeeded', JSON.stringify(done.error));
        const full = await request(h3.base, 'GET', `/api/v1/deep-dives/${id}`, { tok: exchange });
        const report = full.body.deep_dive.report;
        assert.ok(report, 'a report exists even when the synthesis model does not answer');
        assert.ok(report.gaps.some((g) => /The synthesis model did not answer/.test(g)), 'the gap names the missing synthesis');
        assert.ok(report.synthesis.patterns.length >= 1 && report.recommendations.length >= 1, 'the synthesis was assembled from the site analyses');
        assert.ok(report.synthesis.patterns[0].evidence.length >= 1, 'the assembled synthesis still cites its evidence');
        process.stdout.write('deep dive: a failed synthesis still reports from the analyses, with a gap\n');
        }
    } finally { await h.close(); }
})().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
