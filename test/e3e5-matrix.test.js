'use strict';
// E3-E5 matrix (item 109): probe/cache failover, contributor benchmark credits, and free-pool limits.
//   (a) a transient failure opens the breaker at threshold 1; the next execute (inside the planning
//       memo window) never dispatches to the opened circuit again — the memo cannot serve a stale
//       dispatch — and after the cooldown exactly one half-open probe is spent before it reopens.
//   (b) a verified contributor run earns pending credits; the same run with the requester charged is
//       spendable; a self-served run earns 0 labelled self; a new seller's capped day earns at most
//       the cap, labelled capped. (Benchmark/canary coverage lives in community.test.js; this is the
//       credit-outcome matrix on top of it.)
//   (c) a per-subject free-pool quota refuses the third HTTP request 429 before dispatch: the seam
//       provider sees exactly the admitted two calls, and another subject is unaffected afterwards
//       (a quota refusal is not a provider failure and opens no circuit).
const assert = require('assert');
const { boot, request, token, suite, seamServer, fixedClock, trimProviders, ALL } = require('./helpers');
const { createCommunity } = require('../server/community');

const t = suite('e3e5-matrix');
const tok = token('live', ALL);
let h;
const clock = fixedClock('2026-11-13T10:00:30.000Z');

let flakyCalls = 0;
let okCalls = 0;
const flaky = () => seamServer(() => { flakyCalls++; return { status: 500, body: { error: { message: 'upstream down' } } }; });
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

t.test('(c) free-pool quota: third HTTP request is 429 before dispatch; another subject unaffected', async () => {
    // The seeded chat workflow pins the shared provider; point it at the seam by env (the
    // provider-router pattern) so HTTP dispatches are countable.
    const seam = await ok();
    const h2 = await boot({ clock, env: {
        AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0',
        AI_PROVIDER: 'openai', AI_BASE_URL: `${seam.url}/v1`,
    } });
    try {
        await trimProviders(h2, ['shared', 'local', 'stub', 'whisper']);
        await h2.quotas.upsert({ scope_type: 'service', scope_id: 'live', window: 'day', max_requests: 2 });
        okCalls = 0;
        const chat = (tk) => request(h2.base, 'POST', '/v1/chat/completions', { tok: tk, body: { model: 'openvibe/auto', messages: [{ role: 'user', content: 'hi' }] } });
        const r1 = await chat(tok); assert.strictEqual(r1.status, 200, r1.text);
        const r2 = await chat(tok); assert.strictEqual(r2.status, 200, r2.text);
        const r3 = await chat(tok);
        assert.strictEqual(r3.status, 429, r3.text);
        assert.strictEqual(r3.body && ((r3.body.error && r3.body.error.code) || r3.body.code), 'quota.exceeded', r3.text);
        assert.strictEqual(okCalls, 2, 'the seam provider saw exactly the admitted requests');
        const other = await chat(token('chat', ALL));
        assert.strictEqual(other.status, 200, 'a different subject still flows: the refusal opened no circuit and spent nothing of theirs: ' + other.text);
        assert.strictEqual(okCalls, 3);
    } finally { await seam.close(); await h2.stop(); }
});

t.test('(a) breaker opens, memo never dispatches stale, half-open probe fails once and reopens', async () => {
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

t.test('(b) verified run: pending without a charge, spendable with one, self-served earns 0', async () => {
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
    assert.strictEqual(sell.totals.spendable_credits_micro, CREDIT, 'the charged run is spendable');
    assert.strictEqual(sell.totals.pending_credits_micro, 2 * CREDIT, 'the earlier pending runs stay pending');
    const rows = await hh.db.prepare('SELECT earning_status, charge_id FROM community_usage ORDER BY created_at, id').all();
    assert.ok(rows.some((r) => r.earning_status === 'spendable' && r.charge_id === 'chg_mx1'), 'the spendable row carries its charge id');

    await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hello' }] },
        ctx: { communityOptIn: true, creditsRequired: true, runId: 'mx-self', requesterType: 'user', requesterId: OWNER, requesterChargeId: 'chg_self' } });
    sell = await c.sell(OWNER);
    assert.strictEqual(sell.totals.self_served_requests, 1);
    assert.strictEqual(sell.totals.pending_credits_micro + sell.totals.spendable_credits_micro, 3 * CREDIT, 'self-served earned nothing');
});

t.test('(b) a new seller\'s charged run over the daily cap lands capped at the cap', async () => {
    const hh = await getCommunityH();
    const c = await communityFor(hh.db, fakeMachines(), 100);
    const base = { communityOptIn: true, creditsRequired: true, requesterType: 'user', requesterId: OTHER, requesterChargeId: 'chg_cap' };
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
