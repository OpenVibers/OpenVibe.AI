'use strict';
// /v1/find answers `fields`: every field asked for, in order, with its label and type from the profile (or the caller), so a
// site's card (openvibe-shared ov-find.js reads answer.fields) shows the profile's own words, "Made with" and not "With".
// Over a stub search and a recorded model: the profile's fields, some of them by name, the caller's own (alone or interleaved with names), a JSON schema's
// titles, a profile given as data, two finds at once, and a find that ran out of time (a moved clock).
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');
const { createFind, inputOf } = require('../server/search/find');
const { PROFILES } = require('../server/search/find-profiles');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const quiet = { warn() {}, log() {}, error() {} };
const PAGE = { url: 'https://kicks-news.com/sonic-boot', title: 'Sonic Timberland boot', text: `Sonic x Timberland boot, style code TB0A2KTR, US$220, 150 pairs, out 2027-01-10. ${'filler '.repeat(60)}` };

let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.error('ended before its last check'); process.exitCode = 1; } });

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    const fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.hostname === 'api.search.brave.com') return json({ web: { results: [{ title: PAGE.title, url: PAGE.url, description: PAGE.text.slice(0, 200) }] } });
        if (u.hostname === 'search.openvibe.network') return json({ results: [] });
        if (`${u.origin}${u.pathname}` === PAGE.url) return new Response(`<html><head><title>${PAGE.title}</title></head><body><p>${PAGE.text}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
        return new Response('no', { status: 404 });
    };
    const llm = { call: async (req) => {
        if (req.schemaName === 'find_plan') return { json: { queries: ['sonic timberland boot'] }, model: 'fake/small', cost_usd: 0.0003 };
        return { json: { things: [{ name: 'Sonic Timberland boot', kind: 'shoe', maker: 'Timberland', maker_cited: [1], facts: [{ field: 'style_code', value: 'TB0A2KTR', cited: [1] }] }] }, model: 'fake/reader', cost_usd: 0.002 };
    } };
    const BOARD = { board_game: { about: 'a board game', kinds: ['board_game'], fields: [
        { name: 'play_minutes', type: 'number', about: 'how long a game takes', label: 'Time to play' }, { name: 'min_age', type: 'number', about: 'the youngest player' },
    ] } };
    const s = createSearch({ fetchImpl, llm, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: quiet, findProfiles: BOARD });
    const labels = (out) => out.fields.map((f) => [f.name, f.label, f.type]);

    // The profile's fields, every one, in its order, with its own labels.
    const shoe = await s.find({ q: 'Sonic Timberland boot', profile: 'shoe_release' });
    assert.equal(shoe.things.length, 1, JSON.stringify(shoe.gaps));
    assert.ok(Array.isArray(shoe.fields), 'the answer carries fields');
    assert.deepEqual(shoe.fields.map((f) => f.name), PROFILES.shoe_release.fields.map((f) => f.name));
    assert.ok(shoe.fields.every((f) => Object.keys(f).join() === 'name,label,type'), 'a name, a label and a type, nothing of the prompt');
    const of = (name) => labels(shoe).find(([n]) => n === name);
    assert.deepEqual([of('with'), of('pairs'), of('style_code'), of('who_can_enter'), of('price'), of('release')],
        [['with', 'Made with', 'text'], ['pairs', 'Pairs made', 'number'], ['style_code', 'Style code', 'code'], ['who_can_enter', 'Who can enter', 'text'], ['price', 'Price', 'money'], ['release', 'Release', 'date']]);
    ok('a profile\'s find answers each of its fields with the profile\'s label and type');

    // Some of them by name: only those, in the order asked. With the caller's own, their own label (or their name in words).
    const two = await s.find({ q: 'Sonic Timberland boot', profile: 'shoe_release', fields: ['price', 'style_code'] });
    assert.deepEqual(labels(two), [['price', 'Price', 'money'], ['style_code', 'Style code', 'code']]);
    const own = await s.find({ q: 'Sonic Timberland boot', profile: 'shoe_release', fields: ['with', { name: 'resale', type: 'money', label: '  Resale  price ' }, { name: 'box_colour' }] });
    assert.deepEqual(labels(own), [['with', 'Made with', 'text'], ['resale', 'Resale price', 'money'], ['box_colour', 'Box colour', 'text']]);
    // Interleaved: a name after an object stays after it, every entry where it was asked.
    const mixed = await s.find({ q: 'Sonic Timberland boot', profile: 'shoe_release', fields: ['price', { name: 'box_colour' }, 'style_code'] });
    assert.deepEqual(labels(mixed), [['price', 'Price', 'money'], ['box_colour', 'Box colour', 'text'], ['style_code', 'Style code', 'code']]);
    assert.deepEqual(inputOf({ q: 'x', profile: 'shoe_release', fields: [{ name: 'box_colour' }, 'pairs', { name: 'resale', type: 'money' }, 'with'] }).fields.map((f) => f.name), ['box_colour', 'pairs', 'resale', 'with']);
    // Only objects: the profile's fields still come first, less one the caller redefines, then the caller's own.
    const objects = inputOf({ q: 'x', profile: 'shoe_release', fields: [{ name: 'box_colour' }, { name: 'pairs', label: 'Pairs' }] }).fields;
    assert.deepEqual(objects.map((f) => f.name), [...PROFILES.shoe_release.fields.map((f) => f.name).filter((n) => n !== 'pairs'), 'box_colour', 'pairs']);
    assert.equal(objects.at(-1).label, 'Pairs');
    assert.throws(() => inputOf({ q: 'x', profile: 'shoe_release', fields: ['pairs', { name: 'pairs' }] }), /two fields have the same name/);
    for (const [bad, why] of [[{ name: 'x', label: 3 }, /label must be up to 60/], [{ name: 'x', label: 'L'.repeat(61) }, /label must be up to 60/], [{ name: 'x', title: 'X' }, /"title" is not a field setting \(name, label,/]])
        assert.throws(() => inputOf({ q: 'x', fields: [bad] }), why, JSON.stringify(bad));
    assert.equal(inputOf({ q: 'x', fields: [{ name: 'x_y', label: '   ' }] }).fields.find((f) => f.name === 'x_y').label, 'X y', 'a blank label is the name in words');
    ok('fields by name keep only those, in order, interleaved with a caller\'s own where asked; a caller\'s own field has its own label, checked, or its name in words');

    // A JSON schema: a property's title is its label; a title that is not short words is let be, as before.
    const bike = await s.find({ q: 'Sonic Timberland boot', schema: { properties: {
        weight_kg: { type: 'number', title: 'Weight (kg)' }, launched: { type: 'string', format: 'date' }, shops: { type: 'array', items: { type: 'string' }, title: 7 }, note: { type: 'string', title: 'n'.repeat(61) },
    } } });
    assert.deepEqual(labels(bike), [['weight_kg', 'Weight (kg)', 'number'], ['launched', 'Launched', 'date'], ['shops', 'Shops', 'text'], ['note', 'Note', 'text']]);
    ok('a schema\'s titles are its labels; a title that is not short words never refuses the call');

    // A profile given as data: its own label, else the name in words. GET /v1/find/profiles shows the same labels.
    const board = await s.find({ q: 'Sonic Timberland boot', profile: 'board_game' });
    assert.deepEqual(labels(board), [['play_minutes', 'Time to play', 'number'], ['min_age', 'Min age', 'number']]);
    const listed = s.findProfiles().data;
    assert.deepEqual(listed.find((p) => p.id === 'board_game').fields.map((f) => f.label), ['Time to play', 'Min age']);
    assert.equal(listed.find((p) => p.id === 'ai_model').fields.find((f) => f.name === 'price_in').label, 'Input price');
    assert.throws(() => createSearch({ fetchImpl, llm, env: {}, log: quiet, findProfiles: { board_game: { ...BOARD.board_game, fields: [{ name: 'x', label: 'L'.repeat(61) }] } } }), /label must be up to 60/);
    ok('a profile given as data answers its own labels, and the profile list shows them');

    // Two finds at once, two profiles: each answer names its own fields only.
    const [a, b] = await Promise.all([s.find({ q: 'Sonic Timberland boot', profile: 'deal' }, { subject: 'person-a' }), s.find({ q: 'Sonic Timberland boot', profile: 'event' }, { subject: 'person-b' })]);
    assert.deepEqual([a.fields.map((f) => f.name), b.fields.map((f) => f.name)], [PROFILES.deal.fields.map((f) => f.name), PROFILES.event.fields.map((f) => f.name)]);
    assert.equal(a.fields.find((f) => f.name === 'page').label, 'Offer page');
    ok('two finds at once each answer their own fields');

    // Out of time before the search: the answer still says which fields it was asked, with their labels (a moved clock).
    {
        const CH = Symbol('charge');
        let t = 1e9, timer = null;
        const after = (ms, fn) => { const me = { at: t + ms, fn }; timer = me; return () => { if (timer === me) timer = null; }; };
        const move = (ms) => { t += ms; if (timer && t >= timer.at) { const { fn } = timer; timer = null; fn(); } };
        const f = createFind({ prepare: async () => ({ ceilingNano: 1000000n }), search: async () => { throw new Error('never searched'); }, contents: async () => ({}), now: () => t, after, timeLimitMs: 1000, CHARGE: CH, usdOf: (n) => Number(n) / 1e9, log: quiet,
            llm: { call: async () => { move(5000); return { json: { queries: ['x'] }, model: 'fake', cost_usd: 0.001 }; } } });
        const late = await f.executeFind(await f.prepareFind({ q: 'Sonic Timberland boot', profile: 'shoe_release', fields: ['with'] }), Infinity, {});
        assert.ok(late.gaps.some((g) => /ran out of time/.test(g)), JSON.stringify(late.gaps));
        assert.deepEqual([late.things, labels(late)], [[], [['with', 'Made with', 'text']]]);
    }
    ok('a find that ran out of time still answers its fields');

    finished = true;
    console.log(`find-fields: ${pass} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
