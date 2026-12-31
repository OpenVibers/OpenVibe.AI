'use strict';
// Contributor report (plan item 118): a declared quantization must match the reported one when both sides
// name one, and reputation carries a distinct latency factor — measured dispatch latency against the cohort
// median — on top of the canary/spot/uptime score.
const assert = require('assert');
const { boot, suite, closeSharedDatabase } = require('./helpers');
const { createCommunity, fingerprintMatches, latencyPenalty } = require('../server/community');
const { createMachineModels } = require('../server/machines');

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

t.test('the latency-stats migration has a number of its own (the SDK refuses two migrations with one number)', async () => {
    const fs = require('fs');
    const path = require('path');
    const files = fs.readdirSync(path.join(__dirname, '..', 'migrations')).filter((f) => f.endsWith('.sql'));
    const mine = files.filter((f) => /^\d{4,}_offer_latency_stats\.sql$/.test(f));
    assert.strictEqual(mine.length, 1, 'exactly one offer_latency_stats migration');
    const id = mine[0].split('_')[0];
    const same = files.filter((f) => f.split('_')[0] === id);
    assert.deepStrictEqual(same, mine, `migration number ${id} is also taken by ${same.filter((f) => f !== mine[0]).join(', ')}`);
});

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
        await h.db.prepare(`INSERT INTO community_usage (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, tokens_in, tokens_out, latency_ms, credits_micro, verified, self_served, earning_status, charge_id, created_at)
            VALUES (?, ?, ?, ?, ?, 'llama3.1:8b', ?, 10, 5, ?, 100, true, false, 'spendable', ?, now())`)
            .run(`cu_seed_${suffix}_${i}`, key, offerId, `${MACHINE}-${suffix}`, OWNER, `seed-${suffix}-${i}`, latencyMs, `chg_seed_${suffix}_${i}`);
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
            await h.db.prepare(`INSERT INTO community_usage (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, tokens_in, tokens_out, latency_ms, credits_micro, verified, self_served, earning_status, charge_id, created_at)
                VALUES (?, ?, ?, ?, ?, 'llama3.1:8b', ?, 10, 5, 100, 100, true, false, 'spendable', ?, now())`)
                .run(`cu_seed_a_${i}`, keyA, offerDoc().offer_id, MACHINE, OWNER, `seed-a-${i}`, `chg_seed_a_${i}`);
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

async function usageRow(h, { id, key, offerId, machine, model = 'llama3.1:8b', latency, verified = true, selfServed = false, earning = 'spendable', createdAt = null, credits = 100, charge = `chg_${id}` }) {
    await h.db.prepare(`INSERT INTO community_usage (id, offer_key, offer_id, machine_id, owner_subject, model, request_id, tokens_in, tokens_out, latency_ms, credits_micro, verified, self_served, earning_status, charge_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 10, 5, ?, ?, ?, ?, ?, ?, ${createdAt ? `'${createdAt}'` : 'now()'})`)
        .run(id, key, offerId, machine, OWNER, model, id, latency, credits, verified, selfServed, earning, charge);
}
function communityWith(db, { chat, offersList = null, spotRate = 0, defer = undefined, endpoints = null, clock = null } = {}) {
    const fetchImpl = async (url) => {
        if (url.includes('/internal/ai/offers')) return { ok: true, json: async () => ({ offers: offersList || [offerDoc()] }) };
        // Network answers who an account is (merges, ADR-029): a paid allocation needs that proof (AI#960).
        if (url.includes('/internal/identity/resolve')) return { ok: true, json: async () => ({ subject: { id: new URL(url).searchParams.get('subject_id') } }) };
        return { ok: false, status: 404, json: async () => null };
    };
    let ms = Date.parse('2026-11-06T12:00:00Z');
    return createCommunity({
        db, machines: { enabled: true, chat: chat || (async () => { throw new Error('unused'); }) }, fetchImpl, endpoints,
        clock: clock || { now: () => ms }, random: () => 0, ...(defer ? { defer } : {}),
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
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `poll-vol-${i}`, key: keyB, offerId: offerB, machine: `${MACHINE}-b`, latency: 10, credits: 0 });
        for (let i = 0; i < 5; i++) await usageRow(h, { id: `poll-uncharged-${i}`, key: keyB, offerId: offerB, machine: `${MACHINE}-b`, latency: 10, earning: 'pending', charge: null });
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
        assert.strictEqual(viewB.latency.avg_ms, 500, 'zero-credit volunteer rows and uncharged pending rows never entered B\'s paid average');
        assert.strictEqual(viewB.latency.samples, 5, 'only the five charged samples count');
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
            rec = await c._test.recordUsage(chosen, { requestId: 'req-rep-1', usage: { input: 100, output: 50 }, verified: true, owner: OWNER, person: 'usr_someone_else', selfServed: false, latencyMs: 120 });
            await c._test.reputationIdle();   // the queued refresh hit the failing write and swallowed it
        } finally { h.db.prepare = origPrepare; }
        assert.strictEqual(rec.credits_micro, 2500, 'the ledger entry stands (100*10 + 50*30 micro-credits)');
        assert.strictEqual(rec.earning_status, 'pending');
        const row = await h.db.prepare('SELECT credits_micro FROM community_usage WHERE request_id = ?').get('req-rep-1');
        assert.strictEqual(Number(row.credits_micro), 2500, 'usage row committed before the reputation failure');
    } finally { await h.stop(); }
});

t.test('verify(): every canary answer must carry a matching model of its own; a peer that fails its check is passed over', async () => {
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
        // Its own offer: the one above already failed for good on its wrong first canary.
        const quiet = { ...offer, offer_id: 'ai:quiet-machine' };
        assert.strictEqual(await good.verify(quiet, declared), true);
        await assert.rejects(silent.verify(quiet, declared), /reported no model/, 'a machine that never reports its model cannot verify');
        const unproven = await h.db.prepare('SELECT status, failure_reason FROM community_offers WHERE offer_key = ?').get(`${quiet.offer_id}|${declared}`);
        assert.strictEqual(unproven.status, 'new', 'no evidence is not a wrong answer: unverified (free tier only), never failed for good');
        assert.match(unproven.failure_reason, /^unverified: fingerprint/, 'a verified offer that stops bringing evidence is back to new');
        // One canary of three without its own model is not enough either: every canary must bring evidence.
        const oneSilent = communityWith(h.db, { chat: async (args) => ({ ...(await answers(declared)(args)), ...(args.messages[0].content.includes('17 + 25') ? { model: null } : {}) }) });
        await assert.rejects(oneSilent.verify(quiet, declared), /reported no model/, 'a canary answer without a model fails the round even when the others report one');
        // Spot re-run peers: one reports the wrong model, one reports none, one is valid and agrees.
        const peerOf = (id, n) => ({ ...offerDoc(), offer_id: `ai:${id}`, machine_id: id, owner: `usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2B${n}`, models: [declared] });
        const peerWrong = peerOf('dev_peer_wrong', 1), peerNone = peerOf('dev_peer_none', 2), peerGood = peerOf('dev_peer_good', 3);
        for (const p of [peerWrong, peerNone, peerGood]) {
            await h.db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, canary_passes, checks, up_checks, reputation, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 10, 30, 'verified', 9, 4, 4, 80, now(), now())`)
                .run(`${p.offer_id}|${declared}`, p.offer_id, p.machine_id, p.owner, declared, JSON.stringify([declared]));
        }
        const chosenKey = await seedOffer(h, 's', 100);
        const chosen = { key: chosenKey, model: declared, offer: { offer_id: `ai:${MACHINE}-s`, machine_id: `${MACHINE}-s`, owner: OWNER, models: [declared], price: { in_per_million: 10, out_per_million: 30 } } };
        const spotState = async () => h.db.prepare('SELECT status, spot_runs, spot_failures FROM community_offers WHERE offer_key = ?').get(chosenKey);
        const asked = [];
        const peerAnswers = { dev_peer_wrong: { text: 'same answer', model: 'llama3.1:8b-q8_0' }, dev_peer_none: { text: 'same answer', model: null }, dev_peer_good: { text: 'same answer', model: declared } };
        const spotter = communityWith(h.db, { offersList: [peerWrong, peerNone, peerGood], spotRate: 1,
            chat: async ({ machine }) => { asked.push(machine); return { ...peerAnswers[machine], usage: { input: 1, output: 1 } }; } });
        await spotter._test.spotCheck(chosen, [{ role: 'user', content: 'hi' }], { text: 'same answer', model: declared });
        assert.deepStrictEqual(asked, ['dev_peer_wrong', 'dev_peer_none', 'dev_peer_good'], 'a peer that fails its own model check is passed over for the next eligible peer');
        let st = await spotState();
        assert.deepStrictEqual([st.status, Number(st.spot_runs), Number(st.spot_failures)], ['verified', 1, 0], 'the correct answer is kept and the primary is not penalised for its peers');
        // The chosen offer's OWN reported model is required and checked locally, before any peer is consulted.
        let peerCalls = 0;
        const ownSpotter = communityWith(h.db, { offersList: [peerGood], spotRate: 1, chat: async () => { peerCalls++; return { text: 'same answer', model: declared, usage: { input: 1, output: 1 } }; } });
        await assert.rejects(ownSpotter._test.spotCheck(chosen, [{ role: 'user', content: 'hi' }], { text: 'same answer', model: 'llama3.1:8b-q8_0' }), /answers as llama3\.1:8b-q8_0, not llama3\.1:8b-q4_k_m/, 'the chosen offer\'s own wrong model is caught');
        await assert.rejects(ownSpotter._test.spotCheck(chosen, [{ role: 'user', content: 'hi' }], { text: 'same answer' }), /without a model of its own/, 'an answer without its own model is not evidence');
        assert.strictEqual(peerCalls, 0, 'the own-model check needs no peer rerun');
        st = await spotState();
        assert.deepStrictEqual([st.status, Number(st.spot_failures)], ['verified', 2], 'own-model answers are dropped and counted');
        // A peer that passed its own check and disagrees in words drops this answer and fails the offer.
        const disagree = communityWith(h.db, { offersList: [peerWrong, peerGood], spotRate: 1,
            chat: async ({ machine }) => ({ text: machine === 'dev_peer_good' ? 'purple elephants dance quietly tonight' : 'same answer', model: peerAnswers[machine].model, usage: { input: 1, output: 1 } }) });
        await assert.rejects(disagree._test.spotCheck(chosen, [{ role: 'user', content: 'hi' }], { text: 'same answer', model: declared }), /disagreed with a trusted machine/);
        st = await spotState();
        assert.deepStrictEqual([st.status, Number(st.spot_failures)], ['failed', 3], 'a valid disagreement stops traffic, as a wrong canary does');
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

t.test('fingerprint: equivalent GGUF spellings (paths, dashed or underscored quants, fp16) match; contradictions still fail', async () => {
    const same = [
        ['llama3.1:8b-q4-k-m', 'llama3.1:8b-q4_k_m', 'a dashed quant label'],
        ['/models/Llama-3.1-8B-Q4_K_M.gguf', 'llama3.1:8b-q4_k_m', 'llama.cpp reports the file path it loaded'],
        ['C:\\models\\llama-3.1-8b-q4_k_m.gguf', 'llama3.1:8b-q4_k_m', 'a Windows path'],
        ['hf.co/bartowski/Llama-3.1-8B-Instruct-GGUF:Q4_K_M', 'llama3.1:8b-q4_k_m', 'an Ollama Hugging Face pull'],
        ['llama3.1-8b_Q4_K_M.gguf', 'llama3.1:8b-q4_k_m', 'an underscore before the quant'],
        ['llama3.1:8b-instruct-fp16', 'llama3.1:8b-f16', 'fp16 and f16 are one claim'],
        ['llama3.1:8b-f16', 'llama3.1:8b', 'a float type on one side only'],
        ['llama3.1:8b-iq4_xs', 'llama3.1:8b', 'an i-quant on one side only'],
    ];
    for (const [reported, declared, why] of same) assert.strictEqual(fingerprintMatches(reported, declared), true, why);
    const different = [
        ['/models/llama-3.1-8b-q8_0.gguf', 'llama3.1:8b-q4_k_m', 'a path does not hide a different quant'],
        ['llama3.1:8b-iq4_xs', 'llama3.1:8b-q4_k_m', 'iq4_xs is not q4_k_m'],
        ['llama3.1:8b-q4_k_s', 'llama3.1:8b-q4_k_m', 'q4_k_s is not q4_k_m'],
        ['llama3.1:8b-bf16', 'llama3.1:8b-f16', 'bf16 is not f16'],
        ['mistral-7b-v0.1', 'mistral:7b-v0.2', 'a version is not a quant'],
        ['qwen2.5:7b', 'qwen2.5:14b', 'a size is identity'],
    ];
    for (const [reported, declared, why] of different) assert.strictEqual(fingerprintMatches(reported, declared), false, why);
});

t.test('Link: a model that only echoes the request is not evidence, so such a machine stays unverified (never failed) and is not asked again by every request', async () => {
    const h = await getH();
    try {
        const acks = [];
        let posts = 0;
        const fetchImpl = async (url, init = {}) => {
            if (String(url).includes('/internal/ai/offers')) return { ok: true, status: 200, json: async () => ({ offers: [offerDoc()] }) };
            if (String(url).includes('/commands')) {
                posts++;
                const value = JSON.parse(init.body).value;
                const asked = String(value.messages[value.messages.length - 1].content);
                const text = asked.includes('OPENVIBE-CANARY') ? 'OPENVIBE-CANARY-7F3A' : asked.includes('17 + 25') ? '42' : asked.includes('canary-ok') ? 'canary-ok' : 'an answer';
                // The Link ai plugin's own fallback: str(doc.get("model") or body["model"]), the prefix stripped.
                const data = acks.length ? acks.shift() : { model: value.model.replace(/^community\//, '') };
                return { ok: true, status: 200, json: async () => ({ result: 'ack', data: { message: { role: 'assistant', content: text }, ...data } }) };
            }
            return { ok: false, status: 404, json: async () => null };
        };
        const machines = createMachineModels({ config: { bot: { url: 'http://bot.test' } }, env: {}, fetchImpl, tokens: { getToken: async () => 'test-token' } });
        const ask = async (data) => { acks.push(data); return (await machines.chat({ machine: MACHINE, subject: OWNER, model: 'llama3.1:8b', messages: [{ role: 'user', content: 'hi' }], community: true })).model; };
        assert.strictEqual(await ask({ model: 'llama3.1:8b' }), null, 'the request\'s own model handed back is an echo, not evidence');
        assert.strictEqual(await ask({ model: 'community/llama3.1:8b' }), null, 'with or without the community/ prefix');
        assert.strictEqual(await ask({}), null, 'no model stays no model');
        assert.strictEqual(await ask({ model: '/models/llama-3.1-8b-q4_k_m.gguf' }), '/models/llama-3.1-8b-q4_k_m.gguf', 'a different id can only be the model server\'s own');
        assert.strictEqual(await ask({ model: 'llama3.1:8b', reported_model: 'llama3.1:8b' }), 'llama3.1:8b', 'an explicit reported_model is the server\'s word');
        // End to end: a Link machine whose answers only echo cannot verify.
        const c = createCommunity({
            db: h.db, machines, fetchImpl, clock: { now: () => Date.parse('2026-11-06T12:00:00Z') }, random: () => 0,
            config: { networkInternalUrl: 'http://network.test', console: { clientId: 'ai' }, community: { enabled: true, refreshMs: 1000, canaryMaxAgeMs: 21600000, spotRate: 0, canaryTimeoutMs: 5000, trustDays: 7, dailyEarningCapMicro: 100000000, kudosPerThousandTokens: 1 } },
            env: {}, tokens: { getToken: async () => 'test-token' }, log: { warn() {}, error() {} },
        });
        const ctx = { communityOptIn: true, creditsRequired: true, runId: 'echo-1' };
        await assert.rejects(c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hi' }] }, ctx }), /reported no model of its own/);
        const row = await h.db.prepare('SELECT status, canary_failures FROM community_offers WHERE offer_key = ?').get(`${offerDoc().offer_id}|llama3.1:8b`);
        assert.deepStrictEqual([row.status, Number(row.canary_failures)], ['new', 0], 'unverified and free tier only, not failed: nothing was proven wrong');
        posts = 0;
        await assert.rejects(c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hi' }] }, ctx: { ...ctx, runId: 'echo-2' } }), /is not verified: unverified/);
        assert.strictEqual(posts, 0, 'the next request within canaryMaxAgeMs does not run the canary round again');
        assert.strictEqual(Number((await h.db.prepare('SELECT COUNT(*)::int AS n FROM community_usage').get()).n), 0, 'nothing was served or earned');
        await c._test.reputationIdle();
    } finally { await h.stop(); }
});

t.test('reputation never sits in an answer\'s or a canary round\'s wait; a refresh read before a counter change writes nothing; a reset score drops its penalty', async () => {
    const h = await getH();
    try {
        const queued = [];
        const defer = (fn) => queued.push(fn);
        const flush = async (c) => { while (queued.length) { queued.splice(0).forEach((fn) => fn()); await c._test.reputationIdle(); } };
        let reads = 0;
        const origPrepare = h.db.prepare.bind(h.db);
        h.db.prepare = (sql, ...a) => { if (String(sql).includes('AVG(latency_ms)')) reads++; return origPrepare(sql, ...a); };
        try {
            await seedOffer(h, 'a', 100);
            await seedOffer(h, 'c', 100);
            const key = `${offerDoc().offer_id}|llama3.1:8b`;
            const machine = (arith = '42') => async ({ messages }) => {
                const last = messages[messages.length - 1].content;
                const text = last.includes('OPENVIBE-CANARY') ? 'OPENVIBE-CANARY-7F3A' : last.includes('17 + 25') ? arith : last.includes('canary-ok') ? 'canary-ok' : 'You said hi';
                return { text, model: 'llama3.1:8b', usage: { input: 10, output: 5 } };
            };
            // The canary round.
            const c1 = communityWith(h.db, { chat: machine(), defer });
            assert.strictEqual(await c1.verify({ ...offerDoc(), models: ['llama3.1:8b'] }, 'llama3.1:8b'), true);
            assert.strictEqual(reads, 0, 'verify() returned before any reputation read');
            assert.ok(queued.length, 'the refresh is queued');
            await flush(c1);
            assert.ok(reads > 0, 'and runs afterwards');
            // An answer, through an offers refresh (the health writes) and the ledger.
            reads = 0;
            const c2 = communityWith(h.db, { chat: machine(), defer });
            const out = await c2.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hi' }] },
                ctx: { communityOptIn: true, onBehalfOf: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C1', runId: 'wait-1', requesterChargeId: 'chg_wait_1' } });
            assert.ok(out && out.result.text, 'answered');
            assert.strictEqual(reads, 0, 'execute() returned before any reputation read');
            await flush(c2);
            assert.ok(reads > 0);
            // A counter change that lands between a refresh's read and its write, in the same millisecond (so
            // updated_at cannot tell): the stale refresh writes nothing.
            await h.db.prepare('UPDATE community_offers SET reputation = 33 WHERE offer_key = ?').run(key);
            const snapshot = await h.db.prepare('SELECT * FROM community_offers WHERE offer_key = ?').get(key);
            await h.db.prepare('UPDATE community_offers SET spot_runs = spot_runs + 2, spot_failures = spot_failures + 2 WHERE offer_key = ?').run(key);
            const inner = h.db.prepare;
            h.db.prepare = (sql, ...a) => (String(sql).includes('SELECT * FROM community_offers') ? { get: async () => snapshot } : inner(sql, ...a));
            try { await c2._test.refreshReputation(key); } finally { h.db.prepare = inner; }
            assert.strictEqual(Number((await h.db.prepare('SELECT reputation FROM community_offers WHERE offer_key = ?').get(key)).reputation), 33, 'the stale refresh did not write');
            await c2._test.refreshReputation(key);
            assert.strictEqual(Number((await h.db.prepare('SELECT reputation FROM community_offers WHERE offer_key = ?').get(key)).reputation), 0, 'a fresh one reads the new counters (over 10% failures resets it)');
            // A stored latency factor, then a failed canary round: the dashboard never shows the reset 0 beside
            // the old penalty, even before any queued refresh has run.
            await h.db.prepare(`UPDATE community_offers SET status = 'verified', spot_runs = 0, spot_failures = 0, reputation = 75, latency_penalty = 5, latency_avg_ms = 500,
                latency_median_ms = 250, latency_samples = 5, last_canary_at = '2026-01-01T00:00:00.000Z' WHERE offer_key = ?`).run(key);
            const c3 = communityWith(h.db, { chat: machine('41'), defer });
            await assert.rejects(c3.verify({ ...offerDoc(), models: ['llama3.1:8b'] }, 'llama3.1:8b'), /failed its canary prompt/);
            const view = (await c3.sell(OWNER)).offers.find((o) => o.offer_id === offerDoc().offer_id);
            assert.deepStrictEqual([view.reputation, view.latency], [0, null], 'score and penalty are reset together');
            await flush(c3);
        } finally { h.db.prepare = origPrepare; }
    } finally { await h.stop(); }
});

t.test('an endpoint\'s latency sample is its answer\'s arrival, not AI\'s health write after it', async () => {
    const h = await getH();
    try {
        let ms = Date.parse('2026-11-06T12:00:00Z');
        const clock = { now: () => ms };
        const ep = { offer_id: 'endpoint:ep1', machine_id: 'endpoint:ep1', owner: OWNER, kind: 'endpoint', endpoint: { id: 'ep1', base_url: 'https://ep.example/v1' }, projectId: null,
            models: ['llama3.1:8b'], hours: { start: '00:00', end: '23:59', tz: 'UTC' }, concurrency: 1, price: { in_per_million: 10, out_per_million: 30 },
            audience: 'everyone', group: null, ready: true, health: 'up' };
        const endpoints = { enabled: true, liveOffers: async () => [ep],
            chat: async () => { ms += 120; return { text: 'You said hi', message: { role: 'assistant', content: 'You said hi' }, model: 'llama3.1:8b', usage: { input: 10, output: 5 }, finish: 'stop' }; } };
        await h.db.prepare(`INSERT INTO community_offers (offer_key, offer_id, machine_id, owner_subject, model, models, price_in, price_out, status, canary_passes, checks, up_checks, reputation,
            first_verified_at, last_canary_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'llama3.1:8b', '["llama3.1:8b"]', 10, 30, 'verified', 3, 1, 1, 60, ?, ?, now(), now())`)
            .run('endpoint:ep1|llama3.1:8b', 'endpoint:ep1', 'endpoint:ep1', OWNER, '2026-11-06T12:00:00.000Z', '2026-11-06T12:00:00.000Z');
        const c = communityWith(h.db, { offersList: [], endpoints, clock });
        const origPrepare = h.db.prepare.bind(h.db);
        // The endpoint health write takes 5 seconds of the clock.
        h.db.prepare = (sql, ...a) => {
            const st = origPrepare(sql, ...a);
            if (!String(sql).includes('up_checks = community_offers.up_checks + excluded.up_checks')) return st;
            return { ...st, run: async (...args) => { ms += 5000; return st.run(...args); } };
        };
        let out;
        try {
            out = await c.execute({ operation: 'chat', req: { messages: [{ role: 'user', content: 'hi' }] },
                ctx: { communityOptIn: true, onBehalfOf: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C1', runId: 'ep-lat-1', requesterChargeId: 'chg_ep_lat_1' } });
        } finally { h.db.prepare = origPrepare; }
        assert.strictEqual(out.latencyMs, 120, 'the answer took 120 ms');
        const row = await h.db.prepare('SELECT latency_ms FROM community_usage WHERE request_id = ?').get('ep-lat-1');
        assert.strictEqual(Number(row.latency_ms), 120, 'the recorded sample excludes the health write');
        await c._test.reputationIdle();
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
