'use strict';
/**
 * ADR-033: AI's part of an account export and deletion, through the signed POST /internal/events route with a
 * stand-in Network. Ada's console/person sessions and provider credentials go in her export, without the key; her
 * deletion erases them, keeps the free-allowance ledger and the staff-owned catalogues, and leaves Bo's rows. The
 * guard fails when a new table with a person column is neither covered nor exempted with a reason.
 */
const assert = require('assert');
const http = require('http');
const { uncovered, createNetworkSender } = require('openvibe-sdk/account-data');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const fs = require('fs');
const path = require('path');
const { boot, suite, tmpDir } = require('./helpers');
const { TABLES, EXEMPT } = require('../server/account-data');

const t = suite('account-data');
const SECRET = `whsec_${'fixture'.repeat(6)}`;
const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const EXP = 'exp_01JZ0000000000000000000EXP';
const DEL = 'del_01JZ0000000000000000000DEX';
const EXP2 = 'exp_01JZ0000000000000000000EX2';
const DEL2 = 'del_01JZ0000000000000000000DX2';

async function startNetworkStub() {
    const calls = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/oauth/token') return json(200, { access_token: 'tok_ai', token_type: 'Bearer', expires_in: 300 });
            calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') });
            return json(201, {});
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

let sharedStub = null;
let sharedH = null;
const videoDir = tmpDir();
async function getShared() {
    if (!sharedH) {
        sharedStub = await startNetworkStub();
        sharedH = await boot({ env: { AI_EVENTS_SECRET: SECRET, AI_EVENTS_SUBSCRIBE: '0', OV_NETWORK_INTERNAL_URL: sharedStub.url, OV_OAUTH_CLIENT_SECRET: 'ai-secret', AI_VIDEO_ANALYSIS_DIR: videoDir } });
    }
    sharedStub.calls.length = 0;
    return { h: sharedH, stub: sharedStub };
}

const ev = (id, type, payload) => ({ event_id: id, event_type: type, source: 'network', version: 1, timestamp: new Date().toISOString(), payload });

t.test('every table that names a person is covered or exempted with a reason', async () => {
    const { h, stub } = await getShared();
    try {
        const missing = await uncovered(h.db, { tables: TABLES, exempt: { ...EXEMPT, account_data_events: 'the ledger of requests itself: which export and deletion AI applied' } });
        assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
    } finally { }
});

t.test('an export carries the person\'s sessions and credential hints, and a deletion erases them, keeps the ledger, and confirms once', async () => {
    const { h, stub } = await getShared();
    try {
        for (const [subject, name] of [[A, 'ada'], [B, 'bo']]) {
            await h.db.exec('INSERT INTO exchange_compat_presets(owner,name,definition) VALUES ($1,$2,$3)', [subject, 'writer-' + name, JSON.stringify({ name: 'writer-' + name, model: 'openvibe/auto', system: 'Prompt for ' + name })]);
            await h.db.exec('INSERT INTO exchange_key_requests(owner,idempotency_key,request_hash,max_cost_usd) VALUES ($1,$2,$3,1)', [subject, `request-${name}`, `hash-${name}`]);
            await h.db.exec("INSERT INTO console_sessions (id_hash, subject, username, staff, csrf, created_at, expires_at) VALUES ($1, $2, $3, '{}', 'c', '2026-10-01', '2027-10-01')", [`h_${name}`, subject, name]);
            await h.db.exec("INSERT INTO person_sessions (id_hash, subject, username, display_name, created_at, expires_at) VALUES ($1, $2, $3, $4, '2026-10-01', '2027-10-01')", [`p_${name}`, subject, name, name === 'ada' ? 'AdA' : 'Bo']);
            await h.db.exec("INSERT INTO subject_credentials (owner, subject, provider, key_enc, key_hint, models, created_at, updated_at) VALUES ('proj_1', $1, 'openai', 'v1:secret', $2, '{}', '2026-10-01', '2026-10-02')", [subject, `hint-${name}`]);
            await h.db.exec("INSERT INTO session_credentials (owner, subject, provider, label, secret_enc, created_at) VALUES ('self', $1, 'openai', 'browser', 'v1:cookie-secret', '2026-10-01')", [subject]);
            await h.db.exec("INSERT INTO free_allowance_usage (subject, provider, metric, period_start, period_end, free_used, updated_at) VALUES ($1, 'openai', 'input-tokens', 1, 2, 10, '2026-10-01')", [subject]);
            // Plan E5: the free-tier counters are erased with the account (the shared device counter only when its
            // last account goes).
            await h.db.exec("INSERT INTO abuse_daily_usage (subject, day, tokens, updated_at) VALUES ($1, '2026-10-01', 5, '2026-10-01')", [`user:${subject}`]);
            await h.db.exec("INSERT INTO abuse_devices (device_hash, subject, tier_tokens, first_seen, last_seen) VALUES ($1, $2, 1000, '2026-10-01', '2026-10-01')", [`dev_${name}`, subject]);
            await h.db.exec("INSERT INTO routes (key, version, primary_provider, created_by, created_at) VALUES ($1, 1, 'openai', $2, '2026-10-01')", [`route-${name}`, subject]);
        }
        const deliver = async (event) => {
            const body = JSON.stringify({ event, seq: 1 });
            const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            return { status: res.status, json: await res.json().catch(() => null) };
        };

        const r = await deliver(ev('evt_01JZ0000000000000000000E01', 'network.account.export_requested', { export_id: EXP, subject: A }));
        assert.deepStrictEqual([r.status, r.json.outcome], [200, 'exported']);
        const part = stub.calls.find((c) => c.url === `/internal/account-exports/${EXP}/parts`);
        assert.ok(part, 'the part was pushed to Network');
        const files = Object.fromEntries(part.body.files.map((f) => [f.name, f.content]));
        assert.strictEqual(files['exchange-request-presets.json'].length, 1);
        assert.strictEqual(files['exchange-request-presets.json'][0].name, 'writer-ada');
        assert.ok(JSON.stringify(files['exchange-request-presets.json']).includes('Prompt for ada'));
        assert.strictEqual(files['console-sessions.json'].length, 1);
        assert.strictEqual(files['person-sessions.json'].length, 1);
        assert.strictEqual(files['person-sessions.json'][0].display_name, 'AdA');
        assert.strictEqual(files['provider-credentials.json'].length, 1);
        assert.strictEqual(files['provider-credentials.json'][0].key_hint, 'hint-ada');
        assert.strictEqual(files['provider-session-credentials.json'].length, 1);
        assert.strictEqual(files['provider-session-credentials.json'][0].label, 'browser');
        assert.ok(!JSON.stringify(part.body).includes('v1:cookie-secret'), 'the encrypted session cookie is never exported');
        assert.ok(!JSON.stringify(part.body).includes('v1:secret'), 'the encrypted key is never exported');
        assert.ok(!JSON.stringify(part.body).includes(B), 'nobody else\'s rows');
        assert.deepStrictEqual(part.body.files.find((f) => f.name === 'exchange-key-requests.json').content, [{ idempotency_key: 'request-ada', request_hash: 'hash-ada', max_cost_usd: 1 }]);

        const d = await deliver(ev('evt_01JZ0000000000000000000D01', 'network.account.deleted', { deletion_id: DEL, subject: A, aliases: [] }));
        assert.deepStrictEqual([d.status, d.json.outcome], [200, 'erased']);
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM exchange_compat_presets WHERE owner = $1', [A])), 0, 'saved prompts are erased with the owner');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM exchange_compat_presets WHERE owner = $1', [B])), 1, 'another owner retains their preset');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM console_sessions WHERE subject = $1', [A])), 0);
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM exchange_key_requests WHERE owner = $1', [A])), 0, 'request claims are erased with their owner');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM exchange_key_requests WHERE owner = $1', [B])), 1, 'another owner\'s claims remain');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM abuse_devices WHERE subject = $1', [A])), 0, 'the device row goes');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM abuse_daily_usage WHERE subject = $1', [`user:${A}`])), 0, 'the daily counter goes');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM abuse_devices WHERE subject = $1', [B])), 1, "nobody else's device row");
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM person_sessions WHERE subject = $1', [A])), 0);
        assert.strictEqual(await h.db.value('SELECT display_name FROM person_sessions WHERE subject = $1', [B]), 'Bo');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM subject_credentials WHERE subject = $1', [A])), 0);
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM session_credentials WHERE subject = $1', [A])), 0, 'the session cookie is erased');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM free_allowance_usage WHERE subject = $1', [A])), 1, 'the allowance ledger stays');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM routes WHERE created_by = $1', [A])), 1, 'the staff catalogue stays');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM console_sessions WHERE subject = $1', [B])), 1, 'Bo stays');
        const confirmation = stub.calls.find((c) => c.url === `/internal/account-deletions/${DEL}/confirmations`);
        assert.ok(confirmation, 'the confirmation was sent');
        assert.ok(confirmation.body.erased.console_sessions >= 1);
    } finally { }
});

t.test('their runs, quota and module marker go; the spend ledger and the audit trail stay', async () => {
    const { h, stub } = await getShared();
    try {
        for (const [subject, name] of [[A, 'ada'], [B, 'bo']]) {
            await h.db.exec(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, on_behalf_of, input, input_hash, output, created_at)
                VALUES ($1, 'chat', 1, 'succeeded', 'service', 'live', $2, $3, $4, 'answer', '2026-10-01')`,
                [`run_${name}`, JSON.stringify({ type: 'user', id: subject }), `hello ${name}`, `h-${name}`]);
            await h.db.exec("INSERT INTO requests (run_id, operation, provider_key, status, created_at) VALUES ($1, 'chat', 'openai', 'ok', '2026-10-01')", [`run_${name}`]);
            await h.db.exec("INSERT INTO citations (run_id, source_type, title, created_at) VALUES ($1, 'web', 'a source', '2026-10-01')", [`run_${name}`]);
            await h.db.exec("INSERT INTO cache_entries (cache_key, scope, workflow_key, workflow_version, input_hash, privacy, output, run_id, created_at, expires_at) VALUES ($1, 'private', 'chat', 1, $2, 'private', 'cached', $3, '2026-10-01', 1)", [`ck_${name}`, `h-${name}`, `run_${name}`]);
            await h.db.exec("INSERT INTO quotas (scope_type, scope_id, \"window\", max_requests, created_at, updated_at) VALUES ('actor', $1, 'minute', 10, '2026-10-01', '2026-10-01')", [`user:${subject}`]);
            await h.db.exec("INSERT INTO usage_counters (scope_type, scope_id, \"window\", window_start, requests, tokens, cost_usd) VALUES ('actor', $1, 'minute', 1, 2, 30, 0.5)", [`user:${subject}`]);
            await h.db.exec("INSERT INTO audit_log (at, actor, action, target_type, target_id) VALUES ('2026-10-01', $1, 'credential.put', 'credential', 'x')", [subject]);
            await h.db.exec("INSERT INTO ai_module_pushes (subject_id, hash, pushed_at) VALUES ($1, 'hash', '2026-10-01')", [subject]);
        }

        const deliver = async (event) => {
            const body = JSON.stringify({ event, seq: 1 });
            const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            return { status: res.status, json: await res.json().catch(() => null) };
        };

        const r = await deliver(ev('evt_01JZ0000000000000000000E02', 'network.account.export_requested', { export_id: EXP2, subject: A }));
        assert.deepStrictEqual([r.status, r.json.outcome], [200, 'exported']);
        const part = stub.calls.find((c) => c.url === `/internal/account-exports/${EXP2}/parts`);
        const runs = part.body.files.find((f) => f.name === 'runs.json');
        assert.ok(runs, 'runs.json is in the part');
        assert.deepStrictEqual(runs.content.map((x) => x.id), ['run_ada']);
        assert.strictEqual(runs.content[0].input, 'hello ada');

        const d = await deliver(ev('evt_01JZ0000000000000000000D02', 'network.account.deleted', { deletion_id: DEL2, subject: A, aliases: [] }));
        assert.deepStrictEqual([d.status, d.json.outcome], [200, 'erased']);
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM runs WHERE id = $1', ['run_ada'])), 0, 'her run is gone');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM requests WHERE run_id = $1', ['run_ada'])), 0, 'the request under it is gone');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM citations WHERE run_id = $1', ['run_ada'])), 0, 'the citation under it is gone');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM cache_entries WHERE run_id = $1', ['run_ada'])), 0, 'the cached answer is gone');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM quotas WHERE scope_id = $1', [`user:${A}`])), 0, 'her quota is gone');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM ai_module_pushes WHERE subject_id = $1', [A])), 0, 'her module marker is gone');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM usage_counters WHERE scope_id = $1', [`user:${A}`])), 1, 'the spend ledger stays');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM audit_log WHERE actor = $1', [A])), 1, 'the audit trail stays');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM runs WHERE id = $1', ['run_bo'])), 1, 'Bo\'s run stays');
        const confirmation = stub.calls.find((c) => c.url === `/internal/account-deletions/${DEL2}/confirmations`);
        assert.ok(confirmation, 'the confirmation was sent');
        assert.strictEqual(confirmation.body.erased.runs, 1);
        assert.ok(confirmation.body.retained.usage_counters >= 1, 'the kept ledger is counted as retained');
    } finally { }
});

t.test('L36: the person\'s self credentials export without the key, and deletion erases them with their preferences', async () => {
    const { h, stub } = await getShared();
    try {
        const SECRET_KEY = 'sk-self-ada-0123456789LEAK';
        const sealed = `v2:${Buffer.alloc(12).toString('base64')}:${Buffer.alloc(16).toString('base64')}:${Buffer.from(SECRET_KEY).toString('base64')}`;
        await h.db.exec(`INSERT INTO subject_credentials (owner, subject, provider, key_enc, key_hint, models, status, checked_at, last_error, models_count, created_at, updated_at)
            VALUES ('self', $1, 'anthropic', $2, '…LEAK', '{"chat":"m"}', 'ok', '2026-10-31T09:00:00.000Z', NULL, 3, '2026-10-01', '2026-10-02')`, [A, sealed]);
        await h.db.exec(`INSERT INTO ai_person_preferences (subject, preferences, created_at, updated_at)
            VALUES ($1, '{"only_my_keys":true,"free_first":false,"price_ceiling_usd_per_mtok":5,"defaults":{"text":"auto","code":"auto","vision":"auto","image":"auto"}}', '2026-10-01', '2026-10-02')`, [A]);
        const deliver = async (event) => {
            const body = JSON.stringify({ event, seq: 1 });
            const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            return { status: res.status, json: await res.json().catch(() => null) };
        };

        const r = await deliver(ev('evt_01JZ0000000000000000000E03', 'network.account.export_requested', { export_id: 'exp_01JZ0000000000000000000EX3', subject: A }));
        assert.deepStrictEqual([r.status, r.json.outcome], [200, 'exported']);
        const part = stub.calls.find((c) => c.url === '/internal/account-exports/exp_01JZ0000000000000000000EX3/parts');
        const files = Object.fromEntries(part.body.files.map((f) => [f.name, f.content]));
        const cred = files['provider-credentials.json'].find((c) => c.owner === 'self');
        assert.deepStrictEqual([cred.provider, cred.key_hint, cred.status, cred.models_count, cred.checked_at], ['anthropic', '…LEAK', 'ok', 3, '2026-10-31T09:00:00.000Z']);
        assert.ok(!('key_enc' in cred) && !JSON.stringify(part.body).includes(SECRET_KEY), 'the key is never exported');
        assert.strictEqual(files['ai-preferences.json'][0].preferences.includes('only_my_keys'), true, 'the preferences export');

        const d = await deliver(ev('evt_01JZ0000000000000000000D03', 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DX3', subject: A, aliases: [] }));
        assert.deepStrictEqual([d.status, d.json.outcome], [200, 'erased']);
        assert.strictEqual(Number(await h.db.value("SELECT count(*)::int FROM subject_credentials WHERE owner = 'self' AND subject = $1", [A])), 0, 'the self key is erased');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM ai_person_preferences WHERE subject = $1', [A])), 0, 'the preferences are erased');
    } finally { }
});

// 12-24: what a paid run holds of a person's caps names them (spend_task_holds.subject): it goes in their export, and
// their deletion erases it with the rest of their spend rows, never someone else's.
t.test('the holds of their paid runs go in their export and are erased with the account', async () => {
    const { h, stub } = await getShared();
    try {
        for (const [subject, run] of [[A, 'run_hold_ada'], [B, 'run_hold_bo']]) {
            await h.db.exec("INSERT INTO spend_task_holds (run_id, jti, task_ref, subject, service, hold_nano, created_at) VALUES ($1, $2, NULL, $3, 'codes', 1000000000, '2026-12-24T10:00:00.000Z')", [run, `tok_${run}`, subject]);
        }
        const deliver = async (event) => {
            const body = JSON.stringify({ event, seq: 1 });
            const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            return { status: res.status, json: await res.json().catch(() => null) };
        };
        const r = await deliver(ev('evt_01JZ0000000000000000000E04', 'network.account.export_requested', { export_id: 'exp_01JZ0000000000000000000EX4', subject: A }));
        assert.deepStrictEqual([r.status, r.json.outcome], [200, 'exported']);
        const part = stub.calls.find((c) => c.url === '/internal/account-exports/exp_01JZ0000000000000000000EX4/parts');
        const files = Object.fromEntries(part.body.files.map((f) => [f.name, f.content]));
        assert.deepStrictEqual(files['spend-task-holds.json'].map((x) => [x.service, String(x.hold_nano), new Date(x.created_at).toISOString()]), [['codes', '1000000000', '2026-12-24T10:00:00.000Z']], JSON.stringify(files['spend-task-holds.json']));
        assert.ok(!JSON.stringify(part.body).includes(B), 'nobody else\'s rows');

        const d = await deliver(ev('evt_01JZ0000000000000000000D04', 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DX4', subject: A, aliases: [] }));
        assert.deepStrictEqual([d.status, d.json.outcome], [200, 'erased']);
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM spend_task_holds WHERE subject = $1', [A])), 0, 'her holds are erased');
        assert.strictEqual(Number(await h.db.value('SELECT count(*)::int FROM spend_task_holds WHERE subject = $1', [B])), 1, 'Bo\'s stays');
    } finally { }
});

// openvibe-sdk 0.249.0: what a person owns under owner_type 'user' (owner_id) is theirs to read. Their presets, deep
// dives and video analyses go with the account; their batches and receipts are money records and stay. An app's rows
// and Bo's are never touched.
t.test('what they own by owner_id goes in their export; presets, deep dives and video analyses are erased, batches and receipts kept', async () => {
    const { h, stub } = await getShared();
    try {
        const at = '2026-12-24T10:00:00.000Z';
        for (const [type, id, name] of [['user', A, 'ada'], ['user', B, 'bo'], ['app', 'app_01JZ0000000000000000000APP', 'app']]) {
            await h.db.exec('INSERT INTO ai_presets (owner_type, owner_id, name, policy, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)', [type, id, `cheap-${name}`, JSON.stringify({ max_usd: 1 }), at]);
            await h.db.exec("INSERT INTO batches (id, owner_type, owner_id, status, items, created_at, updated_at) VALUES ($1, $2, $3, 'succeeded', 1, $4, $4)", [`bat_${name}`, type, id, at]);
            await h.db.exec("INSERT INTO deep_dives (id, run_id, owner_type, owner_id, question, depth, site_limit, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, 'quick', 3, $6, $6)", [`dd_${name}`, `run_dd_${name}`, type, id, `What does ${name} ask?`, at]);
            await h.db.exec('INSERT INTO video_analyses (id, run_id, owner_type, owner_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)', [`va_${name}`, `run_va_${name}`, type, id, at]);
            await h.db.exec('INSERT INTO ai_receipts (id, run_id, owner_type, owner_id, body, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [`rcpt_${name}`, `run_rc_${name}`, type, id, JSON.stringify({ cost_usd: 0.01 }), at]);
        }
        const deliver = async (event) => {
            const body = JSON.stringify({ event, seq: 1 });
            const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            return { status: res.status, json: await res.json().catch(() => null) };
        };
        const r = await deliver(ev('evt_01JZ0000000000000000000E05', 'network.account.export_requested', { export_id: 'exp_01JZ0000000000000000000EX5', subject: A }));
        assert.deepStrictEqual([r.status, r.json.outcome], [200, 'exported']);
        const part = stub.calls.find((c) => c.url === '/internal/account-exports/exp_01JZ0000000000000000000EX5/parts');
        const files = Object.fromEntries(part.body.files.map((f) => [f.name, f.content]));
        assert.deepStrictEqual(files['exchange-presets.json'].map((x) => x.name), ['cheap-ada']);
        assert.deepStrictEqual(files['batches.json'].map((x) => x.id), ['bat_ada']);
        assert.deepStrictEqual(files['deep-dives.json'].map((x) => [x.id, x.question]), [['dd_ada', 'What does ada ask?']]);
        assert.deepStrictEqual(files['video-analyses.json'].map((x) => x.id), ['va_ada']);
        assert.deepStrictEqual(files['receipts.json'].map((x) => x.id), ['rcpt_ada']);
        assert.ok(!JSON.stringify(part.body).includes(B) && !JSON.stringify(part.body).includes('_bo') && !JSON.stringify(part.body).includes('_app'), 'nobody else\'s rows');

        const d = await deliver(ev('evt_01JZ0000000000000000000D05', 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DX5', subject: A, aliases: [] }));
        assert.deepStrictEqual([d.status, d.json.outcome], [200, 'erased']);
        const count = async (table, id) => Number(await h.db.value(`SELECT count(*)::int FROM ${table} WHERE owner_id = $1`, [id]));
        for (const table of ['ai_presets', 'deep_dives', 'video_analyses']) {
            assert.strictEqual(await count(table, A), 0, `her ${table} are erased`);
            assert.strictEqual(await count(table, B), 1, `Bo's ${table} stay`);
            assert.strictEqual(await count(table, 'app_01JZ0000000000000000000APP'), 1, `the app's ${table} stay`);
        }
        for (const table of ['batches', 'ai_receipts']) assert.strictEqual(await count(table, A), 1, `${table} are money records and stay`);
    } finally { }
});

// What runs as the person in the background, by owner_subject: their search monitors (with the runs, seen rows and Find
// feed things under them), search batches, lists and research, and their Exchange webhooks with the deliveries. All of
// it goes in their export (never a webhook secret) and goes with the account, so no later event is queued for them. A
// project's webhook and Bo's monitor are never touched.
t.test('their search monitors, search work and webhooks go in their export and are erased with the account', async () => {
    const { h, stub } = await getShared();
    try {
        const at = '2026-12-27T10:00:00.000Z';
        const P = 'prj_01JZ0000000000000000000PRJ';
        for (const [owner, name] of [[A, 'ada'], [B, 'bo'], [P, 'prj']]) {
            await h.db.exec(`INSERT INTO exchange_webhook_endpoints (id, owner_subject, url, secret, events, created_at, updated_at)
                VALUES ($1, $2, $3, $4, ARRAY['search.monitor', 'usage']::text[], $5, $5)`, [`whk_${name}`, owner, `https://${name}.example.com/hook`, `whsec_secret_${name}`, at]);
            await h.db.exec(`INSERT INTO exchange_webhook_deliveries (id, endpoint_id, owner_subject, event_id, event_type, payload, status, created_at)
                VALUES ($1, $2, $3, $4, 'usage', '{}', 'pending', $5)`, [`whd_${name}`, `whk_${name}`, owner, `evt_${name}`, at]);
            if (owner === P) continue;
            await h.db.exec(`INSERT INTO search_monitors (id, owner_subject, name, search, interval_s, status, next_run_at, created_at, updated_at)
                VALUES ($1, $2, $3, $4, 3600, 'active', $5, $5, $5)`, [`mon_${name}`, owner, `news-${name}`, JSON.stringify({ query: `what ${name} follows` }), at]);
            await h.db.exec("INSERT INTO search_monitor_runs (id, monitor_id, started_at, status) VALUES ($1, $2, $3, 'ok')", [`monr_${name}`, `mon_${name}`, at]);
            await h.db.exec('INSERT INTO search_monitor_seen (monitor_id, url_key, first_seen) VALUES ($1, $2, $3)', [`mon_${name}`, `https://${name}.example.com/a`, at]);
            await h.db.exec(`INSERT INTO find_feed_things (id, monitor_id, thing_key, facts, sources, first_seen, last_seen, changed_at)
                VALUES ($1, $2, 'k', '{}', '[]', $3, $3, $3)`, [`fthg_${name}`, `mon_${name}`, at]);
            await h.db.exec("INSERT INTO search_batches (id, owner_subject, status, total, created_at, updated_at) VALUES ($1, $2, 'queued', 1, $3, $3)", [`sbat_${name}`, owner, at]);
            await h.db.exec("INSERT INTO search_batch_items (batch_id, idx, custom_id, path, body, status) VALUES ($1, 0, 'one', '/v1/search', $2, 'queued')", [`sbat_${name}`, JSON.stringify({ query: `batch ${name}` })]);
            await h.db.exec("INSERT INTO search_lists (id, owner_subject, status, spec, created_at, updated_at) VALUES ($1, $2, 'verifying', $3, $4, $4)", [`slst_${name}`, owner, JSON.stringify({ query: `list ${name}` }), at]);
            await h.db.exec("INSERT INTO search_list_items (list_id, idx, name, status, data, created_at) VALUES ($1, 0, 'one', 'match', '{}', $2)", [`slst_${name}`, at]);
            await h.db.exec("INSERT INTO search_research (id, owner_subject, status, spec, created_at, updated_at) VALUES ($1, $2, 'searching', $3, $4, $4)", [`sres_${name}`, owner, JSON.stringify({ instructions: `research ${name}` }), at]);
        }
        const deliver = async (event) => {
            const body = JSON.stringify({ event, seq: 1 });
            const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            return { status: res.status, json: await res.json().catch(() => null) };
        };
        const r = await deliver(ev('evt_01JZ0000000000000000000E06', 'network.account.export_requested', { export_id: 'exp_01JZ0000000000000000000EX6', subject: A }));
        assert.deepStrictEqual([r.status, r.json.outcome], [200, 'exported']);
        const part = stub.calls.find((c) => c.url === '/internal/account-exports/exp_01JZ0000000000000000000EX6/parts');
        const files = Object.fromEntries(part.body.files.map((f) => [f.name, f.content]));
        assert.deepStrictEqual(files['search-monitors.json'].map((x) => [x.id, x.name]), [['mon_ada', 'news-ada']]);
        assert.deepStrictEqual(files['exchange-webhooks.json'].map((x) => [x.id, x.url]), [['whk_ada', 'https://ada.example.com/hook']]);
        assert.deepStrictEqual(files['search-batches.json'].map((x) => x.id), ['sbat_ada']);
        assert.deepStrictEqual(files['search-lists.json'].map((x) => x.id), ['slst_ada']);
        assert.deepStrictEqual(files['search-research.json'].map((x) => x.id), ['sres_ada']);
        assert.ok(!JSON.stringify(part.body).includes('whsec_'), 'a webhook secret is never exported');
        assert.ok(!JSON.stringify(part.body).includes('_bo') && !JSON.stringify(part.body).includes('_prj'), 'nobody else\'s rows');
        assert.strictEqual(await h.webhooks.emit({ owner: A, type: 'search.monitor', source: 'before', data: {} }), 1, 'her webhook takes events while the account lives');

        const d = await deliver(ev('evt_01JZ0000000000000000000D06', 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DX6', subject: A, aliases: [] }));
        assert.deepStrictEqual([d.status, d.json.outcome], [200, 'erased']);
        const left = async (sql, id) => Number(await h.db.value(sql, [id]));
        for (const [table, prefix] of [['search_monitors', 'mon'], ['exchange_webhook_endpoints', 'whk'], ['search_batches', 'sbat'], ['search_lists', 'slst'], ['search_research', 'sres']]) {
            assert.strictEqual(await left(`SELECT count(*)::int FROM ${table} WHERE id = $1`, `${prefix}_ada`), 0, `her ${table} are erased`);
            assert.strictEqual(await left(`SELECT count(*)::int FROM ${table} WHERE id = $1`, `${prefix}_bo`), 1, `Bo's ${table} stay`);
        }
        for (const [table, column] of [['search_monitor_runs', 'monitor_id'], ['search_monitor_seen', 'monitor_id'], ['find_feed_things', 'monitor_id']]) {
            assert.strictEqual(await left(`SELECT count(*)::int FROM ${table} WHERE ${column} = $1`, 'mon_ada'), 0, `the ${table} under her monitor go`);
        }
        assert.strictEqual(await left('SELECT count(*)::int FROM search_batch_items WHERE batch_id = $1', 'sbat_ada'), 0);
        assert.strictEqual(await left('SELECT count(*)::int FROM search_list_items WHERE list_id = $1', 'slst_ada'), 0);
        assert.strictEqual(await left('SELECT count(*)::int FROM exchange_webhook_deliveries WHERE owner_subject = $1', A), 0, 'her deliveries go with the webhook');
        assert.strictEqual(await left('SELECT count(*)::int FROM exchange_webhook_endpoints WHERE owner_subject = $1', P), 1, 'a project\'s webhook stays');
        assert.strictEqual(await h.webhooks.emit({ owner: A, type: 'search.monitor', source: 'after', data: {} }), 0, 'nothing is queued for her afterwards');
        assert.strictEqual(await h.webhooks.emit({ owner: B, type: 'search.monitor', source: 'after', data: {} }), 1, 'Bo still gets his');
        const confirmation = stub.calls.find((c) => c.url === '/internal/account-deletions/del_01JZ0000000000000000000DX6/confirmations');
        assert.ok(confirmation, 'the confirmation was sent');
        assert.strictEqual(confirmation.body.erased.search_monitors, 1);
        assert.strictEqual(confirmation.body.erased.exchange_webhook_endpoints, 1);
    } finally { }
});

// A video analysis holds the video's input, transcript, captions, summary and named people, and its keyframes are
// JPEGs in the work directory. Hers go with her account: the one she owns, and the one a service started for her
// (the run names her; the row names no owner). Bo's stays, on disk too.
t.test('her video analyses and their keyframes on disk go with her account; Bo\'s stay', async () => {
    const { h } = await getShared();
    const at = '2026-12-24T10:00:00.000Z';
    const rows = [
        ['run_01JZ0000000000000000000VA1', 'user', A, A],
        ['run_01JZ0000000000000000000VA2', null, null, A],
        ['run_01JZ0000000000000000000VB1', 'user', B, B],
    ];
    for (const [id, ownerType, ownerId, person] of rows) {
        await h.db.exec(`INSERT INTO runs (id, workflow_key, workflow_version, status, requester_type, requester_id, on_behalf_of, input, input_hash, output, created_at)
            VALUES ($1, 'video.analyze', 1, 'succeeded', 'service', 'live', $2, '{}', $1, '{}', $3)`, [id, JSON.stringify({ type: 'user', id: person }), at]);
        await h.db.exec("INSERT INTO run_advisor_uses (id, run_id, seq, words, created_at) VALUES ($1, $2, 1, 5, $3)", [`adv_${id}`, id, at]);
        await h.db.exec(`INSERT INTO video_analyses (id, run_id, owner_type, owner_id, input, report, created_at, updated_at)
            VALUES ($1, $1, $2, $3, $4, $5, $6, $6)`, [id, ownerType, ownerId, JSON.stringify({ media_id: 'med_x' }), JSON.stringify({ summary: 'what was said' }), at]);
        fs.mkdirSync(path.join(videoDir, id), { recursive: true });
        fs.writeFileSync(path.join(videoDir, id, 'frame-000.jpg'), 'jpeg');
    }
    const body = JSON.stringify({ event: ev('evt_01JZ0000000000000000000D07', 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DX7', subject: A, aliases: [] }), seq: 1 });
    const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
    assert.strictEqual((await res.json()).outcome, 'erased');
    const left = (await h.db.many('SELECT id FROM video_analyses WHERE id = ANY($1::text[]) ORDER BY id', [rows.map((r) => r[0])])).map((r) => r.id);
    assert.deepStrictEqual(left, ['run_01JZ0000000000000000000VB1'], 'her analyses are erased, the one a service started for her too');
    const uses = (await h.db.many('SELECT run_id FROM run_advisor_uses WHERE run_id = ANY($1::text[]) ORDER BY run_id', [rows.map((r) => r[0])])).map((r) => r.run_id);
    assert.deepStrictEqual(uses, ['run_01JZ0000000000000000000VB1'], 'the advisor uses on her runs go with them');
    assert.deepStrictEqual(rows.map(([id]) => fs.existsSync(path.join(videoDir, id))), [false, false, true], 'her keyframes are removed from disk, Bo\'s stay');
});

t.test('shutdown', async () => { if (sharedH) await sharedH.stop(); if (sharedStub) await sharedStub.close(); });
t.run();
