'use strict';
// A thing's name across scripts (server/search/find-kana.js; the owner, follow-up of 12-23): a Japanese-only post that writes
// the boot in katakana, and no price or date, still keeps the thing the model names in English, whether the post is the
// link given (namedBy) or a page the search found (aboutIt). A post about another boot still names none of them.
const assert = require('node:assert/strict');
const { createSearch } = require('../server/search');
const { namedBy, aboutIt } = require('../server/search/find-agree');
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
    // Local-script-only fixture pages: no number, price, or Latin brand in either title or body.
    'https://fixture.example/ko/boots': ['신상품', '팀버랜드 부츠'],
    'https://fixture.example/th/boots': ['สินค้าใหม่', 'ทิมเบอร์แลนด์ บู๊ทส์'],
    // Katakana too, of another boot: the Sonic one.
    'https://www.instagram.com/p/JpSonic1/': ['timberland_jp on Instagram', 'ソニック35周年。ソニック × ティンバーランドの6インチブーツが登場。抽選の詳細はプロフィールのリンクから。'],
    // Katakana of words with the outline of the name's, and other vowels: sneakers (スニーカー is SNK, as "sonic" is) and a
    // Super Runner (スーパーランナー holds PRN, as "premium" is).
    'https://www.instagram.com/p/JpSneaker1/': ['nike_jp on Instagram', 'ナイキの新作スニーカー、ホワイトの新色が店頭に並びました。'],
    'https://www.instagram.com/p/EnSneaker1/': ['nike on Instagram', "Nike's new sneakers, a white colour now in store."],
    // Katakana of the Sonic Boots, number 3: a page the search finds when Sonic Boots 2 are asked for.
    'https://blog.example.jp/boots/sonic3': ['ソニック ブーツ 3', 'ソニック ブーツ 3 が登場。ティンバーランドとのコラボ、ウィートヌバックの新色です。'],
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
    for (const [w, text] of [['moc', 'ナイキ'], ['inch', 'インチ'], ['mid', 'ミッド'], ['sock', 'ソニック'], ['rand', 'ランド'], ['boots', 'ぶーつ']]) assert.equal(inKana(w, kanaOf(text)), w === 'rand', `${w} in ${text}`);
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
    assert.equal(namedBy('Timberland 6-inch Premium Waterproof Boots 2', 'Timberland', 'ティンバーランド 6インチ プレミアム ウォータープルーフブーツ 2'), true, 'and the same number is no clash');
    ok('a katakana post names the boot it writes, never the Moc Toe Mid nor a boot it writes two words of');

    // ── aboutIt: a found page with another number where the name has one is about another thing, in any script ──
    const found = (name, text, row = { field: 'colourway', value: 'Wheat Nubuck', cited: [1] }) => aboutIt(name, [row], { fields: [{ name: 'colourway', type: 'text' }, { name: 'price', type: 'money' }], sources: [{ title: '', text }], cited: [1] });
    for (const [name, text, want] of [
        ['Sonic Boots 2', 'ソニック ブーツ 3', false], ['Sonic Boots 2', 'ソニック ブーツ 2', true], ['Sonic Boots 2', 'ソニックブーツ3', false],
        ['Air Max 90', 'Air Max 1', false], ['Air Max 90', 'Air Max 90', true], ['Air Max 90', 'Air Max 1 and Air Max 90', true],
    ]) {
        assert.equal(found(name, text), want, `${name} in ${text}`);
        assert.equal(found(name, text), namedBy(name, '', text), `aboutIt and namedBy agree on ${name} in ${text}`);
    }
    // colour-count: the name's number written elsewhere on the page, not after the same model word, cancels no clash: the 2
    // of 全2色 (two colours) is no Sonic Boots 2. The number after the model word decides, and a page writing both models is
    // about both.
    for (const [name, text, want] of [
        ['Sonic Boots 2', 'ソニック ブーツ 3（全2色）', false], ['Sonic Boots 2', 'ソニック ブーツ ３（全２色）', false],
        ['Sonic Boots 2', 'ソニック ブーツ 2（全3色）', true], ['Sonic Boots 2', 'ソニック ブーツ 3 と ソニック ブーツ 2', true],
        ['Air Max 90', 'Air Max 1, sold in 90 shops', false], ['Air Max 90', 'Air Max 90, sold in 1 shop', true],
    ]) {
        assert.equal(found(name, text), want, `colour-count: ${name} in ${text}`);
        assert.equal(namedBy(name, '', text), want, `colour-count: the link given, ${name} in ${text}`);
    }
    assert.equal(found('Sonic Boots 2', 'ソニック ブーツ 3（全2色）¥12,100(税込)', { field: 'price', value: '¥12,100', cited: [1] }), false);
    ok('colour-count: a number elsewhere on the page is no model number; the one after the same model word decides');

    // two-model-families: the name's number after the last model word of another family (マリオ ブーツ 2, Nike Max 90) is
    // that family's, and cancels no clash; the places that write the most of the name's words before it decide.
    for (const [name, text, want] of [
        ['Sonic Boots 2', 'ソニック ブーツ 3 / マリオ ブーツ 2', false], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ 2', true],
        ['Sonic Boots 2', 'ソニックブーツ3 / マリオブーツ2', false], ['Sonic Boots 2', 'Sonic ブーツ 3 / マリオ ブーツ 2', false],
        ['Sonic Boots 2', 'マリオ ブーツ 3 / ソニック ブーツ 2', true],
        ['Timberland 6-inch Premium Waterproof Boots 2', 'ティンバーランド プレミアム ウォータープルーフブーツ 3、マリオ ブーツ 2', false],
        ['Air Max 90', 'Air Max 1 / Nike Max 90', false], ['Air Max 90', 'Nike Max 1 / Air Max 90', true],
    ]) {
        assert.equal(found(name, text), want, `two-model-families: ${name} in ${text}`);
        assert.equal(namedBy(name, '', text), want, `two-model-families: the link given, ${name} in ${text}`);
    }
    // mixed-ending: the model word before the number in Latin letters after a katakana one is walked back the same way, so
    // ソニック Boots 2 is as much a Sonic Boots 2 as ソニック ブーツ 2, and マリオ Boots 2 is still Mario's.
    for (const [name, text, want] of [
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック Boots 2', true], ['Sonic Boots 2', 'ソニック ブーツ 3 / マリオ Boots 2', false],
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ 2', true], ['Sonic Boots 2', 'ソニック Boots 3 / マリオ Boots 2', false],
        ['Sonic Boots 2', 'ソニック Boots 3 / ソニック Boots 2', true], ['Sonic Boots 2', 'ソニックBoots2', true],
    ]) {
        assert.equal(found(name, text), want, `mixed-ending: ${name} in ${text}`);
        assert.equal(namedBy(name, '', text), want, `mixed-ending: the link given, ${name} in ${text}`);
    }
    ok('two-model-families: the name\'s number after another family\'s model word is that family\'s, no Sonic Boots 2');

    // Nor does such a page speak for the thing with a price it writes; a page with no number of a model still does.
    const price = { field: 'price', value: '¥12,100', cited: [1] };
    assert.equal(found('Sonic Boots 2', 'ソニック ブーツ 3 ¥12,100(税込)', price), false);
    assert.equal(found('Air Max 90', 'Air Max 1 ¥12,100', price), false);
    assert.equal(found('Sonic Boots 2', '新作 ¥12,100(税込)', price), true);
    ok('a found page that writes another number where the name has one names none of it, in katakana as in Latin letters');

    // price-not-model: a price after the model word is no model number, in either script. ソニック ブーツ ¥2,000 writes no
    // Sonic Boots 2, so it cancels no 3 (the 2 of ¥2,000 once did); a real 2 before the price still names it.
    for (const [name, text, want] of [
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ ¥1,000', false], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ ¥2,000', false],
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ ¥3,000', false], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ 2 ¥2,000', true],
        ['Sonic Boots 2', 'ソニック ブーツ 2 ¥2,000', true], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ ￥２，０００', false],
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック Boots ¥2,000', false], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ 2,000円', false],
        ['Sonic Boots 2', 'Sonic Boots 3 / Sonic Boots $2,000', false], ['Sonic Boots 2', 'Sonic Boots 3 / Sonic Boots 2,000 JPY', false],
        ['Sonic Boots 2', 'Sonic Boots 3 / Sonic Boots 2 $2,000', true], ['Air Max 90', 'Air Max 1 / Air Max €90', false],
        ['Air Max 90', 'Air Max 1 / Air Max 90 €90', true],
    ]) {
        assert.equal(found(name, text), want, `price-not-model: ${name} in ${text}`);
        assert.equal(namedBy(name, '', text), want, `price-not-model: the link given, ${name} in ${text}`);
    }
    // Nor does a price count as the name's number where nothing clashes: ¥2,000 and ¥90 write no 2 or 90 of the name.
    assert.equal(namedBy('Sonic Boots 2', '', 'ソニック ¥2,000'), false, 'sonic alone is one of three');
    assert.equal(found('Air Max 90', 'Air ¥90'), false, 'air alone is one of three');
    assert.equal(found('Air Max 90', 'Air 90'), true, 'a bare 90 still is the name\'s');
    ok('price-not-model: a price after the model word is no model number, so it cancels no clash and names nothing');

    // count-after-price: where a price was taken out, the number after it is not the one written after the model word.
    // ソニック ブーツ ¥1,000（2色） is a boot of two colours, no Sonic Boots 2, so beside ソニック ブーツ 3 the page is still
    // about another boot whatever the count; a real 2 before the price still names it.
    for (const [name, text, want] of [
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ ¥1,000（1色）', false], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ ¥1,000（2色）', false],
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ ¥1,000（3色）', false], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ 2 ¥1,000（2色）', true],
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ ￥１，０００（２色）', false], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック Boots ¥1,000 2色', false],
        ['Sonic Boots 2', 'Sonic Boots 3 / Sonic Boots $1,000 (2 colours)', false], ['Sonic Boots 2', 'Sonic Boots 2 $1,000 (3 colours)', true],
        ['Air Max 90', 'Air Max 1 / Air Max €120 (90 sizes)', false], ['Air Max 90', 'Air Max 90 €120 (1 size)', true],
        // A page that writes the mark itself leaves no gap: the 3 after it is still the number after ブーツ.
        ['Sonic Boots 2', 'ソニック ブーツ \ue0003', false],
    ]) {
        assert.equal(found(name, text), want, `count-after-price: ${name} in ${text}`);
        assert.equal(namedBy(name, '', text), want, `count-after-price: the link given, ${name} in ${text}`);
    }
    ok('count-after-price: a count after a price taken out is no model number, in either script');

    // count-position: a count is no model number wherever the price is, before it, after it or with none, in either script.
    // ソニック ブーツ（2色） ¥1,000 is a boot of two colours, no Sonic Boots 2; a real 2 before the count still names it.
    for (const colours of [1, 2, 3]) {
        for (const [where, text] of [
            ['price before', `ソニック ブーツ 3 / ソニック ブーツ ¥1,000（${colours}色）`], ['price after', `ソニック ブーツ 3 / ソニック ブーツ（${colours}色） ¥1,000`],
            ['no price', `ソニック ブーツ 3 / ソニック ブーツ（${colours}色）`], ['no bracket', `ソニック ブーツ 3 / ソニック ブーツ ${colours}色`],
            ['full width', `ソニック ブーツ 3 / ソニック ブーツ（${String.fromCharCode(0xff10 + colours)}色）￥１，０００`],
            ['Latin, price after', `Sonic Boots 3 / Sonic Boots (${colours} colours) $1,000`], ['Latin, no price', `Sonic Boots 3 / Sonic Boots (${colours} colours)`],
            ['model word in Latin', `ソニック ブーツ 3 / ソニック Boots（${colours}色）`],
        ]) {
            assert.equal(found('Sonic Boots 2', text), false, `count-position (${where}): ${text}`);
            assert.equal(namedBy('Sonic Boots 2', '', text), false, `count-position (${where}): the link given, ${text}`);
        }
    }
    for (const [name, text, want] of [
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ2（3色）', true], ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ2（3色） ¥1,000', true],
        ['Sonic Boots 2', 'ソニック ブーツ 3 / ソニック ブーツ 2（2色）', true], ['Sonic Boots 2', 'Sonic Boots 3 / Sonic Boots 2 (3 colours) $1,000', true],
        ['Air Max 90', 'Air Max 1 / Air Max (90 sizes)', false], ['Air Max 90', 'Air Max 1 / Air Max 90 (1 size)', true],
        // Outside a bracket an English count word may be the model's own: the Air Max 90 colourways are the 90's.
        ['Air Max 90', 'Air Max 1 / the Air Max 90 colourways', true],
        // Nor does a count stand for the name's number where nothing clashes: air alone is one of three.
        ['Air Max 90', 'Air (90 sizes)', false],
    ]) {
        assert.equal(found(name, text), want, `count-position: ${name} in ${text}`);
        assert.equal(namedBy(name, '', text), want, `count-position: the link given, ${name} in ${text}`);
    }
    ok('count-position: a count is no model number before a price, after one or with none, in either script');

    // model-before-size-label: a counter word a colon and a value follow labels a field, so the number before it is still the
    // model's (Sonic Boots 2 サイズ: 26cm is a Sonic Boots 2 in size 26cm); a real count beside it is still taken out.
    for (const [text, want] of [
        ['Sonic Boots 3 / Sonic Boots 2 サイズ: 26cm', true], ['Sonic Boots 3 / Sonic Boots 2 (サイズ: 26cm)', true],
        ['ソニック ブーツ 3 / ソニック ブーツ 2 サイズ：26cm', true], ['Sonic Boots 3 / Sonic Boots 2 カラー: 黒', true],
        ['ソニック ブーツ 3 / ソニック ブーツ 2 種類: A', true],
        ['ソニック ブーツ 3 / ソニック ブーツ（2色）', false], ['ソニック ブーツ 3 / ソニック ブーツ 2色 カラー: 黒', false],
        ['ソニック ブーツ 3 / ソニック ブーツ ¥1,000（2色） サイズ: 26cm', false], ['ソニック ブーツ 3 / ソニック ブーツ 2 サイズ:', false],
    ]) {
        assert.equal(found('Sonic Boots 2', text), want, `model-before-size-label: ${text}`);
        assert.equal(namedBy('Sonic Boots 2', '', text), want, `model-before-size-label: the link given, ${text}`);
    }
    ok('model-before-size-label: a number before a field label with a colon and value is the model number, a count beside it is none');

    // model-before-price-label: a currency a colon and an amount follow labels that amount, so the number before it is still the
    // model's (Sonic Boots 2 JPY: 12000 is a Sonic Boots 2 at ¥12,000); with no model number the price is still none.
    for (const [text, want] of [
        ['Sonic Boots 3 / Sonic Boots 2 JPY: 12000', true], ['Sonic Boots 3 / Sonic Boots 2 JPY 12000', true],
        ['Sonic Boots 3 / Sonic Boots 2 JPY：12000', true], ['Sonic Boots 3 / Sonic Boots 2 (JPY): 12000', true],
        ['Sonic Boots 3 / Sonic Boots 2 ¥: 12,000', true], ['Sonic Boots 3 / Sonic Boots 2 USD: $120', true],
        ['Sonic Boots 3 / Sonic Boots JPY: 2000', false], ['Sonic Boots 3 / Sonic Boots 2,000 JPY: tax included', false],
        ['Sonic Boots 3 / Sonic Boots 2 ¥2,000', true], ['Sonic Boots 3 / Sonic Boots ¥2,000', false],
        // a space before the colon labels the amount as well
        ['Sonic Boots 3 / Sonic Boots 2 JPY : 12000', true], ['Sonic Boots 3 / Sonic Boots 2 (JPY) : 12000', true],
        ['Sonic Boots 3 / Sonic Boots 2 ¥ : 12,000', true], ['Sonic Boots 3 / Sonic Boots 2 JPY  ：  12000', true],
        ['Sonic Boots 3 / Sonic Boots JPY : 2000', false], ['Sonic Boots 3 / Sonic Boots 2,000 JPY : tax included', false],
    ]) {
        assert.equal(found('Sonic Boots 2', text), want, `model-before-price-label: ${text}`);
        assert.equal(namedBy('Sonic Boots 2', '', text), want, `model-before-price-label: the link given, ${text}`);
    }
    ok('model-before-price-label: a number before a currency a colon and an amount follow is the model number, not the price');

    // code-and-symbol: a currency code before a signed amount is one price with it, so the number before the code is still the
    // model's (Sonic Boots 2 USD $120 is a Sonic Boots 2 at US$120), colon or not; with no model number the price is still none.
    for (const [text, want] of [
        ['Sonic Boots 3 / Sonic Boots 2 USD: $120', true], ['Sonic Boots 3 / Sonic Boots 2 USD 120', true],
        ['Sonic Boots 3 / Sonic Boots 2 $120', true], ['Sonic Boots 3 / Sonic Boots 2 USD $120', true],
        ['Sonic Boots 3 / Sonic Boots 2 USD  $120', true], ['Sonic Boots 3 / Sonic Boots 2 (USD) $120', true],
        ['Sonic Boots 3 / Sonic Boots 2 USD (US$120)', true], ['Sonic Boots 3 / Sonic Boots 2 USD -$120', true],
        ['Sonic Boots 3 / Sonic Boots 2 JPY ¥12,000', true], ['ソニック ブーツ 3 / ソニック ブーツ 2 JPY ¥12,000', true],
        ['Sonic Boots 3 / Sonic Boots USD $120', false], ['Sonic Boots 3 / Sonic Boots USD: $120', false],
        ['Sonic Boots 3 / Sonic Boots USD 120', false], ['Sonic Boots 3 / Sonic Boots JPY ¥2,000', false],
        ['Sonic Boots 3 / Sonic Boots 2,000 JPY', false],
    ]) {
        assert.equal(found('Sonic Boots 2', text), want, `code-and-symbol: ${text}`);
        assert.equal(namedBy('Sonic Boots 2', '', text), want, `code-and-symbol: the link given, ${text}`);
    }
    ok('code-and-symbol: a number before a currency code a signed amount follows is the model number, not the price');

    // price-span-precedence: a currency before an amount is taken with that amount, whole, before any currency is read as the
    // end of the number before it, with one grammar for a bracket, a colon, a sign and a symbol; so the 2 of "Sonic Boots 2
    // (USD) 120" is the model's, never the "2 (USD" of a price. With no model number the price is still none.
    const { withoutPrices } = require('../server/search/find-amounts');
    for (const tail of ['(USD) 120', 'USD (120)', 'USD +120', 'USD$120', 'USD 120', '(USD) $120', '(USD): 120', 'USD (+$120)', 'JPY (¥12,000)']) {
        for (const [text, want] of [[`Sonic Boots 3 / Sonic Boots 2 ${tail}`, true], [`Sonic Boots 3 / Sonic Boots ${tail}`, false]]) {
            assert.equal(found('Sonic Boots 2', text), want, `price-span-precedence: ${text}`);
            assert.equal(namedBy('Sonic Boots 2', '', text), want, `price-span-precedence: the link given, ${text}`);
        }
        assert.equal(withoutPrices(`Boots 2 ${tail}`, '|'), 'Boots 2 |', `price-span-precedence: the whole price and only it, ${tail}`);
    }
    // A mark that is no currency ("try", "usd" in lower case) is passed over, and the price after it is still taken.
    assert.equal(withoutPrices('Boots 2 try $120', '|'), 'Boots 2 try |');
    assert.equal(withoutPrices('Boots 2 usd 120', '|'), 'Boots 2 usd 120');
    ok('price-span-precedence: a currency before an amount is that amount\'s, whole, never the end of the model number before it');

    // count-with-values: a count a bracket holds stays a count when a colon and its values follow, listed or not; the
    // model's own number before the bracket still names it (ソニック ブーツ 2（2色：赤・黒） is a Sonic Boots 2 in two colours).
    for (const [text, want] of [
        ['ソニック ブーツ 3 / ソニック ブーツ（1色：赤）', false], ['ソニック ブーツ 3 / ソニック ブーツ（2色：赤・黒）', false],
        ['ソニック ブーツ 3 / ソニック ブーツ（3色：赤・黒・白）', false], ['ソニック ブーツ 3 / ソニック ブーツ（全2色：赤・黒）', false],
        ['Sonic Boots 3 / Sonic Boots (2 colours: red, black)', false],
        ['ソニック ブーツ 3 / ソニック ブーツ 2（2色：赤・黒）', true], ['ソニック ブーツ 3 / ソニック ブーツ 2 サイズ：26cm', true],
    ]) {
        assert.equal(found('Sonic Boots 2', text), want, `count-with-values: ${text}`);
        assert.equal(namedBy('Sonic Boots 2', '', text), want, `count-with-values: the link given, ${text}`);
    }
    ok('count-with-values: a bracketed count with a colon and its colours is no model number; a model before it is');

    // ── A whole find over recorded pages and a recorded model ──
    let answer = null, searchHit = null;
    const fetchImpl = async (url) => {
        const u = new URL(url), page = PAGES[`${u.origin}${u.pathname}`];
        if (u.hostname === 'api.search.brave.com') {
            const hit = searchHit || (/sonic/i.test(u.searchParams.get('q') || '') ? 'https://blog.example.jp/boots/sonic3' : 'https://blog.example.jp/boots/premium');
            return json({ web: { results: [{ title: PAGES[hit][0], url: hit, description: PAGES[hit][1].slice(0, 80) }] } });
        }
        if (u.hostname === 'search.openvibe.network') return json({ results: [] });
        return page ? new Response(`<html><head><title>${page[0]}</title></head><body><p>${page[1]}</p></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('no', { status: 404 });
    };
    let planned = PREMIUM;
    const llm = { call: async (req) => (req.schemaName === 'find_plan'
        ? { json: { name: planned, queries: [planned] }, model: 'fake/small', cost_usd: 0.0004 }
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

    // Sonic Boots 2 asked for, and the one page found is about the Sonic Boots 3: the thing is dropped, and the page is no source.
    planned = 'Sonic Boots 2';
    answer = [boot('Sonic Boots 2')];
    const three = await s.find({ q: 'Sonic Boots 2', sources: 1, profile: 'shoe_release' });
    assert.deepEqual(three.sources.map((x) => x.url), ['https://blog.example.jp/boots/sonic3'], JSON.stringify(three.sources));
    assert.deepEqual([three.things, three.gaps.some((g) => g.startsWith('The pages read are about something else'))], [[], true], JSON.stringify([three.things, three.gaps]));
    answer = [boot('Sonic Boots 3')];
    planned = 'Sonic Boots 3';
    const same = await s.find({ q: 'Sonic Boots 3', sources: 1, profile: 'shoe_release' });
    assert.deepEqual(same.things.map((t) => t.name), ['Sonic Boots 3'], JSON.stringify([same.things, same.gaps]));
    ok('a found page in katakana about the Sonic Boots 3 is no source for the Sonic Boots 2, and is for the 3');

    // Exercise the same find entry point with only locally supplied pages and model answers.
    planned = 'Timberland Boots';
    answer = [boot(planned), boot('Moc Toe Mid')];
    for (const url of ['https://fixture.example/ko/boots', 'https://fixture.example/th/boots']) {
        const fixtureSearch = createSearch({ fetchImpl, llm, targetGuard: async () => {}, env: { SEARCH_BRAVE_KEY: 'k' }, log: quiet });
        const given = await fixtureSearch.find({ url, sources: 0, profile: 'shoe_release' });
        assert.deepEqual([given.things.map((t) => t.name), given.receipt.things_dropped], [[planned], 1], url + ' given');
        searchHit = url;
        const found = await fixtureSearch.find({ q: planned, sources: 1, profile: 'shoe_release' });
        assert.deepEqual([found.things.map((t) => t.name), found.receipt.things_dropped], [[planned], 1], url + ' found');
        assert.deepEqual(found.sources.map((x) => x.url), [url]);
    }
    ok('Hangul and Thai-only given and found pages keep the English name and drop the unrelated name');

    finished = true;
    console.log(`find-kana: ${pass} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
