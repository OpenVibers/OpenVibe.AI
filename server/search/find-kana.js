'use strict';
/**
 * A name across scripts (server/search/find-agree.js): whether an English word of a thing's name is written in katakana
 * on a page. A Japanese post writes the boot "ティンバーランド 6インチ プレミアム ウォータープルーフブーツ"; the model answers
 * "Timberland 6-inch Premium Waterproof Boots". Both are reduced to the consonants a Japanese ear keeps, in one class each
 * where katakana writes them alike (l and r; b and v; f and h; s, z, sh, ch, j and th; m and n), with the vowels, the long
 * marks and an r no vowel follows ("boarder" ボーダー) left out, and a sound said twice once:
 *
 *   timberland → TNBRND ← ティンバーランド        waterproof → WTPRH ← ウォータープルーフ        boots → BTS ← ブーツ
 *
 * A word is written there only when its whole outline is, from the start of one katakana sound to the end of another, and
 * only a word of three consonants or more: a shorter outline is in too many words ("moc" is NK, and so is ナイキ). So "inch",
 * "Nike" or "air" is never found this way, nor a word in any other script.
 */

// Each katakana sound: the class of its consonant. Vowels, ー, ッ, small kana and ヲ are ''; ウ before a small ィェォ is W.
const ROWS = [
    ['カキクケコ', 'K'], ['ガギグゲゴ', 'G'], ['サシスセソザジズゼゾチヂヅ', 'S'], ['タテト', 'T'], ['ツ', 'TS'], ['ダデド', 'D'],
    ['ナニヌネノマミムメモン', 'N'], ['ハヒフヘホ', 'H'], ['バビブベボヴ', 'B'], ['パピプペポ', 'P'], ['ラリルレロ', 'R'], ['ワヰヱ', 'W'],
];
const KANA = new Map(ROWS.flatMap(([chars, c]) => [...chars].map((ch) => [ch, c])));
const RUN = /[\u30a1-\u30fa\u30fc]+/gu;   // katakana and its long mark; ・ and anything else ends a word

/** Classes in order, one sound said twice once; cuts: where a sound starts or ends in it. */
function joined(sounds) {
    let key = '';
    const cuts = new Set([0]);
    for (const s of sounds) {
        for (const c of s) if (key[key.length - 1] !== c) key += c; else cuts.add(key.length - 1);
        cuts.add(key.length);
    }
    return { key, cuts };
}

/** The katakana words of a text, each as its outline, and the number written next after it: [{ key, cuts, next }]. */
function kanaOf(text) {
    const out = [], t = String(text || '').normalize('NFKC').slice(0, 8000);
    for (const hit of t.matchAll(RUN)) {
        const chars = [...hit[0]], sounds = chars.map((ch, i) => (ch === 'ウ' && /[ィェォ]/u.test(chars[i + 1] || '') ? 'W' : KANA.get(ch) || ''));
        const word = joined(sounds), next = /^[^\p{L}\p{N}]*(\p{N}+)/u.exec(t.slice(hit.index + hit[0].length));
        if (word.key) out.push({ ...word, next: next ? next[1] : null });
    }
    return out;
}

// An English word's consonants, longest spelling first: what each is said as in katakana.
const SPELL = [
    [/^[ts]ion/, 'SN'], [/^tch/, 'S'], [/^dg/, 'S'], [/^(?:ch|sh|th)/, 'S'], [/^ph/, 'H'], [/^gh/, ''], [/^ck/, 'K'], [/^qu/, 'K'], [/^wh/, 'W'],
    [/^x/, 'KS'], [/^c(?=[eiy])/, 'S'], [/^c/, 'K'], [/^[sjz]/, 'S'], [/^l/, 'R'], [/^r(?=[aeiouy])/, 'R'], [/^r/, ''],
    [/^w(?=[aeiou])/, 'W'], [/^h(?=[aeiou])/, 'H'], [/^[mn]/, 'N'], [/^[bv]/, 'B'], [/^f/, 'H'], [/^[kq]/, 'K'], [/^g/, 'G'],
    [/^d/, 'D'], [/^t/, 'T'], [/^p/, 'P'], [/^./, ''],
];
/** The outline of a word written in Latin letters ("timberland" → TNBRND); '' for anything else. */
function outlineOf(word) {
    let w = String(word || '').toLowerCase();
    if (!/^[a-z]{3,}$/.test(w)) return '';
    w = w.replace(/([a-z])\1+/g, '$1').replace(/^kn/, 'n').replace(/^wr/, 'r').replace(/^ps/, 's').replace(/^gh/, 'g').replace(/mb$/, 'm');
    const sounds = [];
    while (w) {
        const [rule, c] = SPELL.find(([r]) => r.test(w)), [hit] = rule.exec(w);
        sounds.push(c);
        w = w.slice(hit.length);
    }
    return joined(sounds).key;
}

/** Where a Latin word is written whole in a text's katakana words (kanaOf): [{ word, end }], end when it ends that word. */
function spots(word, kana) {
    const key = outlineOf(word), out = [];
    if (key.length < 3) return out;
    for (const k of kana) for (let i = k.key.indexOf(key); i >= 0; i = k.key.indexOf(key, i + 1)) if (k.cuts.has(i) && k.cuts.has(i + key.length)) out.push({ word: k, end: i + key.length === k.key.length });
    return out;
}
const inKana = (word, kana) => spots(word, kana).length > 0;
/** The numbers written right after a Latin word where katakana writes it ("ブーツ 3" is boots, 3). */
const numbersAfter = (word, kana) => spots(word, kana).filter((x) => x.end && x.word.next).map((x) => x.word.next);

module.exports = { kanaOf, outlineOf, inKana, numbersAfter };
