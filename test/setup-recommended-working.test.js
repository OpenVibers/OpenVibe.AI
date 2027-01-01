'use strict';
/**
 * A recommendation moves a route only when it works (plan new 305; 12-05: DeepSeek's empty account answered 402
 * while it stayed the recommended chat provider, and Chat and Vision failed). The setup view marks each offer
 * working or failing, and POST /api/v1/setup/recommended keeps a route whose recommended provider is off, has no
 * key or has an open circuit, and says why.
 */
const assert = require('assert');
const { boot, request, token, suite } = require('./helpers');
const { sha256 } = require('../server/util');

const t = suite('setup-recommended-working');
const owner = token('network', ['ai.provider.manage', 'ai.usage.read']);

t.test('a failing or keyless recommendation keeps the working route; a working one fills it', async () => {
    const h = await boot({ env: { AI_USER_MODULES: 'off', OV_R305_DEEPSEEK_KEY: 'r305-deepseek-key-0001', OV_R305_OWN_KEY: 'r305-own-key-0002' } });
    try {
        // The owner's own working chat provider, pinned on the chat route.
        await h.registry.upsertProvider({
            key: 'r305-own', display_name: 'Own chat', kind: 'openai', status: 'active', base_url: 'https://own.example/v1',
            auth_mode: 'bearer', secret_ref: 'env:OV_R305_OWN_KEY', default_model: 'own-model', capabilities: ['chat'],
        }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'r305-own', model_key: 'own-model', display_name: 'Own model', type: 'chat', status: 'active' }, { actor: 'test' });
        const pin = await request(h.base, 'PUT', '/api/v1/setup/routes/chat', { tok: owner, body: { provider: 'r305-own', model: 'own-model' } });
        assert.strictEqual(pin.status, 200, pin.text);

        // DeepSeek, the recommended chat provider, has its key but its account is empty: an open balance circuit, opened
        // under the key it has now (a circuit from an older key is reset on the next health read).
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_R305_DEEPSEEK_KEY', base_url: 'https://api.deepseek.com' }, { actor: 'test' });
        await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
            VALUES ('deepseek', 'deepseek-flash', 'open', 'balance', 3, ?, ?, 0, ?, 'insufficient balance')`).run(Date.now(), Date.now() + 3600000, sha256('r305-deepseek-key-0001'));

        let view = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body;
        let chat = view.steps.find((s) => s.id === 'chat');
        assert.strictEqual(chat.recommended.provider, 'deepseek');
        assert.strictEqual(chat.recommended.configured, true, 'its key is set');
        assert.strictEqual(chat.recommended.failing, true, 'its circuit is open');
        assert.strictEqual(chat.recommended.working, false, 'so it is not a working recommendation');
        const stt = view.steps.find((s) => s.id === 'stt');
        assert.strictEqual(stt.recommended.working, true, 'whisper.cpp on this machine works with no key');

        let r = await request(h.base, 'POST', '/api/v1/setup/recommended', { tok: owner });
        assert.strictEqual(r.status, 200, r.text);
        const by = (id) => r.body.applied.find((x) => x.step === id);
        assert.deepStrictEqual([by('chat').ok, by('chat').kept, by('chat').reason], [false, true, 'provider_failing'], JSON.stringify(by('chat')));
        assert.strictEqual(by('chat').error, 'the recommended provider is failing right now');
        assert.deepStrictEqual(by('chat').current, { provider: 'r305-own', model: 'own-model' }, 'the answer names the route that stays');
        let route = await h.registry.getRoute('default.chat');
        assert.strictEqual(route.constraints.model, 'own-model', 'the working chat route is not repointed to a failing provider');
        assert.strictEqual(route.constraints.authority, 'r305-own:own-model');

        const image = by('image');
        assert.strictEqual(image.ok, false, 'OpenAI has no key here');
        assert.ok(['provider_disabled', 'missing_credentials', 'provider_missing'].includes(image.reason), image.reason);
        assert.ok(!(await h.registry.getRoute('default.image')), 'no image route is made for a provider that cannot answer');
        assert.strictEqual(by('stt').ok, true, 'a working recommendation is still applied');

        // The account is topped up and the circuit closes: the recommendation works and now fills the route.
        await h.db.prepare("DELETE FROM provider_circuits WHERE provider_key = 'deepseek'").run();
        view = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body;
        chat = view.steps.find((s) => s.id === 'chat');
        assert.deepStrictEqual([chat.recommended.failing, chat.recommended.working], [false, true]);
        r = await request(h.base, 'POST', '/api/v1/setup/recommended', { tok: owner });
        assert.strictEqual(r.body.applied.find((x) => x.step === 'chat').ok, true, JSON.stringify(r.body.applied));
        route = await h.registry.getRoute('default.chat');
        assert.strictEqual(route.constraints.model, 'deepseek-flash');
    } finally {
        await h.stop();
    }
});

t.test('a circuit opened under an older key does not block the recommendation: the router has reset it', async () => {
    // DeepSeek's account was empty under the old key, so its chat model's balance circuit is open under that key. The
    // owner saves a new key: the router reads every circuit of an older key as closed (it resets them on the next
    // request), so the recommendation works and fills the route.
    const h = await boot({ env: { AI_USER_MODULES: 'off', OV_R305_NEW_KEY: 'r305-deepseek-new-key-0003' } });
    try {
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_R305_NEW_KEY', base_url: 'https://api.deepseek.com' }, { actor: 'test' });
        await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
            VALUES ('deepseek', 'deepseek-flash', 'open', 'balance', 3, ?, ?, 0, ?, 'insufficient balance')`).run(Date.now(), Date.now() + 3600000, sha256('r305-deepseek-old-key-0001'));
        await h.db.prepare("INSERT INTO provider_health (provider_key, state, consecutive_failures, opened_at) VALUES ('deepseek', 'open', 3, ?)").run(Date.now());
        assert.strictEqual((await h.pool.health('deepseek', 'deepseek-flash', { readOnly: true })).state, 'closed', 'the router reads the old key\'s circuit as reset');

        const view = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body;
        const chat = view.steps.find((s) => s.id === 'chat');
        assert.deepStrictEqual([chat.recommended.failing, chat.recommended.working], [false, true], 'the new key\'s DeepSeek is a working recommendation');
        const r = await request(h.base, 'POST', '/api/v1/setup/recommended', { tok: owner });
        assert.strictEqual(r.status, 200, r.text);
        const applied = r.body.applied.find((x) => x.step === 'chat');
        assert.strictEqual(applied.ok, true, JSON.stringify(applied));
        assert.strictEqual((await h.registry.getRoute('default.chat')).constraints.model, 'deepseek-flash');
    } finally {
        await h.stop();
    }
});

t.test('one model\'s open circuit blocks that model only, not another model of the same provider', async () => {
    // DeepSeek's code model (deepseek-chat) failed three times in a row; its own circuit is open and the provider-level
    // roll-up says open. The router keeps deepseek-flash, which has no failure of its own, so Chat and Decisions are
    // filled while Code keeps its route.
    const h = await boot({ env: { AI_USER_MODULES: 'off', OV_R305_DS_KEY: 'r305-deepseek-key-0004' } });
    try {
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_R305_DS_KEY', base_url: 'https://api.deepseek.com' }, { actor: 'test' });
        await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
            VALUES ('deepseek', 'deepseek-chat', 'open', 'transient', 3, ?, ?, 30000, ?, '503')`).run(Date.now(), Date.now() + 3600000, sha256('r305-deepseek-key-0004'));
        await h.db.prepare("INSERT INTO provider_health (provider_key, state, consecutive_failures, opened_at) VALUES ('deepseek', 'open', 3, ?)").run(Date.now());
        assert.strictEqual((await h.pool.health('deepseek', 'deepseek-flash', { readOnly: true })).state, 'closed', 'the router still routes deepseek-flash');
        assert.strictEqual((await h.pool.health('deepseek', 'deepseek-chat', { readOnly: true })).state, 'open');

        const view = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body;
        assert.strictEqual(view.steps.find((s) => s.id === 'chat').recommended.working, true, 'deepseek-flash works');
        assert.strictEqual(view.steps.find((s) => s.id === 'code').recommended.failing, true, 'deepseek-chat is failing');
        const r = await request(h.base, 'POST', '/api/v1/setup/recommended', { tok: owner });
        assert.strictEqual(r.status, 200, r.text);
        const by = (id) => r.body.applied.find((x) => x.step === id);
        assert.strictEqual(by('chat').ok, true, JSON.stringify(by('chat')));
        assert.strictEqual(by('decide').ok, true, JSON.stringify(by('decide')));
        assert.deepStrictEqual([by('code').ok, by('code').reason], [false, 'provider_failing'], JSON.stringify(by('code')));
    } finally {
        await h.stop();
    }
});

t.test('a dated usage limit on one model pauses every model of the provider, as the router skips them', async () => {
    // DeepSeek's code model (deepseek-chat) heard "you will regain access on <date>": the key is paused, so the router
    // skips deepseek-flash too (provider_paused, server/providers/index.js skipReason). Chat, Decisions and Code are all
    // kept, and a route pinned to deepseek-flash is failing.
    const h = await boot({ env: { AI_USER_MODULES: 'off', OV_R305_DS_KEY: 'r305-deepseek-key-0008' } });
    try {
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_R305_DS_KEY', base_url: 'https://api.deepseek.com' }, { actor: 'test' });
        const limit = 'You have reached your specified workspace API usage limits. You will regain access on 2099-01-01 at 00:00 UTC.';
        await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
            VALUES ('deepseek', 'deepseek-chat', 'open', 'balance', 1, ?, ?, 0, ?, ?)`).run(Date.now(), Date.now() + 3600000, sha256('r305-deepseek-key-0008'), limit);

        const view = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body;
        const chatOffer = view.steps.find((s) => s.id === 'chat').recommended;
        assert.deepStrictEqual([chatOffer.model, chatOffer.failing, chatOffer.working], ['deepseek-flash', true, false], 'the paused key stops deepseek-flash too');
        const r = await request(h.base, 'POST', '/api/v1/setup/recommended', { tok: owner });
        assert.strictEqual(r.status, 200, r.text);
        const by = (id) => r.body.applied.find((x) => x.step === id);
        for (const id of ['chat', 'decide', 'code']) assert.deepStrictEqual([by(id).ok, by(id).reason], [false, 'provider_failing'], JSON.stringify(by(id)));

        const pin = await request(h.base, 'PUT', '/api/v1/setup/routes/chat', { tok: owner, body: { provider: 'deepseek', model: 'deepseek-flash' } });
        assert.strictEqual(pin.status, 200, pin.text);
        const route = await h.registry.getRoute('default.chat');
        assert.ok(!(await h.pool.offers(route, 'chat', {})).some((o) => o.provider === 'deepseek'), 'the router skips the paused key\'s other model');
        const chat = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body.steps.find((s) => s.id === 'chat');
        assert.deepStrictEqual([chat.state, chat.ready], ['failing', false], 'the pinned route is failing, not "not set"');
    } finally {
        await h.stop();
    }
});

t.test('an empty account on one model (402, no date) pauses every model of the provider, as the router skips them', async () => {
    // DeepSeek's code model heard "Insufficient Balance": the account cannot pay for any model, so the router skips
    // deepseek-flash too (exhausted) and the recommendation must not call it working.
    const h = await boot({ env: { AI_USER_MODULES: 'off', OV_R305_DS_KEY: 'r305-deepseek-key-0009' } });
    try {
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_R305_DS_KEY', base_url: 'https://api.deepseek.com' }, { actor: 'test' });
        await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
            VALUES ('deepseek', 'deepseek-chat', 'open', 'balance', 1, ?, ?, 900000, ?, 'Insufficient Balance')`).run(Date.now(), Date.now() + 900000, sha256('r305-deepseek-key-0009'));
        const chatOffer = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body.steps.find((s) => s.id === 'chat').recommended;
        assert.deepStrictEqual([chatOffer.model, chatOffer.failing, chatOffer.working], ['deepseek-flash', true, false], 'the empty account stops deepseek-flash too');
        const r = await request(h.base, 'POST', '/api/v1/setup/recommended', { tok: owner });
        assert.strictEqual(r.status, 200, r.text);
        const by = (id) => r.body.applied.find((x) => x.step === id);
        for (const id of ['chat', 'decide', 'code']) assert.deepStrictEqual([by(id).ok, by(id).reason], [false, 'provider_failing'], JSON.stringify(by(id)));
    } finally {
        await h.stop();
    }
});

t.test('a circuit read that fails keeps every route: unknown health is not a working recommendation', async () => {
    // The owner's own chat route works; DeepSeek, the recommendation, has an open balance circuit. The read of the
    // circuits fails (a statement timeout): that is not "nothing is failing", so no route is moved.
    const h = await boot({ env: { AI_USER_MODULES: 'off', OV_R305_DS_KEY: 'r305-deepseek-key-0005', OV_R305_OWN_KEY: 'r305-own-key-0006' } });
    try {
        await h.registry.upsertProvider({
            key: 'r305-own', display_name: 'Own chat', kind: 'openai', status: 'active', base_url: 'https://own.example/v1',
            auth_mode: 'bearer', secret_ref: 'env:OV_R305_OWN_KEY', default_model: 'own-model', capabilities: ['chat'],
        }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'r305-own', model_key: 'own-model', display_name: 'Own model', type: 'chat', status: 'active' }, { actor: 'test' });
        const pin = await request(h.base, 'PUT', '/api/v1/setup/routes/chat', { tok: owner, body: { provider: 'r305-own', model: 'own-model' } });
        assert.strictEqual(pin.status, 200, pin.text);
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_R305_DS_KEY', base_url: 'https://api.deepseek.com' }, { actor: 'test' });
        await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
            VALUES ('deepseek', 'deepseek-flash', 'open', 'balance', 3, ?, ?, 0, ?, 'insufficient balance')`).run(Date.now(), Date.now() + 3600000, sha256('r305-deepseek-key-0005'));

        const prepare = h.db.prepare.bind(h.db);
        h.db.prepare = (sql) => (/^SELECT provider_key, model_key, state, key_stamp, failure_class, last_error, last_success_at FROM provider_circuits$/.test(String(sql).trim())
            ? { all: async () => { throw new Error('canceling statement due to statement timeout'); } }
            : prepare(sql));
        let r;
        let view;
        try {
            view = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body;
            r = await request(h.base, 'POST', '/api/v1/setup/recommended', { tok: owner });
        } finally {
            h.db.prepare = prepare;
        }
        const chat = view.steps.find((s) => s.id === 'chat');
        assert.deepStrictEqual([chat.recommended.configured, chat.recommended.failing, chat.recommended.working], [true, null, false], 'unknown, not working');
        assert.strictEqual(chat.recommended.last_success_at, null, 'an unreadable circuit is not evidence of an answer');
        assert.strictEqual(r.status, 200, r.text);
        const applied = r.body.applied.find((x) => x.step === 'chat');
        assert.deepStrictEqual([applied.ok, applied.kept, applied.reason], [false, true, 'health_unknown'], JSON.stringify(applied));
        const route = await h.registry.getRoute('default.chat');
        assert.strictEqual(route.constraints.authority, 'r305-own:own-model', 'the working route is not repointed at a provider whose health is unknown');
    } finally {
        await h.stop();
    }
});

t.test('a route pinned to a provider whose circuit is open is failing, not "not set": the step dot reads state', async () => {
    // Chat is pinned to DeepSeek and its account is empty (an open balance circuit under the key it has now). The router
    // leaves that offer out, so nothing on the route answers: the step is set but failing.
    const h = await boot({ env: { AI_USER_MODULES: 'off', OV_R305_DS_KEY: 'r305-deepseek-key-0007' } });
    try {
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_R305_DS_KEY', base_url: 'https://api.deepseek.com' }, { actor: 'test' });
        const pin = await request(h.base, 'PUT', '/api/v1/setup/routes/chat', { tok: owner, body: { provider: 'deepseek', model: 'deepseek-flash' } });
        assert.strictEqual(pin.status, 200, pin.text);
        let chat = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body.steps.find((s) => s.id === 'chat');
        assert.deepStrictEqual([chat.state, chat.ready], ['ready', true], 'a working pin is ready');

        await h.db.prepare(`INSERT INTO provider_circuits (provider_key, model_key, state, failure_class, consecutive_failures, opened_at, retry_at, backoff_ms, key_stamp, last_error)
            VALUES ('deepseek', 'deepseek-flash', 'open', 'balance', 3, ?, ?, 0, ?, 'insufficient balance')`).run(Date.now(), Date.now() + 3600000, sha256('r305-deepseek-key-0007'));
        assert.strictEqual((await h.pool.health('deepseek', 'deepseek-flash', { readOnly: true })).state, 'open');
        chat = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body.steps.find((s) => s.id === 'chat');
        assert.deepStrictEqual(chat.current, { provider: 'deepseek', model: 'deepseek-flash' });
        assert.deepStrictEqual([chat.state, chat.ready], ['failing', false], JSON.stringify({ state: chat.state, offers: chat.offers }));

        // Topped up: the circuit closes and the step is ready again.
        await h.db.prepare("DELETE FROM provider_circuits WHERE provider_key = 'deepseek'").run();
        chat = (await request(h.base, 'GET', '/api/v1/setup', { tok: owner })).body.steps.find((s) => s.id === 'chat');
        assert.deepStrictEqual([chat.state, chat.ready], ['ready', true]);
    } finally {
        await h.stop();
    }
});

t.run();
