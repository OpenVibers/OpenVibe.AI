'use strict';
// Which side of a company's training switch our account is on (metadata.account_training): Google's Gemini API paid
// tier, recorded with what was seen on 2026-12-13, and the AWS AI services opt-out policy, not checked yet. The list of
// AI companies and the Exchange catalog say "does not train" only from a reading with proof, a page and a day at most
// 90 days old; anything else (no proof, a future day, a clock moved past 90 days, a broken field) says it may train.
// Rows made before the field get it from the seed; a reading the owner recorded later stays.
const assert = require('assert');
const { boot, request, suite, token } = require('./helpers');
const { accountTraining, MAX_AGE_DAYS } = require('../server/providers/account-training');
const { companiesFrom } = require('../server/companies');
const { shownPolicyOf } = require('../server/exchange/catalog');
const pool = require('../server/providers/pool-providers');
const poolSeed = require('../server/providers/pool-seed');

const t = suite('ai-account-training');
const DAY = 86400000;
const NOW = Date.parse('2026-12-24T08:00:00Z');
let now = NOW;
let h;

const geminiRow = (extra = {}) => ({ ...poolSeed.recordOf(pool.byKey.get('gemini')), status: 'active', auth_mode: 'none', ...extra });
const google = (list) => list.find((c) => c.company === 'Google');

t.test('a reading counts only with proof, an https page and a day at most 90 days old', () => {
    const g = geminiRow();
    assert.deepStrictEqual(accountTraining(g, NOW), {
        switch: 'on the Gemini API paid tier', on: true, trains: false, checked_on: '2026-12-13',
        proof: pool.GEMINI_ACCOUNT.proof, source: 'https://ai.google.dev/gemini-api/terms#data-use-paid',
    });
    const at = (a, when = NOW) => accountTraining({ metadata: { account_training: { ...pool.GEMINI_ACCOUNT, ...a } } }, when);
    assert.deepStrictEqual([at({ on: false }).on, at({ on: false }).trains], [false, true], 'not on the paid tier: it trains');
    for (const [why, a] of [['no proof', { proof: ' ' }], ['no page', { source: 'http://ai.google.dev/terms' }], ['no day', { checked: null }],
        ['a broken day', { checked: '13/12/2026' }], ['a future day', { checked: '2027-01-30' }], ['not a yes or no', { on: 'yes' }]]) {
        assert.deepStrictEqual([at(a).on, at(a).trains, at(a).checked_on, at(a).proof], [null, true, null, null], why);
    }
    const checked = Date.parse('2026-12-13T00:00:00Z');
    assert.strictEqual(at({}, checked + MAX_AGE_DAYS * DAY).on, true, 'day 90 still counts');
    assert.strictEqual(at({}, checked + MAX_AGE_DAYS * DAY + 1).on, null, 'a clock moved past 90 days: not checked');
    // A day the calendar does not have: Date.parse reads 2026-02-30 as March 2, so it looked like a fresh reading.
    assert.deepStrictEqual([at({ checked: '2026-02-30' }, Date.parse('2026-03-05T00:00:00Z')).on, at({ checked: '2026-12-32' }).on], [null, null], 'no such day');
    assert.strictEqual(at({ checked: '2026-02-28' }, Date.parse('2026-03-05T00:00:00Z')).on, true, 'a real day still counts');
    // The record's key set again on or after the reading's day: the reading may be of the old key's account.
    const keyed = (stamp) => accountTraining({ metadata: { account_training: pool.GEMINI_ACCOUNT, key_changed_at: stamp } }, NOW);
    assert.strictEqual(keyed('2026-12-12T10:00:00.000Z').on, true, 'a key set before the reading\'s day: the reading is of it');
    for (const stamp of ['2026-12-13T09:00:00.000Z', '2026-12-20T00:00:00.000Z', 'soon', 17]) {
        assert.deepStrictEqual([keyed(stamp).on, keyed(stamp).trains, keyed(stamp).checked_on], [null, true, null], `key set again: ${stamp}`);
    }
    assert.strictEqual(accountTraining({ metadata: {} }, NOW), null, 'a record with no switch');
    assert.strictEqual(accountTraining({ metadata: { account_training: { switch: '', on: true } } }, NOW), null);
});

t.test('the list: Google does not train while the paid-tier reading counts, and may train once it lapses', () => {
    let [g] = companiesFrom({ providers: [geminiRow()], env: {}, now: NOW });
    assert.strictEqual(g.company, 'Google');
    assert.deepStrictEqual(g.trains, { answer: 'no', source: 'https://ai.google.dev/gemini-api/terms#data-use-paid' });
    assert.deepStrictEqual(g.our_account, [{ switch: 'on the Gemini API paid tier', on: true, proof: pool.GEMINI_ACCOUNT.proof,
        source: 'https://ai.google.dev/gemini-api/terms#data-use-paid', checked_on: '2026-12-13' }]);
    assert.strictEqual(g.says, 'We don\'t know if it keeps what you send, and does not train on it. Our account is on the Gemini API paid tier (checked 2026-12-13).');
    [g] = companiesFrom({ providers: [geminiRow()], env: {}, now: Date.parse('2027-03-14T00:00:00Z') });
    assert.strictEqual(g.trains.answer, 'yes', 'a lapsed reading is not "does not train"');
    assert.strictEqual(g.says, 'We don\'t know if it keeps what you send, and trains on it. We have not checked if our account is on the Gemini API paid tier.');
    assert.deepStrictEqual(g.our_account.map((x) => [x.on, x.proof, x.checked_on]), [[null, null, null]]);
    // Two records on one key: one with the reading, one whose reading is broken. The weaker side is what the list says.
    const tts = { key: 'gemini-tts', display_name: 'Gemini voices', kind: 'gemini-tts', status: 'active', auth_mode: 'none', capabilities: ['speak'],
        default_model: 'gm_kore', metadata: { account_training: { ...pool.GEMINI_ACCOUNT, proof: null } } };
    [g] = companiesFrom({ providers: [geminiRow(), tts], env: {}, now: NOW });
    assert.deepStrictEqual([g.trains.answer, g.our_account.length, g.our_account[0].on], ['yes', 1, null]);
});

t.test('the Exchange catalog shows the same answer the list does; the router\'s own facts are unchanged', () => {
    const g = geminiRow();
    assert.strictEqual(shownPolicyOf(g, NOW).trains, false);
    assert.strictEqual(shownPolicyOf(g, NOW + 100 * DAY).trains, true);
    assert.strictEqual(g.metadata.data_policy.trains, true, 'what the router reads stays the free tier\'s');
    const plain = { metadata: { data_policy: { trains: false, retention_days: 0 } } };
    assert.deepStrictEqual(shownPolicyOf(plain, NOW), { trains: false, retention_days: 0, retention: null, region: null, anonymized: null });
});

t.test('boot', async () => {
    h = await boot({ clock: { now: () => now }, env: { AI_POLLY_ACCESS_KEY_ID: 'polly-test-id', AI_POLLY_SECRET_ACCESS_KEY: 'polly-test-secret',
        AI_GEMINI_API_KEY: 'gemini-test-key', GEMINI_ACCOUNT_TEST_KEY: 'gemini-test-key', AI_USER_MODULES: 'off' } });
});

t.test('GET /api/v1/ai-companies: Amazon may train until someone checks; Google from the seeded records', async () => {
    await h.registry.upsertProvider({ key: 'gemini', status: 'active', secret_ref: 'env:GEMINI_ACCOUNT_TEST_KEY' }, { origin: 'admin' });
    now = NOW;
    let r = await request(h.base, 'GET', '/api/v1/ai-companies');
    assert.strictEqual(r.status, 200, r.text);
    const amazon = r.body.companies.find((c) => c.company === 'Amazon');
    assert.ok(amazon, 'Polly is in use with its key');
    assert.strictEqual(amazon.trains.answer, 'yes');
    assert.deepStrictEqual(amazon.our_account, [{ switch: 'under an AWS AI services opt-out policy', on: null, proof: null,
        source: 'https://docs.aws.amazon.com/organizations/latest/userguide/orgs_manage_policies_ai-opt-out.html', checked_on: null }]);
    assert.match(amazon.says, /We have not checked if our account is under an AWS AI services opt-out policy\.$/);
    let g = google(r.body.companies);
    assert.deepStrictEqual([g.trains.answer, g.our_account.map((x) => [x.on, x.checked_on])], ['no', [[true, '2026-12-13']]], 'the Gemini record and its voices');
    now = Date.parse('2027-04-01T00:00:00Z');
    r = await request(h.base, 'GET', '/api/v1/ai-companies');
    g = google(r.body.companies);
    assert.deepStrictEqual([g.trains.answer, g.our_account[0].on], ['yes', null], 'the route reads its own clock');
    now = NOW;
});

t.test('a new Gemini key: the paid-tier reading stops counting on the list and in the catalog, and boot keeps it so', async () => {
    const { seed } = require('../server/workflows/seed');
    now = NOW;
    const owner = token('network', ['ai.provider.manage']);
    const put = await request(h.base, 'PUT', '/api/v1/setup/providers/gemini/key', { tok: owner, body: { key: 'gemini-key-of-another-project' } });
    assert.strictEqual(put.status, 200, put.text);
    const stamp = new Date(NOW).toISOString();
    const gemini = await h.registry.getProvider('gemini');
    const tts = await h.registry.getProvider('gemini-tts');
    assert.deepStrictEqual([gemini.metadata.key_changed_at, tts.metadata.key_changed_at], [stamp, stamp], 'both records on the vault:gemini slot');
    assert.deepStrictEqual(gemini.metadata.account_training, pool.GEMINI_ACCOUNT, 'the reading itself is kept, it just no longer counts');
    const r = await request(h.base, 'GET', '/api/v1/ai-companies');
    assert.strictEqual(r.status, 200, r.text);
    const g = google(r.body.companies);
    assert.deepStrictEqual([g.trains.answer, g.our_account.map((x) => [x.on, x.checked_on])], ['yes', [[null, null]]]);
    assert.match(g.says, /We have not checked if our account is on the Gemini API paid tier\.$/);
    assert.strictEqual(shownPolicyOf(gemini, NOW).trains, true, 'the Exchange catalog says the same');
    assert.strictEqual(accountTraining(tts, NOW).on, null, 'Gemini\'s voices too');
    // The next boot's seed rewrites the seed-owned voices row: the day its key was set stays.
    await seed({ registry: h.registry, quotas: h.quotas, config: h.config, env: h.env, db: h.db });
    assert.strictEqual((await h.registry.getProvider('gemini-tts')).metadata.key_changed_at, stamp);
    assert.strictEqual((await h.registry.getProvider('gemini')).metadata.key_changed_at, stamp);
    assert.strictEqual(google((await request(h.base, 'GET', '/api/v1/ai-companies')).body.companies).trains.answer, 'yes');
});

t.test('the console\'s key replace keeps the stamp; a stamp that cannot be written refuses the key', async () => {
    const express = require('express');
    const vault = require('../server/vault');
    const { consoleDataRouter } = require('../server/api/console-data');
    const auth = { requireCap: () => (req, _res, next) => { req.principal = { sub: 'svc:test' }; req.ov = { traceId: 'trace-test' }; next(); } };
    const quiet = { log() {}, info() {}, warn() {}, error() {} };
    const app = express();
    app.use(consoleDataRouter({ db: h.db, registry: h.registry, pool: h.pool, quotas: h.quotas, cache: {}, runs: {}, ops: {}, auth,
        clock: { now: () => now }, env: h.env, vault: h.vault, settings: h.settings, log: quiet }));
    const server = require('http').createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        now = NOW + DAY;
        // The route stores the key, then writes the record back: it wrote the copy it read before the key was stored.
        const r = await request(base, 'POST', '/api/v1/admin/console/providers/gemini/key', { body: { api_key: 'gemini-key-of-a-third-project' } });
        assert.strictEqual(r.status, 200, r.text);
        const g = await h.registry.getProvider('gemini');
        assert.deepStrictEqual([g.metadata.key_changed_at, g.metadata.last_check], [new Date(NOW + DAY).toISOString(), null]);
        assert.strictEqual(accountTraining(g, now).on, null);
    } finally { await new Promise((resolve) => server.close(resolve)); }
    // The stamp cannot be written (the database is down): the new key is refused and the old one stays in use.
    const owner = token('network', ['ai.provider.manage']);
    const kept = vault.get('gemini');
    const before = (await h.registry.getProvider('gemini')).metadata.key_changed_at;
    const real = h.registry.upsertProvider;
    h.registry.upsertProvider = async (input, o) => {
        if (input.key === 'gemini' && input.metadata && input.metadata.key_changed_at) throw Object.assign(new Error('database unavailable'), { code: 'db.down' });
        return real(input, o);
    };
    now = NOW + 2 * DAY;
    try {
        const r = await request(h.base, 'PUT', '/api/v1/setup/providers/gemini/key', { tok: owner, body: { key: 'gemini-key-that-cannot-be-stamped' } });
        assert.notStrictEqual(r.status, 200, r.text);
    } finally { h.registry.upsertProvider = real; }
    assert.strictEqual(vault.get('gemini'), kept, 'the old key is the one in use');
    assert.strictEqual((await h.registry.getProvider('gemini')).metadata.key_changed_at, before);
    now = NOW;
});

t.test('a row made before the field gets the reading; a reading the owner recorded later stays', async () => {
    assert.strictEqual(pool.GEMINI_ACCOUNT.on, true, 'the catalogue carries the reading');
    const before = { ...poolSeed.recordOf(pool.byKey.get('gemini')), origin: 'admin' };
    assert.deepStrictEqual(before.metadata.account_training, pool.GEMINI_ACCOUNT, 'a new row is made with it');
    before.metadata = { ...before.metadata };
    delete before.metadata.account_training;
    const rows = new Map([['gemini', before]]);
    const registry = {
        listProviders: async () => [...rows.values()], listModels: async () => [],
        getProvider: async (key) => rows.get(key) || null, getModel: async () => null,
        upsertProvider: async (row, o) => rows.set(row.key, { ...(rows.get(row.key) || {}), ...row, origin: o.origin }),
        upsertModel: async () => {},
    };
    await poolSeed.seedPoolProviders({ registry, env: {} });
    assert.deepStrictEqual([rows.get('gemini').metadata.account_training, rows.get('gemini').origin], [pool.GEMINI_ACCOUNT, 'admin']);
    const later = { ...pool.GEMINI_ACCOUNT, on: false, proof: 'Billing was unlinked.', checked: '2026-12-20' };
    rows.set('gemini', { ...rows.get('gemini'), metadata: { ...rows.get('gemini').metadata, account_training: later } });
    await poolSeed.seedPoolProviders({ registry, env: {} });
    assert.deepStrictEqual(rows.get('gemini').metadata.account_training, later);
    // A catalogue-owned row born before it gets it too.
    rows.set('gemini', { ...before, origin: 'catalog' });
    await poolSeed.seedPoolProviders({ registry, env: {} });
    assert.deepStrictEqual(rows.get('gemini').metadata.account_training, pool.GEMINI_ACCOUNT);
    // A catalogue-owned row holding an older reading: the catalogue's newer one replaces it.
    rows.set('gemini', { ...before, origin: 'catalog', metadata: { ...before.metadata, account_training: { ...pool.GEMINI_ACCOUNT, on: false, checked: '2026-11-01' } } });
    await poolSeed.seedPoolProviders({ registry, env: {} });
    assert.deepStrictEqual(rows.get('gemini').metadata.account_training, pool.GEMINI_ACCOUNT);
});

t.test('stop', async () => { await h.stop(); });

t.run();
