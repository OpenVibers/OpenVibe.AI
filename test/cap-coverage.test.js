'use strict';
/**
 * What each spend cap really holds (server/budget/cap-coverage.js, plan item 36).
 *
 * - A Setup cap is reported the way server/setup/caps.js check() enforces it: one count per route a run resolves
 *   to, each allowed the whole amount; an alias that is switched off or now leads elsewhere is not held; the spend
 *   shown is the count check() reads (aliases from every route version), and spend it does not read is named.
 * - A provider cap: providers are grouped by the key they really send (their own vault entry wins), never by a
 *   billing account; local, free, keyless and unknown providers are told apart from paid ones; only a domain one
 *   company owns groups hosts, and that grouping is "may", unverified.
 * - A lookup that fails is reported as unavailable, never as an empty, healthy answer.
 * The read sets no cap and never shows a key's value.
 */
const assert = require('node:assert/strict');
const { boot, request, token, suite } = require('./helpers');
const { capCoverage, vendorOf } = require('../server/budget/cap-coverage');
const { createOwnerConfig } = require('../server/owner-config');
const setupCaps = require('../server/setup/caps');

const t = suite('cap-coverage');
const P = (key, extra = {}) => ({ key, display_name: key, kind: 'openai', status: 'active', auth_mode: 'bearer', billing_profile: 'metered', base_url: 'https://api.example.com', ...extra });
const R = (key, extra = {}) => ({ key, status: 'active', capability: null, alias_of: null, ...extra });

const PROVIDERS = [
    P('gemini', { secret_ref: 'vault:gemini', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' }),
    P('gemini-tts', { kind: 'gemini-tts', secret_ref: 'vault:gemini', base_url: 'https://generativelanguage.googleapis.com' }),
    P('gemini-voice', { kind: 'gemini-tts', secret_ref: 'vault:gemini', base_url: 'https://generativelanguage.googleapis.com' }),
    P('google-tts', { kind: 'google-tts', secret_ref: 'env:AI_GOOGLE_TTS_API_KEY', base_url: 'https://texttospeech.googleapis.com' }),
    P('deepseek', { secret_ref: 'env:DEEPSEEK_API_KEY', base_url: 'https://api.deepseek.com' }),
    P('w1', { secret_ref: 'env:W1', base_url: 'https://one.workers.dev' }),
    P('w2', { secret_ref: 'env:W2', base_url: 'https://two.workers.dev' }),
    P('local-llm', { secret_ref: 'env:LOCAL', base_url: 'http://127.0.0.1:8080/v1' }),
    P('stub', { kind: 'stub', auth_mode: 'none' }),
    P('freebie', { billing_profile: 'free', secret_ref: 'env:FREE' }),
    P('club', { billing_profile: 'subscription', secret_ref: 'env:CLUB_KEY' }),
    P('keyless', { auth_mode: 'none' }),
    P('odd', { billing_profile: 'weird', secret_ref: 'env:ODD' }),
    P('nokey', {}),
    P('off', { status: 'disabled', secret_ref: 'env:OFF_KEY' }),
];
const PROVIDER_CAPS = [
    { provider_key: 'google-tts', daily_usd: null, monthly_usd: 10 },
    { provider_key: 'gemini', daily_usd: 2, monthly_usd: null },
    { provider_key: 'deepseek', daily_usd: null, monthly_usd: null },
    { provider_key: 'w1', daily_usd: 5, monthly_usd: null },
];

t.test('providers are grouped by the key they really send, never a billing account; unknown, keyless, local and free are told apart', () => {
    const out = capCoverage({ providers: PROVIDERS, providerCaps: PROVIDER_CAPS, ownKeys: new Set(['gemini-tts']),
        providerSpend: { 'google-tts': { today: 1, month: 10 }, gemini: { today: 0.5, month: 3 }, w1: null } });
    assert.equal(out.complete, true);
    assert.deepEqual(out.keys.map((k) => k.key_ref), ['env:AI_GOOGLE_TTS_API_KEY', 'env:DEEPSEEK_API_KEY', 'env:W1', 'env:W2', 'vault:gemini', 'vault:gemini-tts'],
        'gemini-tts has its own vault entry, which util.providerSecret sends instead of vault:gemini');
    assert.ok(out.keys.every((k) => k.billing_account === null && k.key_verified === true), 'a key reference is never called a billing account');
    const gem = out.keys.find((k) => k.key_ref === 'vault:gemini');
    assert.equal(gem.state, 'partly_capped');
    assert.deepEqual(gem.providers.map((r) => r.provider), ['gemini', 'gemini-voice']);
    const shared = out.gaps.find((g) => g.kind === 'shared_key');
    assert.deepEqual(shared.uncapped, ['gemini-voice']);
    assert.match(shared.text, /gemini-voice spends on the same key as gemini \(vault:gemini\) with no cap/);

    // The spend each provider cap is checked against, and whether it is reached.
    const tts = out.keys.find((k) => k.key_ref === 'env:AI_GOOGLE_TTS_API_KEY').providers[0];
    assert.deepEqual([tts.spent, tts.over], [{ today_usd: 1, month_usd: 10 }, true]);
    const w1 = out.keys.find((k) => k.key_ref === 'env:W1').providers[0];
    assert.deepEqual([w1.spent, w1.over], [null, null], 'a spend that could not be read is unknown, not zero');
    assert.ok(out.gaps.some((g) => g.kind === 'spend_unknown' && g.provider === 'w1'));

    assert.deepEqual(Object.fromEntries(out.not_paid_per_key.map((o) => [o.provider, o.class])),
        { club: 'subscription', freebie: 'free', keyless: 'keyless', 'local-llm': 'local', nokey: 'unknown', odd: 'unknown', stub: 'local' });
    assert.deepEqual(out.gaps.filter((g) => g.kind === 'cost_unknown').map((g) => g.provider).sort(), ['keyless', 'nokey', 'odd'],
        'a provider whose cost cannot be placed is named, not dropped as free');

    const company = out.gaps.filter((g) => g.kind === 'same_company');
    assert.equal(company.length, 1, 'two workers.dev hosts belong to unrelated customers and are never grouped');
    assert.equal(company[0].vendor, 'googleapis.com');
    assert.equal(company[0].verified, false, 'AI cannot see the billing project, so it never claims a shared cap');
    assert.deepEqual(company[0].providers, ['gemini', 'gemini-tts', 'gemini-voice', 'google-tts']);
    assert.match(company[0].text, /may bill one project; AI cannot see that, and each cap still holds only its own provider/);
});

t.test('when own vault entries cannot be read, sharing a key is only "may"', () => {
    const out = capCoverage({ providers: PROVIDERS, providerCaps: PROVIDER_CAPS, ownKeys: null });
    assert.equal(out.complete, false);
    assert.deepEqual(out.unavailable, ['provider_keys']);
    assert.ok(out.keys.every((k) => k.key_verified === false));
    assert.match(out.gaps.find((g) => g.kind === 'shared_key').text, /gemini-tts, gemini-voice may spend on the same key as gemini/);
});

t.test('the company of an address: only a domain one company owns', () => {
    assert.equal(vendorOf('https://texttospeech.googleapis.com'), 'googleapis.com');
    assert.equal(vendorOf('https://api.openai.com/v1'), 'openai.com');
    assert.equal(vendorOf('https://one.workers.dev'), null);
    assert.equal(vendorOf('https://bucket.s3.amazonaws.com'), null);
    assert.equal(vendorOf('https://shop.co.uk'), null);
    assert.equal(vendorOf('https://notgoogleapis.com'), null);
    assert.equal(vendorOf('http://127.0.0.1:8080/v1'), null);
    assert.equal(vendorOf('not a url'), null);
    assert.equal(vendorOf(null), null);
});

t.test('a Setup cap: one count per resolved route, nothing claimed for off or repointed aliases, and spend it does not count', () => {
    const out = capCoverage({
        providers: [], providerCaps: [],
        routeCaps: [{ task_kind: 'chat', monthly_cap_usd: 5 }, { task_kind: 'vision', monthly_cap_usd: 3 }, { task_kind: 'speech', monthly_cap_usd: 10 }, { task_kind: 'image', monthly_cap_usd: 0 }],
        routes: [
            R('default.chat', { capability: 'chat' }),
            R('default.messages', { capability: 'chat' }),
            R('chat.member', { alias_of: 'default.chat' }),
            R('old.ask', { capability: 'chat', status: 'disabled' }),
            R('space.ask', { alias_of: 'old.ask' }),
            R('food.vision', { alias_of: 'default.chat' }),
            R('default.json', { capability: 'chat' }),
            R('pics.vision', { alias_of: 'default.json' }),
            R('background.vision', { capability: 'chat' }),
            R('default.speech', { capability: 'speak' }),
            R('news.voice', { alias_of: 'default.speech' }),
            R('news.voice2', { alias_of: 'news.voice' }),
            R('live.tts', { capability: 'speak' }),
        ],
        aliasHistory: [
            { key: 'chat.member', alias_of: 'default.chat' }, { key: 'food.vision', alias_of: 'default.json' }, { key: 'food.vision', alias_of: 'default.chat' },
            { key: 'retired.chat', alias_of: 'default.chat' }, { key: 'pics.vision', alias_of: 'default.json' }, { key: 'space.ask', alias_of: 'old.ask' },
            { key: 'news.voice', alias_of: 'default.speech' }, { key: 'news.voice2', alias_of: 'news.voice' },
        ],
        routeSpend: [
            { route_key: 'default.chat', cost_usd: 1.5 }, { route_key: 'chat.member', cost_usd: 0.25 }, { route_key: 'retired.chat', cost_usd: 0.7 },
            { route_key: 'default.messages', cost_usd: 4 }, { route_key: 'default.speech', cost_usd: 2 }, { route_key: 'news.voice2', cost_usd: 0.4 },
        ],
    });
    assert.equal(out.complete, true);
    assert.deepEqual(out.route_caps.map((c) => c.task_kind), ['chat', 'speech', 'vision'], 'a 0 cap is no cap');
    const [chat, speech, vision] = out.route_caps;

    assert.deepEqual(chat.counts.map((b) => [b.route, b.routes, b.spent_usd, b.reached]), [
        ['default.chat', ['chat.member', 'default.chat', 'food.vision'], 2.45, false],
        ['default.messages', ['default.messages'], 4, false],
    ], 'default.messages is its own count, and a key that once was an alias (retired.chat) is counted as check() counts it');
    assert.deepEqual(chat.not_held, [{ route: 'space.ask', why: 'old.ask is switched off' }]);
    assert.match(out.gaps.find((g) => g.kind === 'separate_counts' && g.task_kind === 'chat').text,
        /counted separately on default\.chat, default\.messages: each may spend \$5, so together up to \$10 a month/);

    assert.deepEqual(vision.counts.map((b) => [b.route, b.routes]), [['background.vision', ['background.vision']], ['default.json', ['default.json', 'pics.vision']]]);
    assert.deepEqual(vision.not_held, [{ route: 'food.vision', why: 'now leads to default.chat, counted under the chat cap' }],
        'a vision alias repointed to default.chat is not held by the vision cap');

    assert.deepEqual(speech.counts.map((b) => [b.route, b.routes, b.counted_route_keys, b.spent_usd]),
        [['default.speech', ['default.speech', 'news.voice', 'news.voice2'], ['default.speech', 'news.voice'], 2]]);
    assert.deepEqual(speech.recorded_not_counted, [{ route_key: 'news.voice2', cost_usd: 0.4 }]);
    assert.ok(out.gaps.some((g) => g.kind === 'spend_not_counted' && g.task_kind === 'speech' && /\$0\.4 spent this month on news\.voice2 is not counted by the speech cap/.test(g.text)));
    assert.deepEqual(speech.same_work_not_counted, ['live.tts']);
});

t.test('a failed lookup is unavailable, never an empty healthy answer', () => {
    const out = capCoverage({ providers: [P('deepseek', { secret_ref: 'env:D' })], providerCaps: null, routeCaps: null, routes: [] });
    assert.equal(out.complete, false);
    assert.deepEqual(out.unavailable, ['provider_caps', 'route_caps']);
    assert.equal(out.keys, null);
    assert.equal(out.route_caps, null);
    assert.deepEqual([out.summary.paid_providers, out.summary.capped_providers, out.summary.route_caps], [null, null, null]);
    assert.deepEqual(out.gaps.map((g) => g.kind), ['lookup_failed', 'lookup_failed']);

    const noSpend = capCoverage({ routeCaps: [{ task_kind: 'chat', monthly_cap_usd: 5 }], routes: [R('default.chat', { capability: 'chat' })], routeSpend: null, aliasHistory: null });
    assert.deepEqual(noSpend.unavailable, ['route_spend']);
    assert.deepEqual([noSpend.route_caps[0].counts[0].spent_usd, noSpend.route_caps[0].counts[0].reached, noSpend.route_caps[0].recorded_not_counted], [null, null, null]);
});

t.test('the console read: the spend shown is what enforcement counts, no key value, nothing written, a failed lookup is unavailable', async () => {
    const h = await boot({ env: { CAPCOV_KEY: 'sk-capcov-secret-value-1234' } });
    try {
        await h.registry.upsertProvider({ key: 'cc-a', kind: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:CAPCOV_KEY', base_url: 'https://a.capcov.test/v1', capabilities: ['chat'], default_model: 'm' });
        await h.registry.upsertProvider({ key: 'cc-b', kind: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:CAPCOV_KEY', base_url: 'https://b.capcov.test/v1', capabilities: ['chat'], default_model: 'm' });
        const owner = createOwnerConfig({ db: h.db, registry: h.registry });
        await owner.setCap({ provider_key: 'cc-a', monthly_usd: 5 }, { actor: 'test' });
        // capcov.voice was an alias of default.speech, then was repointed to default.chat.
        await h.registry.createRouteVersion('capcov.voice', { alias_of: 'default.speech' }, { actor: 'test' });
        await h.registry.createRouteVersion('capcov.voice', { alias_of: 'default.chat' }, { actor: 'test' });
        await h.db.prepare(`INSERT INTO task_kind_caps (task_kind, monthly_cap_usd, updated_at, updated_by) VALUES ('speech', 10, ?, 'test')`).run(new Date().toISOString());
        const now = new Date().toISOString();
        const run = (id, routeKey, status, cost) => h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, route_key, status, requester_type, requester_id, input, input_hash, cost_usd, created_at)
            VALUES (?, 'capcov', 1, ?, ?, 'service', 'test', '{}', 'x', ?, ?)`).run(id, routeKey, status, cost, now);
        await run('run_capcov1', 'default.speech', 'succeeded', 1.25);
        await run('run_capcov2', 'capcov.voice', 'succeeded', 0.5);
        await run('run_capcov3', 'default.speech', 'failed', 9);
        const before = await h.db.prepare('SELECT COUNT(*)::int AS n FROM provider_spend_caps').get();

        const denied = await request(h.base, 'GET', '/api/v1/admin/console/cap-coverage', { tok: token('staff', ['ai.run.read']) });
        assert.equal(denied.status, 403);
        const tok = token('svc', ['ai.usage.read']);
        const r = await request(h.base, 'GET', '/api/v1/admin/console/cap-coverage', { tok });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.complete, true, JSON.stringify(r.body.unavailable));
        const key = r.body.keys.find((k) => k.key_ref === 'env:CAPCOV_KEY');
        assert.equal(key.state, 'partly_capped');
        assert.ok(r.body.gaps.some((g) => g.kind === 'shared_key' && g.uncapped.includes('cc-b')));
        const hit = await owner.capHit('cc-a');
        const ccA = key.providers.find((p) => p.provider === 'cc-a');
        assert.deepEqual([ccA.spent.month_usd, ccA.over], [hit.spent_month, hit.over], 'the provider spend is what capHit compares');

        const speech = r.body.route_caps.find((c) => c.task_kind === 'speech');
        const counted = speech.counts.find((b) => b.route === 'default.speech');
        const enforced = await setupCaps.check({ db: h.db, routeKey: 'default.speech' });
        assert.equal(counted.spent_usd, enforced.cost, 'the count shown is the count check() refuses by');
        assert.equal(counted.spent_usd, 1.75);
        assert.ok(!counted.routes.includes('capcov.voice'), 'a repointed alias is not held by the cap');
        assert.ok(counted.counted_route_keys.includes('capcov.voice'), 'but its recorded spend is still counted, as check() reads every version');

        assert.ok(!r.text.includes('sk-capcov-secret-value-1234'), 'a key is named, never shown');
        const after = await h.db.prepare('SELECT COUNT(*)::int AS n FROM provider_spend_caps').get();
        assert.equal(after.n, before.n, 'reading coverage writes no cap');

        await h.db.prepare('ALTER TABLE task_kind_caps RENAME TO task_kind_caps_capcov').run();
        try {
            const broken = await request(h.base, 'GET', '/api/v1/admin/console/cap-coverage', { tok });
            assert.equal(broken.status, 200, broken.text);
            assert.equal(broken.body.complete, false);
            assert.ok(broken.body.unavailable.includes('route_caps'));
            assert.equal(broken.body.route_caps, null, 'a failed cap lookup is not an empty list of caps');
            assert.ok(broken.body.gaps.some((g) => g.kind === 'lookup_failed' && g.part === 'route_caps'));
        } finally { await h.db.prepare('ALTER TABLE task_kind_caps_capcov RENAME TO task_kind_caps').run(); }
    } finally { await h.stop(); }
});
t.run();
