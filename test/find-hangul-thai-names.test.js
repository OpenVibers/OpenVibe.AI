'use strict';

const assert = require('node:assert/strict');
const { namedBy, aboutIt } = require('../server/search/find-agree');
const { kanaOf, inKana } = require('../server/search/find-kana');

const found = (name, text) => aboutIt(name, [], { fields: [], sources: [{ title: '', text }], cited: [1] });
const cases = [
    ['Timberland Boots', '팀버랜드 부츠', true],
    ['Timberland Boots', '팀버랜드부츠', true],
    ['Timberland Boots', '팀버랜드 부츠', true],
    ['Timberland Boots', 'ทิมเบอร์แลนด์ บู๊ทส์', true],
    ['Timberland Boots', 'ทิมเบอร์แลนด์บูตส์', true],
    ['Sonic Boots 2', '소닉 부츠 3 / 마리오 부츠 2', false],
    ['Sonic Boots 2', '소닉 부츠 3 / 소닉 부츠 2', true],
    ['Sonic Boots 2', '소닉 Boots 3 / 마리오 부츠 2', false],
    ['Sonic Boots 2', 'โซนิค บู๊ทส์ 3 / มาริโอ บู๊ทส์ 2', false],
    ['Sonic Boots 2', 'โซนิคบู๊ทส์3 / โซนิคบู๊ทส์2', true],
    ['Sonic Boots 2', 'โซนิค Boots 3 / มาริโอ บู๊ทส์ 2', false],
    ['Sonic Boots 2', '소닉 부츠 3 / 소닉 부츠 USD 2', false],
    ['Sonic Boots 2', 'โซนิค บู๊ทส์ 3 / โซนิค บู๊ทส์ USD 2', false],
    ['Timberland Boots', '운동화 신상품', false],
    ['Timberland Boots', 'รองเท้ารุ่นใหม่', false],
    ['Timberland Boots', 'ティンバーランド ブーツ', true],
    ['Timberland Boots', 'Timberland Boots', true],
];
for (const [name, text, expected] of cases) {
    assert.equal(namedBy(name, '', text), expected, 'given: ' + text);
    assert.equal(found(name, text), expected, 'found: ' + text);
}
for (const [word, text, expected] of [
    ['timberland', '팀버랜드', true], ['boots', '부츠', true],
    ['timberland', 'ทิมเบอร์แลนด์', true], ['boots', 'บู๊ทส์', true],
    ['premium', '프리미엄', true], ['waterproof', '워터프루프', true],
    ['premium', 'พรีเมียม', true], ['sonic', '소닉', true], ['sonic', 'โซนิค', true],
    ['sonic', '스니커즈', false], ['sonic', 'สนีกเกอร์', false],
    ['moc', '나이키', false], ['moc', 'ไนกี้', false],
    ['boots', '부츠'.slice(0, 1) + 'ツ', false], ['boots', 'ぶーつ', false],
]) assert.equal(inKana(word, kanaOf(text)), expected, word + ': ' + text);
assert.equal(namedBy('Timberland Boots', 'Timberland', '팀버랜드'), false, 'maker alone does not name the boot');
assert.equal(namedBy('Timberland Boots', 'Timberland', 'ทิมเบอร์แลนด์'), false, 'maker alone does not name the boot');
console.log('find-hangul-thai-names: ' + (cases.length * 2 + 17) + ' assertions passed');
