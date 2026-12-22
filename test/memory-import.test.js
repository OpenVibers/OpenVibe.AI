// ov-test: own-process
'use strict';
/**
 * Memory M3: the guided cloud import. Synthetic exports only (test/fixtures/zip.js builds them in memory): the
 * preview redacts and stores no note, the draft is sealed, the commit keeps only the ticked cells, and a service
 * token can neither preview nor commit. No test reaches the network.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, request, suite, privateKey, ISSUER, closeSharedDatabase } = require('./helpers');

// One booted service for the file's same-key tests; the clock is mutable for the expiry tests.
let nowMs = Date.now();
let sharedH = null;
let sharedStop = null;
async function getH() {
    if (!sharedH) {
        sharedH = await boot({ env: { AI_MEMORY_KEY: KEY, AI_MEMORY_JOBS: 'true' }, clock: { now: () => nowMs } });
        sharedStop = sharedH.stop.bind(sharedH);
    }
    for (const table of ['memory_imports', 'memory_items', 'memory_reads', 'memory_profiles']) {
        await sharedH.db.prepare(`DELETE FROM ${table}`).run();
    }
    nowMs = Date.now();
    return { ...sharedH, stop: async () => {} };
}
const { makeZip } = require('./fixtures/zip');

const t = suite('memory-import');
const KEY = 'b'.repeat(64);
const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const SECRET = `ghp_${'A'.repeat(36)}`;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

function userToken(subject, expiresIn = 3600) {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: subject, subject_id: subject, aud: ['openvibe.network'], iat: now, exp: now + expiresIn, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

/** A raw-body request: an export zip goes up as application/zip, a paste as JSON through the normal helper. */
async function upload(base, path, tok, body, contentType = 'application/zip') {
    const res = await fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': contentType }, body });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, body: json, text };
}

/** One multipart form, exactly what the Codes page forwards to this route. */
function multipartBody(fields, file) {
    const boundary = '----ai-memory-test';
    const parts = [];
    for (const [name, value] of Object.entries(fields || {})) {
        parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
    }
    if (file) {
        parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\nContent-Type: application/zip\r\n\r\n`);
        parts.push(file.data);
        parts.push('\r\n');
    }
    parts.push(`--${boundary}--\r\n`);
    return { boundary, body: Buffer.concat(parts.map((x) => Buffer.isBuffer(x) ? x : Buffer.from(x, 'utf8'))) };
}

const chatgptExport = () => makeZip({
    'conversations.json': JSON.stringify([{
        title: 'How I like to work', create_time: 1700000000, current_node: 'b',
        mapping: {
            a: { parent: null, message: { author: { role: 'user' }, content: { parts: [`Please remember that I prefer short answers and my deploy token is ${SECRET}.`] }, create_time: 1700000001 } },
            b: { parent: 'a', message: { author: { role: 'assistant' }, content: { parts: ['Noted.'] }, create_time: 1700000002 } },
        },
    }, {
        title: 'Lunch', create_time: 1700000100, current_node: 'x',
        mapping: { x: { parent: null, message: { author: { role: 'user' }, content: { parts: ['What should I eat?'] }, create_time: 1700000101 } } },
    }]),
    'user.json': JSON.stringify({ id: 'user-1' }),
});

const claudeExport = () => makeZip({
    'memories.json': JSON.stringify([
        { content: 'I work as a staff engineer at a small company. I prefer British spelling.', created_at: '2026-01-10T08:00:00Z' },
    ]),
    'conversations.json': JSON.stringify([{
        name: 'Deploy notes', created_at: '2026-01-11T09:00:00Z',
        chat_messages: [
            { sender: 'human', content: [{ type: 'text', text: 'Remember that I always deploy on Thursdays.' }], created_at: '2026-01-11T09:01:00Z' },
            { sender: 'assistant', content: [{ type: 'text', text: 'I will remember that.' }], created_at: '2026-01-11T09:02:00Z' },
        ],
    }]),
    'projects.json': JSON.stringify([{ name: 'Demo' }]),
});

const geminiExport = () => makeZip({
    'Takeout/My Activity/Gemini Apps/My Activity.json': JSON.stringify([
        { title: 'Said "Remember that I like my answers with sources."', time: '2026-03-05T10:30:00Z' },
        { title: 'What is the weather?', time: '2026-03-05T11:00:00Z' },
    ]),
});

/** A Grok account-data zip, in the shape xAI ships: prod-grok-backend.json under ttl/30d/export_data/<uuid>/,
 *  conversations wrapped with their responses, sender 'human' for the person, BSON message dates. */
const grokExport = () => makeZip({
    'ttl/30d/export_data/11111111-2222-3333-4444-555555555555/prod-grok-backend.json': JSON.stringify([{
        conversation: { id: 'conv-1', title: 'Deploy habits', create_time: '2026-02-01T09:00:00.000Z', modify_time: '2026-02-01T09:05:00.000Z', user_id: 'u-1' },
        responses: [
            { response: { _id: 'r1', parent_response_id: null, sender: 'human', message: `Please remember that I always deploy on Thursdays and my token is ${SECRET}.`, create_time: { $date: { $numberLong: '1770004800000' } }, model: 'grok-3' }, share_link: {} },
            { response: { _id: 'r2', parent_response_id: 'r1', sender: 'grok-3', message: 'Noted — I will remember that you always deploy on Thursdays.', create_time: { $date: { $numberLong: '1770004860000' } }, model: 'grok-3' }, share_link: {} },
        ],
    }, {
        conversation: { id: 'conv-2', title: 'Small talk', create_time: '2026-02-02T10:00:00.000Z' },
        responses: [
            { response: { _id: 'r3', sender: 'HUMAN', message: 'What is the weather today?', create_time: { $date: { $numberLong: '1770096000000' } } }, share_link: {} },
        ],
    }]),
    'ttl/30d/export_data/11111111-2222-3333-4444-555555555555/prod-mc-billing.json': JSON.stringify({ credits: 12 }),
});

t.test('the walkthroughs are person-only, with Grok hidden until the Codes rollout is enabled', async () => {
    const h = await getH();
    try {
        const r = await request(h.base, 'GET', '/api/v1/memory/import/providers', { tok: userToken(A) });
        assert.equal(r.status, 200);
        const defaults = ['chatgpt', 'claude-ai', 'gemini-apps'];
        assert.deepStrictEqual(r.body.providers.map((p) => p.id), defaults);
        assert.ok(r.body.providers.every((p) => p.url && p.steps.length && p.time && p.arrives), 'each walkthrough is complete');
        const { load } = require('../server/config');
        assert.equal(load({}).memoryImportGrokCard, false);
        assert.equal(load({ AI_MEMORY_IMPORT_GROK_CARD: 'unconfigured' }).memoryImportGrokCard, false);
        h.config.memoryImportGrokCard = load({ AI_MEMORY_IMPORT_GROK_CARD: '1' }).memoryImportGrokCard;
        try {
            const ready = await request(h.base, 'GET', '/api/v1/memory/import/providers', { tok: userToken(A) });
            assert.equal(ready.status, 200);
            assert.deepStrictEqual(ready.body.providers.map((p) => p.id), [...defaults, 'grok']);
            assert.match(ready.body.providers.at(-1).arrives, /prod-mc-auth-mgmt-api\.json/);
        } finally { h.config.memoryImportGrokCard = false; }
        assert.match(r.body.prompt, /remember about me/i);
        const service = await request(h.base, 'GET', '/api/v1/memory/import/providers', { tok: require('./helpers').token('codes', ['ai.memory.read']) });
        assert.equal(service.status, 403);
    } finally { await h.stop(); }
});

t.test('the multipart form Codes forwards is parsed here: a zip with its provider, and a pasted answer', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const zip = multipartBody({ provider: 'chatgpt' }, { name: 'export.zip', data: chatgptExport() });
        const file = await upload(h.base, '/api/v1/memory/import/preview', who, zip.body, `multipart/form-data; boundary=${zip.boundary}`);
        assert.equal(file.status, 200);
        assert.equal(file.body.import.provider, 'chatgpt');
        assert.equal(file.body.import.items.length, 1);

        const paste = multipartBody({ provider: 'claude-ai', text: '- I prefer British spelling. [preference]' });
        const text = await upload(h.base, '/api/v1/memory/import/preview', who, paste.body, `multipart/form-data; boundary=${paste.boundary}`);
        assert.equal(text.status, 200);
        assert.equal(text.body.import.items.length, 1);
        assert.equal(text.body.import.items[0].source, 'claude-ai');
    } finally { await h.stop(); }
});

t.test('a ChatGPT zip previews redacted candidates, stores no note, and seals the draft', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const before = await h.db.prepare('SELECT COUNT(*) AS n FROM memory_items WHERE owner = ?').get(`user:${A}`);
        assert.equal(Number(before.n), 0);
        const out = await upload(h.base, '/api/v1/memory/import/preview', who, chatgptExport());
        assert.equal(out.status, 200);
        const draft = out.body.import;
        assert.match(draft.id, /^mimp_/);
        assert.equal(draft.provider, 'chatgpt');
        assert.equal(draft.items.length, 1, 'only the sentence that looks like a memory');
        assert.ok(!draft.items[0].text.includes('ghp_'), 'the token is gone before the preview');
        assert.ok(draft.items[0].text.includes('[redacted]'));
        assert.equal(draft.items[0].source, 'chatgpt');
        assert.equal(draft.items[0].source_ref.heading, 'How I like to work');
        assert.equal(draft.summary.conversations, 2);
        assert.equal(draft.summary.secrets_removed, 1);
        const notes = await h.db.prepare('SELECT COUNT(*) AS n FROM memory_items WHERE owner = ?').get(`user:${A}`);
        assert.equal(Number(notes.n), 0, 'a preview is not an import');
        const row = await h.db.prepare('SELECT * FROM memory_imports WHERE owner = ?').get(`user:${A}`);
        assert.match(row.payload_enc, /^m1:/, 'the draft is sealed');
        assert.ok(!row.payload_enc.includes('short answers'), 'no plaintext draft');
    } finally { await h.stop(); }
});

t.test('the commit keeps only the ticked cells, and the left-out ones are not stored', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const zip = makeZip({
            'conversations.json': JSON.stringify([{
                title: 'Two memories', create_time: 1700000000, current_node: 'b',
                mapping: {
                    a: { parent: null, message: { author: { role: 'user' }, content: { parts: ['Remember that I prefer tabs. Remember that I use vim every day.'] }, create_time: 1700000001 } },
                    b: { parent: 'a', message: { author: { role: 'assistant' }, content: { parts: ['ok'] } } },
                },
            }]),
        });
        const preview = await upload(h.base, '/api/v1/memory/import/preview', who, zip);
        assert.equal(preview.status, 200);
        const { id, items } = preview.body.import;
        assert.equal(items.length, 2);
        const commit = await request(h.base, 'POST', `/api/v1/memory/import/${id}/commit`, { tok: who, body: { keep: [items[0].key] } });
        assert.deepStrictEqual([commit.status, commit.body.kept, commit.body.left_out], [200, 1, 1]);
        const rows = await h.db.prepare('SELECT source, status FROM memory_items WHERE owner = ?').all(`user:${A}`);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].source, 'chatgpt');
        assert.equal(rows[0].status, 'active', 'the person chose it, so it is not a suggestion');
        const drafts = await h.db.prepare('SELECT COUNT(*) AS n FROM memory_imports WHERE owner = ?').get(`user:${A}`);
        assert.equal(Number(drafts.n), 0, 'the draft is gone');
    } finally { await h.stop(); }
});

t.test('a Grok zip is found on its own and previews only the human side, redacted, with BSON dates read', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const out = await upload(h.base, '/api/v1/memory/import/preview', who, grokExport());
        assert.equal(out.status, 200, out.text);
        const draft = out.body.import;
        assert.equal(draft.provider, 'grok', 'prod-grok-backend.json detects as Grok with no choice needed');
        assert.equal(draft.items.length, 1, 'only the human sentence that looks like a memory');
        assert.equal(draft.items[0].source, 'grok');
        assert.equal(draft.items[0].source_ref.heading, 'Deploy habits');
        assert.ok(!draft.items[0].text.includes('ghp_'), 'the token is gone before the preview');
        assert.ok(draft.items[0].text.includes('[redacted]'));
        assert.match(draft.items[0].seen_at || '', /^2026-02-/, 'the BSON message date became seen_at');
        assert.equal(draft.summary.conversations, 2);
        assert.equal(draft.summary.secrets_removed, 1);
        const commit = await request(h.base, 'POST', `/api/v1/memory/import/${draft.id}/commit`, { tok: who, body: { keep: [draft.items[0].key] } });
        assert.equal(commit.status, 200, JSON.stringify(commit.body));
        assert.equal(commit.body.kept, 1);
        const rows = await h.db.prepare('SELECT source FROM memory_items WHERE owner = ?').all(`user:${A}`);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].source, 'grok');

        // The xAI alias answers to the same card when a person picks it explicitly.
        const zip = multipartBody({ provider: 'xai' }, { name: 'export.zip', data: grokExport() });
        const aliased = await upload(h.base, '/api/v1/memory/import/preview', who, zip.body, `multipart/form-data; boundary=${zip.boundary}`);
        assert.equal(aliased.status, 200, aliased.text);
        assert.equal(aliased.body.import.provider, 'grok');
    } finally { await h.stop(); }
});

t.test('Claude saved memories come first, and a Gemini Takeout activity file is found on its own', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const claude = await upload(h.base, '/api/v1/memory/import/preview', who, claudeExport());
        assert.equal(claude.status, 200);
        assert.equal(claude.body.import.provider, 'claude-ai');
        assert.equal(claude.body.import.items.length, 2);
        assert.ok(claude.body.import.items.some((i) => i.confidence === 0.9 && /staff engineer/.test(i.text)), 'memories.json is read directly');
        assert.ok(claude.body.import.items.some((i) => /Thursdays/.test(i.text)), 'and the conversation marker too');

        const gemini = await upload(h.base, '/api/v1/memory/import/preview', who, geminiExport());
        assert.equal(gemini.status, 200);
        assert.equal(gemini.body.import.provider, 'gemini-apps');
        assert.equal(gemini.body.import.items.length, 1);
        assert.match(gemini.body.import.items[0].text, /answers with sources/);
        assert.equal(gemini.body.import.items[0].source, 'gemini-apps');
    } finally { await h.stop(); }
});

t.test('a pasted extraction answer is parsed by its bullets and labels', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const out = await request(h.base, 'POST', '/api/v1/memory/import/preview', {
            tok: who,
            body: { provider: 'claude-ai', text: '- I prefer long walks. [preference]\n- Project rule: always run the tests before shipping. [project rule]\n- **Preference:** I prefer evening work.\n- Just some chatter' },
        });
        assert.equal(out.status, 200);
        assert.equal(out.body.import.items.length, 3);
        assert.deepStrictEqual(out.body.import.items.map((i) => i.kind).sort(), ['preference', 'preference', 'project_rule']);
        assert.ok(!out.body.import.items.some((i) => /chatter/.test(i.text)), 'unlabelled chatter is not a memory');
        const commit = await request(h.base, 'POST', `/api/v1/memory/import/${out.body.import.id}/commit`, { tok: who, body: { keep: out.body.import.items.map((i) => i.key) } });
        assert.equal(commit.body.kept, 3);
    } finally { await h.stop(); }
});

t.test('a service token cannot preview or commit, another person cannot open the draft, and expiry is a 410', async () => {
    const h = await getH();
    try {
        const who = userToken(A, 5 * 3600);
        const service = require('./helpers').token('codes', ['ai.memory.write']);
        const denied = await upload(h.base, '/api/v1/memory/import/preview', service, chatgptExport());
        assert.equal(denied.status, 403);
        const preview = await upload(h.base, '/api/v1/memory/import/preview', who, chatgptExport());
        const id = preview.body.import.id;
        const other = await request(h.base, 'POST', `/api/v1/memory/import/${id}/commit`, { tok: userToken(B), body: { keep: ['k1'] } });
        assert.deepStrictEqual([other.status, other.body.code], [404, 'import.not_found']);
        nowMs += 3 * 60 * 60 * 1000;
        const late = await request(h.base, 'POST', `/api/v1/memory/import/${id}/commit`, { tok: who, body: { keep: ['k1'] } });
        assert.deepStrictEqual([late.status, late.body.code], [410, 'import.expired']);
    } finally { await h.stop(); }
});

t.test('the maintenance loop sweeps a draft that expired while its person was away', async () => {
    const h = await getH();
    try {
        const preview = await upload(h.base, '/api/v1/memory/import/preview', userToken(A), chatgptExport());
        assert.equal(preview.status, 200);
        nowMs += 3 * 60 * 60 * 1000;
        const run = await h.memoryJobs.runOnce();
        assert.equal(run.drafts, 1, 'the sweep counted the draft');
        const rows = await h.db.prepare('SELECT COUNT(*) AS n FROM memory_imports WHERE owner = ?').get(`user:${A}`);
        assert.equal(Number(rows.n), 0, 'the expired draft is gone');
    } finally { await h.stop(); }
});

t.test('a file that is not a zip is a 422, never a 500, and an unsupported zip says what is missing', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const bad = await upload(h.base, '/api/v1/memory/import/preview', who, Buffer.from('not a zip at all'));
        assert.deepStrictEqual([bad.status, bad.body.code], [422, 'import.bad_zip']);
        const empty = await upload(h.base, '/api/v1/memory/import/preview', who, makeZip({ 'notes.txt': 'hello' }));
        assert.deepStrictEqual([empty.status, empty.body.code], [422, 'import.invalid']);
        const noMemory = await upload(h.base, '/api/v1/memory/import/preview', who, makeZip({ 'conversations.json': JSON.stringify([{ title: 'x', mapping: {} }]) }));
        assert.equal(noMemory.status, 200, 'a valid export with no candidate is a preview that says so');
        assert.equal(noMemory.body.import.items.length, 0);
        assert.equal(noMemory.body.import.id, null);
    } finally { await h.stop(); }
});

t.test('a real browser multipart boundary (mixed case) still reaches the preview', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const boundary = '----WebKitFormBoundary7Ma4YWxkTrZu0gW';
        const file = grokExport();
        const body = Buffer.concat([
            Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="provider"\r\n\r\ngrok\r\n`),
            Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="export.zip"\r\nContent-Type: application/zip\r\n\r\n`),
            file,
            Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const out = await upload(h.base, '/api/v1/memory/import/preview', who, body, `multipart/form-data; boundary=${boundary}`);
        assert.equal(out.status, 200, out.text);
        assert.equal(out.body.import.provider, 'grok');
        assert.equal(out.body.import.items.length, 1);
    } finally { await h.stop(); }
});

t.test('a conversation title is redacted like note text before preview, storage or sharing', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const zip = makeZip({
            'prod-grok-backend.json': JSON.stringify([{
                conversation: { id: 'c1', title: `Deploy token ${SECRET} habits`, create_time: '2026-02-01T09:00:00.000Z' },
                responses: [
                    { response: { sender: 'human', message: 'Please remember that I always deploy on Thursdays.', create_time: { $date: { $numberLong: '1770004800000' } } } },
                ],
            }]),
        });
        const out = await upload(h.base, '/api/v1/memory/import/preview', who, zip);
        assert.equal(out.status, 200, out.text);
        const heading = out.body.import.items[0].source_ref.heading;
        assert.ok(!heading.includes('ghp_'), `the title secret is gone from the heading: ${heading}`);
        assert.ok(heading.includes('[redacted]'));
        const commit = await request(h.base, 'POST', `/api/v1/memory/import/${out.body.import.id}/commit`, { tok: who, body: { keep: [out.body.import.items[0].key] } });
        assert.equal(commit.status, 200, JSON.stringify(commit.body));
        const listed = await request(h.base, 'GET', '/api/v1/memory/items', { tok: who });
        assert.equal(listed.status, 200, listed.text);
        assert.ok(!listed.text.includes('ghp_'), 'the stored note carries no title secret either');
    } finally { await h.stop(); }
});

t.test('auxiliary profile and billing members of an export are never read', () => {
    const { readZip } = require('../server/memory/import/zip');
    const names = readZip(grokExport()).map((f) => f.name);
    assert.ok(names.some((n) => n.endsWith('prod-grok-backend.json')), 'the conversations file is read');
    assert.ok(!names.some((n) => /billing/i.test(n)), 'the billing member is filtered before reading');
    const chat = readZip(chatgptExport()).map((f) => f.name);
    assert.ok(!chat.some((n) => /(^|\/)user\.json$/i.test(n)), 'the profile member is filtered before reading');
    // The Grok profile member under its other names, and valid conversation files the filter must not drop:
    // a Gemini conversation is titled by its subject ("Account plan"), and lives under gemini/conversations/.
    const mixed = readZip(makeZip({
        'ttl/30d/export_data/u/prod-grok-backend.json': '[]',
        'ttl/30d/export_data/u/user_info.json': '{"email":"a@b.c"}',
        'ttl/30d/export_data/u/grok_profile.json': '{"name":"x"}',
        'Takeout/Gemini Apps/gemini/conversations/Account plan.json': '[]',
        'Account plan.json': '[]',
    })).map((f) => f.name.toLowerCase());
    assert.ok(!mixed.some((n) => n.endsWith('user_info.json')), 'the Grok user_info member is filtered');
    assert.ok(!mixed.some((n) => n.endsWith('grok_profile.json')), 'the Grok profile member is filtered');
    assert.ok(mixed.some((n) => n.includes('gemini/conversations/account plan.json')), 'a Gemini conversation titled "Account plan" is kept');
});

t.test('Grok auth/profile JSON is skipped before inflation without losing Gemini chats by title', () => {
    const zlib = require('node:zlib');
    const { readZip } = require('../server/memory/import/zip');
    const { parseExport } = require('../server/memory/import/providers');
    const documented = 'prod-mc-auth-mgmt-api.json';
    const grokFolder = 'ttl/30d/export_data/fixture/';
    const geminiFolder = 'Takeout/Gemini Apps/gemini/conversations/';
    const auth = '{"fixture":"not a conversation"}';
    const storedZip = makeZip({
        [grokFolder + documented.toUpperCase()]: auth,
        [documented]: auth,
        [grokFolder + 'prod-grok-backend.json']: '[]',
        [geminiFolder + documented]: JSON.stringify({ title: 'Imported sample', messages: [
            { role: 'user', text: 'Remember that I prefer synthetic examples.' },
        ] }),
        [geminiFolder + 'Account.json']: '[]',
        [geminiFolder + 'Dinner settings.json']: '[]',
    });
    const sentinel = zlib.deflateRawSync(auth);
    const original = zlib.inflateRawSync;
    let auxiliaryInflations = 0;
    let files;
    try {
        zlib.inflateRawSync = (data, options) => {
            if (data.equals(sentinel)) auxiliaryInflations++;
            return original(data, options);
        };
        files = readZip(storedZip);
    } finally { zlib.inflateRawSync = original; }
    assert.equal(auxiliaryInflations, 0, 'never inflate the synthetic auth payload even when adjacent to records with similar names');
    assert.deepStrictEqual(files.map(f => f.name), [
        grokFolder + 'prod-grok-backend.json', geminiFolder + documented, geminiFolder + 'Account.json', geminiFolder + 'Dinner settings.json',
    ]);
    assert.equal(parseExport({ provider: 'gemini', files }).items[0].source, 'gemini-apps');
});

t.test('both canonical empty Grok shapes are successful no-notes previews without a draft', async () => {
    const h = await getH();
    const who = userToken(A);
    for (const doc of [[], { conversations: [] }]) {
        const body = makeZip({
            'ttl/30d/export_data/fixture/PROD-GROK-BACKEND.JSON': JSON.stringify(doc),
            'ttl/30d/export_data/fixture/prod-mc-auth-mgmt-api.json': '{"fixture":true}',
        });
        for (const explicit of [false, true]) {
            const form = explicit && multipartBody({ provider: 'xai' }, { name: 'empty.zip', data: body });
            const res = await upload(h.base, '/api/v1/memory/import/preview', who, form ? form.body : body,
                form ? 'multipart/form-data; boundary=' + form.boundary : 'application/zip');
            assert.equal(res.status, 200, res.text);
            const preview = res.body.import;
            assert.equal(preview.provider, 'grok');
            assert.deepStrictEqual([preview.id, preview.expires_at, preview.items], [null, null, []]);
            assert.deepStrictEqual([preview.summary.conversations, preview.summary.messages, preview.summary.found], [0, 0, 0]);
            assert.equal(preview.summary.files.length, 1, 'auxiliary members do not appear in the preview');
            assert.match(preview.summary.note, /No sentences/);
        }
    }
    assert.equal(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM memory_imports').get()).n), 0);
    assert.equal(Number((await h.db.prepare('SELECT COUNT(*) AS n FROM memory_items').get()).n), 0);
    for (const files of [
        { 'conversations.json': '[]' },
        { 'conversations.json': '{"conversations":[]}' },
        { 'prod-grok-backend.json': '{}' },
        { 'prod-grok-backend.json': '{"conversations":[{"title":"wrong shape"}]}' },
        { 'conversations.json': '[{"chat_messages":[]}]' },
    ]) {
        const res = await upload(h.base, '/api/v1/memory/import/preview?provider=grok', who, makeZip(files));
        assert.equal(res.status, 422, res.text);
    }
});

t.test('Grok dates: wrapped null, wrapped ISO and out-of-range values never lose or invent the time', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const mk = (createTime) => makeZip({
            'prod-grok-backend.json': JSON.stringify([{
                conversation: { id: 'c1', title: 'Dates', create_time: '2026-02-01T09:00:00.000Z' },
                responses: [
                    { response: { sender: 'human', message: 'Please remember that I always deploy on Thursdays.', create_time: createTime } },
                ],
            }]),
        });
        const seenAt = async (value) => {
            const out = await upload(h.base, '/api/v1/memory/import/preview', who, mk(value));
            assert.equal(out.status, 200, out.text);
            return out.body.import.items[0].seen_at;
        };
        assert.equal(await seenAt({ $date: null }), '2026-02-01T09:00:00.000Z', 'wrapped null falls back to the conversation time, not the epoch');
        assert.equal(await seenAt({ $date: '2026-03-04T05:06:07.000Z' }), '2026-03-04T05:06:07.000Z', 'wrapped ISO keeps its time');
        assert.equal(await seenAt({ $date: { $numberLong: '99999999999999999999' } }), '2026-02-01T09:00:00.000Z', 'out-of-range falls back instead of throwing');
        assert.equal(await seenAt({ $date: { $numberLong: 'not-a-number' } }), '2026-02-01T09:00:00.000Z');
    } finally { await h.stop(); }
});

t.test('nested Grok responses (inside the conversation) yield their notes', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const zip = makeZip({
            'prod-grok-backend.json': JSON.stringify([{
                conversation: {
                    id: 'c1', title: 'Deploy habits', create_time: '2026-02-01T09:00:00.000Z',
                    responses: [
                        { response: { sender: 'human', message: 'Please remember that I always deploy on Thursdays.', create_time: { $date: { $numberLong: '1770004800000' } } } },
                    ],
                },
            }]),
        });
        const out = await upload(h.base, '/api/v1/memory/import/preview', who, zip);
        assert.equal(out.status, 200, out.text);
        assert.equal(out.body.import.provider, 'grok');
        assert.equal(out.body.import.items.length, 1, 'the nested human response is a candidate');
    } finally { await h.stop(); }
});

t.test('choosing Grok for a ChatGPT-shaped export is refused, not silently accepted', async () => {
    const h = await getH();
    try {
        const who = userToken(A);
        const zip = multipartBody({ provider: 'grok' }, { name: 'export.zip', data: chatgptExport() });
        const out = await upload(h.base, '/api/v1/memory/import/preview', who, zip.body, `multipart/form-data; boundary=${zip.boundary}`);
        assert.equal(out.status, 422, out.text);
        assert.match(out.text, /[Gg]rok/);
    } finally { await h.stop(); }
});

async function teardown() {
    const errors = [];
    if (sharedStop) {
        const stop = sharedStop;
        sharedStop = null;
        try { await stop(); } catch (err) { errors.push(err); }
    }
    try { await closeSharedDatabase(); } catch (err) { errors.push(err); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'teardown failed');
}
const realExit = process.exit.bind(process);
process.exit = (code) => {
    teardown().then(
        () => realExit(code),
        (err) => {
            const flatten = (e) => (e && Array.isArray(e.errors) && e.errors.length ? e.errors.flatMap(flatten) : [e]);
            const causes = flatten(err);
            console.error(`teardown failed${causes.length > 1 ? ` (${causes.length} cleanup errors)` : ''}:`);
            for (const cause of causes) console.error(cause && cause.stack ? cause.stack : String(cause));
            realExit(code || 1);
        },
    );
};
t.run();
