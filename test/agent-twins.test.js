'use strict';
// SEO-1 moved with the public pages: ai.openvibe.services serves no Markdown twins any more. Each old twin path
// answers 301 to its Exchange twin, and an Accept: text/markdown request for the home does the same. The API,
// the console and the run receipt are not answered as Markdown. The old ?format=markdown and Accept: text/markdown
// forms of /stats and /updates reach the Exchange twin too, and HEAD on an old address moves as GET does.
const assert = require('assert');
const { boot, request, suite } = require('./helpers');

const t = suite('agent-twins-moved');
let h;
const EXCHANGE = 'https://openvibe.exchange';
const BROWSER = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const location = (r) => String(r.headers.get('location') || '');

t.test('boot', async () => {
    h = await boot({ env: { AI_STUB_FALLBACK: 'false' } });
});

t.test('every old twin path is a 301 to its Exchange twin', async () => {
    for (const [p, to] of [['/index.md', '/index.md'], ['/stats.md', '/models.md'], ['/updates.md', '/status.md']]) {
        const r = await request(h.base, 'GET', p, { redirect: 'manual' });
        assert.strictEqual(r.status, 301, p);
        assert.strictEqual(location(r), `${EXCHANGE}${to}`, p);
        assert.ok(!/^text\/markdown/.test(String(r.headers.get('content-type') || '')), p);
    }
});

t.test('the home with Accept: text/markdown goes to the Exchange twin', async () => {
    const r = await request(h.base, 'GET', '/', { headers: { accept: 'text/markdown' }, redirect: 'manual' });
    assert.strictEqual(r.status, 301);
    assert.strictEqual(location(r), `${EXCHANGE}/index.md`);
});

t.test('an old page asked for as Markdown goes to its Exchange twin, and keeps its query', async () => {
    for (const [p, twin] of [['/stats', '/models.md'], ['/updates', '/status.md']]) {
        const accept = await request(h.base, 'GET', p, { headers: { accept: 'text/markdown' }, redirect: 'manual' });
        assert.strictEqual(accept.status, 301, p);
        assert.strictEqual(location(accept), `${EXCHANGE}${twin}`, `${p} with Accept: text/markdown`);
        assert.match(String(accept.headers.get('vary') || ''), /\bAccept\b/i, p);
        const format = await request(h.base, 'GET', `${p}?format=markdown`, { redirect: 'manual' });
        assert.strictEqual(location(format), `${EXCHANGE}${twin}?format=markdown`, `${p}?format=markdown`);
    }
    const page = await request(h.base, 'GET', '/stats?days=30', { headers: { accept: BROWSER }, redirect: 'manual' });
    assert.strictEqual(location(page), `${EXCHANGE}/models?days=30`, 'a browser still gets the HTML page, query kept');
});

t.test('HEAD on an old address answers as GET does; private and API paths are not moved', async () => {
    for (const [p, to] of [['/stats', '/models'], ['/updates.md', '/status.md'], ['/some-old-post', '/some-old-post']]) {
        const r = await request(h.base, 'HEAD', p, { headers: { accept: BROWSER }, redirect: 'manual' });
        assert.strictEqual(r.status, 301, `HEAD ${p}`);
        assert.strictEqual(location(r), `${EXCHANGE}${to}`, `HEAD ${p}`);
    }
    for (const p of ['/runs/run_01J0000000000000000000000', '/api/v1/nope', '/auth/person/login']) {
        const r = await request(h.base, 'HEAD', p, { headers: { accept: BROWSER }, redirect: 'manual' });
        assert.ok(!location(r).startsWith(EXCHANGE), `HEAD ${p} stays on this origin (${r.status} ${location(r)})`);
    }
});

t.test('an Accept that refuses Markdown (text/markdown;q=0) gets the HTML page, not the twin', async () => {
    for (const [p, to] of [['/stats', '/models'], ['/updates', '/status'], ['/', '/']]) {
        const r = await request(h.base, 'GET', p, { headers: { accept: 'text/html, text/markdown;q=0' }, redirect: 'manual' });
        assert.strictEqual(r.status, 301, p);
        assert.strictEqual(location(r), `${EXCHANGE}${to}`, `${p} with text/markdown;q=0`);
    }
    const md = await request(h.base, 'GET', '/stats', { headers: { accept: 'text/markdown;q=0.5, text/html;q=0.1' }, redirect: 'manual' });
    assert.strictEqual(location(md), `${EXCHANGE}/models.md`, 'a weighted but accepted Markdown still gets the twin');
});

t.test('an Accept that weighs HTML above Markdown gets the HTML page, as Exchange decides it', async () => {
    for (const [p, to] of [['/stats', '/models'], ['/updates', '/status'], ['/', '/']]) {
        const r = await request(h.base, 'GET', p, { headers: { accept: 'text/html, text/markdown;q=0.1' }, redirect: 'manual' });
        assert.strictEqual(r.status, 301, p);
        assert.strictEqual(location(r), `${EXCHANGE}${to}`, `${p} with text/html, text/markdown;q=0.1`);
        const head = await request(h.base, 'HEAD', p, { headers: { accept: 'text/html, text/markdown;q=0.1' }, redirect: 'manual' });
        assert.strictEqual(location(head), `${EXCHANGE}${to}`, `HEAD ${p} with text/html, text/markdown;q=0.1`);
    }
    const md = await request(h.base, 'GET', '/updates', { headers: { accept: 'text/html;q=0.2, text/markdown' }, redirect: 'manual' });
    assert.strictEqual(location(md), `${EXCHANGE}/status.md`, 'Markdown weighed above HTML still gets the twin');
});

t.test('the home keeps its query when it moves', async () => {
    const page = await request(h.base, 'GET', '/?ref=docs', { headers: { accept: BROWSER }, redirect: 'manual' });
    assert.strictEqual(page.status, 301);
    assert.strictEqual(location(page), `${EXCHANGE}/?ref=docs`);
    const twin = await request(h.base, 'GET', '/?ref=docs', { headers: { accept: 'text/markdown' }, redirect: 'manual' });
    assert.strictEqual(location(twin), `${EXCHANGE}/index.md?ref=docs`);
});

t.test('the Gemini and Exa API paths are API paths: GET or HEAD from a browser is a 404 here, never a move', async () => {
    for (const p of ['/v1beta/models/gemini-pro:generateContent', '/v1beta', '/exa/search', '/exa/answer?q=1']) {
        for (const method of ['GET', 'HEAD']) {
            const r = await request(h.base, method, p, { headers: { accept: BROWSER }, redirect: 'manual' });
            assert.strictEqual(r.status, 404, `${method} ${p}: ${r.status} ${location(r)}`);
            assert.strictEqual(location(r), '', `${method} ${p} is not sent to Exchange`);
        }
    }
});

t.test('a mixed-case API path that misses its handler is a 404 here, never sent to Exchange', async () => {
    for (const p of ['/API/v1/nope?key=1', '/Api/v1/runs-nope', '/V1/nope', '/V1BETA/models/gemini-pro:generateContent', '/Exa/search?q=1', '/Internal/nope', '/Metrics/x']) {
        for (const method of ['GET', 'HEAD']) {
            const r = await request(h.base, method, p, { headers: { accept: BROWSER }, redirect: 'manual' });
            assert.strictEqual(r.status, 404, `${method} ${p}: ${r.status} ${location(r)}`);
            assert.strictEqual(location(r), '', `${method} ${p} is not sent to Exchange`);
        }
    }
});

t.test('nothing else is a twin now: the console, the API and the curl index are as they were', async () => {
    const console_ = await request(h.base, 'GET', '/console.md', { redirect: 'manual' });
    assert.notStrictEqual(location(console_), `${EXCHANGE}/console.md`, 'the console is not moved as a twin');
    const api = await request(h.base, 'GET', '/api/v1/workflows', { headers: { accept: 'text/markdown' }, redirect: 'manual' });
    assert.ok(!/^text\/markdown/.test(String(api.headers.get('content-type') || '')), 'the API is not answered as a twin');
    assert.ok(!location(api).startsWith(EXCHANGE), 'an API path is never redirected');
    const index = await request(h.base, 'GET', '/');
    assert.match(String(index.headers.get('content-type')), /^text\/plain/, 'curl still gets the API index');
});

t.test('the home weighs plain text, HTML and Markdown together: a client that prefers plain text keeps the curl index', async () => {
    for (const accept of ['text/plain, text/html;q=0, */*;q=0.1', 'text/plain, text/markdown;q=0.5', '*/*', 'text/*']) {
        for (const method of ['GET', 'HEAD']) {
            const r = await request(h.base, method, '/', { headers: { accept }, redirect: 'manual' });
            assert.strictEqual(r.status, 200, `${method} / with ${accept}: ${r.status} ${location(r)}`);
            assert.strictEqual(location(r), '', `${method} / with ${accept} is not moved`);
            assert.match(String(r.headers.get('content-type')), /^text\/plain/, `${method} / with ${accept}`);
            assert.match(String(r.headers.get('vary') || ''), /\bAccept\b/i, `${method} / with ${accept} varies on Accept`);
        }
    }
    for (const [accept, to] of [['text/markdown, text/plain;q=0.5', '/index.md'], ['text/html, text/plain;q=0.5, text/markdown;q=0.4', '/']]) {
        const r = await request(h.base, 'GET', '/', { headers: { accept }, redirect: 'manual' });
        assert.strictEqual(location(r), `${EXCHANGE}${to}`, `/ with ${accept}`);
    }
    const format = await request(h.base, 'HEAD', '/?format=markdown', { headers: { accept: 'text/plain, text/html;q=0, */*;q=0.1' }, redirect: 'manual' });
    assert.strictEqual(format.status, 301, '?format=markdown still overrides Accept');
    assert.strictEqual(location(format), `${EXCHANGE}/index.md?format=markdown`);
});

t.test('stop', async () => { await h.stop(); });

t.run();
