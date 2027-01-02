'use strict';
const assert = require('node:assert/strict');
const { rulesFor } = require('../server/company-rules');
const read_on = '2027-01-02';
const miniPage = 'https://platform.minimax.io/protocol/terms-of-service';
const mini = rulesFor({ slug: 'minimax/minimax-m2', providers: ['minimax'] });
assert.deepEqual(mini.age, { says: 'Its terms require legal capacity to contract; under 18 requires guardian consent before use.', source: miniPage, read_on });
assert.deepEqual(mini.places, { says: 'Not for those based, operating or living in fully sanctioned regions. Examples in its Dec 20, 2026 terms: Iran, Cuba, North Korea, Syria, Crimea/Sevastopol, Donetsk and Luhansk.', source: miniPage, read_on });
assert.ok(mini.may_not.some(line => line.says === 'Under 16 must not use the Open Platform, under its privacy policy.' && line.source === 'https://platform.minimax.io/protocol/privacy-policy' && line.read_on === read_on), 'guardian consent does not permit under-16 use');
const deep = rulesFor({ slug: 'deepseek/deepseek-chat', providers: ['deepseek'] });
assert.deepEqual(deep.places, { says: 'Not for use in or for a country subject to comprehensive sanctions under applicable law; its API terms do not name individual countries.', source: 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html', read_on });
const mistral = rulesFor({ slug: 'mistralai/mistral-small', providers: ['mistral'] });
assert.deepEqual(mistral.places, { says: 'Its commercial terms exclude customers and personnel based in regions fully sanctioned or embargoed by the EU, US or Singapore. Examples on Sep 25, 2026: Cuba, Iran, North Korea, Syria, Crimea, Donetsk and Luhansk.', source: 'https://legal.mistral.ai/terms/commercial-terms-of-service/', read_on });
for (const [slug, provider] of [['minimax/minimax-m2','minimax'], ['deepseek/deepseek-chat','deepseek'], ['mistralai/mistral-small','mistral']]) {
    for (const providers of [[], ['other'], [provider,'other']]) {
        const other = rulesFor({ slug, providers });
        assert.equal(other.company, null, 'Do not apply API terms to other providers');
        assert.deepEqual(other.places, { says: 'Not checked yet', source: null, read_on: null });
    }
}
console.log('company-rules-age-places: ok');
