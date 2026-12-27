'use strict';
const assert = require('node:assert/strict');
const { boot, request, token, suite } = require('./helpers');
const { sha256 } = require('../server/util');
const t = suite('setup-offers-last-success');
const owner = token('network', ['ai.usage.read']);

t.test('only the exact real offer that answered has a last successful answer', async () => {
    const h = await boot({ env: { AI_USER_MODULES: 'off' } });
    try {
        const read = async () => {
            const r = await request(h.base, 'GET', '/api/v1/setup', { tok: owner });
            assert.equal(r.status, 200);
            return r.body;
        };
        const ds = (list, model) => list.find(o => o.provider === 'deepseek' && o.model === model);
        const now = Date.now(), when = now - 42 * 86400000, iso = new Date(when).toISOString();
        await h.registry.upsertProvider({ key: 'deepseek', status: 'active', auth_mode: 'none' }, { actor: 'test' });
        const insert = h.db.prepare('INSERT INTO provider_circuits (provider_key, model_key, state, last_success_at, last_failure_at, key_stamp) VALUES (?, ?, ?, ?, ?, ?)');
        await insert.run('deepseek', 'deepseek-flash', 'closed', when, now - 1000, null);
        await insert.run('deepseek', 'deepseek-chat', 'closed', null, now - 500, null);
        await insert.run('deepseek', '', 'closed', now - 100, null, null);
        const first = await read(), chat = first.steps.find(s => s.id === 'chat');
        assert.equal(chat.recommended.last_success_at, iso, 'historical answer, not the newer failure or provider-wide stamp');
        assert.equal(ds(chat.alternatives, 'deepseek-chat').last_success_at, null, 'a failed sibling has never answered');
        assert.equal(ds(chat.options, 'deepseek-flash').last_success_at, iso);
        assert.equal(ds(first.defaults.find(s => s.id === 'chat').options, 'deepseek-flash').last_success_at, iso);
        assert.equal(ds(chat.offers, 'deepseek-flash').last_success_at, iso, 'the routed offer has the same evidence');
        assert.equal(chat.spend.calls_30d, 0, 'no route calls were needed to supply the timestamp');
        await h.db.prepare("UPDATE provider_circuits SET key_stamp = ? WHERE provider_key = 'deepseek'").run(sha256('old-fixture'));
        assert.equal((await read()).steps.find(s => s.id === 'chat').recommended.last_success_at, null, 'another key is not evidence');
        await h.db.prepare("UPDATE provider_circuits SET key_stamp = NULL, last_success_at = ? WHERE provider_key = 'deepseek'").run(now + 86400000);
        assert.equal((await read()).steps.find(s => s.id === 'chat').recommended.last_success_at, null, 'a future stamp is not evidence');
    } finally { await h.stop(); }
});
t.run();
