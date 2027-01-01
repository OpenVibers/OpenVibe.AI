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
 *
 * And only where the vowels katakana writes agree with the spelling. A consonant no vowel follows ("p" of "premium", "c" of
 * "sonic") is written with the vowel katakana adds to it alone: u (プ, ク), o after t or d (ト, ド), i after s, ch or j (チ, ジ),
 * or none (ン). A consonant a vowel follows is written with one (ソ of "so", not ン). A final e ("line" ライン) may be either.
 * So "sonic" is not スニーカー (sneaker: カ is no ク), and "premium" is not in スーパーランナー (パ is no プ).
 */

// Each katakana sound: the class of its consonant. Vowels, ー, ッ, small kana and ヲ are ''; ウ before a small ィェォ is W.
const ROWS = [
    ['カキクケコ', 'K'], ['ガギグゲゴ', 'G'], ['サシスセソザジズゼゾチヂヅ', 'S'], ['タテト', 'T'], ['ツ', 'TS'], ['ダデド', 'D'],
    ['ナニヌネノマミムメモン', 'N'], ['ハヒフヘホ', 'H'], ['バビブベボヴ', 'B'], ['パピプペポ', 'P'], ['ラリルレロ', 'R'], ['ワヰヱ', 'W'],
];
const KANA = new Map(ROWS.flatMap(([chars, c]) => [...chars].map((ch) => [ch, c])));
// Each kana's vowel; a small one after a sound is that sound's vowel (ティ is ti, ジョ is jo). ン, ッ and ー have none.
const VOWEL = new Map([['a', 'アカガサザタダナハバパマヤラワァャヮヵ'], ['i', 'イキギシジチヂニヒビピミリヰィ'], ['u', 'ウクグスズツヅヌフブプムユルヴゥュ'],
    ['e', 'エケゲセゼテデネヘベペメレヱェヶ'], ['o', 'オコゴソゾトドノホボポモヨロヲォョ']].flatMap(([v, chars]) => [...chars].map((ch) => [ch, v])));
const SMALL = /[ァィゥェォャュョヮ]/u;
const RUN = /[\u30a1-\u30fa\u30fc]+/gu;   // katakana and its long mark; ・ and anything else ends a word

/**
 * Classes in order, one sound said twice once; cuts: where a sound starts or ends in it; vowels: for each class, what
 * follows each sound it is made of. sounds: [[[class, vowel], ...], ...], one list for each sound.
 */
function joined(sounds) {
    let key = '';
    const cuts = new Set([0]), vowels = [];
    for (const s of sounds) {
        for (const [c, v] of s) {
            if (key[key.length - 1] !== c) { key += c; vowels.push([v]); } else { cuts.add(key.length - 1); vowels[vowels.length - 1].push(v); }
        }
        cuts.add(key.length);
    }
    return { key, cuts, vowels };
}

/** The katakana words of a text, each as its outline, and the number written next after it: [{ key, cuts, next }]. */
function kanaOf(text) {
    const out = [], t = String(text || '').normalize('NFKC').slice(0, 8000);
    for (const hit of t.matchAll(RUN)) {
        const chars = [...hit[0]], sounds = chars.map((ch, i) => {
            const c = ch === 'ウ' && /[ィェォ]/u.test(chars[i + 1] || '') ? 'W' : KANA.get(ch) || '';
            const v = SMALL.test(chars[i + 1] || '') ? VOWEL.get(chars[i + 1]) : VOWEL.get(ch) || '';
            return [...c].map((x, j) => [x, j === c.length - 1 ? v : '']);
        });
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
/**
 * The outline of a word written in Latin letters ("timberland" → TNBRND, vowels: what follows each class: 'V' a vowel,
 * '' none, '*' either, for a final e or a class inside one spelling, the k of "x"); key '' for anything else.
 */
function spelled(word) {
    let w = String(word || '').toLowerCase();
    if (!/^[a-z]{3,}$/.test(w)) return { key: '', vowels: [] };
    w = w.replace(/([a-z])\1+/g, '$1').replace(/^kn/, 'n').replace(/^wr/, 'r').replace(/^ps/, 's').replace(/^gh/, 'g').replace(/mb$/, 'm');
    const sounds = [];
    while (w) {
        const [rule, c] = SPELL.find(([r]) => r.test(w)), [hit] = rule.exec(w), rest = w.slice(hit.length);
        const v = !/^[aeiouy]/.test(rest) ? '' : /^es?$/.test(rest) ? '*' : 'V';
        sounds.push([...c].map((x, j) => [x, j === c.length - 1 ? v : '*']));
        w = rest;
    }
    return joined(sounds);
}
const outlineOf = (word) => spelled(word).key;

/** Whether katakana's vowels (any of a class's sounds) agree with what the spelling has after that consonant. */
function agrees(c, want, have) {
    if (want === '*') return true;
    if (want === 'V') return have.some((v) => v !== '');
    return have.some((v) => v === '' || v === 'u' || (v === 'o' && (c === 'T' || c === 'D')) || (v === 'i' && c === 'S'));
}

/**
 * Where a Latin word is written whole in a text's katakana words (kanaOf): [{ word, from, to, end }], from and to the cuts
 * it starts and ends at in that word's outline, end when it ends that word.
 */
function spots(word, kana) {
    const { key, vowels } = spelled(word), out = [];
    if (key.length < 3) return out;
    for (const k of kana) {
        for (let i = k.key.indexOf(key); i >= 0; i = k.key.indexOf(key, i + 1)) {
            if (!k.cuts.has(i) || !k.cuts.has(i + key.length)) continue;
            if (![...key].every((c, j) => agrees(c, vowels[j][vowels[j].length - 1], k.vowels[i + j]))) continue;
            out.push({ word: k, from: i, to: i + key.length, end: i + key.length === k.key.length });
        }
    }
    return out;
}
const inKana = (word, kana) => spots(word, kana).length > 0;
/**
 * Where a Latin word is written in one katakana word (an entry of kanaOf) so that it ends at a cut of its outline: the cut
 * it starts at, or -1. "boots" ends ウォータープルーフブーツ from cut 5; "waterproof" ends there before that, from 0.
 */
function startBefore(word, k, cut) {
    const hit = k ? spots(word, [k]).find((x) => x.to === cut) : null;
    return hit ? hit.from : -1;
}

module.exports = { kanaOf, outlineOf, inKana, startBefore };
