'use strict';
// The rental check (rent.screen_listing, catalogue entry rental-check) of its own: the artifact a person gets back is
// allow or review, the listing's own words behind each scam sign, and a plain reason. A quote the listing does not
// have, or one for a sign the answer does not report, never comes back as the listing's words.
const assert = require('assert');
const { boot, request, token, suite, ALL, seamServer } = require('./helpers');
const { POSTPROCESS } = require('../server/workflows/hooks');

const t = suite('rental check');
const LISTING = {
    title: 'Bright room near the river', kind: 'room', price: 650, currency: 'EUR', period: 'month', city: 'Porto', country: 'PT',
    description: 'I am abroad for work, so no viewing is possible.\nSend the deposit by   wire transfer and I will mail the keys.\nWhatsApp only.',
};
const ANSWER = {
    signals: ['owner_unavailable', 'payment_before_viewing', 'off_platform_only'],
    action: 'review',
    rationale: 'The owner is away and asks for a deposit by wire before anyone sees the room.',
    spans: [
        { quote: 'I am abroad for work', signal: 'owner_unavailable' },
        { quote: 'send the deposit by wire transfer', signal: 'payment_before_viewing' },     // case and spacing differ
        { quote: 'Pay with gift cards only', signal: 'unusual_payment' },                     // invented, and not a reported sign
        { quote: 'The landlord asks for your passport', signal: 'off_platform_only' },        // invented words for a reported sign
        { quote: 'WhatsApp only.', signal: 'pressure' },                                      // real words, a sign the answer does not report
        { quote: 'river I am abroad', signal: 'owner_unavailable' },                          // runs across the title and the description
        { quote: '  ', signal: 'owner_unavailable' },
    ],
    citations: [],
};

t.test('only the listing\'s own words for a sign the answer reports are kept', () => {
    const out = POSTPROCESS['rent.screen_listing']({ json: structuredClone(ANSWER), text: '' }, { listing: LISTING });
    assert.deepStrictEqual(out.spans, ANSWER.spans.slice(0, 2));
    assert.deepStrictEqual({ ...out, spans: [] }, { ...ANSWER, spans: [] }, 'the action, signals and reason are the answer\'s own');
    const none = POSTPROCESS['rent.screen_listing']({ json: { signals: ['none'], action: 'allow', rationale: 'Nothing unusual.', spans: [{ quote: 'Bright room', signal: 'none' }], citations: [] } }, { listing: LISTING });
    assert.deepStrictEqual(none.spans, [], '"none" is not a scam sign to quote');
    assert.strictEqual(POSTPROCESS['rent.screen_listing']({ json: null, text: 'not json' }, { listing: LISTING }), null, 'an answer that is not an object is unusable');
});

// OpenVibe.Rent flags a listing only for the quotes that come back (server/listings/screen.js readOutput): a real quote
// dropped here turns its review into allow. A phone types typographic quotes and a model often answers plain ones.
t.test('a quote that differs only in typographic quotes is still the listing\'s own words', () => {
    const listing = { title: 'Studio “near the beach”', description: 'I’m abroad for work, so I can’t show it.\nSend the deposit by wire and I’ll mail the keys.' };
    const answer = {
        signals: ['owner_unavailable', 'payment_before_viewing'], action: 'review', rationale: 'Away, and a deposit by wire first.',
        spans: [
            { quote: "I'm abroad for work, so I can't show it.", signal: 'owner_unavailable' },          // plain for typographic
            { quote: 'Send the deposit by wire and I’ll mail the keys', signal: 'payment_before_viewing' }, // typographic, as written
            { quote: 'Studio "near the beach"', signal: 'owner_unavailable' },                             // plain double quotes
            { quote: "I'm abroad and can't wait", signal: 'owner_unavailable' },                           // still invented
        ],
        citations: [],
    };
    const out = POSTPROCESS['rent.screen_listing']({ json: structuredClone(answer) }, { listing });
    assert.deepStrictEqual(out.spans, answer.spans.slice(0, 3));
});

t.test('a run returns the checked artifact; an answer outside the shape fails the run', async () => {
    let answer = ANSWER;
    const seam = await seamServer(() => ({ text: JSON.stringify(answer), json: structuredClone(answer), model: 'rent-fake', usage: { input: 10, output: 20, cached: 0 } }));
    let h;
    try {
        h = await boot({ env: { AI_HTTP_SEAM_URL: seam.url, AI_USER_MODULES: 'off', AI_FREE_PROVIDERS: 'http-seam', AI_FREE_DAILY_TOKENS: '100000' } });
        await h.registry.upsertProvider({ key: 'http-seam', capabilities: ['chat', 'generate', 'json', 'classify'], default_model: 'rent-fake', billing_profile: 'free', provider_access: 'OWN_DEPLOYMENT' }, { actor: 'test' });
        await h.registry.upsertModel({ provider_key: 'http-seam', model_key: 'rent-fake', type: 'chat', status: 'active', supports: { json: true }, cost: { in_per_mtok: 0, out_per_mtok: 0, cached_per_mtok: 0 } }, { actor: 'test' });
        await h.registry.upsertProvider({ key: 'stub', status: 'disabled' }, { actor: 'test' });
        const tok = token('rent', ALL, { ns: ['rent.*'] });

        const r = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok, body: { workflow: 'rent.screen_listing', input: { listing: LISTING } } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.body.run.status, 'succeeded', r.text);
        assert.strictEqual(r.body.run.provenance.model, 'rent-fake', 'the fake model answered, not the stub');
        const out = r.body.run.output;
        assert.strictEqual(out.action, 'review');
        assert.strictEqual(out.rationale, ANSWER.rationale);
        assert.deepStrictEqual(out.signals, ANSWER.signals);
        assert.deepStrictEqual(out.spans.map((s) => s.quote), ['I am abroad for work', 'send the deposit by wire transfer']);
        const flat = (s) => s.replace(/\s+/g, ' ').toLowerCase();
        for (const s of out.spans) assert.ok(flat(LISTING.description).includes(flat(s.quote)) && out.signals.includes(s.signal), s.quote);

        // The same request again (a retry after a lost reply): the answer it replays is the checked one, never the raw quotes.
        const again = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok, body: { workflow: 'rent.screen_listing', input: { listing: LISTING } } });
        assert.ok(['succeeded', 'cached'].includes(again.body.run.status), again.text);
        assert.deepStrictEqual(again.body.run.output, out, `the ${again.body.run.status} answer is the checked artifact`);

        // A verdict that is neither allow nor review is not a rental check: the run fails, nothing is filled in.
        answer = { ...ANSWER, action: 'probably fine' };
        const bad = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok, body: { workflow: 'rent.screen_listing', input: { listing: { ...LISTING, title: 'Another room' } } } });
        assert.strictEqual(bad.body.run.status, 'failed', bad.text);
        assert.strictEqual(bad.body.run.output, null);

        // An answer with no list of quotes at all is refused too, never read as "no quotes".
        answer = { ...ANSWER, spans: undefined };
        const missing = await request(h.base, 'POST', '/api/v1/runs?wait=10000', { tok, body: { workflow: 'rent.screen_listing', input: { listing: { ...LISTING, title: 'A third room' } } } });
        assert.strictEqual(missing.body.run.status, 'failed', missing.text);

        // The catalogue names this file as the rental check's proof.
        const list = await request(h.base, 'GET', '/api/v1/creations');
        assert.deepStrictEqual(list.body.creations.find((c) => c.id === 'rental-check').evidence, { status: 'verified', check: 'OpenVibe.AI test/rental-check.test.js' });
    } finally { if (h) await h.stop(); await seam.close(); }
});

t.run();
