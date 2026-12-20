'use strict';
// E3-E5 matrix (item 109): probe/cache failover, contributor benchmark credits, and free-pool limits.
//   (a) a transient failure opens the breaker at threshold 1 and the next execute never dispatches to
//       the opened circuit. (The planning memo is per-candidates()-pass and dispatch health reads run
//       outside it by construction — server/providers/index.js + server/read-memo.js, unit-checked
//       below — so this asserts the breaker exclusion itself, across separate executes, not a shared
//       memo across requests.) After the cooldown, concurrent executes spend exactly one half-open
//       probe between them before it reopens.
//   (b) BOOKKEEPING ONLY: a verified contributor run earns pending credits; with a charge reference
//       recorded it is spendable; self-served earns 0; a new seller's capped day earns at most the
//       cap. The injected charge id is a bookkeeping reference at the community layer — it does NOT
//       prove requester charging. The production settle->spendable wiring is AI#960 (markSpendable,
//       runs.js settle hook + credit-settlements retry) and is not claimed here.
//       (Benchmark/canary coverage lives in community.test.js; this is the credit-outcome matrix.)
//   (c) a per-actor free-pool quota (actor scope '*' under the SAME service token) refuses the third
//       HTTP request 429 before dispatch: the seam provider sees exactly the admitted two calls, and a
//       different actor in the same service pool still flows afterwards (a quota refusal is not a
//       provider failure and opens no circuit).
const assert = require('assert');
const { boot, request, token, suite, seamServer, fixedClock, trimProviders, ALL } = require('./helpers');
const { createCommunity } = require('../server/community');

const t = suite('e3e5-matrix');
const tok = token('live', ALL);
let h;
const clock = fixedClock('2026-11-13T10:00:30.000Z');

let flakyCalls = 0;
let okCalls = 0;
let flakyDelayMs = 0;
const flaky = () => seamServer(async () => { flakyCalls++; if (flakyDelayMs) await new Promise((r) => setTimeout(r, flakyDelayMs)); return { status: 500, body: { error: { message: 'upstream down' } } }; });
const ok = () => seamServer((body, req) => {
    okCalls++;
    if (req && req.url.includes('/chat/completions')) return { choices: [{ index: 0, message: { role: 'assistant', content: 'a real answer' }, finish_reason: 'stop' }], model: 'seam-model', usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } };
    return { text: 'a real answer', model: 'seam-model', usage: { input: 5, output: 2 } };
});

async function provider(body) {
    const r = await request(h.base, 'POST', '/api/v1/providers', { tok, body: { kind: 'http', auth_mode: 'none', timeout_ms: 3000, ...body } });
    assert.strictEqual(r.status, 201, r.text);
}
async function model(providerKey, modelKey, price) {
    const r = await request(h.base, 'POST', '/api/v1/models', { tok, body: { provider_key: providerKey, model_key: modelKey, type: 'chat', cost: { in_per_mtok: price, out_per_mtok: price } } });
    assert.strictEqual(r.status, 201, r.text);
}
async function route(key, body) {
    const r = await request(h.base, 'POST', `/api/v1/routes/${key}/versions`, { tok, body });
    assert.strictEqual(r.status, 201, r.text);
    return r.body.route;
}
const chatReq = () => ({ messages: [{ role: 'user', content: 'hi' }], timeoutMs: 2000 });

t.test('boot: breaker opens on one transient failure; quota on the live service', async () => {
    h = await boot({ clock, env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        AI_BREAKER_FAILURES: '1', AI_BREAKER_COOLDOWN_MS: '60000',
    } });
    await trimProviders(h, ['shared', 'local', 'stub', 'whisper']);
    const f = await flaky(); const o = await ok();
    h._seams = [f, o];
    await provider({ key: 'flaky', base_url: f.url, capabilities: ['chat'] });
    await provider({ key: 'pricey', base_url: o.url, capabilities: ['chat'] });
    await model('flaky', 'm-flaky', 1);
    await model('pricey', 'm-pricey', 5);
    await route('test.failover', { capability: 'chat', primary: { provider: 'flaky', model: 'm-flaky' }, fallbacks: [{ provider: 'pricey', model: 'm-pricey' }] });
    // (c) runs on its own boot below: the HTTP chat workflow pins the seeded shared route,
    // so its seam is pointed at by env there, not by a route version here.
});

t.test('(c) free-pool quota: third request in the actor window is 429 before dispatch; another actor in the same pool unaffected', async () => {
    // The seeded chat workflow pins the shared provider; point it at the seam by env (the
    // provider-router pattern) so HTTP dispatches are countable.
    const seam = await ok();
    const h2 = await boot({ clock, env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0', AI_FREE_PROVIDERS: 'shared', AI_FREE_MAX_OUTPUT_PRICE_USD_PER_MTOK: '100', AI_FREE_DAILY_TOKENS: '1000000',
        AI_PROVIDER: 'openai', AI_BASE_URL: `${seam.url}/v1`,
    } });
    try {
        await trimProviders(h2, ['shared', 'local', 'stub', 'whisper']);
        // Actor scope '*': one window PER ACTOR, both actors arriving through the same svc:live token
        // (on_behalf_of differs) — the same service pool, not a different service's pool.
        await h2.quotas.upsert({ scope_type: 'actor', scope_id: '*', window: 'day', max_requests: 2 });
        okCalls = 0;
        const actorA = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
        const actorB = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2';
        // Runs endpoint: body.on_behalf_of is what sets the run's actorKey (the quota's actor scope);
        // the caller token stays the same svc:live throughout — one service, one pool, two actors.
        const chat = (actor) => request(h2.base, 'POST', '/api/v1/runs?wait=8000', {
            tok: token('live', ALL),
            body: { workflow: 'ai.complete', input: { messages: [{ role: 'user', content: 'hi' }] }, on_behalf_of: { type: 'user', id: actor } },
        });
        const r1 = await chat(actorA); assert.strictEqual(r1.status, 201, r1.text);
        assert.strictEqual(r1.body.run && r1.body.run.status, 'succeeded', r1.text);
        const r2 = await chat(actorA); assert.strictEqual(r2.status, 201, r2.text);
        const r3 = await chat(actorA);
        assert.strictEqual(r3.status, 429, r3.text);
        assert.strictEqual(r3.body && ((r3.body.error && r3.body.error.code) || r3.body.code), 'quota.exceeded', r3.text);
        assert.strictEqual(okCalls, 2, 'the seam provider saw exactly the admitted requests');
        const other = await chat(actorB);
        assert.strictEqual(other.status, 201, 'a different actor in the SAME service pool still flows: the refusal opened no circuit and spent nothing of theirs: ' + other.text);
        assert.strictEqual(okCalls, 3);
    } finally { await seam.close(); await h2.stop(); }
});

t.test('(a) breaker opens at one failure, next execute excludes the circuit, half-open probe fails once and reopens', async () => {
    const rr = await h.registry.resolveRoute('test.failover');
    const exec = () => h.pool.execute(rr, 'chat', chatReq(), { routeKey: rr.key, routeVersion: rr.version, logRequest: () => {} });

    flakyCalls = 0; okCalls = 0;
    const e1 = await exec();
    assert.strictEqual(e1.provider, 'pricey', 'the fallback answers');
    assert.strictEqual(flakyCalls, 1, 'the primary was tried once');
    const f1 = e1.explain.candidates.find((c) => c.provider === 'flaky');
    assert.ok(f1, 'explain names the failed primary');

    const e2 = await exec();
    assert.strictEqual(e2.provider, 'pricey');
    assert.strictEqual(flakyCalls, 1, 'inside the memo window the opened circuit is still excluded — no stale dispatch');
    const f2 = e2.explain.candidates.find((c) => c.provider === 'flaky');
    assert.ok(f2 && f2.eligible === false, 'flaky is ineligible while its circuit is open: ' + JSON.stringify(f2));

    clock.advance(61000);   // past the 60 s cooldown: half-open
    const e3 = await exec();
    assert.strictEqual(e3.provider, 'pricey', 'the probe failed and the fallback answered');
    assert.strictEqual(flakyCalls, 2, 'exactly one half-open probe was spent');

    const e4 = await exec();
    assert.strictEqual(e4.provider, 'pricey');
    assert.strictEqual(flakyCalls, 2, 'the failed probe reopened the circuit');

    // Concurrent probes overlap for real: three executes race the half-open window while the flaky
    // upstream is slow to fail; exactly one probe dispatch may be spent between them all.
    clock.advance(61000);
    flakyDelayMs = 250;
    flakyCalls = 0;
    try {
        const results = await Promise.all(Array.from({ length: 8 }, () => exec()));
        assert.ok(results.every((r) => r.provider === 'pricey'), 'every racer falls back to the healthy provider');
        assert.strictEqual(flakyCalls, 1, 'concurrent half-open executes share a single probe, never parallel probes');
    } finally { flakyDelayMs = 0; }
});

t.test('(a) the read memo is per-planning-pass and nested passes reuse it', async () => {
    const { memo, runWithMemo } = require('../server/read-memo');
    assert.strictEqual(memo(), null, 'outside a planning pass there is no memo');
    await runWithMemo(async () => {
        const mine = memo();
        assert.ok(mine, 'a planning pass opens a memo');
        mine.set('k', 'v1');
        await runWithMemo(async () => {
            assert.strictEqual(memo(), mine, 'a nested pass reuses the enclosing memo (one candidates() call, many reads)');
        });
        assert.strictEqual(memo().get('k'), 'v1');
    });
    assert.strictEqual(memo(), null, 'the memo ends with the pass: the next execute reads fresh');
});

t.test('(a) two models sharing the legacy provider-wide circuit share one probe reservation', async () => {
    // No per-model circuit rows: health falls back to the legacy provider_health row, which is ONE
    // circuit for the whole provider. Keying reservations by model would let both models probe at
    // once; keying by the actual circuit lets exactly one through (FIX round 2).
    const leg = await flaky();
    h._seams.push(leg);
    await provider({ key: 'legacyprov', base_url: leg.url, capabilities: ['chat'] });
    await model('legacyprov', 'lm-a', 1);
    await model('legacyprov', 'lm-b', 1);
    await route('test.legacy-a', { capability: 'chat', primary: { provider: 'legacyprov', model: 'lm-a' }, fallbacks: [{ provider: 'pricey', model: 'm-pricey' }] });
    await route('test.legacy-b', { capability: 'chat', primary: { provider: 'legacyprov', model: 'lm-b' }, fallbacks: [{ provider: 'pricey', model: 'm-pricey' }] });
    const openedAt = clock.now() - 61000;
    await h.db.prepare(`INSERT INTO provider_health (provider_key, state, consecutive_failures, opened_at, exhausted_at, last_error, last_success_at, last_failure_at)
        VALUES ('legacyprov', 'open', 1, ?, NULL, 'down', NULL, ?) ON CONFLICT (provider_key) DO UPDATE SET state = 'open', opened_at = EXCLUDED.opened_at`)
        .run(openedAt, openedAt);
    const execFor = async (key) => {
        const rr = await h.registry.resolveRoute(key);
        return h.pool.execute(rr, 'chat', chatReq(), { routeKey: rr.key, routeVersion: rr.version, logRequest: () => {} });
    };
    flakyCalls = 0;
    flakyDelayMs = 250;
    try {
        const results = await Promise.all([execFor('test.legacy-a'), execFor('test.legacy-b'), execFor('test.legacy-a'), execFor('test.legacy-b')]);
        assert.ok(results.every((r) => r.provider === 'pricey'), 'every racer falls back');
        assert.strictEqual(flakyCalls, 1, 'one legacy provider-wide circuit, one probe across both models');
    } finally { flakyDelayMs = 0; }
});

// ── (b) contributor credits, at the community service level (fake machines as in community.test.js) ──
const OWNER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
const OTHER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B2';
const MACHINE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
function fakeMachines() {
    return {
        enabled: true, calls: [],
        async chat({ machine, model, messages }) {
            const last = messages[messages.length - 1].content;
            let text;
            if (last.includes('OPENVIBE-CANARY')) text = 'OPENVIBE-CANARY-7F3A';
            else if (last.includes('17 + 25')) text = '42';
            else if (last.includes('canary-ok')) text = 'canary-ok';
            else text = `You said: ${last}`;
            return { text, message: { role: 'assistant', content: text }, model, usage: { input: 10, output: 5 }, finish: 'stop' };
        },
    };
}
async function communityFor(db, machines, dailyCapMicro = 100000000) {
    let ms = Date.parse('2026-11-06T12:00:00Z');
    const fetchImpl = async (url) => {
        if (String(url).includes('/internal/ai/offers')) return { ok: true, json: async () => ({ offers: [{
            offer_id: `ai:${MACHINE}`, machine_id: MACHINE, owner: OWNER, models: ['llama3.1:8b'],
            hours: { start: '00:00', end: '23:59', tz: 'UTC' }, concurrency: 1,
            price: { in_per_million: 10, out_per_million: 30 }, audience: 'everyone', group: null, ready: true, health: { status: 'up' },
        }] }) };
        if (String(url).includes('/followers')) return { ok: true, json: async () => ({ follows: [], next_cursor: null }) };
        if (String(url).includes('/internal/identity/resolve')) {
            const id = decodeURIComponent(String(url).split('subject_id=')[1] || '');
            return { ok: true, json: async () => ({ subject: { id } }) };
        }
        return { ok: false, status: 404, json: async () => null };
    };
    return createCommunity({
        db, machines, fetchImpl, clock: { now: () => ms }, random: () => 0,
        config: { networkInternalUrl: 'http://network.test', console: { clientId: 'ai' },
            community: { enabled: true, refreshMs: 1000, canaryMaxAgeMs: 21600000, spotRate: 0, canaryTimeoutMs: 5000, trustDays: 7, dailyEarningCapMicro: dailyCapMicro, kudosPerThousandTokens: 1 } },
        env: {}, tokens: { getToken: async () => 'test-token' }, log: { warn() {}, error() {} },
    });
}

let communityH = null;
async function getCommunityH() {
    if (!communityH) communityH = await boot({ env: { AI_COMMUNITY: 'false' } });
    for (const table of ['community_offers', 'community_usage', 'community_kudos_ledger']) {
        await communityH.db.prepare(`DELETE FROM ${table}`).run();
    }
    return communityH;
}
const CREDIT = 250;   // 10 in-tokens × 10 + 5 out-tokens × 30, per million → micro-credits

t.test('(b) earning bookkeeping: pending without a charge reference, spendable with one recorded, self-served earns 0', async () => {
    const hh = await getCommunityH();
    const c = await communityFor(hh.db, fakeMachines());
    const base = { communityOptIn: true, creditsRequired: true, requesterType: 'user', requesterId: OTHER };
    await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] }, ctx: { ...base, runId: 'mx-first' } });   // canary + verify
    await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] }, ctx: { ...base, runId: 'mx-pending' } });
    let sell = await c.sell(OWNER);
    assert.strictEqual(sell.totals.pending_credits_micro, 2 * CREDIT, 'both verified uncharged runs are pending (the canary verifies inside the first execute)');
    assert.strictEqual(sell.totals.spendable_credits_micro, 0);

    await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] }, ctx: { ...base, runId: 'mx-charged', requesterChargeId: 'chg_mx1' } });
    sell = await c.sell(OWNER);
    assert.strictEqual(sell.totals.spendable_credits_micro, CREDIT, 'the run with a charge reference recorded is spendable (bookkeeping; charging itself is AI#960)');
    assert.strictEqual(sell.totals.pending_credits_micro, 2 * CREDIT, 'the earlier pending runs stay pending');
    const rows = await hh.db.prepare('SELECT earning_status, charge_id FROM community_usage ORDER BY created_at, id').all();
    assert.ok(rows.some((r) => r.earning_status === 'spendable' && r.charge_id === 'chg_mx1'), 'the spendable row carries its charge id');

    await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] },
        ctx: { communityOptIn: true, creditsRequired: true, runId: 'mx-self', requesterType: 'user', requesterId: OWNER, requesterChargeId: 'chg_self' } });
    sell = await c.sell(OWNER);
    assert.strictEqual(sell.totals.self_served_requests, 1);
    assert.strictEqual(sell.totals.pending_credits_micro + sell.totals.spendable_credits_micro, 3 * CREDIT, 'self-served earned nothing');
});

t.test('(b) a new seller\'s run over the daily cap lands capped at the cap (no charge reference needed)', async () => {
    const hh = await getCommunityH();
    const c = await communityFor(hh.db, fakeMachines(), 100);
    const base = { communityOptIn: true, creditsRequired: true, requesterType: 'user', requesterId: OTHER };
    await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] }, ctx: { ...base, runId: 'mx-cap-first' } });
    const out = await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] }, ctx: { ...base, runId: 'mx-capped' } });
    assert.strictEqual(out.explain.community.earning_status, 'capped');
    const sell = await c.sell(OWNER);
    assert.strictEqual(sell.totals.pending_credits_micro + sell.totals.spendable_credits_micro, 100, 'earnings stop at the new-seller daily cap');
});

t.test('stop', async () => {
    if (h) { for (const s of h._seams || []) await s.close(); await h.stop(); }
    if (communityH) await communityH.stop();
});

t.run();
