'use strict';
// The public company descriptions report the provider's documented default, not an unverified opt-out.
const assert = require('node:assert/strict');
const { byKey } = require('../server/providers/pool-providers');
const { companiesFrom } = require('../server/companies');
const date = '2027-01-02';
const readings = [
    ['deepgram', 'Deepgram', true, 'https://developers.deepgram.com/trust-security/your-data'],
    ['exa', 'Exa', true, 'https://exa.ai/privacy-policy'],
    ['tavily', 'Tavily', null, 'https://www.tavily.com/privacy'],
    ['voyage', 'Voyage AI', true, 'https://docs.voyageai.com/docs/faq'],
];
const providers = [];
for (const [key, name, trains, source] of readings) {
    const p = byKey.get(key);
    assert.ok(p, key);
    assert.deepEqual([p.data_policy.retention, p.data_policy.trains, p.data_policy.training, p.data_policy.retention_days],
        ['standard', trains, trains, null], name + ': retention is stated, duration is not; no guessed training');
    assert.deepEqual([p.data_policy.source, p.data_policy.terms_url, p.data_policy.checked], [source, source, date], name);
    assert.deepEqual([p.privacy.label, p.privacy.terms_url, p.privacy.checked], ['anonymized', source, date], name + ': an opt-out is not assumed');
    providers.push({ key, display_name: p.display_name, kind: p.kind, status: 'active', auth_mode: 'none', capabilities: p.capabilities,
        metadata: { data_policy: p.data_policy, privacy: p.privacy } });
}
const list = new Map(companiesFrom({ providers, env: {} }).map(c => [c.company, c]));
for (const [, name, trains, source] of readings) {
    const c = list.get(name);
    assert.ok(c, name + ': the public company row');
    assert.deepEqual([c.keeps.answer, c.keeps.days, c.keeps.source, c.trains.answer, c.trains.source, c.label, c.checked_on, c.policy_url],
        ['yes', null, source, trains === true ? 'yes' : 'unknown', source, 'anonymized', date, source], name);
    assert.ok(c.wording && c.wording.length > 40, name + ': a plain-language account of the terms');
}
assert.match(list.get('Deepgram').wording, /90 days/);
assert.match(list.get('Exa').wording, /Growth or Enterprise/);
assert.match(list.get('Tavily').wording, /does not specify model training/);
assert.match(list.get('Voyage AI').wording, /after opt-out/);
console.log('provider-data-pages: four sourced default-policy readings, no private label or invented duration');
