'use strict';
/**
 * Owner inputs (the owner-setup design of 2026-11-07): every AI provider key and the GPU keys are x-owner-input fields
 * the admin panel's Setup tab lists, with a key page, a line on what to pick there and a test; every field of every AI
 * namespace has a title and a 30+ character description; the code uses the key entered in the panel when there is
 * one and the server's settings file otherwise; the test hook answers in one line and never carries the key, not even
 * when the provider echoes it back; no log line carries a key. A provider key's answer names the saved revision it
 * tested, the provider's authorization result, availability and a staged revision apart (plan 35): a key saved in
 * Setup that does not open is never reported as working because the settings file's key behind it is accepted.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, request, token, suite } = require('./helpers');
const { lintSchema } = require('./lint-schema');
const { providerSecret, sha256 } = require('../server/util');

const t = suite('owner-inputs');
const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const KEK = crypto.randomBytes(32).toString('base64');
const ENV_KEY = 'made-up-env-key-FROM-THE-SETTINGS-FILE-4c1d9e0a7b';
const PANEL_KEY = 'made-up-panel-key-ENTERED-IN-SETUP-NEVER-SHOWN-93ab';
const BAD_KEY = 'made-up-bad-key-THE-PROVIDER-ECHOES-THIS-BACK-5e2f';
const VAST_KEY = 'made-up-vast-key-NEVER-IN-A-LOG-OR-ANSWER-11d0ffee';
const OTHER_KEY = 'made-up-other-provider-key-SAVED-LATER-7a3c55e1';
const SECRETS = [ENV_KEY, PANEL_KEY, BAD_KEY, VAST_KEY, OTHER_KEY];
const cfgTok = token('network', ['ai.config.manage', 'ai.provider.manage', 'ai.usage.read']);
const opsTok = token('network', ['ai.provider.manage']);
const noCap = token('live', ['ai.run.read']);
const owner = { 'X-OV-Subject': OWNER, 'X-OV-Fresh': '1' };
const cfg = (h, method, path, body) => request(h.base, method, path, { tok: cfgTok, body, headers: owner });

const calls = [];
// What Key Test answers instead of its usual answer: 429, 402 (an empty account), 404 (a wrong address), 408 (a
// request timeout), 'timeout' (no answer in time), 'long401' (a long refusal) or 'open' (its model list opens for any
// key, a made-up one too).
let keytestAnswer = null;
// The revision that saved BAD_KEY, the key a later move of the provider locks.
let badAt = null;
/** The providers and marketplaces, faked: a good key is listed, a bad one is refused with the key echoed back. */
async function fakeFetch(url, init = {}) {
    const u = String(url);
    const headers = init.headers || {};
    const auth = String(headers.Authorization || headers.authorization || headers['x-api-key'] || '');
    calls.push({ url: u, auth });
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (u.startsWith('https://keytest.example/v1/models') || u.startsWith('https://keytest-moved.example/v1/models')) {
        if (keytestAnswer === 429) return json(429, { error: { message: 'Rate limit reached for requests' } });
        if (keytestAnswer === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        if (keytestAnswer === 'open') return json(200, { object: 'list', data: [{ id: 'm-1' }, { id: 'm-2' }] });
        if (keytestAnswer === 402) return json(402, { error: { message: 'Insufficient Balance' } });
        if (keytestAnswer === 404) return json(404, { error: { message: 'Not Found' } });
        if (typeof keytestAnswer === 'number') return json(keytestAnswer, { error: { message: 'No such route' } });
        if (keytestAnswer === 'long401') return json(401, { error: { message: `This key cannot be used here. ${'The provider explains its refusal at great length. '.repeat(5)}` } });
        if (auth.endsWith(ENV_KEY) || auth.endsWith(PANEL_KEY)) return json(200, { object: 'list', data: [{ id: 'm-1' }, { id: 'm-2' }] });
        return json(401, { error: { message: `Incorrect API key provided: ${auth.replace(/^Bearer /, '')}. You can find your key at the dashboard.` } });
    }
    if (u === 'https://console.vast.ai/api/v0/users/current/') {
        return auth === `Bearer ${VAST_KEY}` ? json(200, { id: 7, credit: 12.5 }) : json(401, { detail: `bad key ${auth}` });
    }
    return json(404, { error: 'not here' });
}

let h;
const logs = [];
const capture = { log: (...a) => logs.push(a.join(' ')), info: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) };
const consoleLines = [];
const original = { log: console.log, warn: console.warn, error: console.error, info: console.info };

t.test('boot with a KEK, an env key for one provider and an image model', async () => {
    for (const k of Object.keys(original)) console[k] = (...a) => { consoleLines.push(a.join(' ')); original[k](...a); };
    h = await boot({
        env: { OV_CONFIG_KEKS: `k1:${KEK}`, OV_CONFIG_KEK_CURRENT: 'k1', AI_USER_MODULES: 'off', KEYTEST_API_KEY: ENV_KEY, AI_IMAGE_MODEL: 'gpt-image-1' },
        log: capture, fetchImpl: fakeFetch,
    });
    const created = await request(h.base, 'POST', '/api/v1/providers', {
        tok: opsTok,
        body: { key: 'keytest', display_name: 'Key Test', kind: 'openai', status: 'active', base_url: 'https://keytest.example/v1', auth_mode: 'bearer', secret_ref: 'env:KEYTEST_API_KEY', capabilities: ['chat'], timeout_ms: 5000 },
    });
    assert.strictEqual(created.status, 201, created.text);
    // Its two catalogue models: a chat provider with none has no route at all (that case is tested on its own).
    for (const m of ['m-1', 'm-2']) await h.registry.upsertModel({ provider_key: 'keytest', model_key: m, type: 'chat', status: 'active' }, { actor: 'service:test' });
    await h.settings.providerKeys.refresh();
});

t.test('every field of every AI namespace has a title, a 30+ character description and labelled options', async () => {
    const r = await cfg(h, 'GET', '/internal/config');
    assert.strictEqual(r.status, 200, r.text);
    const names = r.body.namespaces.map((n) => n.namespace).sort();
    assert.deepStrictEqual(names, ['ai.accounts', 'ai.decisions', 'ai.exchange', 'ai.gpus', 'ai.provider_keys', 'ai.servers']);
    for (const ns of r.body.namespaces) assert.deepStrictEqual(lintSchema(ns.schema), [], `${ns.namespace}: ${lintSchema(ns.schema).join('; ')}`);
});

t.test('a provider that takes a key is an owner input in the AI providers group, with its key page and a test', async () => {
    const r = await cfg(h, 'GET', '/internal/config/ai.provider_keys');
    const p = r.body.schema.properties;
    const oi = p['keytest.key']['x-owner-input'];
    assert.strictEqual(oi.group, 'ai-providers');
    assert.strictEqual(oi.test, true);
    assert.match(oi.unlocks, /Key Test/);
    assert.match(oi.get_it_how, /key/i);
    assert.strictEqual(p['keytest.key'].title, 'Key Test API key');
    assert.strictEqual(p['keytest.origin']['x-advanced'], true, 'the bound address is an advanced field');
    const ds = p['deepseek.key']['x-owner-input'];
    assert.deepStrictEqual([ds.group, ds.get_it_at], ['ai-providers', 'https://platform.deepseek.com/api_keys']);
    assert.strictEqual(p['stub.key']['x-owner-input'], undefined, 'the stub takes no key');
    assert.strictEqual(p['whisper.key']['x-owner-input'], undefined, 'whisper.cpp takes no key');
    assert.strictEqual(p['shared.key']['x-required-for'], 'Image generation', 'the image model runs on the shared provider: its key is the image key');
    assert.match(p['shared.key']['x-owner-input'].unlocks, /gpt-image-1/);
});

t.test('the GPU keys and the monthly cap are owner inputs in the GPUs group', async () => {
    const r = await cfg(h, 'GET', '/internal/config/ai.gpus');
    const p = r.body.schema.properties;
    assert.deepStrictEqual([p['vast.key']['x-owner-input'].group, p['vast.key']['x-owner-input'].test], ['gpus', true]);
    assert.strictEqual(p['vast.key']['x-owner-input'].get_it_at, 'https://cloud.vast.ai/manage-keys/');
    assert.deepStrictEqual([p['runpod.key']['x-owner-input'].group, p['runpod.key']['x-owner-input'].test], ['gpus', true]);
    assert.strictEqual(p.monthly_cap['x-owner-input'].group, 'gpus');
    assert.strictEqual(p.monthly_cap['x-required-for'], 'Renting GPUs and own endpoints');
    assert.strictEqual(p.monthly_cap['x-unit'], 'nano_usd');
});

t.test('without a key in the panel the provider uses the server settings file, and the test says so', async () => {
    const provider = await h.registry.getProvider('keytest');
    assert.strictEqual(providerSecret(provider, h.env), ENV_KEY);
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.ok, r.body.state, r.body.source], [true, 'connected', 'env']);
    assert.match(r.body.message, /^Key Test accepted the key and lists 2 models\. \(the value from the server's settings file, KEYTEST_API_KEY\)$/);
    assert.ok(!r.body.message.includes('\n'));
    assert.ok(calls.some((c) => c.url === 'https://keytest.example/v1/models' && c.auth === `Bearer ${ENV_KEY}`));
});

t.test('a key entered in the panel wins over the settings file at use time', async () => {
    const put = await cfg(h, 'PUT', '/internal/config/ai.provider_keys/secrets/keytest.key', { value: PANEL_KEY, reason: 'setup' });
    assert.strictEqual(put.status, 200, put.text);
    assert.ok(!put.text.includes(PANEL_KEY));
    const provider = await h.registry.getProvider('keytest');
    assert.strictEqual(providerSecret(provider, h.env), PANEL_KEY, 'the pool now sends the panel key');
    const view = await request(h.base, 'GET', '/api/v1/providers/keytest', { tok: opsTok });
    assert.strictEqual(view.body.credentials || (view.body.provider && view.body.provider.credentials), 'configured');
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.deepStrictEqual([r.body.ok, r.body.state, r.body.source], [true, 'connected', 'vault']);
    assert.ok(calls.some((c) => c.auth === `Bearer ${PANEL_KEY}`), 'the test used the panel key');
    const revision = h.settings.providerKeys.store.revision();
    assert.deepStrictEqual(r.body.tested, { source: 'vault', revision }, 'the answer names the saved revision it tested');
    assert.strictEqual(r.body.authorization, 'accepted');
    assert.deepStrictEqual(r.body.availability, { state: 'available', reason: null });
    assert.deepStrictEqual(r.body.setup, { active_revision: revision, current: { revision, value: 'in_use' }, staged: null });
    assert.ok(r.body.message.endsWith(`Tested the key saved in Setup (revision ${revision}).`), r.body.message);
});

t.test('the tested revision is the one that saved the key: a later revision that leaves it alone, or its address moved and back, does not move it', async () => {
    const store = h.settings.providerKeys.store;
    const savedAt = store.revision();
    const other = await cfg(h, 'PUT', '/internal/config/ai.provider_keys/secrets/deepseek.key', { value: OTHER_KEY, reason: 'another provider' });
    assert.strictEqual(other.status, 200, other.text);
    assert.ok(store.revision() > savedAt, 'another provider\'s key made a new active revision');
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.deepStrictEqual([r.body.ok, r.body.state, r.body.authorization], [true, 'connected', 'accepted']);
    assert.deepStrictEqual(r.body.tested, { source: 'vault', revision: savedAt }, 'the revision that saved the key sent, not the newest one');
    assert.deepStrictEqual(r.body.setup, { active_revision: store.revision(), current: { revision: savedAt, value: 'in_use' }, staged: null });
    assert.ok(r.body.message.endsWith(`Tested the key saved in Setup (revision ${savedAt}).`), r.body.message);

    // Moving the provider locks the saved key; moving it back opens the same saved key again.
    for (const base_url of ['https://keytest-moved.example/v1', 'https://keytest.example/v1']) {
        const moved = await request(h.base, 'PATCH', '/api/v1/providers/keytest', { tok: opsTok, body: { base_url } });
        assert.strictEqual(moved.status, 200, moved.text);
    }
    const reopened = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.deepStrictEqual([reopened.body.ok, reopened.body.source, reopened.body.tested], [true, 'vault', { source: 'vault', revision: savedAt }], reopened.text);
    assert.deepStrictEqual(reopened.body.setup.current, { revision: savedAt, value: 'in_use' });
    assert.ok(reopened.body.setup.active_revision > r.body.setup.active_revision, 'the two moves were revisions of their own');
    const del = await cfg(h, 'DELETE', '/internal/config/ai.provider_keys/secrets/deepseek.key', { reason: 'cleanup' });
    assert.strictEqual(del.status, 200, del.text);
});

t.test('the same key entered again after the provider moved is named by the revision that saved it again, not by the one it was locked in', async () => {
    // The fix the locked line asks for: the provider moved, its saved key stopped opening, the owner enters the very
    // same key again. Its fingerprint is the same, but the value sent is the new revision's, bound to the new address.
    const store = h.settings.providerKeys.store;
    const first = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    const savedAt = first.body.tested.revision;
    assert.ok(Number.isInteger(savedAt), first.text);
    const moved = await request(h.base, 'PATCH', '/api/v1/providers/keytest', { tok: opsTok, body: { base_url: 'https://keytest-moved.example/v1' } });
    assert.strictEqual(moved.status, 200, moved.text);
    let again = null;
    try {
        const locked = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
        assert.deepStrictEqual(locked.body.setup.current, { revision: savedAt, value: 'locked' }, locked.text);
        const put = await cfg(h, 'PUT', '/internal/config/ai.provider_keys/secrets/keytest.key', { value: PANEL_KEY, reason: 'entered again' });
        assert.strictEqual(put.status, 200, put.text);
        again = store.revision();
        assert.ok(again > savedAt);
        const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
        assert.deepStrictEqual([r.body.ok, r.body.state, r.body.authorization], [true, 'connected', 'accepted'], r.text);
        assert.deepStrictEqual(r.body.tested, { source: 'vault', revision: again }, 'the revision that saved the key now sent, not the locked one');
        assert.deepStrictEqual(r.body.setup.current, { revision: again, value: 'in_use' });
        assert.ok(r.body.message.endsWith(`Tested the key saved in Setup (revision ${again}).`), r.body.message);
        assert.ok(calls.some((c) => c.url.startsWith('https://keytest-moved.example/') && c.auth === `Bearer ${PANEL_KEY}`));
    } finally {
        // Moved back, as the later tests expect it.
        await request(h.base, 'PATCH', '/api/v1/providers/keytest', { tok: opsTok, body: { base_url: 'https://keytest.example/v1' } });
    }

    // Moved back, the key entered again (bound to the moved address) is the one locked, and is named so; the older
    // revision whose copy would open here is not what Setup holds.
    const relocked = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.deepStrictEqual([relocked.body.ok, relocked.body.state, relocked.body.setup.current], [false, 'not_working', { revision: again, value: 'locked' }], relocked.text);
});

t.test('a refused key is Not working in one line, and the echoed key never comes back', async () => {
    const put = await cfg(h, 'PUT', '/internal/config/ai.provider_keys/secrets/keytest.key', { value: BAD_KEY, reason: 'a wrong key' });
    assert.strictEqual(put.status, 200, put.text);
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.ok, r.body.state], [false, 'not_working']);
    assert.match(r.body.message, /^Key Test refused the key \(401\): Incorrect API key provided: \[hidden\]/);
    assert.ok(r.body.message.length <= 200 && !r.body.message.includes('\n'));
    assert.ok(!r.text.includes(BAD_KEY) && !r.text.includes(BAD_KEY.slice(0, 12)), 'the answer never carries the key');
    badAt = h.settings.providerKeys.store.revision();
    assert.deepStrictEqual([r.body.tested, r.body.authorization], [{ source: 'vault', revision: badAt }, 'refused']);
});

t.test('a staged revision is named apart: the test still sends the active revision\'s saved key, not the staged one', async () => {
    const store = h.settings.providerKeys.store;
    const active = store.revision();
    const staged = await store.propose({ 'keytest.key': PANEL_KEY }, { merge: true, actor: { type: 'user', id: OWNER }, reason: 'staged, not active' });
    assert.ok(staged.revision > active);
    const sent = calls.length;
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.deepStrictEqual([r.body.ok, r.body.authorization, r.body.tested], [false, 'refused', { source: 'vault', revision: active }]);
    assert.deepStrictEqual(r.body.setup, { active_revision: active, current: { revision: active, value: 'in_use' }, staged: { revision: staged.revision } });
    assert.ok(calls.slice(sent).every((c) => !c.auth.includes(PANEL_KEY)), 'the staged key was never sent');
    assert.match(r.body.message, new RegExp(`Tested the key saved in Setup \\(revision ${active}\\)\\. Revision ${staged.revision} is staged, not in use and not tested\\.$`));
    assert.ok(!r.text.includes(BAD_KEY) && !r.text.includes(PANEL_KEY));
});

t.test('a saved key that does not open is not reported working because the settings file key behind it is accepted', async () => {
    // The owner audit of 12-08: moving the provider locks the key saved in Setup; the code then sends the settings
    // file's key, which the provider accepts, while the saved value itself is never tried.
    const sent = calls.length;
    const moved = await request(h.base, 'PATCH', '/api/v1/providers/keytest', { tok: opsTok, body: { base_url: 'https://keytest-moved.example/v1' } });
    assert.strictEqual(moved.status, 200, moved.text);
    assert.strictEqual(providerSecret(await h.registry.getProvider('keytest'), h.env), ENV_KEY, 'the locked Setup key is not used');
    const revision = badAt;
    assert.ok(h.settings.providerKeys.store.revision() > badAt, 'the move is a revision of its own');
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.ok, r.body.state, r.body.authorization], [false, 'not_working', 'accepted'], 'the provider accepted the file key, Setup\'s key was not tested');
    assert.deepStrictEqual(r.body.tested, { source: 'env', revision: null });
    assert.deepStrictEqual(r.body.setup.current, { revision, value: 'locked' }, 'the locked key is named by the revision that saved it');
    assert.match(r.body.message, /settings file, KEYTEST_API_KEY\) The key saved in Setup \(revision \d+\) does not open, so it was not tested and is not used; enter it again\.$/);
    assert.ok(calls.slice(sent).some((c) => c.url.startsWith('https://keytest-moved.example/') && c.auth === `Bearer ${ENV_KEY}`));
    assert.ok(!calls.slice(sent).some((c) => c.url.startsWith('https://keytest-moved.example/') && (c.auth.includes(BAD_KEY) || c.auth.includes(PANEL_KEY))), 'no saved key went to the new address');
});

t.test('a locked saved key keeps what was tested and its revision together in the Setup line, even beside a long refusal', async () => {
    // Network's Setup keeps only the message, cut at 300 characters: the settings file's name and the locked
    // revision must both survive whole, the provider's own words are what is shortened.
    const revision = badAt;
    keytestAnswer = 'long401';
    let r;
    try { r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { keytestAnswer = null; }
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.ok, r.body.authorization, r.body.tested, r.body.setup.current], [false, 'refused', { source: 'env', revision: null }, { revision, value: 'locked' }]);
    assert.ok(r.body.message.length <= 300, `${r.body.message.length}: ${r.body.message}`);
    assert.match(r.body.message, /^Key Test refused the key \(401\): This key cannot be used here\./);
    assert.ok(r.body.message.includes(`(the value from the server's settings file, KEYTEST_API_KEY) The key saved in Setup (revision ${revision}) does not open`), r.body.message);
});

t.test('a locked saved key stays Not working on Setup\'s dot when the settings file key behind it cannot be checked for free', async () => {
    keytestAnswer = 'open';
    let r;
    try { r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { keytestAnswer = null; }
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.ok, r.body.state, r.body.authorization, r.body.setup.current.value], [false, 'not_working', 'unknown', 'locked'], r.text);
    assert.strictEqual(r.body.ok === true ? 'connected' : 'not_working', 'not_working');
});

t.test('a locked saved key with no settings file key behind it is answered with its revision, not as not set', async () => {
    const revision = badAt;
    const fileKey = h.env.KEYTEST_API_KEY;
    delete h.env.KEYTEST_API_KEY;
    const sent = calls.length;
    let r;
    try { r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { h.env.KEYTEST_API_KEY = fileKey; }
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.ok, r.body.state, r.body.source, r.body.authorization], [false, 'not_working', null, 'unknown']);
    assert.deepStrictEqual(r.body.tested, { source: null, revision: null });
    assert.deepStrictEqual(r.body.setup.current, { revision, value: 'locked' });
    assert.ok(r.body.message.startsWith(`Nothing was tested: the key saved in Setup (revision ${revision}) does not open`), r.body.message);
    assert.strictEqual(calls.length, sent, 'nothing was sent to the provider');
});

t.test('the same key entered again after its provider moved is named by the revision that entered it, not the one the move locked', async () => {
    // 12-22: the same value entered again has the locked entry's fingerprint, and the test named the locked revision
    // (badAt), which it had just called "does not open; enter it again", as the one that saved the value it sent.
    const store = h.settings.providerKeys.store;
    const put = await cfg(h, 'PUT', '/internal/config/ai.provider_keys/secrets/keytest.key', { value: BAD_KEY, reason: 'entered again for the new address' });
    assert.strictEqual(put.status, 200, put.text);
    const enteredAt = store.revision();
    assert.ok(enteredAt > badAt);
    assert.strictEqual(providerSecret(await h.registry.getProvider('keytest'), h.env), BAD_KEY, 'the entry opens at the new address');
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.tested, r.body.setup.current], [{ source: 'vault', revision: enteredAt }, { revision: enteredAt, value: 'in_use' }], r.text);
    assert.ok(r.body.message.includes(`Tested the key saved in Setup (revision ${enteredAt}).`), r.body.message);
    assert.ok(!r.text.includes(BAD_KEY), 'no key in the answer');
});

t.test('removing the panel key falls back to the settings file', async () => {
    const del = await cfg(h, 'DELETE', '/internal/config/ai.provider_keys/secrets/keytest.key', { reason: 'back to env' });
    assert.strictEqual(del.status, 200, del.text);
    assert.strictEqual(providerSecret(await h.registry.getProvider('keytest'), h.env), ENV_KEY);
});

t.test('accepted, refused and unknown stay apart: a timeout, a 408, a 429 or a model list\'s 404 is unknown, neither working nor refused', async () => {
    const cases = [
        [429, /^Key Test is limiting requests right now \(429\)/],
        // A model list that is not there (404) or a request timeout (408) says nothing about the key.
        [404, /^Key Test answered 404: Not Found/],
        [408, /^Key Test answered 408: No such route/],
        ['timeout', /^Key Test it did not answer within 10 seconds\./],
    ];
    for (const [answer, says] of cases) {
        keytestAnswer = answer;
        let r;
        try { r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { keytestAnswer = null; }
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([r.body.ok, r.body.state, r.body.authorization], [false, 'unknown', 'unknown'], `${answer}: ${r.text}`);
        assert.deepStrictEqual(r.body.tested, { source: 'env', revision: null });
        assert.match(r.body.message, says);
        assert.ok(r.body.message.includes('Unknown: the key was neither accepted nor refused.') && !/refused the key/.test(r.body.message), r.body.message);
    }
    keytestAnswer = 'long401';
    let no;
    try { no = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { keytestAnswer = null; }
    assert.deepStrictEqual([no.body.ok, no.body.state, no.body.authorization], [false, 'not_working', 'refused'], 'a refusal is not_working, apart from unknown');
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.deepStrictEqual([r.body.ok, r.body.state, r.body.authorization], [true, 'connected', 'accepted'], 'the same key, answered, is accepted');
    assert.ok(logs.some((line) => /\[config\] test ai\.provider_keys keytest\.key: unknown$/.test(line)), 'the log names the unknown outcome');
});

/** What Network's Setup row shows for a test answer: it keeps only ok (as passed) and the message (setup.js keyRow). */
const setupDot = (body) => (body.ok === true ? 'connected' : 'not_working');

t.test('a key nothing free can check is unknown but keeps ok, so Setup\'s dot (which reads only ok) never shows it Not working', async () => {
    const pool = require('../server/providers/pool-providers');
    const cases = [
        ['open', null, /^Key Test lists 2 models, but to anyone: nothing free tells whether this key works\./],
        [null, 'only a paid call would tell', /^Saved\. Key Test has no free way to check a key: only a paid call would tell\./],
    ];
    for (const [answer, noFreeCheck, says] of cases) {
        keytestAnswer = answer;
        if (noFreeCheck) pool.byKey.set('keytest', { key: 'keytest', no_free_check: noFreeCheck });
        let r;
        try { r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { keytestAnswer = null; pool.byKey.delete('keytest'); }
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([r.body.ok, r.body.state, r.body.authorization, setupDot(r.body)], [true, 'unknown', 'unknown', 'connected'], `${answer || noFreeCheck}: ${r.text}`);
        assert.match(r.body.message, says);
        assert.ok(r.body.message.includes('Unknown: the key was neither accepted nor refused.'), r.body.message);
    }
});

t.test('on a plain model list, 402 is an accepted key on an empty account (Connected) and any other 4xx proves nothing', async () => {
    keytestAnswer = 402;
    let empty;
    try { empty = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { keytestAnswer = null; }
    assert.strictEqual(empty.status, 200, empty.text);
    assert.deepStrictEqual([empty.body.ok, empty.body.state, empty.body.authorization], [true, 'connected', 'accepted'], empty.text);
    assert.match(empty.body.message, /^Key Test accepted the key but says the account has no balance \(402\): Insufficient Balance/);
    assert.ok(!empty.body.message.includes('Unknown'), empty.body.message);
    keytestAnswer = 404;
    let lost;
    try { lost = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { keytestAnswer = null; }
    assert.deepStrictEqual([lost.body.ok, lost.body.state, lost.body.authorization], [false, 'unknown', 'unknown'], `a wrong address checked no key: ${lost.text}`);
    assert.match(lost.body.message, /^Key Test answered 404: Not Found\b.*Unknown: the key was neither accepted nor refused\./);
});

t.test('the saved revision and a staged one are found however long the history: no cap on the walk', async () => {
    const { providerKeyState } = require('../server/owner-inputs');
    const key = 'old.key';
    // 2,500 active-then-superseded revisions that all hold the same saved key (another provider's key moved each time),
    // and 30 proposed ones above them: only the oldest of those, just above the active one, changes this key.
    const active = 2500;
    const rows = [];
    for (let r = 1; r <= active; r++) rows.push({ revision: r, state: r === active ? 'active' : 'superseded', values: { [key]: { redacted: true, fingerprint: 'fp-same' } } });
    for (let r = active + 1; r <= active + 30; r++) rows.push({ revision: r, state: 'proposed', values: {} });
    rows.reverse();
    const pages = [];
    const store = {
        revision: () => active,
        secretMarker: async () => ({ fingerprint: 'fp-same' }),
        history: async ({ limit = 20, before = null } = {}) => {
            pages.push(limit);
            const n = Math.min(200, Math.max(1, limit));
            return rows.filter((s) => before == null || s.revision < before).slice(0, n);
        },
        changes: async (values, { revision }) => (revision === active + 1 ? [key] : ['other.key']),
    };
    const state = await providerKeyState({ store, key, provider: { key: 'old', status: 'active' }, own: 'the-opened-value' });
    assert.strictEqual(state.revision, 1, 'the revision that saved the key, 2,500 rows back');
    assert.deepStrictEqual(state.staged, { revision: active + 1 }, 'the staged change 30 rows down');
    assert.ok(pages.every((l) => l <= 200), 'every page within what the store serves');

    // A store that answers the same page again ends the walk instead of looping.
    const stuck = { ...store, history: async () => rows.slice(0, 5) };
    const again = await providerKeyState({ store: stuck, key, provider: { key: 'old', status: 'active' }, own: 'the-opened-value' });
    assert.strictEqual(again.staged, null);
});

t.test('a chat provider with no catalogue model has no route; a search engine or a voice provider is reached without one', async () => {
    const { providerKeyState } = require('../server/owner-inputs');
    const pool = { health: async () => ({ state: 'closed', circuits: [] }) };
    const registry = { listModels: async () => [] };
    const of = async (provider) => (await providerKeyState({ store: null, key: `${provider.key}.key`, provider, own: null, pool, registry })).availability;
    assert.deepStrictEqual(await of({ key: 'deepseek', kind: 'openai', status: 'active' }),
        { state: 'unavailable', reason: 'no route: it has no model in the catalogue yet; sync its model list' });
    assert.strictEqual((await of({ key: 'claude', kind: 'anthropic', status: 'active' })).state, 'unavailable');
    assert.deepStrictEqual(await of({ key: 'parallel', kind: 'http', status: 'active', metadata: { search_adapters: ['parallel'] } }), { state: 'available', reason: null });
    assert.deepStrictEqual(await of({ key: 'polly', kind: 'polly', status: 'active' }), { state: 'available', reason: null });
    const report = require('../server/owner-inputs').providerKeyReport('DeepSeek', { ok: true, authorization: 'accepted', source: 'env',
        state: { active: 1, revision: null, saved: 'not_saved', staged: null, availability: await of({ key: 'deepseek', kind: 'openai', status: 'active' }) } });
    assert.ok(report.line.endsWith('Routing skips DeepSeek now: no route: it has no model in the catalogue yet; sync its model list.'), report.line);
});

t.test('availability is shown apart from the key: a turned-off provider whose key works is still skipped by routing', async () => {
    await h.registry.upsertProvider({ key: 'keytest', status: 'disabled' }, { actor: 'service:test', origin: 'admin' });
    const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    assert.deepStrictEqual([r.body.ok, r.body.authorization, r.body.setup.current.value], [true, 'accepted', 'not_saved']);
    assert.deepStrictEqual(r.body.availability, { state: 'unavailable', reason: 'it is disabled in the provider list' });
    assert.ok(r.body.message.endsWith('Routing skips Key Test now: it is disabled in the provider list.'), r.body.message);
    await h.registry.upsertProvider({ key: 'keytest', status: 'active' }, { actor: 'service:test', origin: 'admin' });
});

t.test('a key check\'s 408 is unknown, not accepted; its incomplete question\'s 400 is the key getting past the check', async () => {
    const { testProviderKey } = require('../server/owner-inputs');
    const provider = { key: 'kc-only', display_name: 'KC Only', kind: 'http', base_url: 'https://kc.example', metadata: { key_check: { url: 'https://kc.example/check', refused: [401, 403] } } };
    const answering = (status) => async () => new Response(JSON.stringify({ error: { message: 'about the request' } }), { status, headers: { 'Content-Type': 'application/json' } });
    const timeout = await testProviderKey(provider, 'made-up-kc-key-0000', { fetchImpl: answering(408), env: {} });
    assert.deepStrictEqual([timeout.ok, timeout.authorization], [false, 'unknown'], JSON.stringify(timeout));
    const incomplete = await testProviderKey(provider, 'made-up-kc-key-0000', { fetchImpl: answering(400), env: {} });
    assert.deepStrictEqual([incomplete.ok, incomplete.authorization], [true, 'accepted']);
    const refusal = await testProviderKey(provider, 'made-up-kc-key-0000', { fetchImpl: answering(401), env: {} });
    assert.deepStrictEqual([refusal.ok, refusal.authorization], [false, 'refused']);
});

t.test('the tested revision is never one that did not save the key: when the history cannot be read it is unknown', async () => {
    const { providerKeyState, providerKeyReport } = require('../server/owner-inputs');
    const KEY = 'mem.key';
    /** An in-memory ai.provider_keys store: revisions 1..active in effect, the key's fingerprint at each. */
    const memStore = (active, printAt, { fails = false } = {}) => {
        const rows = [];
        for (let rev = active; rev >= 1; rev--) {
            const f = printAt(rev);
            rows.push({ revision: rev, state: rev === active ? 'active' : 'superseded', values: f ? { [KEY]: { redacted: true, fingerprint: f } } : {} });
        }
        return {
            revision: () => active,
            secretMarker: async () => ({ redacted: true, fingerprint: printAt(active) }),
            history: async ({ limit = 20, before = null } = {}) => {
                if (fails) throw new Error('the history could not be read');
                return rows.filter((r) => before == null || r.revision < before).slice(0, Math.min(200, limit));
            },
            changes: async () => [],
        };
    };
    const provider = { key: 'mem', status: 'active' };
    const stateOf = (store) => providerKeyState({ store, key: KEY, provider, own: 'the opened saved value' });

    // Saved at revision 1 and left alone through 2002: the whole history is walked (no cap), so revision 1.
    const long = await stateOf(memStore(2002, () => 'fp-a'));
    assert.deepStrictEqual([long.active, long.revision, long.saved], [2002, 1, 'in_use']);
    // The history cannot be read: unknown, not the active revision (which never saved it).
    const unread = await stateOf(memStore(2002, (rev) => (rev >= 7 ? 'fp-b' : 'fp-a'), { fails: true }));
    assert.deepStrictEqual([unread.active, unread.revision], [2002, null]);
    // A history read that answers no list is unread too, never the start of the history.
    const garbled = memStore(2002, (rev) => (rev >= 7 ? 'fp-b' : 'fp-a'));
    const notAList = await stateOf({ ...garbled, history: async (o = {}) => (o.before === 2003 ? garbled.history(o) : { rows: [] }) });
    assert.deepStrictEqual([notAList.active, notAList.revision], [2002, null]);
    // A sealed store whose marker cannot be read cannot tell the envelope sent from an older one with the same
    // fingerprint (a key entered again after a move), so it names no revision either.
    const blindStore = { ...memStore(9, () => 'fp-a'), sealed: true, secretMarker: async () => { throw new Error('the marker could not be read'); } };
    const blindState = await stateOf(blindStore);
    assert.deepStrictEqual([blindState.revision, blindState.saved], [null, 'in_use']);
    // Within the read, the origin is established: where the value changed, or the start of the history.
    assert.strictEqual((await stateOf(memStore(2002, (rev) => (rev >= 1500 ? 'fp-b' : 'fp-a')))).revision, 1500);
    assert.strictEqual((await stateOf(memStore(300, () => 'fp-a'))).revision, 1);

    // The same value across another address (12-22): the entry the move locked is not the one sent. A sealed store,
    // as in production: the marker names the address the value held now is sealed to. addresses: the address at each
    // revision; locked: the revisions where the key did not open.
    const moving = (active, addressAt, locked, { unread = false } = {}) => ({
        ...memStore(active, () => 'fp-a'),
        sealed: true,
        secretMarker: async () => ({ redacted: true, fingerprint: 'fp-a', bound_to: addressAt(active) }),
        history: async ({ limit = 20, before = null } = {}) => {
            const rows = [];
            for (let rev = active; rev >= 1; rev--) rows.push({ revision: rev, state: rev === active ? 'active' : 'superseded', values: { [KEY]: { redacted: true, fingerprint: 'fp-a' }, 'mem.origin': addressAt(rev) } });
            return rows.filter((r) => before == null || r.revision < before).slice(0, Math.min(200, limit));
        },
        changes: async (_values, { revision }) => {
            if (unread) throw new Error('that revision could not be read');
            return locked.includes(revision) ? [KEY] : [];
        },
    });
    const A = 'https://a.example';
    const B = 'https://b.example';
    // Entered at 3 for A, moved to B at 4 (locked), entered again at 6: revision 6.
    assert.strictEqual((await stateOf(moving(7, (rev) => (rev >= 4 ? B : A), [4, 5]))).revision, 6);
    // Entered again at the move itself: that revision.
    assert.strictEqual((await stateOf(moving(7, (rev) => (rev >= 4 ? B : A), []))).revision, 4);
    // Moved to B at 4 (locked) and back to A at 6: the entry of revision 1 is the one sent again.
    assert.strictEqual((await stateOf(moving(7, (rev) => (rev === 4 || rev === 5 ? B : A), [4, 5]))).revision, 1);
    // Entered for A at 1, moved to B (2) and back to A (3) with the key still locked, entered again at 5: revision 5.
    assert.strictEqual((await stateOf(moving(6, (rev) => (rev === 2 ? B : A), [2, 3, 4]))).revision, 5);
    // Which revisions opened it cannot be read: unknown, never the locked entry.
    assert.strictEqual((await stateOf(moving(7, (rev) => (rev >= 4 ? B : A), [4, 5], { unread: true }))).revision, null);

    // The proposed revisions cannot be read: whether one is staged is unknown, never "nothing staged" (12-22).
    for (const broken of [{ history: 'staged' }, { changes: true }]) {
        const base = memStore(300, () => 'fp-a');
        const store = {
            ...base,
            // The staged read asks for the newest revisions (no `before`); the saved revision's read pages with it.
            history: async (o = {}) => { if (broken.history && o.before == null) throw new Error('the settings table could not be read'); return base.history(o); },
            ...(broken.changes ? { history: async (o = {}) => (o.before == null ? [{ revision: 301, state: 'proposed', values: {} }] : base.history(o)), changes: async () => { throw new Error('that revision could not be read'); } } : {}),
        };
        const st = await stateOf(store);
        assert.deepStrictEqual([st.revision, st.staged], [1, { revision: null, unknown: true }], JSON.stringify(broken));
        const said = providerKeyReport('Mem', { ok: true, authorization: 'accepted', source: 'vault', state: st });
        assert.deepStrictEqual(said.fields.setup.staged, { revision: null, unknown: true });
        assert.ok(said.lines.includes('Whether a revision is staged could not be read; only the active one was tested.'), said.line);
    }

    // Unknown is reported as such: the saved key was the one tested, under no revision.
    const report = providerKeyReport('Mem', { ok: true, authorization: 'accepted', source: 'vault', state: unread });
    assert.deepStrictEqual(report.fields.tested, { source: 'vault', revision: null });
    assert.deepStrictEqual(report.fields.setup.current, { revision: null, value: 'in_use' });
    assert.strictEqual(report.lines[0], 'Tested the key saved in Setup; the revision that saved it is unknown.');
    assert.ok(!/revision \d/.test(report.line), report.line);
});

t.test('one paused model leaves the provider limited, not unavailable; health that cannot be read stays unknown', async () => {
    for (const m of ['m-1', 'm-2']) await h.registry.upsertModel({ provider_key: 'keytest', model_key: m, type: 'chat', status: 'active' }, { actor: 'service:test' });
    // m-1's own circuit is open under the key in use now; m-2 has none, so routing still sends it work.
    await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
        VALUES ('keytest', 'm-1', 'open', 'transient', 3, ?, ?, 0, ?, 'timed out')`).run(Date.now(), Date.now() + 3600000, sha256(ENV_KEY));
    try {
        const r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.availability.state, 'limited', JSON.stringify(r.body.availability));
        assert.match(r.body.availability.reason, /^1 of 2 models paused \(m-1\): /);
        assert.match(r.body.message, /Routing uses only part of Key Test now: 1 of 2 models paused \(m-1\): .+\.$/);
        assert.deepStrictEqual([r.body.ok, r.body.authorization], [true, 'accepted'], 'the key itself is apart from availability');

        await h.registry.upsertModel({ provider_key: 'keytest', model_key: 'm-2', status: 'disabled' }, { actor: 'service:test' });
        const all = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
        assert.strictEqual(all.body.availability.state, 'unavailable', 'every eligible model is paused');

        const real = h.pool.health;
        h.pool.health = async () => { throw new Error('the health table could not be read'); };
        let unread;
        try { unread = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { h.pool.health = real; }
        assert.deepStrictEqual(unread.body.availability, { state: 'unknown', reason: 'its health could not be read' });
        assert.ok(unread.body.message.endsWith('Whether routing can use Key Test now is unknown: its health could not be read.'), unread.body.message);
    } finally {
        await h.db.prepare("DELETE FROM provider_circuits WHERE provider_key = 'keytest'").run();
        await h.db.prepare("DELETE FROM provider_health WHERE provider_key = 'keytest'").run();
    }
});

t.test('only turned-off or withdrawn models leave no route, and a health state routing does not name is unknown, never available', async () => {
    const test = () => cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key');
    const none = { state: 'unavailable', reason: 'no route: none of its 2 models is turned on and still offered' };
    try {
        // m-2 is turned off already; turning m-1 off leaves no model routing may use.
        await h.registry.upsertModel({ provider_key: 'keytest', model_key: 'm-1', status: 'disabled' }, { actor: 'service:test' });
        const off = await test();
        assert.deepStrictEqual(off.body.availability, none, off.text);
        assert.ok(off.body.message.endsWith(`Routing skips Key Test now: ${none.reason}.`), off.body.message);
        assert.deepStrictEqual([off.body.ok, off.body.authorization], [true, 'accepted'], 'the key itself is apart from availability');

        // Turned on but withdrawn by the provider (missing from its list): routing skips it as model_gone.
        await h.registry.upsertModel({ provider_key: 'keytest', model_key: 'm-1', status: 'active', metadata: { missing_since: '2026-12-01T00:00:00.000Z' } }, { actor: 'service:test' });
        assert.deepStrictEqual((await test()).body.availability, none);

        await h.registry.upsertModel({ provider_key: 'keytest', model_key: 'm-1', status: 'active', metadata: {} }, { actor: 'service:test' });
        // A provider-wide row in a state routing does not name.
        await h.db.prepare("INSERT INTO provider_health (provider_key, state, consecutive_failures) VALUES ('keytest', 'unavailable', 0)").run();
        const legacy = await test();
        assert.deepStrictEqual(legacy.body.availability, { state: 'unknown', reason: 'its health reads "unavailable", which routing does not name' }, legacy.text);
        assert.ok(legacy.body.message.endsWith('Whether routing can use Key Test now is unknown: its health reads "unavailable", which routing does not name.'), legacy.body.message);
        await h.db.prepare("DELETE FROM provider_health WHERE provider_key = 'keytest'").run();

        // The model's own circuit in such a state.
        await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
            VALUES ('keytest', 'm-1', 'unavailable', NULL, 0, NULL, NULL, 0, ?, NULL)`).run(sha256(ENV_KEY));
        const circuit = await test();
        assert.deepStrictEqual(circuit.body.availability, { state: 'unknown', reason: 'its health reads "unavailable", which routing does not name' }, circuit.text);
    } finally {
        await h.db.prepare("DELETE FROM provider_circuits WHERE provider_key = 'keytest'").run();
        await h.db.prepare("DELETE FROM provider_health WHERE provider_key = 'keytest'").run();
    }
});

t.test('a GPU key is tested with a read-only account call; an unset one is 409 config.not_set', async () => {
    const none = await cfg(h, 'POST', '/internal/config/ai.gpus/test/runpod.key');
    assert.deepStrictEqual([none.status, none.body.code], [409, 'config.not_set'], 'as Shared 4.125.0\'s hook: nothing to test');
    const put = await cfg(h, 'PUT', '/internal/config/ai.gpus/secrets/vast.key', { value: VAST_KEY, reason: 'setup' });
    assert.strictEqual(put.status, 200, put.text);
    const r = await cfg(h, 'POST', '/internal/config/ai.gpus/test/vast.key');
    assert.deepStrictEqual([r.body.ok, r.body.state], [true, 'connected']);
    assert.strictEqual(r.body.message, 'Vast.ai accepted the key. The account has $12.50 of credit.');
    assert.ok(!calls.some((c) => /\/asks\/|\/bundles|DELETE/.test(c.url)), 'nothing was searched, rented or given back');
});

t.test('when whether a key is saved in Setup cannot be read, the settings file key is not tested in its place', async () => {
    // Review of 33d7281b, point 5: a failed marker read counted a possibly locked saved key as not saved.
    const store = h.settings.providerKeys.store;
    const marker = store.secretMarker;
    const sent = calls.length;
    store.secretMarker = async () => { throw new Error('the settings table could not be read'); };
    let r;
    try { r = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/keytest.key'); } finally { store.secretMarker = marker; }
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([r.body.ok, r.body.state, r.body.source, r.body.authorization], [false, 'unknown', null, 'unknown'], r.text);
    assert.deepStrictEqual([r.body.tested, r.body.setup.current], [{ source: null, revision: null }, { revision: null, value: 'unknown' }]);
    assert.match(r.body.message, /^Whether a key is saved in Setup could not be read, so nothing was tested; test again\./);
    assert.ok(!calls.slice(sent).some((c) => c.url.startsWith('https://keytest.example/')), 'nothing was sent to the provider');
    // The rule that a key nothing free can check keeps ok true never reaches an unread Setup key: whatever the
    // settings file key behind it answered, the Setup dot (it reads only ok) must not show it working.
    const { providerKeyReport } = require('../server/owner-inputs');
    const blind = providerKeyReport('Key Test', { ok: true, unproven: true, source: 'env', state: { active: 1, revision: null, saved: 'unknown', staged: null, availability: { state: 'available', reason: null } } });
    assert.deepStrictEqual([blind.ok, blind.state], [false, 'unknown']);
});

t.test('a search provider\'s availability counts its paused search engine, not only its models', async () => {
    // Review of 33d7281b, point 6: a failed search pauses automatic search on that engine for a minute.
    const { providerKeyState } = require('../server/owner-inputs');
    const provider = { key: 'exa', status: 'active', capabilities: ['web-search'], metadata: { search_adapters: ['exa'] } };
    const pool = { health: async () => ({ state: 'closed', circuits: [] }) };
    const registry = { listModels: async () => [] };
    const store = { revision: () => 1, secretMarker: async () => null, history: async () => [], changes: async () => [] };
    const until = Date.parse('2026-12-22T10:01:00.000Z');
    const stateWith = (search) => providerKeyState({ store, key: 'exa.key', provider, own: null, pool, registry, search });
    assert.deepStrictEqual((await stateWith({ paused: async () => [] })).availability, { state: 'available', reason: null });
    assert.deepStrictEqual((await stateWith({ paused: async (ids) => ids.map((engine) => ({ engine, until })) })).availability,
        { state: 'unavailable', reason: 'paused: automatic search skips exa after a failed search until 2026-12-22T10:01:00.000Z' });
    // A provider that also chats is only partly paused.
    const both = await providerKeyState({ store, key: 'exa.key', provider: { ...provider, capabilities: ['chat', 'web-search'] }, own: null, pool, registry, search: { paused: async (ids) => ids.map((engine) => ({ engine, until })) } });
    assert.strictEqual(both.availability.state, 'limited');
});

t.test('the test hook is guarded and only answers for keys that have a test', async () => {
    const r = await request(h.base, 'POST', '/internal/config/ai.provider_keys/test/keytest.key', { tok: noCap, headers: owner });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'capability.denied']);
    const none = await cfg(h, 'POST', '/internal/config/ai.provider_keys/test/stub.key');
    assert.deepStrictEqual([none.status, none.body.code], [404, 'config.test_not_found']);
    const cap = await cfg(h, 'POST', '/internal/config/ai.gpus/test/monthly_cap');
    assert.strictEqual(cap.status, 404);
});

t.test('no log line, console line or audit row carries a key', async () => {
    for (const k of Object.keys(original)) console[k] = original[k];
    const audit = JSON.stringify(await h.db.prepare('SELECT * FROM audit_log').all());
    for (const s of SECRETS) {
        assert.ok(logs.every((line) => !line.includes(s)), `a log line carries ${s.slice(0, 16)}…`);
        assert.ok(consoleLines.every((line) => !line.includes(s)), `a console line carries ${s.slice(0, 16)}…`);
        assert.ok(!audit.includes(s), 'the audit carries a key');
    }
    assert.ok(logs.some((line) => /\[config\] test ai\.provider_keys keytest\.key: not working/.test(line)), 'the test outcome is logged, without the key');
    await h.stop();
});

(async () => {
    await t.run();
})().catch((err) => { console.error(err); process.exit(1); });
