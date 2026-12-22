'use strict';
/**
 * What each spend cap really holds (server/budget/cap-coverage.js, plan item 36). A provider cap holds one
 * provider, never another on the same key; keys of one company are only "may share a project"; a Setup cap
 * counts its route and that route's aliases, and names the routes doing the same work that it does not count.
 * The read sets no cap and never shows a key's value.
 */
const assert = require('node:assert/strict');
const { boot, request, token, suite } = require('./helpers');
const { capCoverage, vendorOf } = require('../server/budget/cap-coverage');
const { createOwnerConfig } = require('../server/owner-config');

const t = suite('cap-coverage');
const P = (key, extra = {}) => ({ key, display_name: key, kind: 'openai', status: 'active', auth_mode: 'bearer', billing_profile: 'metered', base_url: 'https://api.example.com', ...extra });

t.test('a provider cap holds its own provider, not another on the same key', () => {
    const out = capCoverage({
        providers: [
            P('gemini', { secret_ref: 'vault:gemini', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' }),
            P('gemini-tts', { kind: 'gemini-tts', secret_ref: 'vault:gemini', base_url: 'https://generativelanguage.googleapis.com' }),
            P('google-tts', { kind: 'google-tts', secret_ref: 'env:AI_GOOGLE_TTS_API_KEY', base_url: 'https://texttospeech.googleapis.com' }),
            P('deepseek', { secret_ref: 'env:DEEPSEEK_API_KEY', base_url: 'https://api.deepseek.com' }),
            P('local', { kind: 'stub', auth_mode: 'none' }),
            P('club', { billing_profile: 'subscription', secret_ref: 'env:CLUB_KEY' }),
            P('off', { status: 'disabled', secret_ref: 'env:OFF_KEY' }),
        ],
        providerCaps: [
            { provider_key: 'google-tts', daily_usd: null, monthly_usd: 10 },
            { provider_key: 'gemini', daily_usd: 2, monthly_usd: null },
            { provider_key: 'deepseek', daily_usd: null, monthly_usd: null },
        ],
    });
    assert.deepEqual(out.accounts.map((a) => a.credential), ['env:AI_GOOGLE_TTS_API_KEY', 'env:DEEPSEEK_API_KEY', 'vault:gemini'],
        'free, subscription, keyless and switched-off providers cost nothing per call and are left out');
    const gem = out.accounts.find((a) => a.credential === 'vault:gemini');
    assert.equal(gem.state, 'partly_capped');
    assert.deepEqual(gem.providers.map((r) => [r.provider, r.cap]), [['gemini', { daily_usd: 2, monthly_usd: null }], ['gemini-tts', null]]);
    const shared = out.gaps.find((g) => g.kind === 'shared_key');
    assert.deepEqual(shared.uncapped, ['gemini-tts']);
    assert.match(shared.text, /gemini-tts spends on the same key as gemini \(vault:gemini\) with no cap/);
    assert.equal(out.accounts.find((a) => a.credential === 'env:AI_GOOGLE_TTS_API_KEY').state, 'capped');
    assert.equal(out.accounts.find((a) => a.credential === 'env:DEEPSEEK_API_KEY').state, 'uncapped', 'a cap row with no amounts is no cap');
    assert.ok(out.gaps.some((g) => g.kind === 'no_cap' && g.uncapped.includes('deepseek')));

    const google = out.gaps.find((g) => g.kind === 'same_company');
    assert.equal(google.vendor, 'googleapis.com');
    assert.equal(google.verified, false, 'AI cannot see the billing project, so it never claims a shared cap');
    assert.deepEqual(google.providers.sort(), ['gemini', 'gemini-tts', 'google-tts']);
    assert.match(google.text, /each cap still holds only its own provider/);
    assert.deepEqual(out.summary, { paid_providers: 4, capped_providers: 2, route_caps: 0, gaps: 3 });
});

t.test('a Setup cap counts its route and aliases, and names same-work routes it leaves out', () => {
    const out = capCoverage({
        routeCaps: [{ task_kind: 'speech', monthly_cap_usd: 10 }, { task_kind: 'chat', monthly_cap_usd: 0 }],
        routes: [
            { key: 'default.speech', capability: 'speak', alias_of: null },
            { key: 'news.voice', capability: null, alias_of: 'default.speech' },
            { key: 'news.voice2', capability: null, alias_of: 'news.voice' },
            { key: 'live.tts', capability: 'speak', alias_of: null },
            { key: 'default.chat', capability: 'chat', alias_of: null },
        ],
    });
    assert.equal(out.route_caps.length, 1, 'a 0 cap is no cap');
    const speech = out.route_caps[0];
    assert.deepEqual(speech.routes, ['default.speech', 'news.voice', 'news.voice2'], 'aliases resolve to the capped route, two hops too');
    assert.deepEqual(speech.same_work_not_counted, ['live.tts']);
    assert.match(out.gaps[0].text, /The speech cap \(\$10 a month\) counts default\.speech, news\.voice, news\.voice2 only; live\.tts does the same work and is not counted\./);
});

t.test('the company of an address', () => {
    assert.equal(vendorOf('https://texttospeech.googleapis.com'), 'googleapis.com');
    assert.equal(vendorOf('http://127.0.0.1:8080/v1'), null);
    assert.equal(vendorOf('not a url'), null);
    assert.equal(vendorOf(null), null);
});

t.test('the console read: owner data only, no key value, and nothing written', async () => {
    const h = await boot({ env: { CAPCOV_KEY: 'sk-capcov-secret-value-1234' } });
    try {
        await h.registry.upsertProvider({ key: 'cc-a', kind: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:CAPCOV_KEY', base_url: 'https://a.capcov.test/v1', capabilities: ['chat'], default_model: 'm' });
        await h.registry.upsertProvider({ key: 'cc-b', kind: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:CAPCOV_KEY', base_url: 'https://b.capcov.test/v1', capabilities: ['chat'], default_model: 'm' });
        await createOwnerConfig({ db: h.db, registry: h.registry }).setCap({ provider_key: 'cc-a', monthly_usd: 5 }, { actor: 'test' });
        const before = await h.db.prepare('SELECT COUNT(*)::int AS n FROM provider_spend_caps').get();

        const denied = await request(h.base, 'GET', '/api/v1/admin/console/cap-coverage', { tok: token('staff', ['ai.run.read']) });
        assert.equal(denied.status, 403);
        const r = await request(h.base, 'GET', '/api/v1/admin/console/cap-coverage', { tok: token('svc', ['ai.usage.read']) });
        assert.equal(r.status, 200, r.text);
        const acct = r.body.accounts.find((a) => a.credential === 'env:CAPCOV_KEY');
        assert.equal(acct.state, 'partly_capped');
        assert.ok(r.body.gaps.some((g) => g.kind === 'shared_key' && g.uncapped.includes('cc-b')));
        assert.ok(!r.text.includes('sk-capcov-secret-value-1234'), 'a key is named, never shown');
        const after = await h.db.prepare('SELECT COUNT(*)::int AS n FROM provider_spend_caps').get();
        assert.equal(after.n, before.n, 'reading coverage writes no cap');
    } finally { await h.stop(); }
});
t.run();
