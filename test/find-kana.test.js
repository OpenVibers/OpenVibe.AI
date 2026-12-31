'use strict';
// A thing's name across scripts (server/search/find-kana.js; the owner, follow-up of 12-23): a Japanese-only post that writes
// the boot in katakana, and no price or date, still keeps the thing the model names in English, whether the post is the
// link given (namedBy) or a page the search found (aboutIt). A post about another boot still names none of them.
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');
const { namedBy } = require('../server/search/find-agree');
const { outlineOf, kanaOf, inKana } = require('../server/search/find-kana');

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const quiet = { warn() {}, log() {}, error() {} };
let finished = false;
process.on('exit', (code) => { if (!finished && code === 0) { console.error('ended before its last check'); process.exitCode = 1; } });

const PREMIUM = 'Timberland 6-inch Premium Waterproof Boots';
const PAGES = {
    // Katakana only: the boot's name, its colour and where it is sold. No price, no day.
    'https://www.instagram.com/p/JpPremium1/': ['timberland_jp on Instagram', 'ティンバーランドの定番、6インチ・プレミアム・ウォータープルーフブーツ。ウィートヌバックの新色が店頭に並びました。'],
    'https://blog.example.jp/boots/premium': ['冬の定番ブーツ', 'ティンバーランドの6インチ・プレミアム・ウォータープルーフブーツを一ヶ月履いてみました。雪の日でも足が濡れません。'],
    // Katakana too, of another boot: the Sonic one.
    'https://www.instagram.com/p/JpSonic1/': ['timberland_jp on Instagram', 'ソニック35周年。ソニック × ティンバーランドの6インチブーツが登場。抽選の詳細はプロフィールのリンクから。'],
    // Katakana of words with the outline of the name's, and other vowels: sneakers (スニーカー is SNK, as "sonic" is) and a
    // Super Runner (スーパーランナー holds PRN, as "premium" is).
    'https://www.instagram.com/p/JpSneaker1/': ['nike_jp on Instagram', 'ナイキの新作スニーカー、ホワイトの新色が店頭に並びました。'],
    'https://www.instagram.com/p/EnSneaker1/': ['nike on Instagram', "Nike's new sneakers, a white colour now in store."],
};

(async () => {
    let pass = 0;
    const ok = (m) => { pass++; console.log(`  ✓ ${m}`); };

    // ── The outline of a word, and where katakana writes it ──
    assert.deepEqual(['timberland', 'premium', 'waterproof', 'boots', 'sonic', 'converse', 'edition'].map(outlineOf), ['TNBRND', 'PRN', 'WTPRH', 'BTS', 'SNK', 'KNBS', 'DSN']);
    assert.deepEqual(kanaOf('ティンバーランド・ウォータープルーフブーツ').map((k) => k.key), ['TNBRND', 'WTPRHBTS']);
    const kana = kanaOf(PAGES['https://www.instagram.com/p/JpPremium1/'][1]);
    for (const w of ['timberland', 'premium', 'waterproof', 'boots']) assert.ok(inKana(w, kana), w);
    // A short outline is no proof (moc is NK, and so is ナイキ), nor an outline cut across a katakana sound, nor another script.
    for (const [w, text] of [['moc', 'ナイキ'], ['inch', 'インチ'], ['mid', 'ミッド'], ['sock', 'ソニック'], ['rand', 'ランド'], ['boots', 'ぶーつ'], ['boots', '부츠']]) assert.equal(inKana(w, kanaOf(text)), w === 'rand', `${w} in ${text}`);
    assert.equal(inKana('bertl', kanaOf('ティンバーランド')), false, 'no outline the katakana does not write');
    ok('an English word is in katakana when its whole outline is, from one sound to another, and only with three consonants or more');

    // The same outline with other vowels is another word: a consonant no vowel follows is written with the vowel katakana adds
    // alone (u, o after t or d, i after s), one a vowel follows with a vowel, never ン.
    for (const [w, text] of [['sonic', 'スニーカー'], ['premium', 'スーパーランナー'], ['sonic', 'サンキュー'], ['premium', 'パラマウント'], ['dunk', 'ダンカン'], ['retro', 'ラテラル'], ['classic', 'クラスカ']]) assert.equal(inKana(w, kanaOf(text)), false, `${w} in ${text}`);
    for (const [w, text] of [['sneaker', 'スニーカー'], ['sonic', 'ソニック'], ['station', 'ステーション'], ['jordan', 'ジョーダン'], ['street', 'ストリート'], ['supreme', 'シュプリーム'], ['converse', 'コンバース'], ['launch', 'ローンチ'], ['boost', 'ブースト'], ['rolex', 'ロレックス'], ['galaxy', 'ギャラクシー'], ['nintendo', 'ニンテンドー']]) assert.ok(inKana(w, kanaOf(text)), `${w} in ${text}`);
    assert.equal(namedBy('Sonic Boots', 'Sega', 'ナイキの新作スニーカー'), false, 'a sneaker post names no Sonic');
    assert.equal(namedBy('Timberland Premium Boots', 'Timberland', 'アシックスのスーパーランナー'), false, 'nor a Super Runner a Premium');
    ok('an outline katakana writes with other vowels is another word: スニーカー is no sonic, スーパーランナー holds no premium');

    // ── namedBy: the half rule, in either script ──
    const premiumPost = PAGES['https://www.instagram.com/p/JpPremium1/'].join('\n'), sonicPost = PAGES['https://www.instagram.com/p/JpSonic1/'].join('\n');
    assert.equal(namedBy(PREMIUM, 'Timberland', premiumPost), true);
    assert.equal(namedBy('Sonic × Timberland 6-inch boot', 'Timberland', sonicPost), true);
    assert.equal(namedBy('Moc Toe Mid', 'Timberland', premiumPost), false);
    assert.equal(namedBy(PREMIUM, 'Timberland', sonicPost), false, 'the Sonic post writes 6 and ブーツ, two of five');
    assert.equal(namedBy('Timberland 6-inch Premium Waterproof Boots 2', 'Timberland', 'ティンバーランド プレミアム ウォータープルーフブーツ 6 3'), false, 'a number that meets another one still clashes');
    assert.equal(namedBy('Timberland 6-inch Premium Waterproof Boots 2', 'Timberland', 'ティンバーランド プレミアム ウォータープルーフブーツ 6 2'), true, 'and the same number is no clash');
    ok('a katakana post names the boot it writes, never the Moc Toe Mid nor a boot it writes two words of');

    // ── A whole find over recorded pages and a recorded model ──
    let answer = null;
    const fetchImpl = async (url) => {
        const u = new URL(url), page = PAGES[`${u.origin}${u.pathname}`];
        if (u.hostname === 'api.search.brave.com') return json({ web: { results: [{ title: PAGES['https://blog.example.jp/boots/premium'][0], url: 'https://blog.example.jp/boots/premium', description: PAGES['https://blog.example.jp/boots/premium'][1].slice(0, 80) }] } });
        if (u.hostname === 'search.openvibe.network') return json({ results: [] });
        return page ? new Response(`<html><head><title>${page[0]}</title></head><body><p>${page[1]}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 404 });
    };
    const llm = { call: async (req) => (req.schemaName === 'find_plan'
        ? { json: { name: PREMIUM, queries: ['Timberland 6-inch Premium Waterproof Boots'] }, model: 'fake/small', cost_usd: 0.0004 }
        : { json: { things: answer }, model: 'fake/reader', cost_usd: 0.002 }) };
    const s = createSearch({ fetchImpl, llm, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: quiet });
    const boot = (name) => ({ name, kind: 'shoe', maker: 'Timberland', maker_cited: [1], facts: [{ field: 'colourway', value: 'Wheat Nubuck', cited: [1] }, { field: 'brand', value: 'Timberland', cited: [1] }] });

    // The link given: a Japanese-only post, read, and the English name the model gives it kept.
    answer = [boot(PREMIUM), boot('Moc Toe Mid')];
    const post = await s.find({ url: 'https://www.instagram.com/p/JpPremium1/', sources: 0, profile: 'shoe_release' });
    assert.deepEqual([post.things.map((t) => t.name), post.receipt.things_dropped], [[PREMIUM], 1], JSON.stringify([post.things, post.gaps]));
    assert.ok(post.things[0].facts.some((f) => f.field === 'colourway' && f.value === 'Wheat Nubuck'), JSON.stringify(post.things[0].facts));
    ok('a Japanese-only post with no price or date keeps the boot it names in katakana, and drops the one it never names');

    // The Sonic post, of another boot: the Premium Waterproof Boots are not its thing.
    answer = [boot(PREMIUM)];
    const sonic = await s.find({ url: 'https://www.instagram.com/p/JpSonic1/', sources: 0, profile: 'shoe_release' });
    assert.deepEqual([sonic.things, sonic.receipt.things_dropped], [[], 1], JSON.stringify(sonic.things));
    ok('a katakana post of another boot names none of it');

    // A sneaker post, in Japanese as in English, names no Sonic Boots: the model's name is dropped from both.
    answer = [{ ...boot('Sonic Boots'), maker: 'Sega' }];
    for (const url of ['https://www.instagram.com/p/JpSneaker1/', 'https://www.instagram.com/p/EnSneaker1/']) {
        const sneaker = await s.find({ url, sources: 0, profile: 'shoe_release' });
        assert.deepEqual([sneaker.things, sneaker.receipt.things_dropped], [[], 1], `${url} ${JSON.stringify(sneaker.things)}`);
    }
    ok('a Japanese sneaker post names no Sonic Boots, as the English one names none');

    // The page the search found (aboutIt): only words were asked, and the one page read writes the boot in katakana.
    answer = [boot(PREMIUM)];
    const asked = await s.find({ q: PREMIUM, sources: 1, profile: 'shoe_release' });
    assert.deepEqual([asked.things.map((t) => t.name), asked.sources.map((x) => x.url)], [[PREMIUM], ['https://blog.example.jp/boots/premium']], JSON.stringify([asked.things, asked.gaps]));
    answer = [boot('Moc Toe Mid')];
    const elsewhere = await s.find({ q: 'Timberland Moc Toe Mid', sources: 1, profile: 'shoe_release' });
    assert.deepEqual([elsewhere.things, elsewhere.receipt.things_dropped], [[], 1], JSON.stringify(elsewhere.things));
    ok('a found page in katakana is about the boot it writes, and not about one it never names');

    finished = true;
    console.log(`find-kana: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
