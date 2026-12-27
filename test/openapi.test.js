'use strict';
/**
 * /openapi.json documents this service's run API, and the document is the API: every route it lists
 * is a route the app mounts, and every mounted public /api/v1 route is listed (the probes, the
 * redirect, the operator/admin API, the attribution-quota API and credentials excepted). The mounted
 * set is read from the real Express stack, so a route added, renamed or removed without the document
 * fails here. The owner's admin routes may be described in the document, but they are not public API
 * surface and are left out of the comparison. Credentials are excluded on purpose: no secret-bearing
 * field may reach the document.
 */
const assert = require('assert');
const H = require('./helpers');
const { routes, MOUNT } = require('../server/openapi');

/** The path an app.use(...) layer mounts its router at, decoded from Express's compiled regexp. */
function mountOf(layer) {
    const source = String((layer.regexp && layer.regexp.source) || '');
    if (layer.regexp && layer.regexp.fast_slash) return '';
    const m = /^\^(.*?)\\\/\?\(\?=\\\/\|\$\)$/.exec(source);
    assert.ok(m, `cannot read the mount path of a router layer (${source})`);
    return m[1].replace(/\\\//g, '/').replace(/\\\./g, '.');
}

/** ":param" as OpenAPI writes it, "{param}". */
const templated = (p) => String(p).replace(/\\:/g, '\u0000').replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}').replace(/\u0000/g, ':');

/** Every "METHOD /path" the app answers, routers included. */
function mounted(app) {
    const out = new Set();
    const walk = (stack, prefix) => {
        for (const layer of stack) {
            if (layer.route) {
                for (const [method, on] of Object.entries(layer.route.methods)) {
                    if (!on || method === '_all') continue;
                    for (const p of [].concat(layer.route.path)) out.add(`${method.toUpperCase()} ${prefix}${templated(p)}`);
                }
            } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
                walk(layer.handle.stack, prefix + mountOf(layer));
            }
        }
    };
    assert.ok(app._router && app._router.stack, 'the app has a router');
    walk(app._router.stack, '');
    return out;
}

/**
 * Not public API surface: probes and redirect, the operator/admin API, the attribution-quota API and
 * the credential routes (which must never appear in a public document). The person's own /api/v1/me/*
 * routes are person-only and carry a key on PUT, so they stay out for the same reason.
 */
const LEFT_OUT = [
    '/api/health', '/api/ready', '/api/v1/openapi.json',
    '/api/v1/admin',
    '/api/v1/status', '/api/v1/providers', '/api/v1/models', '/api/v1/routes', '/api/v1/templates', '/api/v1/workflows',
    '/api/v1/quotas', '/api/v1/usage', '/api/v1/requests', '/api/v1/audit', '/api/v1/cache',
    '/api/v1/credentials', '/api/v1/attribution-quotas', '/api/v1/me',
    // The guided setup is an owner/service admin surface (keys, routes and caps), like the admin API.
    '/api/v1/setup',
];
const excluded = (key) => {
    const p = key.split(' ')[1];
    if (key === 'GET /api/v1/me/ladders/{id}') return false; // read-only accounting, no credential fields
    return LEFT_OUT.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
};

(async () => {
    const h = await H.boot();
    try {
        const r = await H.request(h.base, 'GET', '/openapi.json');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('content-type'), 'application/json; charset=utf-8');
        assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=300, stale-while-revalidate=300');
        assert.ok(r.body, 'the response is JSON');

        const doc = r.body;
        assert.strictEqual(doc.openapi, '3.1.0');
        assert.ok(doc.paths && typeof doc.paths === 'object', 'paths is an object');
        assert.strictEqual(doc.info.title, 'OpenVibe.AI API');
        assert.deepStrictEqual(doc.servers, [{ url: 'https://ai.openvibe.services' }], 'the API\'s real public base');
        const documented = Object.entries(doc.paths).flatMap(([p, item]) => Object.keys(item).map((m) => `${m.toUpperCase()} ${p}`)).sort();
        assert.ok(documented.length > 0, 'paths is not empty');
        for (const [p, item] of Object.entries(doc.paths)) {
            assert.ok(p.startsWith('/api/') || ['/v1/search', '/v1/search/images', '/v1/search/icons', '/v1/search/reverse-image', '/v1/search/images/unsplash/download', '/v1/fetch', '/v1/contents', '/v1/find', '/v1/find/profiles', '/v1/search/monitors', '/v1/search/monitors/{id}', '/v1/search/monitors/{id}/run', '/v1/search/monitors/{id}/runs', '/v1/search/batches', '/v1/search/batches/{id}', '/v1/search/batches/{id}/results', '/v1/search/batches/{id}/cancel', '/v1/search/lists', '/v1/search/lists/{id}', '/v1/search/lists/{id}/items.csv', '/v1/search/lists/{id}/cancel', '/v1/search/research', '/v1/search/research/{id}', '/v1/search/research/{id}/events', '/v1/search/research/{id}/cancel', ...Object.keys(require('../server/exchange/compat-openapi').paths)].includes(p), `${p} is outside /api`);
            for (const [method, op] of Object.entries(item)) {
                assert.ok(op.operationId, `${method.toUpperCase()} ${p} has an operationId`);
                assert.ok(op.responses && Object.keys(op.responses).length, `${method.toUpperCase()} ${p} describes its responses`);
            }
        }
        // The document never carries a credential or a provider secret field.
        const text = JSON.stringify(doc);
        for (const field of ['credential', 'api_key', 'secret_ref', 'project_provider']) {
            assert.ok(!text.includes(`"${field}"`), `the document must not name ${field}`);
        }

        const live = [...mounted(h.app)].filter((key) => (key.split(' ')[1].startsWith(`${MOUNT}/`) || Object.keys(require('../server/exchange/compat-openapi').paths).includes(key.split(' ')[1]) || (/^POST \/v1\/(search|search\/images|search\/icons|search\/reverse-image|search\/images\/unsplash\/download|fetch|contents)$/.test(key) || /^(POST \/v1\/find|GET \/v1\/find\/profiles)$/.test(key) || /^(GET|POST|PATCH|DELETE) \/v1\/search\/monitors(\/\{id\}(\/(run|runs))?)?$/.test(key) || /^(GET|POST) \/v1\/search\/batches(\/\{id\}(\/(results|cancel))?)?$/.test(key) || /^(GET|POST|DELETE) \/v1\/search\/lists(\/\{id\}(\/(items\.csv|cancel))?)?$/.test(key) || /^(GET|POST) \/v1\/search\/research(\/\{id\}(\/(events|cancel))?)?$/.test(key))) && !excluded(key)).sort();
        // The owner's admin routes may be described in the document, but they are not public API surface:
        // both lists leave them out before they are compared.
        assert.deepStrictEqual(documented.filter((key) => !excluded(key)), live, 'every mounted public /api/v1 route is documented and vice versa');
        assert.deepStrictEqual(routes(), documented, 'server/openapi.js routes() and the document agree');

        const redirect = await fetch(`${h.base}/api/v1/openapi.json`, { redirect: 'manual' });
        assert.strictEqual(redirect.status, 308);
        assert.strictEqual(redirect.headers.get('location'), '/openapi.json');
    } finally {
        await h.stop();
    }
    console.log('openapi: /openapi.json documents exactly the public /api/v1 routes');
})().catch((err) => { console.error(err); process.exitCode = 1; });
