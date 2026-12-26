'use strict';
// Plan 238: the files agents read from AI follow one cache and naming rule (server/agent-files.js). A content-hashed
// name is cached for a year; a fixed name (/openapi.json, /robots.txt, the text index) gets a short public window, a
// strong ETag and a 304 with no body, even when fetch() adds Cache-Control: no-cache to the If-None-Match; a page that
// only redirects to OpenVibe.Exchange is short; a person's run receipt stays private. Bodies are compact/minified.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ovServe = require('openvibe-shared/serve');
const showcase = require('openvibe-shared/showcase');
const { boot, request, suite } = require('./helpers');

const YEAR = 'public, max-age=31536000, immutable';
const NAMED = 'public, max-age=300, stale-while-revalidate=300';
const PAGE = 'public, max-age=120, stale-while-revalidate=3600';
const t = suite('agent-files');
let h;

/** A repeat read the way an agent's fetch() makes it: the tag back, and fetch's own Cache-Control: no-cache. */
async function repeat(p, tag, headers = {}) {
    const r = await fetch(h.base + p, { headers: { ...headers, 'If-None-Match': tag } });
    return { status: r.status, length: (await r.arrayBuffer()).byteLength, headers: r.headers };
}

t.test('boot', async () => { h = await boot({ env: { BASE_URL: 'https://ai.openvibe.services' } }); });

t.test('/openapi.json: short, tagged, compact, and names its year-long hashed twin', async () => {
    const r = await request(h.base, 'GET', '/openapi.json');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('cache-control'), NAMED);
    const tag = r.headers.get('etag');
    assert.match(tag, /^"[0-9a-f]{12}"$/, 'a strong tag over the bytes');
    assert.strictEqual(r.text, JSON.stringify(JSON.parse(r.text)), 'compact JSON, no whitespace');
    const link = /^<(\/openapi\.([0-9a-f]{12})\.json)>; rel="alternate"; type="application\/json"$/.exec(r.headers.get('link') || '');
    assert.ok(link, `a Link to the hashed name (${r.headers.get('link')})`);
    assert.strictEqual(`"${link[2]}"`, tag, 'the hashed name is the tag');

    const again = await repeat('/openapi.json', tag);
    assert.strictEqual(again.status, 304, 'a reader who has it moves no body');
    assert.strictEqual(again.length, 0);
    const changed = await repeat('/openapi.json', '"000000000000"');
    assert.strictEqual(changed.status, 200, 'another tag gets the document');
    assert.strictEqual(changed.length, Buffer.byteLength(r.text));

    const hashed = await request(h.base, 'GET', link[1]);
    assert.strictEqual(hashed.status, 200);
    assert.strictEqual(hashed.headers.get('cache-control'), YEAR);
    assert.strictEqual(hashed.text, r.text, 'the same bytes');
    assert.strictEqual((await repeat(link[1], tag)).status, 304);

    const old = await request(h.base, 'GET', '/openapi.0123456789ab.json', { headers: { Accept: 'text/html' }, redirect: 'manual' });
    assert.strictEqual(old.status, 404, 'an old hash is never other bytes, and never a redirect');
    assert.notStrictEqual(old.headers.get('cache-control'), YEAR);
});

t.test('/robots.txt and the text index: short, tagged, 304 on a repeat read', async () => {
    for (const p of ['/robots.txt', '/']) {
        const r = await request(h.base, 'GET', p, { headers: { Accept: 'text/plain' } });
        assert.strictEqual(r.status, 200, p);
        assert.match(r.headers.get('content-type'), /^text\/plain/, p);
        assert.strictEqual(r.headers.get('cache-control'), NAMED, p);
        const tag = r.headers.get('etag');
        assert.match(tag || '', /^"[0-9a-f]{12}"$/, p);
        const again = await repeat(p, tag, { Accept: 'text/plain' });
        assert.strictEqual(again.status, 304, p);
        assert.strictEqual(again.length, 0, p);
    }
    const index = await request(h.base, 'GET', '/', { headers: { Accept: 'text/plain' } });
    assert.match(index.headers.get('vary') || '', /\bAccept\b/i, 'the index and the browser redirect share a URL');
});

t.test('pages that send a reader to Exchange are short and public', async () => {
    for (const p of ['/', '/stats', '/updates', '/terms', '/sitemap.xml', '/llms-full.txt']) {
        const r = await request(h.base, 'GET', p, { headers: { Accept: 'text/html' }, redirect: 'manual' });
        assert.strictEqual(r.status, 301, p);
        assert.strictEqual(r.headers.get('cache-control'), PAGE, p);
    }
    // The short rule rides on main's redirect rule: the query is kept, a Markdown ask goes to the twin, and an
    // answer that switches on Accept says so in Vary, so a shared cache never hands the HTML move to a Markdown reader.
    const exchange = 'https://openvibe.exchange';
    for (const [p, accept, to] of [
        ['/stats?ref=x', 'text/html', '/models?ref=x'],
        ['/stats?ref=x', 'text/markdown', '/models.md?ref=x'],
        ['/updates?format=markdown', 'text/html', '/status.md?format=markdown'],
        ['/?ref=x', 'text/markdown', '/index.md?ref=x'],
    ]) {
        const r = await request(h.base, 'GET', p, { headers: { Accept: accept }, redirect: 'manual' });
        assert.strictEqual(r.status, 301, `${p} ${accept}`);
        assert.strictEqual(r.headers.get('location'), `${exchange}${to}`, `${p} ${accept}`);
        assert.strictEqual(r.headers.get('cache-control'), PAGE, `${p} ${accept}`);
        assert.match(r.headers.get('vary') || '', /\bAccept\b/i, `${p} ${accept}`);
    }
});

t.test('a run receipt is never cached', async () => {
    const r = await request(h.base, 'GET', '/runs/run_missing', { headers: { Accept: 'text/html' }, redirect: 'manual' });
    assert.match(r.headers.get('cache-control') || '', /no-store/);
});

t.test('/shared files: a year at the hashed URL, short without it, minified', async () => {
    const url = ovServe.url(showcase.STYLESHEET);
    const hashed = await request(h.base, 'GET', url);
    assert.strictEqual(hashed.status, 200);
    assert.strictEqual(hashed.headers.get('cache-control'), YEAR);
    for (const p of [url.split('?')[0], `${url.split('?')[0]}?v=000000000000`]) {
        const r = await request(h.base, 'GET', p);
        assert.ok(!/immutable/.test(r.headers.get('cache-control')), `${p}: a name that may change is not immutable`);
    }
    const raw = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), showcase.STYLESHEET));
    assert.ok(Buffer.byteLength(hashed.text) < raw.length, `minified (${Buffer.byteLength(hashed.text)} < ${raw.length})`);
});

t.test('the Exchange API vhost proxies the hashed name, GET only', () => {
    const conf = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'nginx', 'api.openvibe.exchange.conf'), 'utf8');
    const at = conf.indexOf('location ~ "^/openapi\\.[0-9a-f]{12}\\.json$" {');
    assert.ok(at >= 0, 'a location for /openapi.<hash>.json');
    const block = conf.slice(at, conf.indexOf('\n    }', at));
    assert.ok(block.includes('limit_except GET { deny all; }') && block.includes('proxy_pass http://127.0.0.1:4700;'));
});

t.test('stop', async () => { await h.stop(); });

t.run();
