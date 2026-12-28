'use strict';
/**
 * AI's resource index (ADR-048, plan item 212): GET /api/v1/resources lists the batches AI keeps as ai.batch
 * summaries, behind ai.resource.read, and GET /api/v1/resources/:ovrn answers 404 (a batch has no OVRN).
 *
 *   - every page is a valid common.resource-list-result@1 and carries metadata only: no prompt, answer, model, price;
 *   - an app's batch carries its project_id; a person's own batch has none;
 *   - project, owner and kind filter; limit and cursor page through in id order;
 *   - a token without the capability, or an app token, is refused.
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { boot, request, suite, token, ALL } = require('./helpers');

const t = suite('resource-index');

const PERSON = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2';
const APP = 'app_01J8Z3Q4R5S6T7V8W9X0Y1Z2C3';
const PROJECT = 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2D4';
const SECRET_PROMPT = 'the secret prompt nobody else may read';

async function seed(db) {
    const at = '2026-12-22T12:00:00.000Z';
    const rows = [
        ['bat_000000000000000000000001', 'user', PERSON, null, 'succeeded', 1],
        ['bat_000000000000000000000002', 'app', APP, PROJECT, 'running', 12],
        ['bat_000000000000000000000003', 'service', 'live', null, 'cancelled', 3],
    ];
    for (const [id, type, owner, project, status, items] of rows) {
        await db.prepare(`INSERT INTO batches (id, owner_type, owner_id, project_id, status, items, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, type, owner, project, status, items, at, at);
        await db.prepare(`INSERT INTO batch_items (batch_id, idx, status, model, prompt, answer, charged_nano_usd, created_at, updated_at)
            VALUES (?, 0, 'succeeded', 'gpt-5-nano', ?, 'a secret answer', 5000, ?, ?)`).run(id, SECRET_PROMPT, at, at);
    }
}

t.test('Services lists AI\'s batches as ai.batch metadata, and no name finds one', async () => {
    const h = await boot({ env: {} });
    try {
        await seed(h.testdb.db);
        const reader = token('services', ['ai.resource.read']);
        const list = await request(h.base, 'GET', '/api/v1/resources', { tok: reader });
        assert.strictEqual(list.status, 200, list.text);
        const v = contracts.validate('common.resource-list-result@1', list.body);
        assert.ok(v.valid, `a valid common.resource-list-result@1: ${JSON.stringify(v.errors)}`);
        const ours = list.body.resources.filter((r) => /^bat_0{23}/.test(r.id));
        assert.strictEqual(ours.length, 3, 'every batch is listed');
        assert.strictEqual(list.body.next_cursor, null, 'one page holds them');
        for (const r of ours) {
            assert.strictEqual(r.kind, 'ai.batch');
            assert.strictEqual(r.service, 'ai');
            assert.strictEqual(r.ovrn, undefined, 'a batch has no OVRN');
        }
        const [own, app, svc] = ours;
        assert.deepStrictEqual(own.owner, { type: 'user', id: PERSON });
        assert.strictEqual(own.name, '1 prompt');
        assert.strictEqual(own.state, 'succeeded');
        assert.strictEqual(own.project_id, undefined, 'a person\'s own batch has no project');
        assert.deepStrictEqual(app.owner, { type: 'app', id: APP });
        assert.strictEqual(app.project_id, PROJECT, 'an app\'s batch carries its project');
        assert.strictEqual(app.name, '12 prompts');
        assert.deepStrictEqual(svc.owner, { type: 'service', id: 'live' });
        assert.strictEqual(svc.state, 'cancelled');
        assert.doesNotMatch(list.text, /secret|gpt-5-nano|nano_usd|discount/, 'metadata only: no prompt, answer, model or price');

        // Filters.
        const byProject = await request(h.base, 'GET', `/api/v1/resources?project=${PROJECT}`, { tok: reader });
        assert.deepStrictEqual(byProject.body.resources.map((r) => r.id), ['bat_000000000000000000000002']);
        const byOwner = await request(h.base, 'GET', `/api/v1/resources?owner=${PERSON}`, { tok: reader });
        assert.deepStrictEqual(byOwner.body.resources.map((r) => r.id), ['bat_000000000000000000000001']);
        const otherKind = await request(h.base, 'GET', '/api/v1/resources?kind=ai.run', { tok: reader });
        assert.deepStrictEqual(otherKind.body, { resources: [], next_cursor: null }, 'another kind matches nothing');
        const bad = await request(h.base, 'GET', '/api/v1/resources?project=nope', { tok: reader });
        assert.strictEqual(bad.status, 400, 'a malformed project is refused');
        const badCursor = await request(h.base, 'GET', '/api/v1/resources?cursor=forged', { tok: reader });
        assert.strictEqual(badCursor.status, 400, 'a cursor this index did not issue is refused');
        // A filter given twice or as an object is refused, never dropped: dropping it would widen a scoped read to
        // every account's batches.
        for (const q of [`owner=${PERSON}&owner=${PERSON}`, `owner[id]=${PERSON}`, `project=${PROJECT}&project=${PROJECT}`,
            `project[]=${PROJECT}`, 'kind=ai.run&kind=ai.run', 'limit=1&limit=1', 'cursor[a]=b']) {
            const got = await request(h.base, 'GET', `/api/v1/resources?${q}`, { tok: reader });
            assert.strictEqual(got.status, 400, `?${q}: 400 (${got.status})`);
            assert.doesNotMatch(got.text, /bat_0{23}/, `?${q} lists no batch`);
        }

        // Paging: limit 2, then the cursor carries on where it stopped.
        const first = await request(h.base, 'GET', '/api/v1/resources?limit=2', { tok: reader });
        assert.strictEqual(first.body.resources.length, 2);
        assert.ok(first.body.next_cursor, 'a full page names the next one');
        const seen = first.body.resources.map((r) => r.id);
        let cursor = first.body.next_cursor;
        while (cursor) {
            const next = await request(h.base, 'GET', `/api/v1/resources?limit=2&cursor=${cursor}`, { tok: reader });
            assert.strictEqual(next.status, 200, next.text);
            seen.push(...next.body.resources.map((r) => r.id));
            cursor = next.body.next_cursor;
        }
        assert.deepStrictEqual(seen, list.body.resources.map((r) => r.id), 'the pages together are the whole list, once each');

        // No batch has an OVRN: every name answers 404.
        const name = `ovrn:ai:${PROJECT}:batch/bat_01J8Z3Q4R5S6T7V8W9X0Y1Z2E5`;
        const one = await request(h.base, 'GET', `/api/v1/resources/${encodeURIComponent(name)}`, { tok: reader });
        assert.strictEqual(one.status, 404, one.text);
    } finally { await h.stop(); }
});

t.test('only a first-party token with ai.resource.read reads the index', async () => {
    const h = await boot({ env: {} });
    try {
        await seed(h.testdb.db);
        const none = await request(h.base, 'GET', '/api/v1/resources');
        assert.strictEqual(none.status, 401, 'no token: 401');
        const other = await request(h.base, 'GET', '/api/v1/resources', { tok: token('live', ALL) });
        assert.strictEqual(other.status, 403, 'the run capabilities do not read the index');
        const oneOther = await request(h.base, 'GET', '/api/v1/resources/anything', { tok: token('live', ALL) });
        assert.strictEqual(oneOther.status, 403, 'nor the one-name route');
        const app = token('x', ['ai.resource.read', 'ai.app.run'], {
            sub: `app:${APP}`, actorType: 'app', extra: { project_id: PROJECT, env: 'production' },
        });
        const asApp = await request(h.base, 'GET', '/api/v1/resources', { tok: app });
        assert.ok(asApp.status === 401 || asApp.status === 403, `an app token is refused (${asApp.status})`);
        assert.doesNotMatch(asApp.text, /bat_0{23}/, 'and sees no batch');
        // ai.resource.read is first-party: a module, an agent acting for one person, or a link is not a first-party
        // service, so none of them reads every account's batches even when the token carries the capability.
        const ULID = '01J8Z3Q4R5S6T7V8W9X0Y1Z2F6';
        for (const [sub, actorType, extra] of [
            [`mod:mod_${ULID}`, 'mod', {}],
            [`agent:agt_${ULID}`, 'agent', { project_id: PROJECT, env: 'production', on_behalf_of: PERSON }],
            [`link:lnk_${ULID}`, 'link', {}],
        ]) {
            const tok = token('x', ['ai.resource.read'], { sub, actorType, extra });
            for (const path of ['/api/v1/resources', '/api/v1/resources/anything']) {
                const got = await request(h.base, 'GET', path, { tok });
                assert.strictEqual(got.status, 403, `${sub.split(':')[0]} token on ${path}: 403 (${got.status} ${got.text})`);
                assert.doesNotMatch(got.text, /bat_0{23}/, `${sub.split(':')[0]} token sees no batch`);
            }
        }
    } finally { await h.stop(); }
});

t.run();
