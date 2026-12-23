'use strict';
/**
 * The inline stylesheet of the run receipts and the sign-in pages (server/console/views.js) is sent minified, its
 * CSP hash covers exactly the bytes sent, it stays under a size budget, and no page carries an inline script. The
 * minifier fails open: an error or an output that is not smaller keeps the stylesheet as written.
 */
const assert = require('assert');
const crypto = require('crypto');
const { minifyCss } = require('openvibe-shared/minify');
const views = require('../server/console/views');
const { boot, suite } = require('./helpers');

const t = suite('console-inline-size');
// The budget for the one inline stylesheet every receipt carries. Raise it on purpose, not by accident.
const CSS_BUDGET = 5700;

const styles = (page) => [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]);
const hashOf = (s) => `sha256-${crypto.createHash('sha256').update(s).digest('base64')}`;

const RUN = {
    id: 'run_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1', status: 'succeeded', workflow: { key: 'demo.summary', version: 1 },
    provenance: { provider: 'stub', model: 'stub-1' }, usage: { cost_usd: 0.0012 },
    created_at: '2026-12-22T10:00:00.000Z', started_at: '2026-12-22T10:00:01.000Z', finished_at: '2026-12-22T10:00:03.000Z',
};
const PAGES = {
    receipt: () => views.pages.runReceipt({ viewer: { username: 'ada' }, r: RUN, output: 'A short answer.', outputCut: false }),
    message: () => views.pages.message({ title: 'Run not found', text: 'There is no run here that belongs to you.', back: '/', site: 'your runs' }),
    signIn: () => views.pages.signIn({ next: '/console' }),
};

t.test('every page sends one minified stylesheet, the one the CSP hash names', () => {
    for (const [name, render] of Object.entries(PAGES)) {
        const page = render();
        const css = styles(page);
        assert.strictEqual(css.length, 1, `${name}: one inline stylesheet`);
        assert.strictEqual(css[0], views.CSS, `${name}: the shared stylesheet`);
        assert.ok(!css[0].includes('\n'), `${name}: no line breaks left in the stylesheet`);
        assert.strictEqual(minifyCss(css[0]), css[0], `${name}: minifying again changes nothing`);
        assert.ok(views.CSP.includes(`style-src '${hashOf(css[0])}'`), `${name}: the CSP hash covers the bytes sent`);
    }
});

t.test('the stylesheet is smaller than its source and inside the budget', () => {
    const sent = Buffer.byteLength(views.CSS);
    assert.ok(sent < Buffer.byteLength(views.CSS_SOURCE), 'minified is smaller than the source');
    assert.ok(sent <= CSS_BUDGET, `inline stylesheet is ${sent} bytes, over the ${CSS_BUDGET}-byte budget`);
    // The same rules survive, in the same order (level 1 never moves or merges rules; it may sort one rule's selectors).
    const selectors = (s) => s.replace(/\s+/g, '').match(/[^{}]+(?=\{)/g).map((sel) => sel.split(',').sort().join(','));
    assert.deepStrictEqual(selectors(views.CSS), selectors(views.CSS_SOURCE));
});

t.test('no page carries an inline script', () => {
    for (const [name, render] of Object.entries(PAGES)) assert.ok(!/<script/i.test(render()), `${name}: no <script>`);
});

t.test('the minifier fails open', () => {
    const src = 'a { color: red }\n';
    assert.strictEqual(views.minifiedCss(src, () => { throw new Error('boom'); }), src, 'an error keeps the source');
    assert.strictEqual(views.minifiedCss(src, () => ''), src, 'an empty output keeps the source');
    assert.strictEqual(views.minifiedCss(src, (s) => `${s}/* longer */`), src, 'a larger output keeps the source');
    assert.strictEqual(views.minifiedCss(src), 'a{color:red}');
});

t.test('a served receipt page carries the minified stylesheet and its hash', async () => {
    const h = await boot();
    try {
        const res = await fetch(`${h.base}/runs/not-a-run`);
        const body = await res.text();
        assert.strictEqual(res.status, 404);
        assert.deepStrictEqual(styles(body), [views.CSS]);
        assert.ok(res.headers.get('content-security-policy').includes(`style-src '${hashOf(views.CSS)}'`));
    } finally { await h.close(); }
});

t.run();
