'use strict';
// Contributor report (plan item 118): a declared quantization must match the reported one when both sides
// name one, and reputation carries a distinct latency factor — measured dispatch latency against the cohort
// median — on top of the canary/spot/uptime score.
const assert = require('assert');
const { boot, suite, closeSharedDatabase } = require('./helpers');
const { createCommunity, fingerprintMatches, latencyPenalty } = require('../server/community');

const OWNER = 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A1';
const MACHINE = 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1';
const t = suite('community-latency');
let sharedH = null;
let sharedStop = null;
async function getH() {
    if (!sharedH) { sharedH = await boot({ env: { AI_COMMUNITY: 'false' } }); sharedStop = sharedH.stop.bind(sharedH); }
    for (const table of ['community_offers', 'community_usage', 'community_kudos_ledger']) await sharedH.db.prepare(`DELETE FROM ${table}`).run();
    return { ...sharedH, stop: async () => {} };
}

function offerDoc(over = {}) {
    return {
        offer_id: `ai:${MACHINE}`, machine_id: MACHINE, owner: OWNER,
        models: ['llama3.1:8b'], hours: { start: '00:00', end: '23:59', tz: 'UTC' }, concurrency: 1,
        price: { in_per_million: 10, out_per_million: 30 }, audience: 'everyone', group: null, ready: true,
        health: { status: 'up' }, ...over,
    };
}

async function communityFor(db) {
    const fetchImpl = async (url) => {
        if (url.includes('/internal/ai/offers')) return { ok: true, json: async () => ({ offers: [offerDoc()] }) };
        return { ok: false, status: 404, json: async () => null };
    };
    let ms = Date.parse('2026-11-06T12:00:00Z');
    return createCommunity({
        db, machines: { enabled: true, async chat() { throw new Error('unused'); } }, fetchImpl,
        clock: { now: () => ms }, random: () => 0,
        config: { networkInternalUrl: 'http://network.test', console: { clientId: 'ai' }, community: { enabled: true, refreshMs: 1000, canaryMaxAgeMs: 21600000, spotRate: 0, canaryTimeoutMs: 5000, trustDays: 7, dailyEarningCapMicro: 100000000, kudosPerThousandTokens: 1 } },
        env: {}, tokens: { getToken: async () => 'test-token' }, log: { warn() {}, error() {} },
    });
}

t.test('fingerprint: both-sides quantization mismatch fails; one-sided stays allowed', async () => {
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q8_0', 'llama3.1:8b-q4_k_m'), false, 'declared q4, served q8: not the declared model');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-gguf', 'llama3.1:8b-awq'), false, 'gguf vs awq contradicts');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q8_0', 'llama3.1:8b-q8_0'), true);
    assert.strictEqual(fingerprintMatches('llama3.1:8b', 'llama3.1:8b-q4_k_m'), true, 'bare report of a declared quantization: unverifiable, allowed');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q4_k_m', 'llama3.1:8b'), true, 'server-added suffix: allowed');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-instruct', 'llama3.1:8b'), true, 'instruct is a variant tag, not a quantization');
    assert.strictEqual(fingerprintMatches('mistral:7b-q8_0', 'llama3.1:8b-q8_0'), false, 'different base still fails');
});

t.test('latencyPenalty curve: 0 at or below the cohort median, bounded at 10', async () => {
    assert.strictEqual(latencyPenalty(100, 100), 0);
    assert.strictEqual(latencyPenalty(50, 100), 0);
    assert.strictEqual(latencyPenalty(200, 100), 5);
    assert.strictEqual(latencyPenalty(400, 100), 8);
    assert.strictEqual(latencyPenalty(100000, 100), 10);
    assert.strictEqual(latencyPenalty(0, 100), 0);
    assert.strictEqual(latencyPenalty(500, 0), 0);
    assert.strictEqual(latencyPenalty(null, 100), 0);
});

async function seedOffer(h, suffix, latencyMs, n = 5) {
    const offerId = `ai:${MACHINE}-${suffix}`;
    const key = `${offerId}|llama3.1:8b`;
    await h.db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status,
        canary_passes, canary_failures, checks, up_checks, reputation, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'llama3.1:8b', '["llama3.1:8b"]', 10, 30, 'verified', 9, 0, 4, 4, 90, now(), now())`)
        .run(key, offerId, `${MACHINE}-${suffix}`, OWNER);
    for (let i = 0; i < n; i++) {
        await h.db.prepare(`INSERT INTO community_usage (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, tokens_in, tokens_out, latency_ms, credits_micro, verified, self_served, earning_status, created_at)
            VALUES (?, ?, ?, ?, ?, 'llama3.1:8b', ?, 10, 5, ?, 100, true, false, 'pending', now())`)
            .run(`cu_seed_${suffix}_${i}`, key, offerId, `${MACHINE}-${suffix}`, OWNER, `seed-${suffix}-${i}`, latencyMs);
    }
    return key;
}

t.test('refreshReputation subtracts the latency penalty and sell() exposes the factor separately', async () => {
    const h = await getH();
    try {
        const keyA = `${offerDoc().offer_id}|llama3.1:8b`;
        await h.db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status,
            canary_passes, canary_failures, checks, up_checks, reputation, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'llama3.1:8b', '["llama3.1:8b"]', 10, 30, 'verified', 9, 0, 4, 4, 90, now(), now())`)
            .run(keyA, offerDoc().offer_id, MACHINE, OWNER);
        for (let i = 0; i < 5; i++) {
            await h.db.prepare(`INSERT INTO community_usage (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, tokens_in, tokens_out, latency_ms, credits_micro, verified, self_served, earning_status, created_at)
                VALUES (?, ?, ?, ?, ?, 'llama3.1:8b', ?, 10, 5, 100, 100, true, false, 'pending', now())`)
                .run(`cu_seed_a_${i}`, keyA, offerDoc().offer_id, MACHINE, OWNER, `seed-a-${i}`);
        }
        const keyB = await seedOffer(h, 'b', 500);
        const keyC = await seedOffer(h, 'c', 100);
        const c = await communityFor(h.db);
        for (const key of [keyA, keyB, keyC]) await c._test.refreshReputation(key);
        const rep = async (key) => Number((await h.db.prepare('SELECT reputation FROM community_offers WHERE offer_key = ?').get(key)).reputation);
        const [ra, rb, rc] = [await rep(keyA), await rep(keyB), await rep(keyC)];
        assert.strictEqual(rb, ra - 8, `5x cohort median costs 8 (a=${ra} b=${rb} c=${rc})`);
        assert.strictEqual(rc, ra, 'at the median there is no penalty');
        const sell = await c.sell(OWNER);
        const viewA = sell.offers.find((o) => o.offer_id === offerDoc().offer_id);
        assert.ok(viewA, 'seller dashboard lists offer A');
        assert.strictEqual(viewA.latency.avg_ms, 100);
        assert.strictEqual(viewA.latency.samples, 5);
        assert.strictEqual(viewA.latency.cohort_median_ms, 100);
        assert.strictEqual(viewA.latency.penalty, 0, 'the latency factor is visible as its own term, not folded silently into reputation');
        // No latency data anywhere: scores are the plain verification score (regression guard for pre-118 behaviour).
        for (const table of ['community_usage']) await h.db.prepare(`DELETE FROM ${table}`).run();
        await c._test.refreshReputation(keyB);
        assert.strictEqual(await rep(keyB), ra, 'with no latency samples the penalty is 0');
    } finally { await h.stop(); }
});

async function teardown() {
    const errors = [];
    if (sharedStop) { const stop = sharedStop; sharedStop = null; try { await stop(); } catch (err) { errors.push(err); } }
    try { await closeSharedDatabase(); } catch (err) { errors.push(err); }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'teardown failed');
}
const realExit = process.exit.bind(process);
process.exit = (code) => { teardown().then(() => realExit(code), (err) => { console.error(err); realExit(1); }); };
t.run();
