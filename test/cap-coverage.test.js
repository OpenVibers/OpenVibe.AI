'use strict';
/**
 * What each spend cap really holds (server/budget/cap-coverage.js, plan item 36).
 *
 * - A provider is judged as the router judges it: its class from the billing profile (missing is metered),
 *   metadata.local / metadata.paid and its kind; whether it can run from the key it would really send (its own vault
 *   entry only when that is open in this process: a locked one is not a key). An unreadable key state is "unknown",
 *   never "no key". Providers are grouped by that key, never by a billing account; only a domain one company owns
 *   groups hosts, and that grouping is "may", unverified.
 * - A Setup cap is reported the way server/setup/caps.js check() enforces it: one count for the whole task kind (every
 *   route of the kind and every key that ever was a direct alias of one), read with check()'s own query and compared
 *   unrounded; every counted key is labelled a route of the kind, a current alias or a former one, and a counted key
 *   whose runs the cap no longer holds is named.
 * - A lookup that fails is reported unavailable for exactly its part, never as an empty, healthy answer; outages
 *   are injected by interposing on the database handle, never by DDL (the PostgreSQL runtime role owns no table).
 * The read sets no cap and never shows a key's value.
 */
const assert = require('node:assert/strict');
const { boot, request, token, suite } = require('./helpers');
const { capCoverage, vendorOf } = require('../server/budget/cap-coverage');
const { createOwnerConfig } = require('../server/owner-config');
const setupCaps = require('../server/setup/caps');
const vaultKeys = require('../server/vault');
const http = require('node:http');
const { VOICES } = require('../server/providers/speech');
const { createLlm } = require('../server/deep-dive/llm');

const t = suite('cap-coverage');
const P = (key, extra = {}) => ({ key, display_name: key, kind: 'openai', status: 'active', auth_mode: 'bearer', billing_profile: 'metered', base_url: 'https://api.example.com', metadata: {}, ...extra });
const R = (key, extra = {}) => ({ key, status: 'active', capability: null, alias_of: null, ...extra });
/** The runtime key lookup's yes/no per provider: `own` open vault entries, `none` providers that send nothing. */
const CREDS = (providers, { own = [], none = [] } = {}) => Object.fromEntries(providers.map((p) => [p.key, { own: own.includes(p.key), sent: !none.includes(p.key) }]));

const PROVIDERS = [
    P('gemini', { secret_ref: 'vault:gemini', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' }),
    P('gemini-tts', { kind: 'gemini-tts', secret_ref: 'vault:gemini', base_url: 'https://generativelanguage.googleapis.com' }),
    P('gemini-voice', { kind: 'gemini-tts', secret_ref: 'vault:gemini', base_url: 'https://generativelanguage.googleapis.com' }),
    P('google-tts', { kind: 'google-tts', secret_ref: 'env:AI_GOOGLE_TTS_API_KEY', base_url: 'https://texttospeech.googleapis.com' }),
    P('deepseek', { secret_ref: 'env:DEEPSEEK_API_KEY', base_url: 'https://api.deepseek.com' }),
    P('w1', { secret_ref: 'env:W1', base_url: 'https://one.workers.dev' }),
    P('w2', { secret_ref: 'env:W2', base_url: 'https://two.workers.dev' }),
    P('local-llm', { secret_ref: 'env:LOCAL', base_url: 'http://127.0.0.1:8080/v1', metadata: { local: true } }),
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

t.test('providers are grouped by the key they really send, never a billing account; a failed spend read is scoped to its provider', () => {
    const out = capCoverage({ providers: PROVIDERS, providerCaps: PROVIDER_CAPS, credentials: CREDS(PROVIDERS, { own: ['gemini-tts'], none: ['nokey'] }),
        providerSpend: { 'google-tts': { today: 1, month: 10 }, gemini: { today: 0.5, month: 3 }, w1: null } });
    assert.deepEqual(out.unavailable, ['provider_spend:w1'], 'only the spend that failed is unavailable');
    assert.equal(out.complete, false);
    assert.deepEqual(out.keys.map((k) => k.key_ref), ['env:AI_GOOGLE_TTS_API_KEY', 'env:DEEPSEEK_API_KEY', 'env:ODD', 'env:W1', 'env:W2', 'vault:gemini', 'vault:gemini-tts'],
        'gemini-tts has its own open vault entry, which util.providerSecret sends instead of vault:gemini');
    assert.ok(out.keys.every((k) => k.billing_account === null && k.key_verified === true), 'a key reference is never called a billing account');
    const gem = out.keys.find((k) => k.key_ref === 'vault:gemini');
    assert.equal(gem.state, 'partly_capped');
    assert.deepEqual(gem.providers.map((r) => r.provider), ['gemini', 'gemini-voice']);
    const shared = out.gaps.find((g) => g.kind === 'shared_key');
    assert.deepEqual(shared.uncapped, ['gemini-voice']);
    assert.match(shared.text, /gemini-voice spends on the same key as gemini \(vault:gemini\) with no cap/);

    const tts = out.keys.find((k) => k.key_ref === 'env:AI_GOOGLE_TTS_API_KEY').providers[0];
    assert.deepEqual([tts.spent, tts.over], [{ today_usd: 1, month_usd: 10 }, true]);
    const w1 = out.keys.find((k) => k.key_ref === 'env:W1').providers[0];
    assert.deepEqual([w1.spent, w1.over], [null, null], 'a spend that could not be read is unknown, not zero');
    assert.ok(out.gaps.some((g) => g.kind === 'lookup_failed' && g.part === 'provider_spend:w1'));

    assert.deepEqual(Object.fromEntries(out.not_paid_per_key.map((o) => [o.provider, [o.class, o.availability]])), {
        club: ['subscription', 'available'], freebie: ['free', 'available'], keyless: ['keyless', 'available'],
        'local-llm': ['local', 'available'], nokey: ['paid', 'no_key'], stub: ['local', 'available'],
    });
    const odd = out.keys.find((k) => k.key_ref === 'env:ODD').providers[0];
    assert.equal(odd.class, 'unknown', 'a profile this read does not know is kept apart, yet the router still bills it per call on its key');
    assert.deepEqual(out.gaps.filter((g) => g.kind === 'cost_unknown').map((g) => g.provider).sort(), ['keyless', 'odd']);

    const company = out.gaps.filter((g) => g.kind === 'same_company');
    assert.equal(company.length, 1, 'two workers.dev hosts belong to unrelated customers and are never grouped');
    assert.equal(company[0].vendor, 'googleapis.com');
    assert.equal(company[0].verified, false, 'AI cannot see the billing project, so it never claims a shared cap');
    assert.deepEqual(company[0].providers, ['gemini', 'gemini-tts', 'gemini-voice', 'google-tts']);
    assert.match(company[0].text, /may bill one project; AI cannot see that, and each cap still holds only its own provider/);
});

t.test('exact-offer: a provider cap is never claimed for a run pinned to one exact offer, and a Setup cap never for calls that create no run', () => {
    const out = capCoverage({ providers: PROVIDERS, providerCaps: PROVIDER_CAPS, credentials: CREDS(PROVIDERS, { none: ['nokey'] }),
        providerSpend: { 'google-tts': { today: 1, month: 10 }, gemini: { today: 0, month: 0 }, w1: { today: 0, month: 0 } },
        routeCaps: [{ task_kind: 'vision', monthly_cap_usd: 3 }, { task_kind: 'image', monthly_cap_usd: 0 }],
        routes: [R('default.json', { capability: 'chat' }), R('pics.vision', { alias_of: 'default.json' })],
        kindCounts: { vision: 0 }, routeSpend: [], aliasHistory: [] });
    const exact = out.gaps.filter((g) => g.kind === 'exact_runs_not_held');
    assert.deepEqual(exact.map((g) => [g.provider, g.voices]).sort(), [['gemini', 0], ['google-tts', Object.values(VOICES).filter((v) => v.provider === 'google-tts').length], ['w1', 0]],
        'every capped provider, none uncapped; a speech provider with the number of voices speakStep pins to its exact offer');
    assert.ok(exact.find((g) => g.provider === 'google-tts').voices > 0);
    assert.match(exact.find((g) => g.provider === 'google-tts').text, /checked when the router chooses among offers and before each free speech line \(a person's line without their own key\): any other run pinned to one exact offer of google-tts, as a speech run in one of its \d+ voices that a service, an app or a Balance pays for is, is never stopped by it/);
    assert.match(exact.find((g) => g.provider === 'gemini').text, /checked only when the router chooses among offers: a run pinned to one exact offer of gemini, such as a request that names its model, is never stopped/);
    const rows = out.keys.flatMap((k) => k.providers);
    assert.deepEqual(rows.filter((r) => 'exact_runs_held' in r).map((r) => [r.provider, r.exact_runs_held]).sort(), [['gemini', false], ['google-tts', false], ['w1', false]]);
    assert.deepEqual(rows.filter((r) => r.free_speech_held).map((r) => r.provider), ['google-tts'], 'free speech lines are held by the cap of a voice provider');

    const vision = out.route_caps.find((c) => c.task_kind === 'vision');
    assert.equal(vision.calls_outside_runs_held, false);
    const outside = out.gaps.filter((g) => g.kind === 'calls_outside_runs_not_held');
    assert.deepEqual(outside.map((g) => [g.task_kind, g.routes]), [['vision', ['default.json']]], 'a 0 cap is no cap and claims nothing');
    assert.match(outside[0].text, /checked, and counts spend, only for runs: AI's own model calls that create no run .* may use default\.json too, and are neither stopped by it nor counted in it/);
});

t.test('effective-class: the router\'s class and availability, locked or missing keys are not keys, unknown kept distinct', () => {
    const ps = [
        P('locked', { secret_ref: 'vault:locked' }),                                   // its vault entry is listed but locked
        P('missing', { secret_ref: 'env:MISSING' }),                                   // its env key is not set
        P('loc', { secret_ref: 'env:K', base_url: 'https://llm.example.org', metadata: { local: true } }),
        P('gift', { secret_ref: 'env:K', metadata: { paid: false } }),
        P('loopback', { secret_ref: 'env:K', base_url: 'http://127.0.0.1:9000/v1' }),  // no local mark: the router meters it
        P('unset', { secret_ref: 'env:K', billing_profile: null }),                    // the router's default profile: metered
        P('whisper', { kind: 'whisper', secret_ref: null }),
    ];
    const caps = [{ provider_key: 'loopback', daily_usd: 1, monthly_usd: null }];
    const out = capCoverage({ providers: ps, providerCaps: caps, providerSpend: { loopback: { today: 0, month: 0 } }, credentials: CREDS(ps, { none: ['locked', 'missing', 'whisper'] }) });
    assert.equal(out.complete, true, JSON.stringify(out.unavailable));
    const cls = Object.fromEntries([...out.not_paid_per_key, ...out.keys.flatMap((k) => k.providers)].map((r) => [r.provider, [r.class, r.availability]]));
    assert.deepEqual(cls, {
        locked: ['paid', 'no_key'], missing: ['paid', 'no_key'], loc: ['local', 'available'], gift: ['free', 'available'],
        loopback: ['paid', 'available'], unset: ['paid', 'available'], whisper: ['local', 'no_key'],
    });
    assert.deepEqual(out.keys.map((k) => [k.key_ref, k.providers.map((r) => r.provider)]), [['env:K', ['loopback', 'unset']]],
        'only providers that can spend now share the key; a local or free offer on the same reference is not counted as spend');
    assert.ok(!out.gaps.some((g) => g.kind === 'cost_unknown'), 'a provider with no key is unavailable, not of unknown cost');
    assert.match(out.gaps.find((g) => g.kind === 'shared_key').text, /unset spends on the same key as loopback \(env:K\)/);

    // When the key lookup itself fails, availability is unknown (not "no key"), and sharing is only "may".
    const blind = capCoverage({ providers: ps, providerCaps: caps, providerSpend: { loopback: { today: 0, month: 0 } }, credentials: null });
    assert.deepEqual(blind.unavailable, ['provider_keys']);
    const avail = Object.fromEntries([...blind.not_paid_per_key, ...blind.keys.flatMap((k) => k.providers)].map((r) => [r.provider, r.availability]));
    assert.deepEqual(avail, { locked: 'unknown', missing: 'unknown', loc: 'unknown', gift: 'unknown', loopback: 'unknown', unset: 'unknown', whisper: 'unknown' });
    assert.ok(blind.keys.every((k) => k.key_verified === false));
    assert.deepEqual(blind.keys.map((k) => k.key_ref), ['env:K', 'env:MISSING', 'vault:locked'], 'a provider that may spend is never dropped');
    assert.match(blind.gaps.find((g) => g.kind === 'shared_key').text, /unset may spend on the same key as loopback/);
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

t.test('precision-partial: a cap is compared unrounded, and a partial ledger read is unavailable only where it failed', () => {
    const ps = [P('tts', { secret_ref: 'env:T' })];
    const prov = capCoverage({ providers: ps, providerCaps: [{ provider_key: 'tts', daily_usd: null, monthly_usd: 1 }], credentials: CREDS(ps),
        providerSpend: { tts: { today: 0.1, month: 0.9999996 } } });
    const tts = prov.keys[0].providers[0];
    assert.deepEqual([tts.spent.month_usd, tts.over], [0.9999996, false], '$0.9999996 of $1 is not over, as capHit compares it');

    const routes = [R('default.chat', { capability: 'chat' }), R('chat.member', { alias_of: 'default.chat' }), R('my.chat', { alias_of: 'default.chat' }), R('default.json', { capability: 'chat' })];
    const caps = [{ task_kind: 'chat', monthly_cap_usd: 1 }, { task_kind: 'vision', monthly_cap_usd: 1 }];
    const full = capCoverage({ providers: [], providerCaps: [], routeCaps: caps, routes, kindCounts: { chat: 0.9999996, vision: 1 },
        routeSpend: [{ route_key: 'default.chat', cost_usd: 0.9999996 }], aliasHistory: [{ key: 'chat.member', alias_of: 'default.chat' }] });
    assert.equal(full.complete, true);
    const chat = full.route_caps.find((c) => c.task_kind === 'chat');
    assert.deepEqual([chat.spent_usd, chat.reached], [0.9999996, false], 'check() refuses at >= $1; $0.9999996 is not reached');
    assert.equal(full.route_caps.find((c) => c.task_kind === 'vision').reached, true);

    // The alias pairs fail alone: the counts (check()'s own query) still stand; which aliases they read does not.
    const noAliases = capCoverage({ providers: [], providerCaps: [], routeCaps: caps, routes, kindCounts: { chat: 0.5, vision: 0.25 },
        routeSpend: [{ route_key: 'default.chat', cost_usd: 0.5 }], aliasHistory: null });
    assert.deepEqual(noAliases.unavailable, ['route_aliases']);
    const c2 = noAliases.route_caps.find((c) => c.task_kind === 'chat');
    assert.deepEqual([c2.spent_usd, c2.reached, c2.counted, c2.recorded_not_counted], [0.5, false, null, null]);
    assert.deepEqual(c2.held.map((h) => [h.route, h.own_key_counted]), [['chat.member', true], ['default.chat', true], ['my.chat', null]],
        'a route of the kind is always counted; an alias the kind\'s table does not name is unknown, not "not counted"');

    // One count fails: only that kind is unknown.
    const oneCount = capCoverage({ providers: [], providerCaps: [], routeCaps: caps, routes, kindCounts: { chat: 0.5, vision: null },
        routeSpend: [], aliasHistory: [] });
    assert.deepEqual(oneCount.unavailable, ['kind_count:vision']);
    assert.equal(oneCount.route_caps.find((c) => c.task_kind === 'chat').spent_usd, 0.5);
    assert.deepEqual([oneCount.route_caps.find((c) => c.task_kind === 'vision').spent_usd, oneCount.route_caps.find((c) => c.task_kind === 'vision').reached], [null, null]);

    // The spend breakdown fails alone: counts stand, only spend no count reads cannot be named.
    const noSpend = capCoverage({ providers: [], providerCaps: [], routeCaps: caps, routes, kindCounts: { chat: 0.5, vision: 0 }, routeSpend: null, aliasHistory: [] });
    assert.deepEqual(noSpend.unavailable, ['route_spend']);
    assert.deepEqual([noSpend.route_caps[0].spent_usd, noSpend.route_caps[0].recorded_not_counted], [0.5, null]);
});

t.test('one-count-per-kind and alias-retarget: one count for the whole kind, every counted key labelled, nested aliases as check() reads them', () => {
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
            R('news.voice3', { alias_of: 'news.voice' }),
            R('live.tts', { capability: 'speak' }),
        ],
        kindCounts: { chat: 6.45, vision: 0.3, speech: 2.4 },
        aliasHistory: [
            { key: 'chat.member', alias_of: 'default.chat' }, { key: 'food.vision', alias_of: 'default.json' }, { key: 'food.vision', alias_of: 'default.chat' },
            { key: 'retired.chat', alias_of: 'default.chat' }, { key: 'pics.vision', alias_of: 'default.json' }, { key: 'space.ask', alias_of: 'old.ask' },
            { key: 'news.voice', alias_of: 'default.speech' }, { key: 'news.voice2', alias_of: 'default.speech' }, { key: 'news.voice2', alias_of: 'news.voice' },
            { key: 'news.voice3', alias_of: 'news.voice' },
        ],
        routeSpend: [
            { route_key: 'default.chat', cost_usd: 1.5 }, { route_key: 'chat.member', cost_usd: 0.25 }, { route_key: 'retired.chat', cost_usd: 0.7 },
            { route_key: 'default.messages', cost_usd: 4 }, { route_key: 'default.speech', cost_usd: 2 }, { route_key: 'news.voice2', cost_usd: 0.4 },
            { route_key: 'news.voice3', cost_usd: 0.6 }, { route_key: 'food.vision', cost_usd: 0.3 },
        ],
    });
    assert.equal(out.complete, true, JSON.stringify(out.unavailable));
    assert.deepEqual(out.route_caps.map((c) => c.task_kind), ['chat', 'speech', 'vision'], 'a 0 cap is no cap');
    const [chat, speech, vision] = out.route_caps;

    // One count for the whole kind (setup/caps check() since #1133): default.chat and default.messages share the $5.
    assert.deepEqual([chat.routes, chat.held.map((h) => h.route), chat.spent_usd, chat.reached],
        [['default.chat', 'default.messages'], ['chat.member', 'default.chat', 'default.messages', 'food.vision'], 6.45, true]);
    assert.ok(!out.gaps.some((g) => g.kind === 'separate_counts'), 'no kind is counted separately per route');
    assert.ok(!('counts' in chat));
    assert.deepEqual(chat.counted.map((k) => [k.route_key, k.link, k.now]), [
        ['chat.member', 'kind_route', 'leads_here'], ['default.chat', 'kind_route', 'leads_here'], ['default.messages', 'kind_route', 'leads_here'],
        ['food.vision', 'alias_now', 'leads_here'], ['retired.chat', 'alias_before', 'missing'], ['space.ask', 'kind_route', 'off'],
    ]);
    assert.ok(out.gaps.some((g) => g.kind === 'counted_not_held' && g.route_key === 'retired.chat' && /\$0\.7 recorded this month on retired\.chat counts against the chat cap, though a run on retired\.chat is no longer held by it \(it no longer exists\)/.test(g.text)));
    assert.ok(!out.gaps.some((g) => g.kind === 'counted_not_held' && g.route_key === 'space.ask'), 'nothing recorded, nothing named');
    assert.deepEqual(chat.not_held, [{ route: 'space.ask', why: 'old.ask is switched off' }]);

    // food.vision is a vision route in the kind table and now leads to default.chat: the vision count still sums it, and so does chat's.
    assert.deepEqual([vision.routes, vision.held.map((h) => h.route)], [['background.vision', 'default.json'], ['background.vision', 'default.json', 'pics.vision']]);
    assert.deepEqual(vision.not_held, [{ route: 'food.vision', why: 'now leads to default.chat, a chat route, held by the chat cap' }]);
    const food = vision.counted.find((k) => k.route_key === 'food.vision');
    assert.deepEqual([food.link, food.now, food.leads_to, food.also_counted_by, food.recorded_usd], ['kind_route', 'leads_elsewhere', 'default.chat', ['chat'], 0.3]);
    assert.deepEqual(chat.counted.find((k) => k.route_key === 'food.vision').also_counted_by, ['vision']);
    assert.ok(out.gaps.some((g) => g.kind === 'counted_not_held' && g.task_kind === 'vision' && /it now leads to default\.chat\); the same spend is also counted by the chat cap/.test(g.text)));

    // Nested: news.voice2 was a direct alias before (still counted, labelled former, leads here now); news.voice3 never
    // was, so it is held (refused at the cap) but its own recorded key is not counted.
    assert.deepEqual(speech.held.map((h) => [h.route, h.hops, h.own_key_counted]), [['default.speech', 0, true], ['news.voice', 1, true], ['news.voice2', 2, true], ['news.voice3', 2, false]]);
    assert.deepEqual(speech.counted.map((k) => [k.route_key, k.link, k.now]), [['default.speech', 'kind_route', 'leads_here'], ['news.voice', 'alias_now', 'leads_here'], ['news.voice2', 'alias_before', 'leads_here']]);
    assert.ok(!out.gaps.some((g) => g.kind === 'counted_not_held' && g.route_key === 'news.voice2'), 'a former alias that still leads here is no gap');
    assert.deepEqual(speech.recorded_not_counted, [{ route_key: 'news.voice3', cost_usd: 0.6 }]);
    assert.ok(out.gaps.some((g) => g.kind === 'spend_not_counted' && g.task_kind === 'speech' && /\$0\.6 spent this month on news\.voice3 is not counted by the speech cap/.test(g.text)));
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
});

t.test('calls-not-counted: a call on a capped route inside a run the cap does not count is named with its cost; a failed read is unknown', () => {
    const routes = [R('default.json', { capability: 'vision' }), R('background.vision', { capability: 'vision' }), R('food.vision', { alias_of: 'default.json' }),
        R('default.chat', { capability: 'chat' }), R('odd.vision', { alias_of: 'default.json' })];
    const routeCaps = [{ task_kind: 'vision', monthly_cap_usd: 5 }, { task_kind: 'chat', monthly_cap_usd: 9 }];
    const attempts = [
        { route_key: 'default.json', run_route_key: null, workflow_key: 'research.deep_dive', run_status: 'succeeded', run_this_month: true, cost_usd: 2 },    // no route: never checked
        { route_key: 'background.vision', run_route_key: 'default.chat', workflow_key: 'two.steps', run_status: 'succeeded', run_this_month: true, cost_usd: 1 }, // counted as chat
        { route_key: 'default.json', run_route_key: 'default.json', workflow_key: 'food.read', run_status: 'failed', run_this_month: true, cost_usd: 0.5 },     // failed
        { route_key: 'default.json', run_route_key: 'default.json', workflow_key: 'food.read', run_status: 'succeeded', run_this_month: true, cost_usd: 4 },    // counted
        { route_key: 'default.json', run_route_key: 'food.vision', workflow_key: 'food.read', run_status: 'cached', run_this_month: true, cost_usd: 3 },       // counted (an alias)
        { route_key: 'default.json', run_route_key: 'odd.vision', workflow_key: 'odd.read', run_status: 'succeeded', run_this_month: true, cost_usd: 0.25 },   // named whole above
        { route_key: 'default.chat', run_route_key: null, workflow_key: 'research.deep_dive', run_status: 'succeeded', run_this_month: true, cost_usd: 7 },    // chat's
        { route_key: 'default.json', run_route_key: null, workflow_key: 'free.read', run_status: 'succeeded', run_this_month: true, cost_usd: 0 },             // cost nothing
    ];
    const input = { routeCaps, routes, kindCounts: { vision: 7, chat: 1 }, attempts,
        routeSpend: [{ route_key: 'default.json', cost_usd: 4 }, { route_key: 'food.vision', cost_usd: 3 }, { route_key: 'odd.vision', cost_usd: 0.25 }],
        aliasHistory: [{ key: 'food.vision', alias_of: 'default.json' }] };
    const out = capCoverage(input);
    assert.equal(out.complete, true, JSON.stringify(out.unavailable));
    const vision = out.route_caps.find((c) => c.task_kind === 'vision');
    assert.deepEqual(vision.calls_not_counted.map((c) => [c.route_key, c.run_route_key, c.workflow_key, c.run_status, c.cost_usd, c.counted_by]), [
        ['background.vision', 'default.chat', 'two.steps', 'succeeded', 1, ['chat']],
        ['default.json', 'default.json', 'food.read', 'failed', 0.5, []],
        ['default.json', null, 'research.deep_dive', 'succeeded', 2, []],
    ]);
    assert.match(vision.calls_not_counted[0].why, /recorded under default\.chat, so the chat cap checked it and counts it instead/);
    assert.match(vision.calls_not_counted[1].why, /the run failed, and a cap counts only succeeded and cached runs/);
    assert.match(vision.calls_not_counted[2].why, /recorded under no route/);
    assert.deepEqual(vision.recorded_not_counted, [{ route_key: 'odd.vision', cost_usd: 0.25 }], 'a whole run under a key the count does not read is named once, there');
    const gap = out.gaps.find((g) => g.kind === 'calls_not_counted' && g.task_kind === 'vision');
    assert.equal(gap.text, '$3.5 spent this month on background.vision, default.json inside runs the vision cap does not count (food.read, research.deep_dive, two.steps).');
    const chat = out.route_caps.find((c) => c.task_kind === 'chat');
    assert.deepEqual(chat.calls_not_counted.map((c) => [c.route_key, c.workflow_key, c.cost_usd]), [['default.chat', 'research.deep_dive', 7]]);

    // current-month-call-in-prior-month-run: a call this month inside a run created last month is not taken by this month's
    // count, even when the run succeeded under the kind's own route or another kind's; the same call in this month's run is.
    const crossing = capCoverage({ ...input, attempts: [...attempts,
        { route_key: 'default.json', run_route_key: 'default.json', workflow_key: 'late.read', run_status: 'succeeded', run_this_month: false, cost_usd: 0.4 },
        { route_key: 'default.json', run_route_key: 'default.chat', workflow_key: 'late.two', run_status: 'succeeded', run_this_month: false, cost_usd: 0.1 },
        { route_key: 'default.json', run_route_key: 'default.json', workflow_key: 'late.read', run_status: 'succeeded', cost_usd: 9 }] });
    const lateRows = crossing.route_caps.find((c) => c.task_kind === 'vision').calls_not_counted.filter((c) => c.workflow_key.startsWith('late.'));
    assert.deepEqual(lateRows.map((c) => [c.workflow_key, c.run_route_key, c.run_this_month, c.cost_usd, c.counted_by]), [
        ['late.read', 'default.json', false, 0.4, []], ['late.read', 'default.json', false, 9, []], ['late.two', 'default.chat', false, 0.1, []],
    ], 'a call whose run month is not known to be this month is never taken by the count');
    assert.ok(lateRows.every((c) => /created before this month/.test(c.why)));
    assert.equal(crossing.gaps.find((g) => g.kind === 'calls_not_counted' && g.task_kind === 'vision').text.slice(0, 6), '$13 sp');

    // The calls cannot be read, or which keys a cap counts cannot: unknown, never an empty list.
    const blind = capCoverage({ ...input, attempts: null });
    assert.deepEqual(blind.unavailable, ['route_attempts']);
    assert.ok(blind.gaps.some((g) => g.kind === 'lookup_failed' && g.part === 'route_attempts'));
    assert.ok(blind.route_caps.every((c) => c.calls_not_counted === null) && !blind.gaps.some((g) => g.kind === 'calls_not_counted'));
    const noAliases = capCoverage({ ...input, aliasHistory: null });
    assert.ok(noAliases.route_caps.every((c) => c.calls_not_counted === null));
});

// ── Through the console, on one boot ──
let H = null;
let owner = null;
const SECRET = 'sk-capcov-secret-value-1234';
const OWN_SECRET = 'sk-capcov-own-value-5678';
async function shared() {
    if (H) return H;
    H = await boot({ env: { CAPCOV_KEY: SECRET } });
    const up = (key, extra = {}) => H.registry.upsertProvider({ key, kind: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:CAPCOV_KEY', base_url: `https://${key}.capcov.test/v1`, capabilities: ['chat'], default_model: 'm', ...extra });
    await up('cc-a');
    await up('cc-b');                                            // the store lists a vault entry for it, but it is locked
    await up('cc-own');                                          // its own vault entry is open: it sends that instead
    await up('cc-miss', { secret_ref: 'env:CAPCOV_ABSENT' });    // its key is not set: the router never calls it
    await up('cc-loc', { metadata: { local: true } });           // the router's local offer, on the same reference
    await up('cc-gift', { metadata: { paid: false } });          // a free offer, on the same reference
    owner = createOwnerConfig({ db: H.db, registry: H.registry });
    await owner.setCap({ provider_key: 'cc-a', monthly_usd: 5 }, { actor: 'test' });
    // capcov.voice was an alias of default.speech, then was repointed to default.chat; capcov.deep is two hops away.
    await H.registry.createRouteVersion('capcov.voice', { alias_of: 'default.speech' }, { actor: 'test' });
    await H.registry.createRouteVersion('capcov.voice', { alias_of: 'default.chat' }, { actor: 'test' });
    await H.registry.createRouteVersion('capcov.mid', { alias_of: 'default.speech' }, { actor: 'test' });
    await H.registry.createRouteVersion('capcov.deep', { alias_of: 'capcov.mid' }, { actor: 'test' });
    const at = new Date().toISOString();
    for (const [kind, amount] of [['speech', 1], ['chat', 50]]) {
        await H.db.prepare('INSERT INTO task_kind_caps (task_kind, monthly_cap_usd, updated_at, updated_by) VALUES (?, ?, ?, \'test\')').run(kind, amount, at);
    }
    const run = (id, routeKey, status, cost) => H.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, route_key, status, requester_type, requester_id, input, input_hash, cost_usd, created_at)
        VALUES (?, 'capcov', 1, ?, ?, 'service', 'test', '{}', 'x', ?, ?)`).run(id, routeKey, status, cost, at);
    await run('run_capcov1', 'default.speech', 'succeeded', 0.4999996);
    await run('run_capcov2', 'capcov.voice', 'succeeded', 0.5);
    await run('run_capcov3', 'default.speech', 'failed', 9);
    return H;
}
const read = async (h) => request(h.base, 'GET', '/api/v1/admin/console/cap-coverage', { tok: token('svc', ['ai.usage.read']) });

t.test('the console read: effective-class, precision and alias-retarget against what enforcement does, no key value, nothing written', async () => {
    const h = await shared();
    const realHints = h.vault.hints;
    h.vault.hints = async () => new Map([['cc-b', { hint: '…lock' }], ['cc-own', { hint: '…5678' }]]);
    vaultKeys._keys.set('cc-own', OWN_SECRET);
    try {
        const before = await h.db.prepare('SELECT COUNT(*)::int AS n FROM provider_spend_caps').get();
        const denied = await request(h.base, 'GET', '/api/v1/admin/console/cap-coverage', { tok: token('staff', ['ai.run.read']) });
        assert.equal(denied.status, 403);
        const r = await read(h);
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.complete, true, JSON.stringify(r.body.unavailable));

        // effective-class: cc-b's listed vault entry is locked, so it sends env:CAPCOV_KEY with cc-a; cc-own's is open.
        const key = r.body.keys.find((k) => k.key_ref === 'env:CAPCOV_KEY');
        assert.deepEqual(key.providers.map((p) => p.provider), ['cc-a', 'cc-b']);
        assert.equal(key.state, 'partly_capped');
        assert.ok(r.body.gaps.some((g) => g.kind === 'shared_key' && g.key_ref === 'env:CAPCOV_KEY' && g.uncapped.includes('cc-b')));
        assert.ok(r.body.keys.some((k) => k.key_ref === 'vault:cc-own' && k.providers[0].provider === 'cc-own'));
        const other = Object.fromEntries(r.body.not_paid_per_key.map((o) => [o.provider, [o.class, o.availability]]));
        assert.deepEqual([other['cc-miss'], other['cc-loc'], other['cc-gift']], [['paid', 'no_key'], ['local', 'available'], ['free', 'available']]);
        const hit = await owner.capHit('cc-a');
        const ccA = key.providers.find((p) => p.provider === 'cc-a');
        assert.deepEqual([ccA.spent.month_usd, ccA.over], [hit.spent_month, hit.over], 'the provider spend is what capHit compares');

        // precision: the speech count is check()'s own sum, unrounded: under $1, so not reached, and check() lets a run through.
        const speech = r.body.route_caps.find((c) => c.task_kind === 'speech');
        const counted = speech;
        const enforced = await setupCaps.check({ db: h.db, routeKey: 'default.speech' });
        assert.equal(counted.spent_usd, enforced.cost, 'the count shown is the count check() refuses by');
        assert.ok(counted.spent_usd < 1 && counted.spent_usd > 0.99999);
        assert.equal(counted.reached, false);

        // alias-retarget: capcov.voice is no longer held by the speech cap, yet its spend is still counted there and on default.chat.
        assert.ok(!counted.held.some((x) => x.route === 'capcov.voice'));
        const voice = counted.counted.find((k) => k.route_key === 'capcov.voice');
        assert.deepEqual([voice.link, voice.now, voice.leads_to, voice.also_counted_by, voice.recorded_usd], ['alias_before', 'leads_elsewhere', 'default.chat', ['chat'], 0.5]);
        assert.ok(r.body.gaps.some((g) => g.kind === 'counted_not_held' && g.task_kind === 'speech' && g.route_key === 'capcov.voice'));
        const chatCount = r.body.route_caps.find((c) => c.task_kind === 'chat');
        assert.deepEqual(chatCount.counted.find((k) => k.route_key === 'capcov.voice').link, 'alias_now');
        assert.equal(chatCount.spent_usd, (await setupCaps.check({ db: h.db, routeKey: 'default.chat' })).cost);
        assert.deepEqual(counted.held.find((x) => x.route === 'capcov.deep'), { route: 'capcov.deep', hops: 2, leads_to: 'default.speech', own_key_counted: false });

        assert.ok(!r.text.includes(SECRET) && !r.text.includes(OWN_SECRET), 'a key is named, never shown');
        const after = await h.db.prepare('SELECT COUNT(*)::int AS n FROM provider_spend_caps').get();
        assert.equal(after.n, before.n, 'reading coverage writes no cap');
    } finally {
        h.vault.hints = realHints;
        vaultKeys._keys.delete('cc-own');
    }
});

/** Make every statement whose SQL contains `needle` fail, by interposing on the handle (no DDL: the runtime role owns no table). */
async function outage(h, needle, fn) {
    const real = h.db.prepare;
    h.db.prepare = function prepare(sql, ...rest) {
        if (typeof sql === 'string' && sql.includes(needle)) {
            const fail = async () => { throw Object.assign(new Error('injected outage'), { code: 'test.outage' }); };
            return { get: fail, all: fail, run: fail };
        }
        return real.call(this, sql, ...rest);
    };
    try { return await fn(); } finally { h.db.prepare = real; }
}

t.test('injected-outage-under-runtime-role: each lookup fails in turn, through the handle, and only its own part is unavailable', async () => {
    const h = await shared();
    const cases = [
        ['FROM providers ORDER BY', ['providers'], (b) => b.keys === null],
        ['FROM provider_spend_caps ORDER BY', ['provider_caps'], (b) => b.keys === null && b.route_caps !== null],
        ['FROM usage_daily WHERE provider_key', ['provider_spend:cc-a'], (b) => b.keys.flatMap((k) => k.providers).find((p) => p.provider === 'cc-a').over === null],
        ['FROM task_kind_caps', ['route_caps'], (b) => b.route_caps === null && b.keys !== null],
        ['FROM routes r JOIN', ['routes'], (b) => b.route_caps === null],
        ['SELECT route_key, cost_usd AS cost FROM run_route_month_spend', ['route_spend'], (b) => b.route_caps.every((c) => c.recorded_not_counted === null && c.spent_usd != null)],
        ['SELECT DISTINCT key, alias_of', ['route_aliases'], (b) => b.route_caps.every((c) => c.counted === null && c.spent_usd != null)],
        ['JOIN requests q ON q.run_id', ['route_attempts'], (b) => b.route_caps.every((c) => c.calls_not_counted === null && c.spent_usd != null)],
    ];
    for (const [needle, parts, holds] of cases) {
        const r = await outage(h, needle, () => read(h));
        assert.equal(r.status, 200, `${needle}: ${r.text}`);
        assert.equal(r.body.complete, false, needle);
        assert.deepEqual(r.body.unavailable, parts, needle);
        assert.ok(holds(r.body), `${needle}: the failed part is null, the rest stands`);
        for (const p of parts) assert.ok(r.body.gaps.some((g) => g.kind === 'lookup_failed' && g.part === p), needle);
    }
    // check()'s count query fails: each capped kind is unknown on its own, nothing is called reached or not.
    const r = await outage(h, 'route_key IN (SELECT key FROM routes WHERE alias_of IN', () => read(h));
    assert.deepEqual(r.body.unavailable, ['kind_count:chat', 'kind_count:speech']);
    assert.ok(r.body.route_caps.every((c) => c.spent_usd === null && c.reached === null));
    // And it is healthy again once the handle is restored.
    assert.equal((await read(h)).body.complete, true);
});

t.test('exact-offer against the router: a speech run passes a reached Google TTS cap, and the read says so', async () => {
    let calls = 0;
    const google = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => { calls++; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ audioContent: Buffer.from('ID3 capcov').toString('base64') })); });
    });
    await new Promise((resolve) => google.listen(0, '127.0.0.1', resolve));
    const h = await boot({ env: { AI_STUB_FALLBACK: 'false', AI_GOOGLE_TTS_API_KEY: 'capcov-google-key', AI_GOOGLE_TTS_BASE_URL: `http://127.0.0.1:${google.address().port}` } });
    try {
        const speak = () => request(h.base, 'POST', '/v1/audio/speech', { tok: token('exchange', ['ai.app.run', 'ai.run.create', 'ai.run.read']), body: { model: 'tts-1', input: 'hello world', voice: 'gc_neural_chad' } });
        const first = await speak();
        assert.equal(first.status, 200, first.text.slice(0, 300));
        const oc = createOwnerConfig({ db: h.db, registry: h.registry });
        await oc.setCap({ provider_key: 'google-tts', daily_usd: 0.0000001, monthly_usd: null }, { actor: 'test' });
        assert.equal((await oc.capHit('google-tts')).over, true, 'the cap is reached');
        const before = calls;
        const second = await speak();
        assert.equal(second.status, 200, second.text.slice(0, 300));
        assert.equal(calls - before, 1, 'the router pinned the voice\'s exact offer and never checked the cap: Google was called (when enforcement holds exact runs, this gap goes)');
        const r = await read(h);
        assert.equal(r.status, 200, r.text);
        const row = r.body.keys.flatMap((k) => k.providers).find((p) => p.provider === 'google-tts');
        assert.deepEqual([row.over, row.exact_runs_held], [true, false]);
        const gap = r.body.gaps.find((g) => g.kind === 'exact_runs_not_held' && g.provider === 'google-tts');
        assert.ok(gap && gap.voices > 0, 'the read names the gap the speech run went through');
    } finally {
        await h.stop();
        await new Promise((resolve) => google.close(resolve));
    }
});

t.test('calls-outside-runs against the real caller: a reached vision cap refuses a run on default.json, a deep dive\'s call still runs there, and the read says so', async () => {
    const h = await shared();
    const at = new Date().toISOString();
    await h.db.prepare('INSERT INTO task_kind_caps (task_kind, monthly_cap_usd, updated_at, updated_by) VALUES (\'vision\', 1, ?, \'test\')').run(at);
    await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, route_key, status, requester_type, requester_id, input, input_hash, cost_usd, created_at)
        VALUES ('run_capcov_json', 'capcov', 1, 'default.json', 'succeeded', 'service', 'test', '{}', 'x', 0.75, ?)`).run(at);
    await h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, route_key, status, requester_type, requester_id, input, input_hash, cost_usd, created_at)
        VALUES ('run_capcov_bgv', 'capcov', 1, 'background.vision', 'succeeded', 'service', 'test', '{}', 'x', 0.5, ?)`).run(at);
    try {
        // One count for the kind: $0.75 on default.json and $0.5 on background.vision reach the $1 vision cap together.
        await assert.rejects(setupCaps.check({ db: h.db, routeKey: 'default.json' }), (err) => err.code === 'cap.reached', 'a run on default.json is refused');
        await assert.rejects(setupCaps.check({ db: h.db, routeKey: 'background.vision' }), (err) => err.code === 'cap.reached', 'a run on background.vision is refused');
        const seen = [];
        const pool = Object.assign(Object.create(h.pool), { execute: (route, ...rest) => { seen.push(route.key); return h.pool.execute(route, ...rest); } });
        await createLlm({ registry: h.registry, pool }).call({ routeKey: 'default.json', system: 's', user: 'u', retry: false }).catch(() => null);
        assert.deepEqual(seen, ['default.json'], 'the deep dive / search call reached the provider pool on the capped route: check() never ran for it');
        const r = await read(h);
        const vision = r.body.route_caps.find((c) => c.task_kind === 'vision');
        assert.deepEqual([vision.spent_usd, vision.reached], [await setupCaps.kindSpend({ db: h.db, kind: 'vision' }), true]);
        assert.equal(vision.spent_usd, 1.25, 'the read shows the one count both routes share');
        assert.ok(vision.routes.includes('default.json') && vision.routes.includes('background.vision'));
        assert.equal(vision.calls_outside_runs_held, false);
        assert.ok(r.body.gaps.some((g) => g.kind === 'calls_outside_runs_not_held' && g.task_kind === 'vision' && g.routes.includes('default.json')));
    } finally {
        await h.db.prepare('DELETE FROM runs WHERE id IN (\'run_capcov_json\', \'run_capcov_bgv\')').run();
        await h.db.prepare('DELETE FROM task_kind_caps WHERE task_kind = \'vision\'').run();
    }
});

t.test('calls-not-counted against check(): a deep dive\'s, a later step\'s and a failed run\'s calls on a capped route are named, and check() never counted them', async () => {
    const h = await shared();
    // A deep dive names no route, so runs.create resolves none and check() never runs for it.
    const dd = await h.registry.activeWorkflow('research.deep_dive');
    assert.ok(dd && dd.default_route == null && dd.steps.every((st) => !st.route), 'a deep dive names no route for check() to read');
    const at = new Date().toISOString();
    const lastMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1) - 86400000).toISOString();
    await h.db.prepare('INSERT INTO task_kind_caps (task_kind, monthly_cap_usd, updated_at, updated_by) VALUES (\'vision\', 5, ?, \'test\')').run(at);
    const run = (id, wf, routeKey, status, cost, when = at) => h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, route_key, status, requester_type, requester_id, input, input_hash, cost_usd, created_at)
        VALUES (?, ?, 1, ?, ?, 'service', 'test', '{}', 'x', ?, ?)`).run(id, wf, routeKey, status, cost, when);
    const call = (runId, seq, routeKey, cost, when = at) => h.db.prepare(`INSERT INTO requests (run_id, seq, operation, provider_key, route_key, status, cost_usd, created_at)
        VALUES (?, ?, 'chat', 'stub', ?, 'ok', ?, ?)`).run(runId, seq, routeKey, cost, when);
    const ids = ['run_cnc_dd', 'run_cnc_two', 'run_cnc_fail', 'run_cnc_ok', 'run_cnc_old'];
    try {
        const visionBefore = await setupCaps.kindSpend({ db: h.db, kind: 'vision' });
        const chatBefore = await setupCaps.kindSpend({ db: h.db, kind: 'chat' });
        await run('run_cnc_dd', 'research.deep_dive', null, 'succeeded', 3); await call('run_cnc_dd', 0, 'default.json', 2); await call('run_cnc_dd', 1, 'background.vision', 1);
        await run('run_cnc_two', 'capcov.two', 'default.chat', 'succeeded', 0.6); await call('run_cnc_two', 0, 'default.chat', 0.1); await call('run_cnc_two', 1, 'default.json', 0.5);
        await run('run_cnc_fail', 'capcov', 'default.json', 'failed', 0.75); await call('run_cnc_fail', 0, 'default.json', 0.75);
        await run('run_cnc_ok', 'capcov', 'default.json', 'succeeded', 1.25); await call('run_cnc_ok', 0, 'default.json', 1.25);
        await run('run_cnc_old', 'capcov', 'default.json', 'failed', 8, lastMonth); await call('run_cnc_old', 0, 'default.json', 8, lastMonth);
        // Enforcement: $5.6 was spent through default.json and background.vision this month; check() counts only the $1.25 run for vision.
        assert.equal((await setupCaps.check({ db: h.db, routeKey: 'default.json' })).cost, visionBefore + 1.25);
        assert.equal(await setupCaps.kindSpend({ db: h.db, kind: 'chat' }), chatBefore + 0.6, 'the later step\'s $0.5 is counted by the chat cap');
        const r = await read(h);
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.complete, true, JSON.stringify(r.body.unavailable));
        const vision = r.body.route_caps.find((c) => c.task_kind === 'vision');
        assert.equal(vision.spent_usd, visionBefore + 1.25);
        assert.deepEqual(vision.calls_not_counted.map((c) => [c.route_key, c.workflow_key, c.run_status, c.cost_usd, c.counted_by]), [
            ['background.vision', 'research.deep_dive', 'succeeded', 1, []],
            ['default.json', 'capcov.two', 'succeeded', 0.5, ['chat']],
            ['default.json', 'capcov', 'failed', 0.75, []],
            ['default.json', 'research.deep_dive', 'succeeded', 2, []],
        ], 'last month\'s failed run is not this month');
        const gap = r.body.gaps.find((g) => g.kind === 'calls_not_counted' && g.task_kind === 'vision');
        assert.ok(gap && gap.text.startsWith('$4.25 spent this month on background.vision, default.json inside runs the vision cap does not count'), gap && gap.text);
        assert.ok(!r.body.route_caps.find((c) => c.task_kind === 'chat').calls_not_counted.some((c) => c.workflow_key === 'capcov.two'), 'chat counts its own run');
    } finally {
        for (const id of ids) {
            await h.db.prepare('DELETE FROM requests WHERE run_id = ?').run(id);
            await h.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
        }
        await h.db.prepare('DELETE FROM task_kind_caps WHERE task_kind = \'vision\'').run();
    }
});

t.test('current-month-call-in-prior-month-run: a call made this month inside a run created last month is this month\'s uncounted spend; same-month and wholly prior-month controls', async () => {
    const h = await shared();
    const at = new Date().toISOString();
    const start = Date.parse(setupCaps.monthStart(Date.now()));
    const lastMinute = new Date(start - 60000).toISOString();          // the last minute of last month
    const lastMonth = new Date(start - 86400000).toISOString();
    await h.db.prepare('INSERT INTO task_kind_caps (task_kind, monthly_cap_usd, updated_at, updated_by) VALUES (\'vision\', 5, ?, \'test\')').run(at);
    const run = (id, routeKey, status, cost, when) => h.db.prepare(`INSERT INTO runs (id, workflow_key, workflow_version, route_key, status, requester_type, requester_id, input, input_hash, cost_usd, created_at)
        VALUES (?, 'capcov.cross', 1, ?, ?, 'service', 'test', '{}', 'x', ?, ?)`).run(id, routeKey, status, cost, when);
    const call = (runId, seq, cost, when) => h.db.prepare(`INSERT INTO requests (run_id, seq, operation, provider_key, route_key, status, cost_usd, created_at)
        VALUES (?, ?, 'chat', 'stub', 'default.json', 'ok', ?, ?)`).run(runId, seq, cost, when);
    const ids = ['run_cross_late', 'run_cross_now', 'run_cross_old', 'run_cross_ok'];
    const mine = async () => {
        const r = await read(h);
        assert.equal(r.status, 200, r.text);
        assert.equal(r.body.complete, true, JSON.stringify(r.body.unavailable));
        const vision = r.body.route_caps.find((c) => c.task_kind === 'vision');
        return { vision, rows: vision.calls_not_counted.filter((c) => c.workflow_key === 'capcov.cross'),
            gap: r.body.gaps.find((g) => g.kind === 'calls_not_counted' && g.task_kind === 'vision') };
    };
    try {
        const visionBefore = await setupCaps.kindSpend({ db: h.db, kind: 'vision' });
        const callsBefore = (await setupCaps.attemptSpend({ db: h.db })).filter((a) => a.workflow_key === 'capcov.cross').length;
        assert.equal(callsBefore, 0);
        // A failed run created in the last minute of last month, its $2 call made this month; a failed run of this month with a $1
        // call (same-month control); a failed run wholly last month with an $8 call (prior-month control).
        await run('run_cross_late', 'default.json', 'failed', 2, lastMinute); await call('run_cross_late', 0, 2, at);
        await run('run_cross_now', 'default.json', 'failed', 1, at); await call('run_cross_now', 0, 1, at);
        await run('run_cross_old', 'default.json', 'failed', 8, lastMonth); await call('run_cross_old', 0, 8, lastMonth);
        let got = await mine();
        assert.equal(got.rows.reduce((n, c) => n + c.cost_usd, 0), 3, 'this month\'s calls by their own date: $2 + $1, never last month\'s $8');
        assert.deepEqual(got.rows.map((c) => [c.run_status, c.run_this_month, c.cost_usd]).sort((a, b) => a[2] - b[2]), [['failed', true, 1], ['failed', false, 2]]);
        assert.ok(got.gap && got.gap.text.startsWith('$3 spent this month on default.json'), got.gap && got.gap.text);
        // A succeeded run created last month under the kind's own route, its $0.4 call made this month: check() counts runs by the
        // month they were created, so this month's count takes none of it, and the read names it.
        await run('run_cross_ok', 'default.json', 'succeeded', 0.4, lastMinute); await call('run_cross_ok', 0, 0.4, at);
        assert.equal(await setupCaps.kindSpend({ db: h.db, kind: 'vision' }), visionBefore, 'check() does not count last month\'s run this month');
        got = await mine();
        assert.equal(got.vision.spent_usd, visionBefore);
        const ok = got.rows.find((c) => c.run_status === 'succeeded');
        assert.deepEqual(ok && [ok.run_route_key, ok.run_this_month, ok.cost_usd, ok.counted_by], ['default.json', false, 0.4, []]);
        assert.match(ok.why, /created before this month/);
        assert.ok(got.gap.text.startsWith('$3.4 spent this month on default.json'), got.gap.text);
    } finally {
        for (const id of ids) {
            await h.db.prepare('DELETE FROM requests WHERE run_id = ?').run(id);
            await h.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
        }
        await h.db.prepare('DELETE FROM task_kind_caps WHERE task_kind = \'vision\'').run();
    }
});

t.test('shutdown', async () => { if (H) await H.stop(); });

t.run();
