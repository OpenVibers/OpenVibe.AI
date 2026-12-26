'use strict';
// The public pages of ai.openvibe.services moved to openvibe.exchange on 2026-11-07. This origin keeps the API,
// a run's receipt and the operator console; every human page answers 301 on an exact map (an unknown human path
// goes to the same path on Exchange), and no API path is ever redirected. The text/plain API index for curl stays.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, request, suite } = require('./helpers');
const { PRODUCT_NAMES } = require('../server/creations');

const SITE = 'https://ai.openvibe.services';
const EXCHANGE = 'https://openvibe.exchange';
const BROWSER = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
const t = suite('home-redirects');
let h;

const EXPECTED_RECIPES = [
    { path: '/api/v1/creations', stage: 'jq', arg: '.count' },
    { path: '/api/health', stage: 'jq', arg: '{status, service}' },
    { path: '/api/v1/creations.md', stage: 'head', arg: '-20' },
];
const recipesFor = (llms, base) => {
    const block = /## Command line[\s\S]*?```sh\n([\s\S]*?)```/.exec(llms);
    assert.ok(block, 'llms.txt has a fenced Command line shell block');
    const lines = block[1].split('\n').map((line) => line.trim()).filter(Boolean);
    assert.strictEqual(lines.length, EXPECTED_RECIPES.length, 'exactly the three command line recipes');
    const baseUrl = new URL(base);
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(baseUrl.hostname), 'recipe fixture base is loopback');
    return lines.map((line, i) => {
        const expected = EXPECTED_RECIPES[i];
        const m = /^curl -fsS "([^"]+)" \| (jq '([^']*)'|head -20)$/.exec(line);
        assert.ok(m, `recipe ${i + 1} uses an approved curl | jq/head form`);
        assert.strictEqual(m[1], `${SITE}${expected.path}`, `recipe ${i + 1} fetches only its expected endpoint`);
        if (expected.stage === 'jq') assert.strictEqual(m[2], `jq '${expected.arg}'`, `recipe ${i + 1} jq expression`);
        else assert.strictEqual(m[2], 'head -20', `recipe ${i + 1} head stage`);
        const target = new URL(m[1].replace(SITE, base));
        assert.strictEqual(target.origin, baseUrl.origin, `recipe ${i + 1} targets the local fixture origin`);
        return { url: target.href, path: expected.path, stage: expected.stage, arg: expected.arg };
    });
};
const location = (r) => String(r.headers.get('location') || '');
const moved = async (p, to, headers = BROWSER) => {
    const r = await request(h.base, 'GET', p, { headers: { Accept: headers }, redirect: 'manual' });
    assert.strictEqual(r.status, 301, `${p}: ${r.status} ${r.text.slice(0, 120)}`);
    assert.strictEqual(location(r), `${EXCHANGE}${to}`, p);
    return r;
};

t.test('boot with the public origin as BASE_URL', async () => {
    h = await boot({ env: { BASE_URL: SITE } });
});

t.test('the home: a browser is sent to Exchange, curl still gets the API index', async () => {
    const r = await moved('/', '/');
    assert.match(r.headers.get('vary'), /\bAccept\b/i);
    assert.match(r.headers.get('cache-control'), /^public, max-age=120, stale-while-revalidate=3600$/);
    for (const accept of [undefined, '*/*', 'application/json', 'text/plain']) {
        const text = await request(h.base, 'GET', '/', { headers: accept ? { Accept: accept } : {} });
        assert.strictEqual(text.status, 200, String(accept));
        assert.match(text.headers.get('content-type'), /^text\/plain/, String(accept));
        assert.ok(text.text.startsWith('OpenVibe.AI: providers, models, routing'), String(accept));
        assert.ok(text.text.includes('POST /api/v1/runs') && text.text.includes('GET  /runs/:id') && text.text.includes(`${EXCHANGE}/console`), String(accept));
        assert.ok(text.text.includes(`${EXCHANGE}/`), 'the text index names the new home');
    }
    // A moved address keeps its query, so the format switch rides along to the twin (Exchange answers it as Markdown too).
    await moved('/?format=markdown', '/index.md?format=markdown');
    const md = await request(h.base, 'GET', '/', { headers: { Accept: 'text/markdown' }, redirect: 'manual' });
    assert.strictEqual(md.status, 301);
    assert.strictEqual(location(md), `${EXCHANGE}/index.md`);
});

t.test('the exact page map, including the Markdown twins and the legal pages', async () => {
    for (const [p, to] of [
        ['/stats', '/models'],
        ['/updates', '/status'],
        ['/index.md', '/index.md'],
        ['/stats.md', '/models.md'],
        ['/updates.md', '/status.md'],
        ['/terms', '/terms'],
        ['/privacy', '/privacy'],
        ['/dmca', '/dmca'],
        ['/sitemap.xml', '/sitemap.xml'],
        ['/llms-full.txt', '/llms-full.txt'],
    ]) await moved(p, to);
});

t.test('/llms.txt stays on AI and carries the creation catalogue', async () => {
    const r = await request(h.base, 'GET', '/llms.txt', { headers: { Accept: BROWSER }, redirect: 'manual' });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /^text\/plain/);
    assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=300');
    assert.match(r.text, /^# OpenVibe\.AI/m);
    assert.ok(r.text.includes('## What AI can make'), 'names the catalogue section');
    assert.ok(r.text.includes('/api/v1/creations'), 'names the endpoint');
    assert.ok(r.text.includes('Write a blog post'), 'lists a live creation');
    assert.ok(r.text.includes('## Command line'), 'llms.txt has a Command line section');
    assert.ok(r.text.includes(`curl -fsS "${SITE}/api/v1/creations" | jq '.count'`));
    assert.ok(r.text.includes(`curl -fsS "${SITE}/api/health" | jq '{status, service}'`));
    assert.ok(r.text.includes(`curl -fsS "${SITE}/api/v1/creations.md" | head -20`));
    assert.ok(r.text.indexOf('## Command line') < r.text.indexOf('## Optional\n'), 'command line comes before Optional');

    // Execute the three parsed recipes against the booted local fixture with Node HTTP and check every stage
    // (fetch, JSON/body, jq/head transformation) without requiring system shell tools.
    const [creationsRecipe, healthRecipe, markdownRecipe] = recipesFor(r.text, h.base);
    assert.deepStrictEqual(recipesFor(r.text, h.base).map((x) => [x.path, x.stage, x.arg]), EXPECTED_RECIPES.map((x) => [x.path, x.stage, x.arg]));

    const creationsApi = await request(h.base, 'GET', creationsRecipe.path, { redirect: 'manual' });
    assert.strictEqual(creationsApi.status, 200, 'creations recipe fetch succeeds without redirect');
    assert.match(creationsApi.headers.get('content-type') || '', /application\/json/, 'creations recipe returns JSON');
    assert.ok(Array.isArray(creationsApi.body.creations), 'creations JSON has the catalogue list');
    assert.ok(Number.isInteger(creationsApi.body.count) && creationsApi.body.count > 0, 'creations count is a positive integer');
    assert.strictEqual(creationsApi.body.count, creationsApi.body.creations.length, 'creations jq .count matches the catalogue length');
    assert.strictEqual(creationsRecipe.arg, '.count');

    const healthApi = await request(h.base, 'GET', healthRecipe.path, { redirect: 'manual' });
    assert.strictEqual(healthApi.status, 200, 'health recipe fetch succeeds without redirect');
    assert.match(healthApi.headers.get('content-type') || '', /application\/json/, 'health recipe returns JSON');
    const healthJson = { status: healthApi.body.status, service: healthApi.body.service };
    assert.deepStrictEqual(healthJson, { status: 'ok', service: 'openvibe-ai' }, 'health jq {status, service} matches');

    const md = await request(h.base, 'GET', markdownRecipe.path, { redirect: 'manual' });
    assert.strictEqual(md.status, 200, 'Markdown recipe fetch succeeds without redirect');
    assert.match(md.headers.get('content-type') || '', /^text\/markdown/, 'Markdown recipe returns Markdown');
    const mdLines = md.text.split('\n');
    assert.strictEqual(markdownRecipe.arg, '-20');

    // Build the independently expected Markdown from the JSON catalogue and a header whose count must equal the
    // catalogue count; only the generated-at timestamp is read from the Markdown response, and then validated.
    const header = /^(\d+) creations?, built from the workflows and tasks that are live now \(as of (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\)\.$/.exec(mdLines[2] || '');
    assert.ok(header, 'Markdown header names the catalogue count and generation time');
    assert.strictEqual(Number(header[1]), creationsApi.body.count, 'Markdown catalogue count equals the JSON catalogue count');
    const expectedLines = [
        '# What AI can make on OpenVibe', '',
        `${creationsApi.body.count} creation${creationsApi.body.count === 1 ? '' : 's'}, built from the workflows and tasks that are live now (as of ${header[2]}).`, '',
        'The same list as data: GET https://ai.openvibe.services/api/v1/creations (public, cached, CORS open) and its contract `ai.creation-list@1`.', '',
    ];
    const byProduct = new Map();
    for (const c of creationsApi.body.creations) {
        if (!byProduct.has(c.product)) byProduct.set(c.product, []);
        byProduct.get(c.product).push(c);
    }
    const productName = (id) => PRODUCT_NAMES[id] || id;
    for (const [product, list] of [...byProduct.entries()].sort((a, b) => productName(a[0]).localeCompare(productName(b[0])))) {
        expectedLines.push(`## ${productName(product)}`, '');
        for (const c of list.slice().sort((a, b) => a.name.localeCompare(b.name))) {
            const who = c.access.guest && c.access.signed_in ? 'Anyone, signed in or not' : c.access.guest ? 'Anyone' : 'Signed in';
            expectedLines.push(`### ${c.name}`, '',
                `- You give it: ${c.gives}`,
                `- You get back: ${c.returns}`,
                `- Who: ${who}${c.access.floor_18 ? ', 18+ only' : ''}`,
                `- Cost: ${c.costs_coins ? 'a run may use paid AI after your free allowance' : 'free'}`,
                ...[c.prerequisites.filter((p) => p.code !== 'coins').map((p) => p.text).join(' ')].filter(Boolean).map((text) => `- Needs: ${text}`),
                `- Lands in: ${productName(c.destination.product)}, ${{ draft: 'as a draft you edit', proposal: 'as a proposal a person reviews', saved: 'saved as yours', shown: 'shown to you and not kept' }[c.destination.lands_as]}`,
                `- Proof: ${c.evidence.status === 'verified' ? `checked by ${c.evidence.check}` : `not proven yet. ${c.evidence.note}`}`,
                `- Start here: ${c.start_url}`,
                `- Behind it: ${c.workflow ? `workflow \`${c.workflow}\`` : ''}${c.workflow && c.task ? ' · ' : ''}${c.task ? `task \`${c.task}\`` : ''}`, '');
        }
    }
    assert.deepStrictEqual(mdLines.slice(0, 20), expectedLines.slice(0, 20), 'all 20 recipe lines match independently expected catalogue Markdown');
    assert.deepStrictEqual(mdLines, expectedLines, 'the full Markdown response matches the JSON catalogue (not truncated)');
    const recipeOut = mdLines.slice(0, 20).join('\n');
    assert.ok(!/<\/?(?:html|head|body)\b/i.test(recipeOut), 'Markdown recipe returns no HTML');
});

t.test('an unknown human page goes to the same path on Exchange (its page, or its honest 404); an unknown API path stays a problem document', async () => {
    await moved('/prices-and-latency', '/prices-and-latency');
    await moved('/some-old-post?ref=x', '/some-old-post?ref=x');
    await moved('/__ovcheck-404', '/__ovcheck-404');
    for (const p of ['/api/nope', '/v1/nope', '/api/v1/nope']) {
        const r = await request(h.base, 'GET', p, { headers: { Accept: BROWSER }, redirect: 'manual' });
        assert.strictEqual(r.status, 404, p);
        assert.match(r.headers.get('content-type') || '', /application\/problem\+json/, p);
        assert.ok(!location(r).startsWith(EXCHANGE), p);
    }
});

t.test('console paths redirect to Exchange while machine and receipt routes stay on AI', async () => {
    const health = await request(h.base, 'GET', '/api/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.body.status, 'ok');
    const release = await request(h.base, 'GET', '/release.json');
    assert.strictEqual(release.status, 200);
    await moved('/console', '/console');
    await moved('/console/providers?tab=all', '/console/providers?tab=all');
    await moved('/auth/login', '/auth/login');
    await moved('/you', '/privacy/keys');
    await moved('/you?allow=actor&provider=openai', '/privacy/keys?allow=actor&provider=openai');
    for (const p of ['/runs/run_01J0000000000000000000000', '/auth/person/login']) {
        const r = await request(h.base, 'GET', p, { headers: { Accept: BROWSER }, redirect: 'manual' });
        assert.ok(!location(r).startsWith(EXCHANGE), `${p} stays on this origin (${r.status} ${location(r)})`);
    }
});

t.test('robots.txt asks crawlers to leave this origin alone and names Exchange’s sitemap', async () => {
    const r = await request(h.base, 'GET', '/robots.txt');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('Disallow: /'));
    assert.ok(r.text.includes(`Sitemap: ${EXCHANGE}/sitemap.xml`));
});

const active = (file) => fs.readFileSync(path.join(__dirname, '..', 'deploy', 'nginx', file), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

t.test('the vhost still proxies the API, the run receipt and the console; the app answers and redirects the pages', () => {
    const conf = active('ai.openvibe.services.conf');
    for (const loc of ['location = /stats', 'location = /updates', 'location = /terms', 'location = /privacy', 'location = /dmca', 'location = /sitemap.xml', 'location = /llms.txt', 'location = /api/v1/creations ', 'location = /api/v1/creations.md ', 'location /runs/ {', 'location /console {', 'location /auth/ {', 'location /shared/']) assert.ok(conf.includes(loc), loc);
    const ops = conf.indexOf('location ~ ^/api/v1/(chat|generate|summarize|classify|extract|embed|decisions)$ {');
    const run = conf.indexOf('location ~ ^/api/v1/runs/[A-Za-z0-9_-]+$ {');
    const completions = conf.indexOf('location = /v1/chat/completions {');
    const models = conf.indexOf('location = /v1/models {');
    assert.ok(ops >= 0 && run >= 0 && completions >= 0 && models >= 0, 'the API routes are untouched');
    assert.ok(conf.slice(completions, conf.indexOf('\n    }', completions)).includes('proxy_buffering off;'), 'streamed answers are not buffered');
    assert.ok(conf.includes('location = /robots.txt'));
});

t.test('stop', async () => { await h.stop(); });

t.run();
