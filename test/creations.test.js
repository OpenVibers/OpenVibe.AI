'use strict';
// What AI can make (ai.creation-list@1): the catalogue is built from the registered workflows and tasks,
// is public, cached and open to every origin, has a Markdown twin, and the check fails when the code and
// the registry disagree — a product workflow without an entry, or an entry naming something absent.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { validate } = require('openvibe-contracts');
const { boot, request, suite } = require('./helpers');
const creations = require('../server/creations');

const t = suite('creations');
let h;

t.test('boot', async () => { h = await boot(); });

t.test('the list is live, public, cached and open to every origin', async () => {
    const r = await request(h.base, 'GET', '/api/v1/creations', { headers: { Origin: 'https://openvibe.exchange' } });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /application\/json/);
    assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=300');
    assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
    assert.ok(Array.isArray(r.body.creations) && r.body.creations.length >= 10, `entries: ${r.body.creations && r.body.creations.length}`);
    assert.strictEqual(r.body.count, r.body.creations.length);
    assert.ok(Date.parse(r.body.generated_at) > 0);
    const ids = new Set(r.body.creations.map((c) => c.id));
    for (const id of ['blog-post', 'devblog', 'wiki', 'wiki-article', 'space-app', 'image', 'icon', 'recipes', 'rental-check', 'meme-caption']) assert.ok(ids.has(id), `lists ${id}`);
    const blog = r.body.creations.find((c) => c.id === 'blog-post');
    assert.deepStrictEqual(blog, {
        id: 'blog-post', product: 'blog', name: 'Write a blog post',
        gives: 'A topic, and optionally a brief, a tone and who it is for.',
        returns: 'A Markdown draft with a title, a standfirst and cited sources, saved as a draft you can edit.',
        workflow: 'blog.draft_post', task: null,
        access: { guest: false, signed_in: true, floor_18: false }, costs_coins: true,
        start_url: 'https://openvibe.blog/write',
        artifact_type: 'post',
        prerequisites: [{ code: 'coins', text: 'Enough coins once your free allowance is spent.' }],
        destination: { product: 'blog', lands_as: 'draft' },
        evidence: { status: 'uncertain', note: 'No test of its own makes this; only the shared stub run over every workflow covers it.' },
    });
    const icon = r.body.creations.find((c) => c.id === 'icon');
    assert.strictEqual(icon.task, 'design.icon');
    assert.strictEqual(icon.workflow, 'ai.chat');
    assert.strictEqual(icon.access.guest, true, 'the icon drawer lets a guest draw');
});

t.test('every entry is typed, and the whole answer is ai.creation-list@1 of the pinned contracts', async () => {
    const r = await request(h.base, 'GET', '/api/v1/creations');
    const v = validate('ai.creation-list@1', r.body);
    assert.ok(v.valid, JSON.stringify(v.errors));
    for (const c of r.body.creations) {
        assert.ok(c.artifact_type && c.destination && Array.isArray(c.prerequisites) && c.evidence, `${c.id} is typed`);
        assert.ok(!['video', 'audio'].includes(c.artifact_type), `${c.id}: no unproven kind`);
    }
    const lore = r.body.creations.find((c) => c.id === 'game-lore');
    assert.deepStrictEqual(lore.prerequisites.map((p) => p.code), ['coins', 'own_item']);
    assert.deepStrictEqual(r.body.creations.find((c) => c.id === 'wiki-research').destination, { product: 'wiki', lands_as: 'proposal' });
});

t.test('verified means a test of its own that exists here; every other entry is uncertain', async () => {
    const r = await request(h.base, 'GET', '/api/v1/creations');
    const verified = r.body.creations.filter((c) => c.evidence.status === 'verified');
    assert.deepStrictEqual(verified.map((c) => c.id).sort(), ['devblog', 'image', 'picture', 'recording-analysis', 'rental-check', 'space-app'],
        'a creation becomes verified only with its own test, named here on purpose');
    for (const c of verified) {
        const m = /^OpenVibe\.AI (test\/[a-z0-9-]+\.test\.js)$/.exec(c.evidence.check);
        assert.ok(m, `${c.id}: the check names a test file of this repository (${c.evidence.check})`);
        assert.ok(fs.existsSync(path.join(__dirname, '..', m[1])), `${c.id}: ${m[1]} exists`);
        assert.notStrictEqual(m[1], 'test/workflows.test.js', `${c.id}: the shared stub run is not a test of its own`);
    }
    for (const c of r.body.creations.filter((x) => x.evidence.status !== 'verified')) {
        assert.strictEqual(c.evidence.status, 'uncertain', c.id);
        assert.ok(!('check' in c.evidence) && c.evidence.note, `${c.id}: no receipt, a plain note`);
    }
    for (const id of ['blog-post', 'icon', 'meme-caption', 'wiki-article']) assert.strictEqual(r.body.creations.find((c) => c.id === id).evidence.status, 'uncertain', id);
});

t.test('a typed field the contract refuses fails the check and leaves the list', async () => {
    const workflows = await h.registry.listWorkflows();
    const tasks = await h.choices.tasks();
    const blog = workflows.find((w) => w.key === 'blog.draft_post');
    const swap = (creation) => workflows.map((w) => (w.key === blog.key ? { ...blog, metadata: { ...blog.metadata, creation: { ...blog.metadata.creation, ...creation } } } : w));
    for (const [why, bad] of [
        ['verified without a check', { evidence: { status: 'verified' } }],
        ['a kind AI does not make', { artifact_type: 'video' }],
        ['a destination that publishes', { destination: { product: 'blog', lands_as: 'published' } }],
    ]) {
        assert.ok(creations.problems({ workflows: swap(bad), tasks }).some((p) => p.startsWith('blog.draft_post')), why);
        assert.ok(!creations.catalogue({ workflows: swap(bad), tasks }).some((c) => c.id === 'blog-post'), `${why}: not listed`);
    }
    // A definition must say its kind and destination (the drift check), though the contract keeps them optional.
    for (const missing of ['artifact_type', 'destination']) {
        assert.ok(creations.problems({ workflows: swap({ [missing]: undefined }), tasks }).some((p) => p.startsWith('blog.draft_post') && p.includes(missing)), `no ${missing}`);
    }
});

t.test('an active version written before the typed fields stays listed, as uncertain', async () => {
    // An admin's version is never replaced by seeding, so after this release it still carries the old entry.
    const live = await h.registry.activeWorkflow('blog.draft_post');
    const { artifact_type, destination, prerequisites, evidence, ...before } = live.metadata.creation;
    assert.ok(artifact_type && destination, 'the seeded entry is typed');
    await h.registry.createWorkflowVersion('blog.draft_post', { metadata: { ...live.metadata, creation: before } }, { actor: 'owner' });
    try {
        const r = await request(h.base, 'GET', '/api/v1/creations');
        const v = validate('ai.creation-list@1', r.body);
        assert.ok(v.valid, JSON.stringify(v.errors));
        const blog = r.body.creations.find((c) => c.id === 'blog-post');
        assert.ok(blog, 'the live creation is still in the catalogue');
        assert.strictEqual(blog.evidence.status, 'uncertain');
        assert.ok(!('artifact_type' in blog) && !('destination' in blog), 'an untyped entry is not given a guessed type');
        const md = await request(h.base, 'GET', '/api/v1/creations.md');
        assert.ok(md.text.includes('### Write a blog post'), 'and in the Markdown twin');
    } finally {
        await h.registry.createWorkflowVersion('blog.draft_post', { metadata: live.metadata }, { actor: 'owner' });
    }
});

t.test('/openapi.json describes the answer the catalogue gives', async () => {
    const Ajv2020 = require('ajv/dist/2020');
    const doc = await request(h.base, 'GET', '/openapi.json');
    assert.strictEqual(doc.status, 200);
    const pathKey = Object.keys(doc.body.paths).find((p) => /\/creations$/.test(p));
    const schema = doc.body.paths[pathKey].get.responses['200'].content['application/json'].schema;
    const check = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);
    const r = await request(h.base, 'GET', '/api/v1/creations');
    assert.ok(check(r.body), JSON.stringify(check.errors));
});

t.test('a preflight answers the same open CORS policy', async () => {
    const r = await request(h.base, 'OPTIONS', '/api/v1/creations', { headers: { Origin: 'https://openvibe.exchange', 'Access-Control-Request-Method': 'GET' } });
    assert.strictEqual(r.status, 204);
    assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
    assert.match(r.headers.get('access-control-allow-methods') || '', /GET/);
});

t.test('the Markdown twin is the same list, grouped by product', async () => {
    const md = await request(h.base, 'GET', '/api/v1/creations.md');
    assert.strictEqual(md.status, 200);
    assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
    assert.strictEqual(md.headers.get('access-control-allow-origin'), '*');
    assert.match(md.text, /^# What AI can make on OpenVibe/m);
    assert.ok(md.text.includes('## Blog') && md.text.includes('### Write a blog post'));
    assert.ok(md.text.includes('- Start here: https://openvibe.blog/write'));
    assert.ok(md.text.includes('task `design.icon`'));
    assert.ok(md.text.includes('- Lands in: Blog, as a draft you edit'));
    assert.ok(md.text.includes('- Proof: checked by OpenVibe.AI test/devblog.test.js'));
    assert.ok(md.text.includes('- Proof: not proven yet. No test of its own makes this'), 'an uncertain entry never reads as proven');
    assert.ok(md.text.includes('- Needs: The game world must be yours.'));
    const byQuery = await request(h.base, 'GET', '/api/v1/creations?format=markdown');
    assert.match(byQuery.headers.get('content-type') || '', /^text\/markdown/);
});

t.test('the registered workflows and tasks agree with the catalogue', async () => {
    const problems = creations.problems({ workflows: await h.registry.listWorkflows(), tasks: await h.choices.tasks() });
    assert.deepStrictEqual(problems, []);
});

t.test('the code definitions agree before seeding too, so a new workflow cannot ship without a decision', async () => {
    const definitions = ['live', 'core', 'products', 'devblog', 'media', 'chat', 'space', 'research', 'meme', 'changelog']
        .flatMap((name) => require(`../server/workflows/${name}`).workflows);
    const problems = creations.problems({ workflows: definitions.map((w) => ({ ...w, status: 'active' })), tasks: await h.choices.tasks() });
    assert.deepStrictEqual(problems, []);
});

t.test('a product workflow without an entry fails the check; an entry naming an absent workflow fails too', async () => {
    const workflows = await h.registry.listWorkflows();
    const tasks = await h.choices.tasks();
    const blog = workflows.find((w) => w.key === 'blog.draft_post');
    const without = { ...blog, metadata: { ...blog.metadata, creation: undefined } };
    assert.ok(creations.problems({ workflows: workflows.map((w) => (w.key === blog.key ? without : w)), tasks }).some((p) => p.includes('blog.draft_post') && p.includes('metadata.creation')));
    const mistyped = { ...blog, metadata: { ...blog.metadata, creation: { ...blog.metadata.creation, workflow: 'blog.not_a_workflow' } } };
    assert.ok(creations.problems({ workflows: workflows.map((w) => (w.key === blog.key ? mistyped : w)), tasks }).some((p) => p.includes('does not exist') || p.includes('must be')));
    const unnamedTask = { ...blog, metadata: { ...blog.metadata, creation: { ...blog.metadata.creation, task: 'design.not_registered' } } };
    assert.ok(creations.problems({ workflows: workflows.map((w) => (w.key === blog.key ? unnamedTask : w)), tasks }).some((p) => p.includes('not registered')));
});

t.test('only what is live is listed: a deprecated workflow leaves the list at once', async () => {
    const workflow = await h.registry.activeWorkflow('blog.draft_post');
    await h.registry.setStatus('workflow', 'blog.draft_post', workflow.version, 'deprecated', { actor: 'test' });
    try {
        const off = await request(h.base, 'GET', '/api/v1/creations');
        assert.ok(!off.body.creations.some((c) => c.id === 'blog-post'), 'the deprecated creation is gone');
        assert.ok(off.body.creations.length >= 10);
    } finally {
        await h.registry.setStatus('workflow', 'blog.draft_post', workflow.version, 'active', { actor: 'test' });
    }
    const on = await request(h.base, 'GET', '/api/v1/creations');
    assert.ok(on.body.creations.some((c) => c.id === 'blog-post'), 'and comes back when active');
});

/** A read, then the same read with its tag back through fetch() (which adds Cache-Control: no-cache): a 304, no body. */
async function revalidates(path, { method = 'GET' } = {}) {
    const first = await request(h.base, 'GET', path, { headers: { Origin: 'https://openvibe.exchange' } });
    assert.strictEqual(first.status, 200, `${path}: ${first.text.slice(0, 200)}`);
    const tag = first.headers.get('etag');
    assert.match(String(tag), /^W\/"[\w-]{27}"$/, `${path} is tagged`);
    assert.strictEqual(first.headers.get('access-control-expose-headers'), 'ETag', `${path}: a page may read its tag`);
    const again = await fetch(h.base + path, { method, headers: { 'If-None-Match': tag, Origin: 'https://openvibe.exchange' } });
    assert.strictEqual(again.status, 304, `${method} ${path} with its own tag`);
    assert.strictEqual(await again.text(), '', `${path}: a 304 has no body`);
    assert.strictEqual(again.headers.get('etag'), tag);
    assert.strictEqual(again.headers.get('cache-control'), 'public, max-age=300');
    if (method === 'GET') assert.strictEqual(again.headers.get('access-control-allow-origin'), '*', `${path}: the 304 stays open to every origin`);
    return { first, tag };
}

t.test('a repeat read of the same list is a 304 although generated_at moves on (plan 238)', async () => {
    const a = await request(h.base, 'GET', '/api/v1/creations');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const b = await request(h.base, 'GET', '/api/v1/creations');
    assert.notStrictEqual(a.body.generated_at, b.body.generated_at, 'the clock moved on');
    assert.strictEqual(a.headers.get('etag'), b.headers.get('etag'), 'and the tag did not');
    const json = await revalidates('/api/v1/creations');
    await revalidates('/api/v1/creations', { method: 'HEAD' });
    const stale = await request(h.base, 'GET', '/api/v1/creations', { headers: { 'If-None-Match': 'W/"not-this-one"' } });
    assert.strictEqual(stale.status, 200);
    assert.strictEqual(stale.body.count, json.first.body.count);
});

t.test('the Markdown twin is tagged without its "as of" time, apart from the JSON', async () => {
    const a = await request(h.base, 'GET', '/api/v1/creations.md');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const b = await request(h.base, 'GET', '/api/v1/creations.md');
    assert.notStrictEqual(a.text, b.text, 'the "as of" line moved on');
    assert.strictEqual(a.headers.get('etag'), b.headers.get('etag'));
    const md = await revalidates('/api/v1/creations.md');
    await revalidates('/api/v1/creations.md', { method: 'HEAD' });
    const byQuery = await revalidates('/api/v1/creations?format=markdown');
    assert.strictEqual(byQuery.tag, md.tag, 'the query form is the same answer');
    const json = await request(h.base, 'GET', '/api/v1/creations');
    assert.notStrictEqual(json.headers.get('etag'), md.tag, 'JSON and Markdown never confirm each other');
    const stale = await request(h.base, 'GET', '/api/v1/creations.md', { headers: { 'If-None-Match': json.headers.get('etag') } });
    assert.strictEqual(stale.status, 200);
    assert.match(stale.text, /^# What AI can make on OpenVibe/m);
});

t.test('a page on another origin may send If-None-Match: the preflight allows it', async () => {
    const r = await request(h.base, 'OPTIONS', '/api/v1/creations.md', { headers: { Origin: 'https://openvibe.exchange', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'if-none-match' } });
    assert.strictEqual(r.status, 204);
    assert.ok((r.headers.get('access-control-allow-headers') || '').toLowerCase().split(/,\s*/).includes('if-none-match'));
});

t.test('a list that changed while the reader held its tag is sent again, in both forms', async () => {
    const json = await request(h.base, 'GET', '/api/v1/creations');
    const md = await request(h.base, 'GET', '/api/v1/creations.md');
    const workflow = await h.registry.activeWorkflow('blog.draft_post');
    await h.registry.setStatus('workflow', 'blog.draft_post', workflow.version, 'deprecated', { actor: 'test' });
    try {
        const off = await request(h.base, 'GET', '/api/v1/creations', { headers: { 'If-None-Match': json.headers.get('etag') } });
        assert.strictEqual(off.status, 200, 'the old tag no longer matches');
        assert.ok(!off.body.creations.some((c) => c.id === 'blog-post'));
        const offMd = await request(h.base, 'GET', '/api/v1/creations.md', { headers: { 'If-None-Match': md.headers.get('etag') } });
        assert.strictEqual(offMd.status, 200);
        assert.ok(!offMd.text.includes('### Write a blog post'));
    } finally {
        await h.registry.setStatus('workflow', 'blog.draft_post', workflow.version, 'active', { actor: 'test' });
    }
    const back = await request(h.base, 'GET', '/api/v1/creations', { headers: { 'If-None-Match': json.headers.get('etag') } });
    assert.strictEqual(back.status, 304, 'the same list again matches the tag the reader holds');
});

t.test('a failed registry read is an error, never a 304, whatever the reader sends', async () => {
    const real = h.registry.listWorkflows;
    h.registry.listWorkflows = async () => { throw new Error('registry down'); };
    try {
        for (const path of ['/api/v1/creations', '/api/v1/creations.md']) {
            const r = await request(h.base, 'GET', path, { headers: { 'If-None-Match': '*' } });
            assert.strictEqual(r.status, 500, path);
            assert.strictEqual(r.headers.get('etag'), null, `${path}: an error carries no tag`);
        }
    } finally { h.registry.listWorkflows = real; }
});

t.test('stop', async () => { await h.stop(); });

t.run();
