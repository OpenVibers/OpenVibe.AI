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

t.test('fingerprint: compound labels parse fully and equivalent GGUF spellings match', async () => {
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q4_k_m-instruct', 'llama3.1:8b-q8_0'), false, 'a quant hiding behind -instruct still contradicts');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q4_k_m-instruct', 'llama3.1:8b-q4_k_m'), true, 'same quant plus a format tag matches');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-gguf-q4_k_m', 'llama3.1:8b:q4km'), true, 'equivalent GGUF spellings match (separator/case/reorder)');
    assert.strictEqual(fingerprintMatches('llama3.1:8b:GGUF-Q4_K_M', 'llama3.1:8b-q4_k_m'), true);
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q4_k_m.gguf', 'llama3.1:8b-q4_k_m'), true, 'a trailing .gguf file suffix is a format tag');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-awq-q8_0', 'llama3.1:8b-q4_k_m'), false, 'compound contradicting quant fails');
    assert.strictEqual(fingerprintMatches('Llama-3.1-8B-Instruct-Q4_K_M.gguf', 'llama3.1:8b-q4_k_m'), true, 'GGUF filename spelling (case, dashes, publisher-style name) matches the registry id');
    assert.strictEqual(fingerprintMatches('llama3.1-8b-q4_k_m', 'llama3.1:8b-q4_k_m'), true, 'dash vs colon in the name part is spelling only');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q8_0', 'Llama-3.1-8B-Q4_K_M.gguf'), false, 'separator-free bases still contradict on quant');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q8_0.gguf', 'llama3.1:8b-q4_k_m.gguf'), false, 'both compound, different quants');
    assert.strictEqual(fingerprintMatches('llama3.1:8b-gguf', 'llama3.1:8b-awq'), false, 'gguf vs awq still contradicts');
    assert.strictEqual(fingerprintMatches(null, 'llama3.1:8b'), false);
    assert.strictEqual(fingerprintMatches('llama3.1:8b-q4_k_m', ''), false);
});

async function usageRow(h, { id, key, offerId, machine, model = 'llama3.1:8b', latency, verified = true, selfServed = false, earning = 'pending', createdAt = null, credits = 100 }) {
    await h.db.prepare(`INSERT INTO community_usage (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, tokens_in, tokens_out, latency_ms, credits_micro, verified, self_served, earning_status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 10, 5, ?, ?, ?, ?, ?, ${createdAt ? `'${createdAt}'` : 'now()'})`)
        .run(id, key, offerId, machine, OWNER, model, id, latency, credits, verified, selfServed, earning);
}
function communityWith(db, { chat, offersList = null, spotRate = 0 } = {}) {
    const fetchImpl = async (url) => {
        if (url.includes('/internal/ai/offers')) return { ok: true, json: async () => ({ offers: offersList || [offerDoc()] }) };
        return { ok: false, status: 404, json: async () => null };
    };
    let ms = Date.parse('2026-11-06T12:00:00Z');
    return createCommunity({
        db, machines: { enabled: true, chat: chat || (async () => { throw new Error('unused'); }) }, fetchImpl,
        clock: { now: () => ms }, random: () => 0,
        config: { networkInternalUrl: 'http://network.test', console: { clientId: 'ai' }, community: { enabled: true, refreshMs: 1000, canaryMaxAgeMs: 21600000, spotRate, canaryTimeoutMs: 5000, trustDays: 7, dailyEarningCapMicro: 100000000, kudosPerThousandTokens: 1 } },
        env: {}, tokens: { getToken: async () => 'test-token' }, log: { warn() {}, error() {} },
    });
}

t.test('cohort is comparable-only: self-served, free, stale and other-model rows never move the median; even-count median averages; own-sample minimum gates', async () => {
    const h = await getH();
    try {
        const keyA = await seedOffer(h, 'a', 100);
        const keyB = await seedOffer(h, 'b', 500);
        await seedOffer(h, 'c', 100);
        await seedOffer(h, 'd', 200);
        await seedOffer(h, 'e', 300);
        await seedOffer(h, 'f', 400);
        const keyG = await seedOffer(h, 'g', 5000, 2); // only 2 samples: no penalty however slow
        const offerB = `ai:${MACHINE}-b`;
        // Pollution that must not enter B's average or the cohort median:
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `poll-self-${i}`, key: keyB, offerId: offerB, machine: `${MACHINE}-b`, latency: 10, selfServed: true });
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `poll-free-${i}`, key: keyB, offerId: offerB, machine: `${MACHINE}-b`, latency: 10, verified: false, earning: 'free' });
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `poll-stale-${i}`, key: keyB, offerId: offerB, machine: `${MACHINE}-b`, latency: 10, createdAt: '2026-09-01T00:00:00.000Z' });
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `poll-vol-${i}`, key: keyB, offerId: offerB, machine: `${MACHINE}-b`, latency: 10, earning: 'pending', credits: 0 });
        await h.db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, canary_passes, checks, up_checks, reputation, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'other-model:7b', '["other-model:7b"]', 10, 30, 'new', 0, 0, 0, 10, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
            .run(`${offerB}|other-model:7b`, offerB, `${MACHINE}-b`, OWNER);
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `poll-model-${i}`, key: `${offerB}|other-model:7b`, offerId: offerB, machine: `${MACHINE}-b`, model: 'other-model:7b', latency: 10000 });
        const c = await communityFor(h.db);
        for (const key of [keyA, keyB, keyG]) await c._test.refreshReputation(key);
        const rep = async (key) => Number((await h.db.prepare('SELECT reputation FROM community_offers WHERE offer_key = ?').get(key)).reputation);
        // Cohort avgs (comparable only): 100,500,100,200,300,400 → median (200+300)/2 = 250 (not the upper 300).
        assert.strictEqual(await rep(keyA), 80, 'A at/below the median keeps the full score');
        assert.strictEqual(await rep(keyB), 75, 'B at 2x the true median costs 5 despite pollution rows at 10ms');
        assert.strictEqual(await rep(keyG), 80, 'two own samples never take a penalty however slow');
        const sell = await c.sell(OWNER);
        const viewA = sell.offers.find((o) => o.offer_id === 'ai:' + MACHINE + '-a');
        assert.ok(viewA && viewA.latency, 'sell view carries latency for the seeded offer');
        assert.strictEqual(viewA.latency.cohort_median_ms, 250, 'even-count cohort median averages the two middle values');
        const viewB = sell.offers.find((o) => o.offer_id === offerB);
        assert.strictEqual(viewB.reputation, 75, 'B stored reputation carries the 5-point penalty');
        assert.strictEqual(viewB.latency.penalty, 5, 'the penalty shown is the one stored WITH that score, not a fresh recompute');
        assert.strictEqual(viewB.latency.avg_ms, 500, 'zero-credit volunteer rows never entered B\'s paid average');
        // A latency read failure keeps the stored reputation instead of erasing the factor.
        const origPrepare = h.db.prepare.bind(h.db);
        h.db.prepare = (sql, ...a) => { if (String(sql).includes('community_usage') && String(sql).includes('latency_ms')) throw new Error('read boom'); return origPrepare(sql, ...a); };
        try {
            await c._test.refreshReputation(keyB); // must not throw
        } finally { h.db.prepare = origPrepare; }
        assert.strictEqual(await rep(keyB), 75, 'stored reputation survives a latency read failure');
        // A stale refresh (read before a failure landed) must not resurrect the failed offer's score:
        // its guarded write matches no row once status/updated_at have moved.
        const rowNow = await h.db.prepare('SELECT * FROM community_offers WHERE offer_key = ?').get(keyB);
        await h.db.prepare(`UPDATE community_offers SET status = 'failed', reputation = 0, updated_at = '2027-01-01T00:00:00.000Z' WHERE offer_key = ?`).run(keyB);
        const origPrepare2 = h.db.prepare.bind(h.db);
        h.db.prepare = (sql, ...a) => {
            if (String(sql).includes('SELECT * FROM community_offers')) return { get: async () => rowNow };
            return origPrepare2(sql, ...a);
        };
        try { await c._test.refreshReputation(keyB); } finally { h.db.prepare = origPrepare2; }
        const afterStale = await h.db.prepare('SELECT status, reputation FROM community_offers WHERE offer_key = ?').get(keyB);
        assert.strictEqual(afterStale.status, 'failed', 'the failure stands');
        assert.strictEqual(Number(afterStale.reputation), 0, 'a stale refresh did not restore the failed offer\'s score');
    } finally { await h.stop(); }
});

t.test('recordUsage: a reputation failure after the ledger commit never aborts the served answer', async () => {
    const h = await getH();
    try {
        const c = await communityFor(h.db);
        const key = await seedOffer(h, 'r', 100);
        const chosen = { key, model: 'llama3.1:8b', offer: { offer_id: `ai:${MACHINE}-r`, machine_id: `${MACHINE}-r`, owner: OWNER, price: { in_per_million: 10, out_per_million: 30 } } };
        const origPrepare = h.db.prepare.bind(h.db);
        h.db.prepare = (sql, ...a) => { if (String(sql).includes('UPDATE community_offers SET reputation')) throw new Error('reputation write boom'); return origPrepare(sql, ...a); };
        let rec;
        try {
            rec = await c._test.recordUsage(chosen, { requestId: 'req-rep-1', usage: { input: 100, output: 50 }, verified: true, requester: 'usr_someone_else', latencyMs: 120 });
        } finally { h.db.prepare = origPrepare; }
        assert.strictEqual(rec.credits_micro, 2500, 'the ledger entry stands (100*10 + 50*30 micro-credits)');
        assert.strictEqual(rec.earning_status, 'pending');
        const row = await h.db.prepare('SELECT credits_micro FROM community_usage WHERE request_id = ?').get('req-rep-1');
        assert.strictEqual(Number(row.credits_micro), 2500, 'usage row committed before the reputation failure');
    } finally { await h.stop(); }
});

t.test('verify(): every canary answer model is fingerprint-checked; spot re-runs check the spot model too', async () => {
    const h = await getH();
    try {
        const declared = 'llama3.1:8b-q4_k_m';
        const offer = { ...offerDoc(), models: [declared], kind: 'machine' };
        const answers = (firstModel) => async ({ messages }) => {
            const text = messages[0].content;
            if (text.includes('OPENVIBE-CANARY')) return { text: 'OPENVIBE-CANARY-7F3A', model: firstModel, usage: { input: 1, output: 1 } };
            if (text.includes('17 + 25')) return { text: '42', model: declared, usage: { input: 1, output: 1 } };
            return { text: 'canary-ok', model: declared, usage: { input: 1, output: 1 } };
        };
        const badFirst = communityWith(h.db, { chat: answers('llama3.1:8b-q8_0') });
        await assert.rejects(badFirst.verify(offer, declared), /answers as llama3\.1:8b-q8_0, not llama3\.1:8b-q4_k_m/, 'a wrong model on the FIRST canary fails even though later canaries report correctly');
        const good = communityWith(h.db, { chat: answers(declared) });
        assert.strictEqual(await good.verify(offer, declared), true, 'all canaries reporting the declared model verify');
        const silent = communityWith(h.db, { chat: async ({ messages }) => ({ text: messages[0].content.includes('OPENVIBE-CANARY') ? 'OPENVIBE-CANARY-7F3A' : messages[0].content.includes('17 + 25') ? '42' : 'canary-ok', usage: { input: 1, output: 1 } }) });
        await assert.rejects(silent.verify(offer, declared), /reported no model/, 'a machine that never reports its model cannot verify');
        // Spot re-run: the peer answers with the right words but the wrong model.
        const peer = { ...offerDoc(), offer_id: 'ai:peer-machine', machine_id: 'dev_peer', owner: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2A2', models: [declared] };
        const chosenKey = await seedOffer(h, 's', 100);
        await h.db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, canary_passes, checks, up_checks, reputation, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 10, 30, 'verified', 9, 4, 4, 80, now(), now())`)
            .run(`${peer.offer_id}|${declared}`, peer.offer_id, peer.machine_id, peer.owner, declared, JSON.stringify([declared]));
        const spotter = communityWith(h.db, { offersList: [peer], spotRate: 1, chat: async () => ({ text: 'same answer', model: 'llama3.1:8b-q8_0', usage: { input: 1, output: 1 } }) });
        const chosen = { key: chosenKey, model: declared, offer: { offer_id: `ai:${MACHINE}-s`, machine_id: `${MACHINE}-s`, owner: OWNER, models: [declared], price: { in_per_million: 10, out_per_million: 30 } } };
        await assert.rejects(spotter._test.spotCheck(chosen, [{ role: 'user', content: 'hi' }], { text: 'same answer' }), /disagreed with a trusted machine/, 'a peer-model disagreement drops this answer');
        const afterPeer = await h.db.prepare('SELECT status, spot_failures FROM community_offers WHERE offer_key = ?').get(chosenKey);
        assert.strictEqual(afterPeer.status, 'verified', 'a wrong spot peer does not disable the correct offer');
        assert.strictEqual(Number(afterPeer.spot_failures), 1, 'the disagreement is counted in the spot failure rate');
        // The chosen offer's OWN reported model is checked locally, before any peer is consulted.
        let peerCalls = 0;
        const ownSpotter = communityWith(h.db, { offersList: [peer], spotRate: 1, chat: async () => { peerCalls++; return { text: 'same answer', model: declared, usage: { input: 1, output: 1 } }; } });
        await assert.rejects(ownSpotter._test.spotCheck(chosen, [{ role: 'user', content: 'hi' }], { text: 'same answer', model: 'llama3.1:8b-q8_0' }), /answers as llama3\.1:8b-q8_0, not llama3\.1:8b-q4_k_m/, 'the chosen offer\'s own wrong model is caught');
        assert.strictEqual(peerCalls, 0, 'the own-model check needs no peer rerun');
        const afterOwn = await h.db.prepare('SELECT status, spot_failures FROM community_offers WHERE offer_key = ?').get(chosenKey);
        assert.strictEqual(afterOwn.status, 'verified', 'one own-model answer counts toward the rate; it does not fail the offer outright');
        assert.strictEqual(Number(afterOwn.spot_failures), 2, 'both spot failures are counted');
    } finally { await h.stop(); }
});

t.test('sell(): the latency beside a reputation is that same model row\'s, against that model\'s cohort', async () => {
    const h = await getH();
    try {
        const twoId = `ai:${MACHINE}-two`;
        const llamaKey = `${twoId}|llama3.1:8b`, mistralKey = `${twoId}|mistral:7b`;
        const insertOffer = async (key, model, status, reputation) => {
            await h.db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, canary_passes, checks, up_checks, reputation, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 10, 30, ?, 9, 4, 4, ?, now(), now())`)
                .run(key, twoId, `${MACHINE}-two`, OWNER, model, JSON.stringify(['mistral:7b', 'llama3.1:8b']), status, reputation);
        };
        await insertOffer(mistralKey, 'mistral:7b', 'new', 10);
        await insertOffer(llamaKey, 'llama3.1:8b', 'verified', 80);
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `two-mistral-${i}`, key: mistralKey, offerId: twoId, machine: `${MACHINE}-two`, model: 'mistral:7b', latency: 9999 });
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `two-llama-${i}`, key: llamaKey, offerId: twoId, machine: `${MACHINE}-two`, model: 'llama3.1:8b', latency: 100 });
        await seedOffer(h, 'a', 100);
        await seedOffer(h, 'c', 100);
        const two = { ...offerDoc(), offer_id: twoId, machine_id: `${MACHINE}-two`, models: ['mistral:7b', 'llama3.1:8b'] };
        const c = communityWith(h.db, { offersList: [two] });
        await c._test.refreshReputation(llamaKey);   // stores the latency factor atomically with the score
        const sell = await c.sell(OWNER);
        const view = sell.offers.find((o) => o.offer_id === twoId);
        assert.ok(view, 'seller dashboard lists the two-model offer');
        assert.strictEqual(view.reputation, 80, 'the reputation shown is the verified (llama) row\'s');
        assert.strictEqual(view.latency.avg_ms, 100, 'the latency beside it is the llama row\'s, not the mistral row\'s 9999');
        assert.strictEqual(view.latency.cohort_median_ms, 100, 'against the llama cohort');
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
