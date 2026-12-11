'use strict';
/**
 * With the model catalog on, an Anthropic client's own model name is not a refusal (12-11): Claude Code always sends
 * "claude-sonnet-5-5"; Codes' hosted review got 404 ai.model_not_found once the catalog came on. A name that is not an
 * alias and that no active provider serves is the router's pick, as with the catalog off; an exact id that does not
 * exist is still refused (a pin is never run on another model).
 */
const assert = require('assert');
const t = require('node:test');
const { boot, request, token, ALL } = require('./helpers');

t.test('a Claude client\'s own model name runs on the router\'s pick; a bad exact id is still refused', async () => {
    const h = await boot({ env: { AI_MODEL_CATALOG: '1' } });
    try {
        const tok = token('live', ALL);
        const ok = await request(h.base, 'POST', '/v1/messages', { tok, body: { model: 'claude-sonnet-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] } });
        assert.strictEqual(ok.status, 200, ok.text);
        assert.strictEqual(ok.body.type, 'message');
        const haiku = await request(h.base, 'POST', '/v1/messages', { tok, body: { model: 'claude-haiku-5-5-20261001', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] } });
        assert.strictEqual(haiku.status, 200, haiku.text);
        const pin = await request(h.base, 'POST', '/v1/messages', { tok, body: { model: 'acme/nothing@rev9', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] } });
        assert.ok([400, 404].includes(pin.status), `an exact id that does not exist is refused (${pin.status})`);
    } finally { await h.stop(); }
});
