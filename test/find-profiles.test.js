'use strict';
// Find works for any kind of thing, not only shoes (the owner, 12-23: "modular and universal … reusable for different
// products, categories, types … sdk/API enabled"). Every profile over recorded pages: two that agree, one that disagrees,
// and one about something else. The model is a recording too: it says what each page gives, and claims the thing on the
// page about something else as well; everything after that is the finder's code. Then a caller's own JSON schema, and a
// kind of thing added as data only (board_game), with no code.
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');
const { inputOf } = require('../server/search/find');
const { PROFILES } = require('../server/search/find-profiles');
const { agreeOn } = require('../server/search/find-agree');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const PNG = `data:image/png;base64,${Buffer.alloc(400, 7).toString('base64')}`;
const filler = (seed) => Array.from({ length: 60 }, (_, i) => `${seed}${i}`).join(' ');
const quiet = { warn() {}, log() {}, error() {} };

let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.error('ended before its last check'); process.exitCode = 1; } });

// Each scene: its pages (two agree, one disagrees, one is about something else), and what the recorded model says they give.
const SCENES = {
    product: {
        body: { q: 'Gigabyte RTX 4070 Windforce OC graphics card', profile: 'product' },
        thing: { name: 'GIGABYTE GeForce RTX 4070 WINDFORCE OC 12G', kind: 'graphics_card', maker: 'Gigabyte' },
        pages: {
            agree1: ['https://pixelparts.com/gpu/rtx-4070-windforce', 'GIGABYTE GeForce RTX 4070 WINDFORCE OC 12G', 'GIGABYTE GeForce RTX 4070 WINDFORCE OC 12G. Part number GV-N4070WF2OC-12GD, UPC 889523035097. Price US$549.99, in stock at PixelParts.'],
            agree2: ['https://gpu-depot.net/p/gv-n4070wf2oc', 'Gigabyte RTX 4070 Windforce OC', 'Gigabyte RTX 4070 Windforce OC 12G, part GV-N4070WF2OC-12GD (UPC 889523035097), now 549.99 USD at GPU Depot.'],
            differ: ['https://cardwatch.org/rtx-4070-windforce', 'RTX 4070 Windforce price watch', 'The Gigabyte RTX 4070 Windforce OC 12G (GV-N4070WF2OC-12GD) is listed at US$599.99 this week.'],
        },
        rows: [['brand', 'Gigabyte', 'agree1', 'agree2', 'differ'], ['model', 'GeForce RTX 4070 WINDFORCE OC 12G', 'agree1', 'agree2'],
            ['code', 'GV-N4070WF2OC-12GD', 'agree1', 'agree2', 'differ'], ['code', '889523035097', 'agree1', 'agree2'],
            ['price', 'USD 549.99', 'agree1', 'agree2'], ['price', 'USD 599.99', 'differ'], ['stores', 'PixelParts', 'agree1'], ['stores', 'GPU Depot', 'agree2'],
            ['price', 'USD 12.50', 'other']],
        check: (fact) => {
            assert.deepEqual(fact('code').map((f) => [f.value, f.status]), [['GV-N4070WF2OC-12GD', 'confirmed'], ['889523035097', 'confirmed']], 'a card has a part number and a UPC at once: two codes, no disagreement');
            assert.deepEqual([fact('price')[0].value, fact('price')[0].status, fact('price')[0].others.map((o) => [o.value.amount, o.status])], [{ amount: 549.99, currency: 'USD' }, 'confirmed', [[599.99, 'reported']]]);
            assert.deepEqual(fact('stores').map((f) => f.value).sort(), ['GPU Depot', 'PixelParts']);
        },
    },
    deal: {
        body: { q: 'Anker 737 power bank deal', profile: 'deal' },
        thing: { name: 'Anker 737 Power Bank', kind: 'deal', maker: 'Anker' },
        pages: {
            agree1: ['https://dealhunt.com/anker-737', 'Anker 737 Power Bank deal', 'Anker 737 Power Bank: now US$79.99, was US$139.99. The offer ends December 31, 2026.'],
            agree2: ['https://savings-daily.net/anker-737-power-bank', 'Anker 737 for less', 'The Anker 737 power bank is 79.99 USD, was 139.99 USD, until 31 December 2026.'],
            differ: ['https://cheapo-alerts.org/anker', 'Anker 737 alert', 'Anker 737 Power Bank at US$84.99, was US$139.99; ends January 5, 2027.'],
        },
        rows: [['product', 'Anker 737 Power Bank', 'agree1', 'agree2', 'differ'], ['price', 'USD 79.99', 'agree1', 'agree2'], ['price', 'USD 84.99', 'differ'],
            ['was', 'USD 139.99', 'agree1', 'agree2', 'differ'], ['ends', '2026-12-31', 'agree1', 'agree2'], ['ends', '2027-01-05', 'differ'], ['ends', '2026-12-24', 'other']],
        check: (fact) => {
            assert.deepEqual([fact('price')[0].value.amount, fact('price')[0].status, fact('price')[0].others[0].value.amount], [79.99, 'confirmed', 84.99]);
            assert.deepEqual([fact('was')[0].value.amount, fact('was')[0].status], [139.99, 'confirmed']);
            assert.deepEqual([fact('ends')[0].value, fact('ends')[0].status, fact('ends')[0].others.map((o) => [o.value, o.status])], ['2026-12-31', 'confirmed', [['2027-01-05', 'reported']]]);
        },
    },
    ai_model: {
        body: { q: 'Lumen 7 model context price', profile: 'ai_model' },
        thing: { name: 'Lumen 7', kind: 'ai_model', maker: 'Northwind Labs' },
        pages: {
            agree1: ['https://aiwire.com/lumen-7', 'Northwind Labs releases Lumen 7', 'Northwind Labs released Lumen 7 on November 18, 2026. Context window: 262,144 tokens. Input costs US$0.30 per million tokens.'],
            agree2: ['https://modelbench.io/models/lumen-7', 'Lumen 7 on the bench', 'Lumen 7 by Northwind Labs, out November 18, 2026, reads 262144 tokens of context at 0.30 USD per million input tokens.'],
            differ: ['https://llm-rumours.net/lumen', 'Lumen 7 rumours', 'Lumen 7 reportedly reads only 131072 tokens of context.'],
        },
        rows: [['maker', 'Northwind Labs', 'agree1', 'agree2'], ['release', '2026-11-18', 'agree1', 'agree2'], ['context', '262144', 'agree1', 'agree2'], ['context', '131072', 'differ'],
            ['price_in', 'USD 0.30', 'agree1', 'agree2'], ['context', '8192', 'other']],
        check: (fact) => {
            assert.deepEqual([fact('context')[0].value, fact('context')[0].status, fact('context')[0].others.map((o) => [o.value, o.status])], [262144, 'confirmed', [[131072, 'reported']]]);
            assert.deepEqual([fact('release')[0].value, fact('release')[0].status, fact('price_in')[0].status], ['2026-11-18', 'confirmed', 'confirmed']);
        },
    },
    software_release: {
        body: { q: 'Pebble 4.2.0 release', profile: 'software_release' },
        thing: { name: 'Pebble 4.2.0', kind: 'software_release', maker: 'Pebble' },
        pages: {
            agree1: ['https://devnews.com/pebble-4-2', 'Pebble 4.2 is out', 'Pebble 4.2.0 was released on December 10, 2026 under the MIT licence.'],
            agree2: ['https://changelog-weekly.io/pebble', 'This week: Pebble', 'Pebble version 4.2.0 shipped on 2026-12-10 with a faster parser.'],
            differ: ['https://pkg-mirror.net/pebble', 'Pebble mirror', 'Pebble 4.2.0 is in the mirror, released December 12, 2026.'],
        },
        rows: [['project', 'Pebble', 'agree1', 'agree2', 'differ'], ['version', '4.2.0', 'agree1', 'agree2', 'differ'], ['release', '2026-12-10', 'agree1', 'agree2'], ['release', '2026-12-12', 'differ'],
            ['version', '9.9.9', 'other']],
        check: (fact) => {
            assert.deepEqual([fact('version').length, fact('version')[0].value, fact('version')[0].status], [1, '4.2.0', 'confirmed']);
            assert.deepEqual([fact('release')[0].value, fact('release')[0].status, fact('release')[0].others.map((o) => o.value)], ['2026-12-10', 'confirmed', ['2026-12-12']]);
        },
    },
    event: {
        body: { q: 'Harbour JS 2027 conference', profile: 'event' },
        thing: { name: 'Harbour JS 2027', kind: 'event', maker: 'Harbour Devs' },
        pages: {
            agree1: ['https://confhub.com/harbour-js-2027', 'Harbour JS 2027', 'Harbour JS 2027 starts March 14, 2027 in Lisbon. Tickets EUR 299.'],
            agree2: ['https://techevents.io/e/harbour-js', 'Harbour JS, Lisbon', 'Harbour JS 2027: 14 March 2027, Lisbon. Tickets 299 EUR.'],
            differ: ['https://meetup-gossip.net/harbour', 'Harbour JS moves?', 'A post says Harbour JS 2027 moves to March 21, 2027.'],
        },
        rows: [['where', 'Lisbon', 'agree1', 'agree2'], ['starts', '2027-03-14', 'agree1', 'agree2'], ['starts', '2027-03-21', 'differ'], ['price', 'EUR 299', 'agree1', 'agree2'], ['starts', '2027-05-01', 'other']],
        check: (fact) => {
            assert.deepEqual([fact('starts')[0].value, fact('starts')[0].status, fact('starts')[0].others.map((o) => [o.value, o.status])], ['2027-03-14', 'confirmed', [['2027-03-21', 'reported']]]);
            assert.deepEqual([fact('price')[0].value, fact('price')[0].status], [{ amount: 299, currency: 'EUR' }, 'confirmed']);
        },
    },
    // Anything at all, with the caller's own JSON schema: only its properties are asked for and answered.
    any: {
        body: { q: 'Ridgeback Trail 2 e-bike', schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', required: ['weight_kg'], properties: {
            maker: { type: 'string', description: 'who makes it', 'x-owner': true }, weight_kg: { type: 'number', description: 'its weight in kilograms' },
            launched: { type: 'string', format: 'date' }, shops: { type: 'array', items: { type: 'string' }, description: 'shops that sell it' },
        } } },
        thing: { name: 'Ridgeback Trail 2', kind: 'e-bike', maker: 'Ridgeback' },
        pages: {
            agree1: ['https://bikeradar-like.com/ridgeback-trail-2', 'Ridgeback Trail 2 review', 'The Ridgeback Trail 2 weighs 21.5 kg and launched on September 1, 2026. Sold at Cycle Barn.'],
            agree2: ['https://ebike-weekly.net/trail-2', 'Ridgeback Trail 2', 'Ridgeback Trail 2: 21.5 kg, out since 1 September 2026.'],
            differ: ['https://pedal-forum.org/t/trail-2', 'Trail 2 weight?', 'My Ridgeback Trail 2 weighed 23 kg on the scale.'],
        },
        rows: [['maker', 'Ridgeback', 'agree1', 'agree2'], ['weight_kg', '21.5', 'agree1', 'agree2'], ['weight_kg', '23', 'differ'], ['launched', '2026-09-01', 'agree1', 'agree2'],
            ['shops', 'Cycle Barn', 'agree1'], ['weight_kg', '19', 'other']],
        check: (fact, thing) => {
            assert.deepEqual([...new Set(thing.facts.map((f) => f.field))].sort(), ['launched', 'maker', 'shops', 'weight_kg'], 'only the schema\'s properties');
            assert.deepEqual([fact('weight_kg')[0].value, fact('weight_kg')[0].status, fact('weight_kg')[0].others.map((o) => o.value)], [21.5, 'confirmed', [23]]);
            assert.deepEqual([fact('launched')[0].value, fact('launched')[0].status], ['2026-09-01', 'confirmed']);
        },
    },
    // A kind of thing no code knows: its profile is given as data below.
    board_game: {
        body: { q: 'Saltmarsh board game', image: { data_url: PNG }, profile: 'board_game' },
        thing: { name: 'Saltmarsh', maker: 'Meeplewood' },
        pages: {
            agree1: ['https://meeplewood.com/games/saltmarsh', 'Saltmarsh | Meeplewood', 'Saltmarsh: 1–4 players, 90 minutes a game. Out March 3, 2027 for US$59.00.'],
            agree2: ['https://boardgame-news.com/saltmarsh', 'Meeplewood announces Saltmarsh', 'Meeplewood\'s Saltmarsh, for 1–4 players, comes out on March 3, 2027 at US$59.'],
            differ: ['https://tabletop-chat.net/saltmarsh-review', 'Saltmarsh, played', 'Our Saltmarsh game took 120 minutes, not what the box says.'],
        },
        // The publisher is named by another site: its own site then settles what only it says (90 minutes).
        rows: [['publisher', 'Meeplewood', 'agree2'], ['players', '1–4', 'agree1', 'agree2'], ['play_minutes', '90', 'agree1'], ['play_minutes', '120', 'differ'],
            ['release', '2027-03-03', 'agree1', 'agree2'], ['price', 'USD 59', 'agree1', 'agree2'], ['play_minutes', '45', 'other']],
        check: (fact, thing) => {
            assert.equal(thing.kind, 'board_game', 'the kind its profile names');
            assert.deepEqual([fact('play_minutes')[0].value, fact('play_minutes')[0].status, fact('play_minutes')[0].official, fact('play_minutes')[0].others.map((o) => [o.value, o.status])],
                [90, 'confirmed', true, [[120, 'reported']]], 'the publisher\'s own site settles it: a field marked owner in a profile that is only data');
            assert.deepEqual([fact('release')[0].value, fact('price')[0].value], ['2027-03-03', { amount: 59, currency: 'USD' }]);
        },
    },
};
const BOARD_GAME = { board_game: { about: 'a board game', kinds: ['board_game'], look: 'title, publisher, edition on the box', fields: [
    { name: 'publisher', type: 'text', about: 'who publishes it', owner: true }, { name: 'players', type: 'text', about: 'how many can play' },
    { name: 'play_minutes', type: 'number', about: 'how long one game takes, in minutes' }, { name: 'price', type: 'money', about: 'the shop price' },
    { name: 'release', type: 'date', about: 'when it comes out' },
] } };
// Every scene's page about something else: a sourdough recipe.
for (const [id, scene] of Object.entries(SCENES)) scene.pages.other = [`https://bakery-notes.com/${id.replace(/_/g, '-')}`, 'Sourdough at home', `Feed the starter, fold the dough four times and bake at 250 degrees for 40 minutes. ${filler('b')}`];
for (const scene of Object.values(SCENES)) for (const k of ['agree1', 'agree2', 'differ']) scene.pages[k][2] += ` ${filler(k)}`;

const byUrl = new Map(Object.values(SCENES).flatMap((s) => Object.values(s.pages).map(([url, title, text]) => [url, { title, text }])));
const sceneOf = (text) => Object.entries(SCENES).find(([, s]) => Object.values(s.pages).some(([url]) => text.includes(url)));

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };
    const facts = [], looks = [];
    const fetchImpl = async (url) => {
        const u = new URL(url), plain = `${u.origin}${u.pathname}`;
        if (u.hostname === 'api.search.brave.com') {
            const id = String(u.searchParams.get('q')).split(' ')[0];   // the recorded plan names its scene first
            const scene = SCENES[id];
            return json({ web: { results: scene ? Object.values(scene.pages).map(([link, title, text]) => ({ title, url: link, description: text.slice(0, 200) })) : [] } });
        }
        if (u.hostname === 'search.openvibe.network') return json({ results: [] });
        const page = byUrl.get(plain);
        if (page) return new Response(`<html><head><title>${page.title}</title></head><body><p>${page.text}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
        return new Response('no', { status: 404 });
    };
    // The recorded model: what each page gives. It answers by the pages it was shown, never by anything kept between calls.
    const llm = { call: async (req) => {
        if (req.schemaName === 'find_look') { looks.push(req.system); return { json: { recognised: true, name: 'Saltmarsh', maker: 'Meeplewood', confidence: 'medium' }, model: 'fake/eyes', cost_usd: 0.001 }; }
        if (req.schemaName === 'find_plan') {
            const [id] = Object.entries(SCENES).find(([, s]) => req.user.includes(s.body.q) || req.user.includes(s.thing.name));
            return { json: { queries: [`${id} ${SCENES[id].thing.name}`] }, model: 'fake/small', cost_usd: 0.0003 };
        }
        const [id, scene] = sceneOf(req.user);
        const shown = [...req.user.matchAll(/^\[(\d+)\] .*\n(https:\S+)/gm)].map((m) => [Number(m[1]), m[2]]);
        const only = shown.length === 1 && shown[0][1] === scene.pages.other[0];
        // Shown only the page about something else, it still claims the thing, with every value, from that page.
        const cite = (keys) => (only ? [1] : keys.map((k) => (shown.find(([, u]) => u === scene.pages[k][0]) || [])[0]).filter(Boolean));
        const enumOf = req.schema.properties.things.items.properties.facts.items.properties.field.enum;
        facts.push({ id, fields: enumOf, only });
        const rows = scene.rows.filter(([field]) => enumOf.includes(field)).map(([field, value, ...keys]) => ({ field, value, cited: cite(keys) })).filter((r) => r.cited.length);
        return { json: { things: [{ ...scene.thing, maker_cited: [], facts: rows }] }, model: 'fake/reader', cost_usd: 0.002 };
    } };
    const s = createSearch({ fetchImpl, llm, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: quiet, findProfiles: BOARD_GAME });

    for (const [id, scene] of Object.entries(SCENES)) {
        const out = await s.find(scene.body);
        assert.equal(out.things.length, 1, `${id}: ${JSON.stringify(out.gaps)}`);
        const [thing] = out.things, fact = (f) => thing.facts.filter((x) => x.field === f);
        const hostOf = (n) => new URL(out.sources[n - 1].url).hostname;
        assert.equal(thing.name, scene.thing.name, id);
        assert.ok(out.sources.some((x) => x.url === scene.pages.other[0]), `${id}: the page about something else was read`);
        assert.ok(thing.facts.every((f) => [...f.sources, ...(f.others || []).flatMap((o) => o.sources)].every((n) => hostOf(n) !== 'bakery-notes.com')), `${id}: it gives nothing`);
        assert.ok(out.receipt.facts_dropped >= 1, `${id}: what the model claimed from it is dropped`);
        assert.equal(out.receipt.profile, id === 'any' ? 'any' : id);
        scene.check(fact, thing);
        ok(`${id}: two pages agree and confirm, the one that differs is kept beside them, the page about something else gives nothing`);
    }
    assert.deepEqual(facts.find((x) => x.id === 'any').fields, ['maker', 'weight_kg', 'launched', 'shops'], 'the model is asked for the schema\'s properties only');
    assert.match(looks[0], /title, publisher, edition on the box/, 'what names a board game in a photo is its profile\'s, too');
    assert.doesNotMatch(looks[0], /colour|made with/, 'and nothing of a shoe\'s');

    // A page about something else, alone: the model still names the thing, and nothing is recognised.
    for (const [id, scene] of Object.entries(SCENES)) {
        const out = await s.find({ url: scene.pages.other[0], sources: 0, ...(scene.body.profile ? { profile: scene.body.profile } : {}), ...(scene.body.schema ? { schema: scene.body.schema } : {}) });
        assert.deepEqual([out.things, out.receipt.things_dropped], [[], 1], `${id}: ${JSON.stringify(out.things)}`);
        assert.match(out.gaps.join(' '), /about something else: nothing in them was recognised/, id);
    }
    assert.ok(facts.filter((x) => x.only).length === Object.keys(SCENES).length);
    ok('a page about something else, alone: no thing is recognised, though the model named one');

    // A link is no proof of what it shows, nor a bare number of a price: the model, shown the sourdough page alone, gives that
    // page's own address as the card's page, or reads "bake at 250 degrees" as its price. A page that writes the price with its
    // currency, or the address in its own words, still says what it is about, in any language.
    {
        const pages = {
            'https://bakery-notes.com/bread': ['Sourdough at home', 'Feed the starter, fold the dough four times and bake at 250 degrees for 40 minutes.'],
            'https://kakaku-jp.com/item/77': ['商品ページ', '価格 39,600円(税込)、2026年12月21日発売。'],
            'https://us-parts.com/item/9': ['Item 9', 'In stock: $549.99 with free shipping.'],
            'https://links-jp.com/p/5': ['リンク', '公式サイト: https://maker-official.com/card'],
        };
        const fetchPage = async (url) => {
            const u = new URL(url), page = pages[`${u.origin}${u.pathname}`];
            if (u.hostname === 'search.openvibe.network') return json({ results: [] });
            return page ? new Response(`<html><head><title>${page[0]}</title></head><body><p>${page[1]}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 404 });
        };
        const said = (rows) => createSearch({ fetchImpl: fetchPage, targetGuard: async () => {}, env: {}, log: quiet, llm: { call: async (req) => (req.schemaName === 'find_plan'
            ? { json: { queries: ['x'] }, model: 'fake/small', cost_usd: 0 }
            : { json: { things: [{ name: 'GIGABYTE GeForce RTX 4070 WINDFORCE OC 12G', kind: 'graphics_card', maker: 'Gigabyte', maker_cited: [], facts: rows }] }, model: 'fake/reader', cost_usd: 0.002 }) } });
        const alone = async (url, rows) => said(rows).find({ url, sources: 0, profile: 'product' });
        for (const rows of [[{ field: 'official_page', value: 'https://bakery-notes.com/bread', cited: [1] }], [{ field: 'price', value: 'USD 250', cited: [1] }],
            [{ field: 'official_page', value: 'https://bakery-notes.com/bread', cited: [1] }, { field: 'price', value: '250', cited: [1] }]]) {
            const out = await alone('https://bakery-notes.com/bread', rows);
            assert.deepEqual([out.things, out.receipt.things_dropped], [[], 1], JSON.stringify(rows));
            assert.match(out.gaps.join(' '), /about something else/);
        }
        for (const [url, rows] of [['https://kakaku-jp.com/item/77', [{ field: 'price', value: 'JPY 39600', cited: [1] }]], ['https://kakaku-jp.com/item/77', [{ field: 'release', value: '2026-12-21', cited: [1] }]],
            ['https://us-parts.com/item/9', [{ field: 'price', value: 'USD 549.99', cited: [1] }]], ['https://links-jp.com/p/5', [{ field: 'official_page', value: 'https://maker-official.com/card', cited: [1] }]]]) {
            const out = await alone(url, rows);
            assert.equal(out.things.length, 1, `${url} ${JSON.stringify(rows)}: ${JSON.stringify(out.gaps)}`);
        }
    }
    ok('a page is not about a thing by being its address, nor by a bare number read as its price; a price with its currency or an address it writes still is');

    // Two people at once, each with their own kind of thing: neither answer has a page or a field of the other's.
    const [card, bike] = await Promise.all([
        s.find(SCENES.product.body, { subject: 'person-a' }), s.find(SCENES.any.body, { subject: 'person-b' }),
    ]);
    assert.ok(card.sources.every((x) => Object.values(SCENES.product.pages).some(([u]) => u === x.url)) && bike.sources.every((x) => Object.values(SCENES.any.pages).some(([u]) => u === x.url)));
    assert.ok(card.things[0].facts.every((f) => PROFILES.product.fields.some((x) => x.name === f.field)) && bike.things[0].facts.every((f) => ['maker', 'weight_kg', 'launched', 'shops'].includes(f.field)));
    ok('two finds at once keep their own pages, fields and facts');

    // A kind of thing is a profile entry and no code: listed, checked, and never able to replace one built in.
    assert.deepEqual(s.findProfiles().data.map((p) => p.id), [...Object.keys(PROFILES), 'board_game']);
    assert.deepEqual(createSearch({ fetchImpl, llm, env: {}, log: quiet }).findProfiles().data.map((p) => p.id), Object.keys(PROFILES), 'given to one finder only');
    for (const [bad, why] of [[{ shoe_release: BOARD_GAME.board_game }, /built in/], [{ 'Board Game': BOARD_GAME.board_game }, /lower-case/],
        [{ board_game: { ...BOARD_GAME.board_game, fields: [{ name: 'x', type: 'colour' }] } }, /type must be one of/], [{ board_game: { ...BOARD_GAME.board_game, kinds: [] } }, /kinds/],
        [{ board_game: { ...BOARD_GAME.board_game, fields: [{ name: 'x' }, { name: 'x' }] } }, /same name/]])
        assert.throws(() => createSearch({ fetchImpl, llm, env: {}, log: quiet, findProfiles: bad }), why, JSON.stringify(Object.keys(bad)));
    assert.throws(() => { PROFILES.product.fields.push({ name: 'x' }); }, TypeError, 'a request can never change a profile');
    ok('a new kind is a row of data: listed by its finder, checked at boot, and no built-in one is replaced or changed');

    // The schema, checked like fields.
    for (const [bad, why] of [[{ type: 'array' }, /type object/], [{ properties: {} }, /1–24 properties/], [{ properties: { x: { type: 'object' } } }, /string, number, integer or boolean/],
        [{ properties: { 'Bad Name': { type: 'string' } } }, /a field needs a name/], [{ properties: { x: { type: 'string', description: 3 } } }, /description/]])
        assert.throws(() => inputOf({ q: 'x', schema: bad }), why, JSON.stringify(bad));
    assert.throws(() => inputOf({ q: 'x', schema: SCENES.any.body.schema, fields: ['price'] }), /fields or schema, not both/);
    assert.deepEqual(inputOf({ q: 'x', schema: { properties: { at: { type: 'string', format: 'date-time' }, link: { type: 'string', format: 'uri' }, cost: { type: 'string', format: 'money' }, sku: { type: 'string', format: 'code' }, n: { type: 'integer' } } } }).fields.map((f) => f.type),
        ['date', 'url', 'money', 'code', 'number']);
    assert.equal(inputOf({ q: 'x', fields: [{ name: 'publisher', owner: true }] }).fields.find((f) => f.name === 'publisher').owner, true, 'a caller\'s own field may name an owner too');
    ok('a caller\'s JSON schema is read into fields and checked like them');

    // "was" before a price: the very words of a deal's was, and still never a voice for the price now.
    const pages = ['Anker 737: now US$79.99, was US$139.99.', 'The Anker 737 is 79.99 USD, was 139.99 USD today.'].map((text, i) => ({ url: `https://s${i + 1}.com/x`, title: '', text }));
    const statusOf = (field) => (agreeOn([{ field: field.name, value: 'USD 139.99', cited: [1, 2] }], { fields: [field], sources: pages }).facts[0] || {}).status;
    assert.deepEqual([statusOf(PROFILES.deal.fields.find((f) => f.name === 'was')), statusOf(PROFILES.deal.fields.find((f) => f.name === 'price')), statusOf({ name: 'list', type: 'money', about: '' })],
        ['confirmed', 'reported', 'reported']);
    ok('"was $139.99" confirms what a deal was, and never a price now');

    finished = true;
    console.log(`find-profiles: ${pass} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
