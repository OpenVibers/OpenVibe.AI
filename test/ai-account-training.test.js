'use strict';
// Which side of a company's training switch our account is on (metadata.account_training): Google's Gemini API paid
// tier, recorded with what was seen on 2026-12-13, and the AWS AI services opt-out policy, not checked yet. The list of
// AI companies and the Exchange catalog say "does not train" only from a reading with proof, a page and a day at most
// 90 days old; anything else (no proof, a future day, a clock moved past 90 days, a broken field) says it may train.
// Rows made before the field get it from the seed; a reading the owner recorded later stays.
const assert = require('assert');
const { boot, request, suite } = require('./helpers');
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
