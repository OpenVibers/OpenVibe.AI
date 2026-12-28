'use strict';
/**
 * The Setup page's Decisions cap holds Google's Decisions API too, not only the fallback route:
 * - with a Gemini key, POST /api/v1/decisions answers through Google (no run), so the cap is checked right before that
 *   call, and what the call cost counts against the cap (the requests ledger, kept as a running total by migration 0134);
 * - Auto's routing step asks the same Decisions API, so a reached cap leaves Auto's order as it is and Google is not asked;
 * - a named model (gemini/gemini-decision-1) and a picture, which only Google can answer, are refused with cap.reached;
 * - the Setup page's month figure for Decisions shows that spend, the amount the cap counts;
 * - Decisions calls made before migration 0134 are in the total it starts with.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { boot, request, seamServer, suite, token, tmpDir, silent } = require('./helpers');
const { MIGRATIONS } = require('../server/db');
const caps = require('../server/setup/caps');
const { createGeminiDecider } = require('../server/api/decisions');

const t = suite('decisions-cap');
const CAP = token('network', ['ai.run.create'], { sub: 'svc:network' });
const OWNER = token('network', ['ai.provider.manage']);
const QUESTION = { is_spam: { type: 'noul', instructions: 'Is this message spam?' } };
const GOOGLE = 'https://generativelanguage.googleapis.com/v1beta/decisions';

t.test('a reached Decisions cap stops Google\'s Decisions API, and what Google cost counts against it', async () => {
    const google = [];
    const fetchImpl = async (url, opts) => {
        if (String(url) === GOOGLE) {
            google.push(JSON.parse(opts.body));
            // 2M input tokens at $0.10 per 1M: $0.20 a call.
            return { ok: true, status: 200, json: async () => ({ answers: { is_spam: { type: 'noul', noul: 0.04, confidence: 0.96 } }, usage: { total_input_tokens: 2000000 } }) };
        }
        return globalThis.fetch(url, opts);
    };
    const seam = await seamServer(async () => ({ json: { answers: { is_spam: { noul: 0.2 } } } }));
    const h = await boot({ fetchImpl, env: { AI_HTTP_SEAM_URL: seam.url, AI_USER_MODULES: 'off', AI_FREE_PROVIDERS: 'http-seam', AI_FREE_DAILY_TOKENS: '100000', GEMINI_DECIDE_TEST_KEY: 'g-key' } });
    try {
        await h.registry.upsertProvider({ key: 'http-seam', capabilities: ['chat', 'generate', 'json', 'classify'], default_model: 'decide-fake', billing_profile: 'free', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'http-seam', model_key: 'decide-fake', type: 'chat', status: 'active', supports: { json: true }, cost: { in_per_mtok: 0, out_per_mtok: 0, cached_per_mtok: 0 } }, { actor: 'test' });
        await h.registry.upsertProvider({ key: 'stub', status: 'disabled' }, { actor: 'test' });
        await h.registry.upsertProvider({ key: 'gemini', secret_ref: 'env:GEMINI_DECIDE_TEST_KEY' }, { actor: 'test' });
        const set = await request(h.base, 'PUT', '/api/v1/setup/caps/decide', { tok: OWNER, body: { cap_usd: 0.3 } });
        assert.strictEqual(set.status, 200, set.text);

        let r = await request(h.base, 'POST', '/api/v1/decisions', { tok: CAP, body: { input: 'buy cheap pills', questions: QUESTION } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.calibrated, true, 'Google answered');
        near(await caps.kindSpend({ db: h.db, kind: 'decide' }), 0.2, 'Google\'s $0.20 counts against the Decisions cap');
        r = await request(h.base, 'POST', '/api/v1/decisions', { tok: CAP, body: { input: 'buy cheap pills', questions: QUESTION } });
        assert.strictEqual(r.status, 200, 'under the cap ($0.20 of $0.30): answered');
        assert.strictEqual(google.length, 2);

        // $0.40 of $0.30: the next call is refused before Google is asked, by auto, by name, and for a picture.
        r = await request(h.base, 'POST', '/api/v1/decisions', { tok: CAP, body: { input: 'buy cheap pills', questions: QUESTION } });
        assert.strictEqual(r.status, 429, r.text);
        assert.strictEqual(r.body.code, 'cap.reached');
        r = await request(h.base, 'POST', '/api/v1/decisions', { tok: CAP, body: { input: 'buy cheap pills', questions: QUESTION, model: 'gemini/gemini-decision-1' } });
        assert.strictEqual(r.status, 429, r.text);
        assert.strictEqual(r.body.code, 'cap.reached');
        r = await request(h.base, 'POST', '/api/v1/decisions', { tok: CAP, body: { input: [{ type: 'image', uri: 'https://example.com/a.png' }], questions: QUESTION } });
        assert.strictEqual(r.status, 429, r.text);
        assert.strictEqual(r.body.code, 'cap.reached');
        assert.strictEqual(google.length, 2, 'Google was not asked once the cap was reached');

        // The Setup page shows the spend the cap counts.
        const state = await request(h.base, 'GET', '/api/v1/setup', { tok: OWNER });
        const decide = state.body.steps.find((s) => s.id === 'decide');
        near(decide.month_usd, 0.4, 'the page\'s month figure counts Google\'s Decisions calls');
        assert.strictEqual(decide.cap_usd, 0.3);

        // Auto's routing step asks the same API: with the cap reached it is not asked (and nothing breaks).
        const decider = createGeminiDecider({ db: h.db, registry: h.registry, env: { GEMINI_DECIDE_TEST_KEY: 'g-key' }, fetchImpl, log: silent });
        await assert.rejects(decider.ask({ parts: [{ type: 'text', text: 'x' }], text: 'x', questions: QUESTION, onlyText: true }), (err) => err.code === 'cap.reached');
        assert.strictEqual(google.length, 2);

        // Raised again: Google answers.
        await request(h.base, 'PUT', '/api/v1/setup/caps/decide', { tok: OWNER, body: { cap_usd: 0 } });
        r = await request(h.base, 'POST', '/api/v1/decisions', { tok: CAP, body: { input: 'buy cheap pills', questions: QUESTION } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(google.length, 3);
    } finally { await h.stop(); await seam.close(); }
});

t.test('a failed read of the Decisions cap stops the call to Google; it is never read as no cap', async () => {
    let asked = 0;
    const fetchImpl = async () => { asked++; return { ok: true, status: 200, json: async () => ({ answers: {}, usage: { total_input_tokens: 1 } }) }; };
    const db = { prepare: () => ({ get: async () => { throw new Error('connection lost'); }, run: async () => ({}), all: async () => [] }) };
    const registry = { getProvider: async () => null };
    const decider = createGeminiDecider({ db, registry, env: { GEMINI_API_KEY: 'g-key' }, fetchImpl, log: silent });
    await assert.rejects(decider.ask({ parts: [{ type: 'text', text: 'x' }], text: 'x', questions: QUESTION, onlyText: true }), /connection lost/);
    assert.strictEqual(asked, 0);
});

t.test('Decisions calls made before the running total are in the total it starts with', async () => {
    const dir = tmpDir();
    const mine = '0134_decisions_api_month_spend.sql';
    const before = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4,}_/.test(f) && Number(f.slice(0, 4)) < Number(mine.slice(0, 4))).sort();
    for (const f of before) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
    const db = createDb({ pglite: true, service: 'decisions-cap-test', log: silent });
    const meter = (model, cost, runId = null) => db.prepare(`INSERT INTO requests (operation, provider_key, model_key, status, cost_usd, run_id, created_at)
        VALUES ('classify', 'gemini', ?, 'ok', ?, ?, ?)`).run(model, cost, runId, new Date().toISOString());
    try {
        await db.migrate({ dir, log: silent });
        await meter('gemini-decision-1', 0.25);
        await meter('gemini-2.5-flash', 9);
        fs.copyFileSync(path.join(MIGRATIONS, mine), path.join(dir, mine));
        await db.migrate({ dir, log: silent });
        near(await caps.kindSpend({ db, kind: 'decide' }), 0.25, 'the month so far; another Gemini model is not a Decisions call');
        await meter('gemini-decision-1', 0.5);
        near(await caps.kindSpend({ db, kind: 'decide' }), 0.75, 'a later call counts');
        await meter('gemini-decision-1', 7, 'run_x');
        near(await caps.kindSpend({ db, kind: 'decide' }), 0.75, 'a request of a run is counted by its run, not twice');
        await db.prepare("DELETE FROM requests WHERE model_key = 'gemini-decision-1' AND cost_usd = 0.5").run();
        near(await caps.kindSpend({ db, kind: 'decide' }), 0.25, 'a deleted call leaves the total');
    } finally {
        await db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

function near(a, b, why) { assert.ok(Math.abs(Number(a) - b) < 1e-9, `${why}: ${a} vs ${b}`); }

t.run();
