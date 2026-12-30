'use strict';
/**
 * Memory M2c: dedupe by meaning, the conflicts, the profile builder and the store's own job.
 *
 * The embeddings and the cheap tier are AI's own test providers: a local HTTP seam (test/helpers.js) that answers
 * the embed route with scripted vectors, so every cosine is exact, and the chat route with a scripted answer.
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { uncovered } = require('openvibe-sdk/account-data');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, request, suite, seamServer, token, privateKey, ISSUER, trimProviders, resetTables } = require('./helpers');
const { TABLES, EXEMPT } = require('../server/account-data');
const { sha256 } = require('../server/util');
const { PROFILE_INTERVAL_MS, PROFILE_ITEMS } = require('../server/memory');
const { createMemoryJobs } = require('../server/memory/jobs');

const t = suite('memory-m2c');
let H = null, seam = null, seamState = null, netStub = null;
// What the boot itself decided, read before any case mutates h.config: the job's settings and each provider's metadata.
let bootJobs = null, bootProviders = null;
let clockNow = Date.now();
const clock = { now: () => clockNow };
const sharedLines = [];
const sharedLog = { log: (...a) => sharedLines.push(a.join(' ')), warn: (...a) => sharedLines.push(a.join(' ')), error: (...a) => sharedLines.push(a.join(' ')) };
const inDrill = (p) => Boolean(p && p.metadata && (p.metadata.fail || p.metadata.drill));
/** Puts every provider that a case left in a drill back to its boot-time metadata (a failed case's restore never ran). */
async function restoreProviders(h) {
    for (const p of await h.registry.listProviders()) {
        if (!inDrill(p)) continue;
        const was = bootProviders && Object.prototype.hasOwnProperty.call(bootProviders, p.key) ? bootProviders[p.key] : {};
        await h.registry.upsertProvider({ key: p.key, metadata: was });
    }
}
async function resetMemory(h) {
    const mem = (await h.db.prepare("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename LIKE 'memory_%'").all()).map((r) => r.tablename);
    await resetTables(h, [...new Set(['runs', 'requests', 'citations', 'cache_entries', 'usage_daily', 'usage_counters', 'event_outbox', 'usage_sample_outbox', ...mem])]);
    const left = await h.db.prepare('SELECT count(*)::int AS n FROM memory_items').get();
    assert.strictEqual(Number(left.n), 0, 'the shared boot starts each case with no memory items');
    await restoreProviders(h);
    assert.deepStrictEqual((await h.registry.listProviders()).filter(inDrill).map((p) => p.key), [], 'the shared boot starts each case with no provider in a drill');
    if (seamState) { seamState.chats = 0; seamState.embeds = 0; seamState.chatBodies.length = 0; delete seamState.verdict; delete seamState.onJudge; }
    sharedLines.length = 0;
    clockNow = Date.now();
}
/** Closes what the shared boot holds; each handle is let go even when its close fails, so a second call closes nothing twice. */
async function teardownShared() {
    const errors = [];
    const h = H, s = seam, n = netStub;
    H = null; seam = null; seamState = null; netStub = null; bootJobs = null; bootProviders = null;
    if (h) { try { await h.stop(); } catch (e) { errors.push(e); } }
    if (s) { try { await s.close(); } catch (e) { errors.push(e); } }
    if (n) { try { await n.close(); } catch (e) { errors.push(e); } }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'memory-m2c teardown failed');
}
async function sharedBoot({ bootImpl = bootWithSeam } = {}) {
    if (!H) {
        let made = null, stub = null, h = null;
        try {
            made = await startSeam();
            stub = await startNetworkStub();
            seam = made.seam; seamState = made.state; netStub = stub;
            h = await bootImpl({ AI_EVENTS_SECRET: SECRET, AI_EVENTS_SUBSCRIBE: '0', OV_NETWORK_INTERNAL_URL: stub.url, OV_OAUTH_CLIENT_SECRET: 'ai-secret' }, made.seam, { clock, log: sharedLog });
            bootJobs = { ...h.config.memoryJobs };
            bootProviders = Object.fromEntries((await h.registry.listProviders()).map((p) => [p.key, p.metadata || {}]));
            H = h;
        } catch (err) {
            // A boot that failed, or one that started but whose snapshot failed, leaves nothing running: the boot is
            // stopped and the seam and the stub it started are closed here; the first error is the one thrown.
            seam = null; seamState = null; netStub = null; bootJobs = null; bootProviders = null;
            if (h) await Promise.resolve().then(() => h.stop()).catch(() => {});
            if (made) await made.seam.close().catch(() => {});
            if (stub) await stub.close().catch(() => {});
            throw err;
        }
    }
    return H;
}
const KEY = 'a'.repeat(64);
const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';
const EXP = 'exp_01JZ0000000000000000000EXP';
const DEL = 'del_01JZ0000000000000000000DEX';
const SECRET = `whsec_${'memory'.repeat(5)}`;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** A person's Network access token (the shape the M2a tests use). */
function userToken(subject, extra = {}) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: ISSUER, sub: subject, subject_id: subject, aud: ['openvibe.network'], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}`, ...extra };
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(claims)}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}

/** A service token that may read the person's memory in the granted scopes (AI's own test token). */
const serviceRead = (extra = {}) => token('codes', ['ai.memory.read'], { extra });
const serviceWrite = (extra = {}) => token('codes', ['ai.memory.write'], { extra });

// ── the scripted vectors ───────────────────────────────────────────────────────────────────────────
// Every vector has the same length (the seam is one embedding model), so every cosine is exact:
// the same meaning 0.995, near each other but disagreeing 0.85, apart 0.
const DIM = 64;
const vec = (parts) => { const v = new Array(DIM).fill(0); parts.forEach((n, i) => { v[i] = n; }); return v; };
const V_DARK = vec([1, 0]);
const V_DARK_SAME = vec([0.995, 0.0995]);
const V_LIGHT = vec([0.85, 0.5268]);
const V_OTHER = vec([0, 1]);
const DARK = 'I prefer dark mode in every editor.';
const DARK_SAME = 'Dark mode is what I like in every editor.';
const LIGHT = 'I always use light mode in my editors.';
const DEPLOY = 'The deploy script lives in tools/deploy.sh.';

/** The notes of the profile test: one vector each, a radian apart, so no two of them are the same meaning. */
function vectorFor(text) {
    const s = String(text);
    if (s.includes('Dark mode is what I like')) return V_DARK_SAME;
    if (s.includes('always use light mode')) return V_LIGHT;
    if (s.includes('prefer dark mode')) return V_DARK;
    const n = /^profile note (\d+)$/.exec(s);
    if (n) {
        // One vector per note, apart from every other: no two of the profile notes are the same meaning.
        const v = new Array(DIM).fill(0);
        v[3 + (Number(n[1]) % (DIM - 3))] = 1;
        return v;
    }
    return V_OTHER;
}

/** The test provider: scripted embeddings, a scripted profile answer and a scripted judgement. */
async function startSeam({ conflict = true } = {}) {
    const state = { chats: 0, embeds: 0, chatBodies: [] };
    const seam = await seamServer(async (body, req) => {
        if (req.url.endsWith('/embeddings')) {
            state.embeds++;
            const inputs = Array.isArray(body.input) ? body.input : [body.input];
            return {
                data: inputs.map((text, index) => ({ index, embedding: vectorFor(String(text)) })),
                model: 'scripted-embed',
                usage: { prompt_tokens: 1, total_tokens: 1 },
            };
        }
        seamState.chats++;
        state.chatBodies.push(body);
        if (body.response_format) {
            if (state.onJudge) await state.onJudge();
            return {
                choices: [{ message: { role: 'assistant', content: JSON.stringify({ conflict: state.verdict === undefined ? conflict : state.verdict, why: 'the two notes cannot both be true' }) } }],
                model: 'scripted-chat',
                usage: { prompt_tokens: 1, completion_tokens: 1 },
            };
        }
        return {
            choices: [{ message: { role: 'assistant', content: 'A shirtless man likes these notes. He is a person.' } }],
            model: 'scripted-chat',
            usage: { prompt_tokens: 1, completion_tokens: 1 },
        };
    });
    return { seam, state };
}

/** A boot whose only provider is the seam: every embedding and every cheap-tier answer is scripted. */
async function bootWithSeam(env = {}, seam, options = {}) {
    const h = await boot({
        ...options,
        env: {
            AI_MEMORY_KEY: KEY, AI_PROVIDER: 'openai', AI_BASE_URL: `${seam.url}/v1`, AI_API_KEY: 'scripted-key',
            AI_MODEL: 'scripted-chat', ...env,
        },
    });
    // The stub provider answers synthetically: it must not stand between the store and the seam.
    await h.registry.upsertProvider({ key: 'stub', status: 'disabled' });
    await trimProviders(h, ['shared', 'local', 'stub']);
    return h;
}

t.test('a failed shared boot closes the seam and the stub it started', async () => {
    assert.equal(H, null, 'this case runs before the shared boot');
    let started = null;
    const broken = async (env, s) => { started = { seam: s, stubUrl: env.OV_NETWORK_INTERNAL_URL }; throw new Error('boot failed'); };
    await assert.rejects(sharedBoot({ bootImpl: broken }), /boot failed/);
    assert.ok(started, 'the broken boot was reached');
    assert.equal(started.seam.server.listening, false, 'the seam of the failed boot is closed');
    await assert.rejects(fetch(`${started.stubUrl}/oauth/token`), 'the network stub of the failed boot is closed');
    assert.deepStrictEqual([H, seam, seamState, netStub, bootJobs, bootProviders], [null, null, null, null, null, null], 'nothing of the failed boot is kept');
});

t.test('a boot whose provider snapshot fails is stopped, and its seam and stub closed', async () => {
    assert.equal(H, null, 'this case runs before the shared boot');
    let started = null, stops = 0;
    // A boot that came up (inert handles, nothing external) and then could not list its providers.
    const fake = {
        config: { memoryJobs: { enabled: false } },
        registry: { listProviders: async () => { throw new Error('snapshot failed'); } },
        stop: async () => { stops++; },
    };
    const upThenSnapshotFails = async (env, s) => { started = { seam: s, stubUrl: env.OV_NETWORK_INTERNAL_URL }; return fake; };
    await assert.rejects(sharedBoot({ bootImpl: upThenSnapshotFails }), /snapshot failed/);
    assert.ok(started, 'the boot was reached');
    assert.equal(stops, 1, 'the boot that came up is stopped once');
    assert.equal(started.seam.server.listening, false, 'the seam is closed');
    await assert.rejects(fetch(`${started.stubUrl}/oauth/token`), 'the network stub is closed');
    assert.deepStrictEqual([H, seam, seamState, netStub, bootJobs, bootProviders], [null, null, null, null, null, null], 'nothing of the failed boot is kept');

    // A stop that fails as well still closes the seam and the stub, and the snapshot's error is the one thrown.
    started = null;
    const stopFails = { ...fake, stop: async () => { stops++; throw new Error('stop failed'); } };
    await assert.rejects(sharedBoot({ bootImpl: async (env, s) => { started = { seam: s, stubUrl: env.OV_NETWORK_INTERNAL_URL }; return stopFails; } }), /snapshot failed/);
    assert.equal(stops, 2, 'the second boot is stopped once too');
    assert.equal(started.seam.server.listening, false, 'the seam is closed after a failed stop');
    await assert.rejects(fetch(`${started.stubUrl}/oauth/token`), 'the network stub is closed after a failed stop');
    assert.equal(H, null);
});

t.test('two paraphrases become one item with two sources, and the split puts them apart again', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    h.config.memoryJobs.enabled = false;
    {
        const who = userToken(A);
        const first = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [{ text: DARK, source: 'cursor' }] } });
        assert.equal(first.status, 200);
        const older = first.body.items[0].id;
        const second = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [{ text: DARK_SAME, source: 'claude-code' }] } });
        assert.equal(second.status, 200);
        const newer = second.body.items[0].id;

        // The two notes say the same thing: one item is left, with both sources.
        const list = await request(h.base, 'GET', '/api/v1/memory/items', { tok: who });
        assert.equal(list.status, 200);
        assert.equal(list.body.items.length, 2, 'both rows are kept, one of them archived');
        const live = list.body.items.find((i) => i.status === 'active');
        const gone = list.body.items.find((i) => i.status === 'archived');
        assert.equal(live.id, newer, 'the newer text wins');
        assert.equal(live.text, DARK_SAME);
        assert.deepStrictEqual(live.sources.sort(), ['claude-code', 'cursor'], 'the item lists both sources');
        assert.equal(gone.id, older);
        assert.equal(gone.merged_into, newer, 'the older id is kept as a merged_into link');
        assert.equal(gone.text, DARK, 'the archived row keeps its own text');

        // The vector is sealed at rest, and it never opens as text.
        const row = await h.db.prepare('SELECT embedding_enc, embedding_model FROM memory_items WHERE owner = ? AND id = ?').get(`user:${A}`, newer);
        assert.match(row.embedding_enc, /^m1:/, 'the embedding is sealed like the text');
        assert.ok(row.embedding_model, 'the model that produced it is named');
        assert.throws(() => h.memory.open(row.embedding_enc, h.memory.aadFor(`user:${A}`, newer, 'user')), /does not open/);
        assert.ok(h.memory.open(row.embedding_enc, `${h.memory.aadFor(`user:${A}`, newer, 'user')}|emb`), 'the vector opens with the |emb AAD');

        // Undo: the person splits them again.
        const split = await request(h.base, 'POST', `/api/v1/memory/items/${newer}/split`, { tok: who, body: {} });
        assert.equal(split.status, 200);
        assert.equal(split.body.split, 1);
        const after = await request(h.base, 'GET', '/api/v1/memory/items', { tok: who });
        assert.equal(after.body.items.filter((i) => i.status === 'active').length, 2, 'both notes are active again');
        const restored = after.body.items.find((i) => i.id === older);
        assert.equal(restored.merged_into, null);
        assert.equal(restored.text, DARK);
        const winner = after.body.items.find((i) => i.id === newer);
        assert.deepStrictEqual(winner.sources, ['claude-code'], 'the winner keeps only its own source again');

        // A service may not split: only the person may.
        const denied = await request(h.base, 'POST', `/api/v1/memory/items/${newer}/split`, { tok: serviceWrite(), body: {} });
        assert.equal(denied.status, 403);
    }
});
t.test('a conflict is marked, hidden from an agent, and the person settles it', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    h.config.memoryJobs.enabled = true;
    {
        const who = userToken(A);
        const made = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [
            { text: DARK, source: 'cursor' }, { text: LIGHT, source: 'claude-code' },
        ] } });
        assert.equal(made.status, 200);
        const ids = made.body.items.map((i) => i.id);
        assert.equal(made.body.items.length, 2);
        assert.ok(made.body.items.every((i) => i.status === 'active'), 'a near pair is not merged');

        // The store's own job judges the pair: one cheap-tier call, on the two notes only.
        const run = await h.memoryJobs.runOnce();
        assert.equal(run.conflicts, 1, `the pair was not marked: ${JSON.stringify(run)}`);
        assert.ok(run.calls <= 1, 'one judgement is enough for this pair');

        const list = await request(h.base, 'GET', '/api/v1/memory/items', { tok: who });
        const pair = list.body.items.filter((i) => ids.includes(i.id));
        assert.equal(pair.length, 2);
        assert.ok(pair.every((i) => i.status === 'conflict'), 'both notes are marked');
        assert.equal(pair[0].conflict_with, pair[1].id, 'the two notes point at each other');
        assert.equal(pair[1].conflict_with, pair[0].id);

        // The judgement saw the two notes and nothing else.
        const judged = seamState.chatBodies.find((b) => b.response_format);
        assert.ok(judged, 'the cheap tier was asked');
        const prompt = judged.messages.map((m) => m.content).join('\n');
        assert.ok(prompt.includes(DARK) && prompt.includes(LIGHT), 'the two notes are in the prompt');
        assert.ok(!prompt.includes(DEPLOY), 'no other note is in the prompt');

        // A conflict never reaches an agent.
        const search = await request(h.base, 'GET', `/api/v1/memory/search?q=mode&scopes=user&on_behalf_of=${A}`, { tok: serviceRead() });
        assert.equal(search.status, 200);
        assert.equal(search.body.items.length, 0, 'a conflict is not shown to an agent');

        // The person settles it: the one they keep is active again, the other one is archived.
        const settled = await request(h.base, 'POST', `/api/v1/memory/items/${ids[0]}/settle`, { tok: who, body: { keep: ids[1] } });
        assert.equal(settled.status, 200);
        assert.equal(settled.body.kept.id, ids[1]);
        assert.equal(settled.body.kept.status, 'active');
        assert.equal(settled.body.archived.id, ids[0]);
        assert.equal(settled.body.archived.status, 'archived');
        const after = await request(h.base, 'GET', `/api/v1/memory/search?q=mode&scopes=user&on_behalf_of=${A}`, { tok: serviceRead() });
        assert.equal(after.body.items.length, 1, `the settled note reaches the agent again: ${after.text}`);
        assert.equal(after.body.items[0].id, ids[1]);

        // Settling two notes that do not conflict is refused.
        const other = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [{ text: DEPLOY }] } });
        const refused = await request(h.base, 'POST', `/api/v1/memory/items/${other.body.items[0].id}/settle`, { tok: who, body: { keep: ids[1] } });
        assert.equal(refused.status, 409);
    }
});

t.test('the profile is built from at most 60 notes, cached by items_hash, once an hour, and is stored as written', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    h.config.memoryJobs.enabled = false;
    {
        const who = userToken(A);
        // One note a second, so "newest first" is a fact and not a tie.
        const base = Date.now() - (PROFILE_ITEMS + 1) * 1000;
        for (let i = 0; i <= PROFILE_ITEMS; i++) {
            const text = `profile note ${i}`;
            const id = `mem_${ids.ulid()}`;
            const at = new Date(base + i * 1000).toISOString();
            await h.db.prepare('INSERT INTO memory_items (id, owner, scope, kind, text_enc, text_mac, source, status, confidence, seen_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
                .run(id, `user:${A}`, 'user', 'fact', h.memory.seal(text, h.memory.aadFor(`user:${A}`, id, 'user')), h.memory.macOf(text), 'person', 'active', 1, at, at, at);
        }

        const first = await request(h.base, 'GET', '/api/v1/memory/profile?scope=user', { tok: who });
        assert.equal(first.status, 200, `profile: ${first.text}`);
        const text = first.body.profile.text;
        assert.ok(text.includes('shirtless') && text.includes('man'), `the profile is stored as written: ${text}`);
        assert.ok(text.length <= 4000, 'the profile is at most about a thousand tokens');

        // The prompt carries the person's own notes only, and at most 60 of them, newest first.
        const prompt = seamState.chatBodies[0].messages.map((m) => m.content).join('\n');
        const notes = prompt.split('\n').filter((l) => l.startsWith('- ('));
        assert.equal(notes.length, PROFILE_ITEMS, `at most 60 notes go to the cheap tier: ${notes.length}`);
        assert.ok(!notes.some((l) => l.endsWith(') profile note 0')), 'the oldest note, the sixty-first, stays out of the prompt');
        assert.ok(notes[0].includes('profile note 60'), 'the newest notes come first');

        // The cache key is the hash of the item MACs of those notes.
        const rows = await h.db.prepare("SELECT text_mac FROM memory_items WHERE owner = ? AND scope = 'user' AND status = 'active' ORDER BY updated_at DESC LIMIT ?").all(`user:${A}`, PROFILE_ITEMS);
        const hash = sha256(rows.map((r) => r.text_mac).sort().join('\n'));
        assert.equal(first.body.profile.items_hash, hash, 'the cache key is the items_hash');

        // The same hash is served from the cache: no second build.
        const again = await request(h.base, 'GET', '/api/v1/memory/profile?scope=user', { tok: who });
        assert.equal(again.body.profile.built_at, first.body.profile.built_at);
        assert.equal(seamState.chats, 1, 'the profile was built once');

        // A new note moves the hash, but the hour holds: the old profile is served.
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [{ text: 'a later note' }] } });
        const within = await request(h.base, 'GET', '/api/v1/memory/profile?scope=user', { tok: who });
        assert.equal(within.body.profile.built_at, first.body.profile.built_at, 'the hour holds');
        assert.equal(seamState.chats, 1, 'no build inside the hour');

        // An hour later the profile is rebuilt, on the platform's budget.
        clockNow += PROFILE_INTERVAL_MS + 1000;
        const rebuilt = await request(h.base, 'GET', '/api/v1/memory/profile?scope=user', { tok: who });
        assert.equal(seamState.chats, 2, 'the profile was rebuilt after the hour');
        assert.notEqual(rebuilt.body.profile.built_at, first.body.profile.built_at);
        assert.notEqual(rebuilt.body.profile.items_hash, first.body.profile.items_hash);
        assert.ok(rebuilt.body.profile.text.includes('shirtless'), 'the rebuilt profile is stored as written too');
    }
});
t.test('the job walks owner by owner, within its caps', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    h.config.memoryJobs.enabled = false;
    {
        const whoA = userToken(A);
        const whoB = userToken(B);
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: whoA, body: { items: [{ text: DARK }] } });
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: whoB, body: { items: [{ text: LIGHT }] } });
        // Rows that never got an embedding (items written before M2c): the job embeds them, within its cap.
        const raw = async (owner, text, at) => {
            const id = `mem_${ids.ulid()}`;
            await h.db.prepare('INSERT INTO memory_items (id, owner, scope, kind, text_enc, text_mac, source, status, confidence, seen_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
                .run(id, owner, 'user', 'fact', h.memory.seal(text, h.memory.aadFor(owner, id, 'user')), h.memory.macOf(text), 'person', 'active', 1, at, at, at);
            return id;
        };
        const at = new Date().toISOString();
        const later = new Date(Date.now() + 1000).toISOString();
        await raw(`user:${A}`, 'raw note one', later);
        await raw(`user:${A}`, 'raw note two', later);
        await raw(`user:${A}`, 'raw note three', later);
        await raw(`user:${B}`, 'raw note of another person', at);

        const run = await createMemoryJobs({ memory: h.memory, config: { memoryJobs: { enabled: true, maxOwners: 1, maxEmbeddings: 1, maxModelCalls: 1 } }, log: sharedLog, registry: h.registry }).runOnce();
        assert.equal(run.owners, 1, 'one owner per run, at most');
        assert.ok(run.embeddings <= 1, `the embedding cap holds: ${run.embeddings}`);
        assert.ok(run.calls <= 1, `the judgement cap holds: ${run.calls}`);
        assert.ok(run.scopes <= 1, 'one scope per owner, at most');
        const embedded = async (owner) => Number(await h.db.value('SELECT count(*)::int FROM memory_items WHERE owner = $1 AND embedding_enc IS NOT NULL', [owner]));
        assert.ok((await embedded(`user:${A}`)) <= 2, 'the cap holds for the owner that was walked');
        assert.equal(await embedded(`user:${B}`), 1, 'the other owner was not touched');
    }
});

t.test('a near pair judged not to conflict is asked again only after one of its notes changed', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    const wasOn = h.config.memoryJobs.enabled;
    h.config.memoryJobs.enabled = true;
    try {
        const who = userToken(A);
        const made = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [
            { text: DARK, source: 'cursor' }, { text: LIGHT, source: 'claude-code' },
        ] } });
        assert.equal(made.status, 200);
        const light = made.body.items.find((i) => i.text === LIGHT).id;
        const judgements = () => seamState.chatBodies.filter((b) => b.response_format).length;

        // An answer with no yes or no is not a verdict: the pair is asked again on the next run.
        seamState.verdict = 'unsure';
        assert.equal((await h.memoryJobs.runOnce()).calls, 1);
        assert.equal((await h.memoryJobs.runOnce()).calls, 1, 'an answer that is not a verdict is asked again');

        seamState.verdict = false;
        const first = await h.memoryJobs.runOnce();
        assert.deepStrictEqual([first.calls, first.conflicts], [1, 0], `the pair is judged once: ${JSON.stringify(first)}`);
        const before = judgements();
        const again = await h.memoryJobs.runOnce();
        assert.equal(again.calls, 0, 'a pair already judged is not asked again');
        assert.equal(judgements(), before, 'no model call for it');
        assert.equal(Number(await h.db.value('SELECT count(*)::int FROM memory_pair_checks WHERE owner = $1', [`user:${A}`])), 1);

        // One note changes: the pair is judged again.
        clockNow += 1000;
        const edited = await request(h.base, 'PATCH', `/api/v1/memory/items/${light}`, { tok: who, body: { text: `${LIGHT} At night too.` } });
        assert.equal(edited.status, 200, JSON.stringify(edited.body));
        const changed = await h.memoryJobs.runOnce();
        assert.equal(changed.calls, 1, `a changed note is judged again: ${JSON.stringify(changed)}`);
        assert.equal((await h.memoryJobs.runOnce()).calls, 0);

        // A note that is deleted takes its judged pairs with it.
        const del = await request(h.base, 'DELETE', `/api/v1/memory/items/${light}`, { tok: who });
        assert.ok([200, 204].includes(del.status), `delete: ${del.status}`);
        await h.memoryJobs.runOnce();
        assert.equal(Number(await h.db.value('SELECT count(*)::int FROM memory_pair_checks WHERE owner = $1', [`user:${A}`])), 0);
    } finally {
        h.config.memoryJobs.enabled = wasOn;
    }
});

t.test('a "no conflict" that comes back after its notes were deleted or erased leaves no row, and a delete takes the pairs', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    const wasOn = h.config.memoryJobs.enabled;
    h.config.memoryJobs.enabled = true;
    const pairs = async () => Number(await h.db.value('SELECT count(*)::int FROM memory_pair_checks WHERE owner = $1', [`user:${A}`]));
    try {
        const who = userToken(A);
        const make = async () => {
            const made = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [
                { text: DARK, source: 'cursor' }, { text: LIGHT, source: 'claude-code' },
            ] } });
            assert.equal(made.status, 200);
            return made.body.items.map((i) => i.id);
        };
        seamState.verdict = false;

        // 1. The person deletes both notes while the model judges them: the verdict that comes back keeps nothing.
        let ids = await make();
        seamState.onJudge = async () => {
            seamState.onJudge = null;
            for (const id of ids) assert.equal((await request(h.base, 'DELETE', `/api/v1/memory/items/${id}`, { tok: who })).status < 300, true);
        };
        assert.equal((await h.memoryJobs.runOnce()).calls, 1);
        assert.equal(await pairs(), 0, 'no judged pair is kept for notes deleted while they were judged');

        // 2. A judged pair goes with its notes when they are deleted, also when they were the person's last notes
        //    (the job never comes back to an owner with no notes), and also by source.
        ids = await make();
        assert.equal((await h.memoryJobs.runOnce()).calls, 1);
        assert.equal(await pairs(), 1);
        for (const id of ids) await request(h.base, 'DELETE', `/api/v1/memory/items/${id}`, { tok: who });
        assert.equal(await pairs(), 0, 'deleting the notes deletes their judged pair');
        ids = await make();
        assert.equal((await h.memoryJobs.runOnce()).calls, 1);
        assert.equal(await pairs(), 1);
        for (const src of ['cursor', 'claude-code']) {
            const r = await request(h.base, 'DELETE', `/api/v1/memory/items?source=${src}`, { tok: who });
            assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body)}`);
        }
        assert.equal(Number(await h.db.value('SELECT count(*)::int FROM memory_items WHERE owner = $1', [`user:${A}`])), 0);
        assert.equal(await pairs(), 0, 'deleting by source deletes the judged pair too');
        // 3. The account is erased while the model judges: nothing of the person is written after the erase.
        ids = await make();
        seamState.onJudge = async () => {
            seamState.onJudge = null;
            const event = { event_id: 'evt_01JZ0000000000000000000D03', event_type: 'network.account.deleted', source: 'network', version: 1, timestamp: new Date().toISOString(),
                payload: { deletion_id: 'del_01JZ0000000000000000000DPC', subject: A, aliases: [] } };
            const body = JSON.stringify({ event, seq: 1 });
            const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            assert.equal((await res.json()).outcome, 'erased');
        };
        assert.equal((await h.memoryJobs.runOnce()).calls, 1);
        assert.equal(Number(await h.db.value('SELECT count(*)::int FROM memory_items WHERE owner = $1', [`user:${A}`])), 0);
        assert.equal(await pairs(), 0, 'an erased account leaves no judged pair behind');

    } finally {
        h.config.memoryJobs.enabled = wasOn;
    }
});

t.test('the job stays off in test mode and in a drill', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    // The boot's own value, read in sharedBoot before any case set it: a default that turned on in test mode goes red here.
    assert.equal(bootJobs.enabled, false, 'the loop is off in test mode');
    h.config.memoryJobs.enabled = false;
    const run = await h.memoryJobs.runOnce();
    assert.equal(run.skipped, 'disabled');
    // A provider in a drill (the stub's fail mode) stops the run as well.
    assert.ok(bootProviders.shared, 'the shared provider is there at boot');
    await h.registry.upsertProvider({ key: 'shared', metadata: { ...bootProviders.shared, fail: 'error' } });
    try {
        const drilled = createMemoryJobs({ memory: h.memory, config: { memoryJobs: { enabled: true } }, log: sharedLog, registry: h.registry });
        const stopped = await drilled.runOnce();
        assert.equal(stopped.skipped, 'drill');
    } finally {
        await h.registry.upsertProvider({ key: 'shared', metadata: bootProviders.shared });
    }
    assert.deepStrictEqual((await h.registry.listProviders()).find((p) => p.key === 'shared').metadata, bootProviders.shared, 'the drill is undone to the boot-time metadata');
});

t.test('a drill a failed case left behind does not reach the next case', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    // A case that failed between its drill and its restore: the provider is still in fail mode.
    await h.registry.upsertProvider({ key: 'shared', metadata: { ...bootProviders.shared, fail: 'error' } });
    await resetMemory(h);
    const run = await createMemoryJobs({ memory: h.memory, config: { memoryJobs: { enabled: true } }, log: sharedLog, registry: h.registry }).runOnce();
    assert.notEqual(run.skipped, 'drill', 'the next case runs the job, not a silent drill skip');
    assert.equal(run.error, null);
});

t.test('account data: the export shows the sources and the links, and the erase removes everything', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    h.config.memoryJobs.enabled = false;
    const stub = netStub;
    stub.calls.length = 0;
    {
        const missing = await uncovered(h.db, { tables: TABLES, exempt: { ...EXEMPT, account_data_events: 'the ledger of requests itself: which export and deletion AI applied' } });
        assert.deepStrictEqual(missing, []);
        const who = userToken(A);
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [{ text: DARK, source: 'cursor' }] } });
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [{ text: DARK_SAME, source: 'claude-code' }] } });
        await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: userToken(B), body: { items: [{ text: 'Bo keeps this note' }] } });

        const deliver = async (event) => {
            const body = JSON.stringify({ event, seq: 1 });
            const res = await fetch(`${h.base}/internal/events`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            return { status: res.status, json: await res.json().catch(() => null) };
        };
        const ev = (id, type, payload) => ({ event_id: id, event_type: type, source: 'network', version: 1, timestamp: new Date().toISOString(), payload });
        const r = await deliver(ev('evt_01JZ0000000000000000000E02', 'network.account.export_requested', { export_id: EXP, subject: A }));
        assert.deepStrictEqual([r.status, r.json.outcome], [200, 'exported']);
        const part = stub.calls.find((c) => c.url === `/internal/account-exports/${EXP}/parts`);
        assert.ok(part, 'the memory export part was pushed');
        const files = Object.fromEntries(part.body.files.map((f) => [f.name, f.content]));
        const exported = files['memory-items.json'];
        assert.ok(exported.some((i) => i.status === 'active' && i.sources.length === 2), 'the export shows the merged item with both sources');
        assert.ok(exported.some((i) => i.status === 'archived' && i.merged_into), 'the export shows the merged_into link');
        assert.ok(!JSON.stringify(part.body).includes('Bo keeps this note'), 'nobody else memory');
        assert.ok(!JSON.stringify(part.body).includes('m1:'), 'the export is decrypted, not sealed');

        const d = await deliver(ev('evt_01JZ0000000000000000000D02', 'network.account.deleted', { deletion_id: DEL, subject: A, aliases: [] }));
        assert.deepStrictEqual([d.status, d.json.outcome], [200, 'erased']);
        assert.equal(Number(await h.db.value('SELECT count(*)::int FROM memory_items WHERE owner = $1', [`user:${A}`])), 0, 'every row of the person is gone');
        assert.equal(Number(await h.db.value('SELECT count(*)::int FROM memory_items WHERE owner = $1', [`user:${B}`])), 1, 'the other person keeps their rows');
    }
});

t.test('no note text reaches the logger, the routes or the job', async () => {
    const h = await sharedBoot();
    await resetMemory(h);
    h.config.memoryJobs.enabled = true;
    const lines = sharedLines;
    lines.length = 0;
    {
        const marker = 'a-very-distinctive-note-that-must-not-be-logged';
        const who = userToken(A);
        const made = await request(h.base, 'POST', '/api/v1/memory/items:batch', { tok: who, body: { items: [{ text: marker }, { text: 'another note about the same thing' }] } });
        assert.equal(made.status, 200);
        await request(h.base, 'GET', '/api/v1/memory/profile?scope=user', { tok: who });
        await h.memoryJobs.runOnce();
        const all = lines.join('\n');
        assert.ok(!all.includes(marker), `the logger saw the note: ${all}`);
        assert.ok(!all.includes('another note about the same thing'), 'the logger saw the second note');
    }
});

t.test('(z) shared boot teardown', async () => {
    const s = seam, n = netStub;
    await teardownShared();
    assert.deepStrictEqual([H, seam, seamState, netStub], [null, null, null, null], 'the teardown lets every handle go');
    assert.equal(s.server.listening, false, 'the seam is closed');
    await assert.rejects(fetch(`${n.url}/oauth/token`), 'the network stub is closed');
    // A second teardown (a repeated (z), or one after a failed close) closes nothing twice and does not reject.
    await teardownShared();
});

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

t.run();
