'use strict';
// Exchange's dashboard (Keys, key usage, Presets) calls AI as the signed-in person with their site session (audience
// openvibe.network), forwarded from Exchange's server. Those routes took only an AI-audience person token, so the Keys
// page answered 502 for every signed-in person (AI: 401 token.wrong_audience) until 2026-12-07. Now they take that
// session when it carries Exchange's Origin, as the search routes do; from anywhere else it is refused as before.
//
//   node test/exchange-dashboard-session.test.js
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { boot, request, suite, privateKey, ISSUER } = require('./helpers');

const t = suite('exchange-dashboard-session');
const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP8';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function userToken(audience) {
    const now = Math.floor(Date.now() / 1000);
    const input = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: ISSUER, sub: PERSON, subject_id: PERSON, aud: [audience], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(8).toString('hex')}` })}`;
    return `${input}.${crypto.sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')}`;
}
const EXCHANGE = 'https://openvibe.exchange';
let h;

t.test('boot', async () => { h = await boot(); });

t.test('the Keys page lists, makes and revokes keys with the site session Exchange forwards', async () => {
    const session = userToken('openvibe.network');
    const as = { tok: session, headers: { Origin: EXCHANGE } };
    let r = await request(h.base, 'GET', '/api/v1/exchange/keys', as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(Array.isArray(r.body.keys));
    r = await request(h.base, 'POST', '/api/v1/exchange/keys', { ...as, body: { name: 'test key', monthly_cap_usd: 1, allowed_models: [] } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const id = r.body.key && r.body.key.id;
    assert.ok(id, JSON.stringify(r.body));
    r = await request(h.base, 'GET', '/api/v1/exchange/keys', as);
    assert.ok(r.body.keys.some((k) => k.id === id), 'the new key is listed');
    r = await request(h.base, 'GET', '/api/v1/exchange/key-usage', as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await request(h.base, 'DELETE', `/api/v1/exchange/keys/${encodeURIComponent(id)}`, as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await request(h.base, 'GET', '/api/v1/exchange/presets', as);
    assert.equal(r.status, 200, JSON.stringify(r.body));
});

t.test('and nowhere else', async () => {
    const session = userToken('openvibe.network');
    const bare = await request(h.base, 'GET', '/api/v1/exchange/keys', { tok: session });
    assert.ok(bare.status === 401 || bare.status === 403, `without Exchange's Origin (${bare.status})`);
    const other = await request(h.base, 'GET', '/api/v1/exchange/keys', { tok: session, headers: { Origin: 'https://evil.example' } });
    assert.ok(other.status === 401 || other.status === 403, `from another origin (${other.status})`);
    const crossSite = await request(h.base, 'POST', '/api/v1/exchange/keys', { tok: session, headers: { Origin: EXCHANGE, 'Sec-Fetch-Site': 'cross-site' }, body: { name: 'x', monthly_cap_usd: 1 } });
    assert.ok(crossSite.status === 401 || crossSite.status === 403, `a cross-site browser fetch (${crossSite.status})`);
    const api = await request(h.base, 'POST', '/v1/presets/import', { tok: session, headers: { Origin: EXCHANGE }, body: { name: 'p' } });
    assert.ok(api.status === 401 || api.status === 403, `the public API route keeps AI-audience tokens only (${api.status})`);
});

t.test('an AI-audience person token manages keys as before', async () => {
    const r = await request(h.base, 'GET', '/api/v1/exchange/keys', { tok: userToken('openvibe.ai') });
    assert.equal(r.status, 200, JSON.stringify(r.body));
});

t.test('stop', async () => { await h.stop(); });

t.run();
