'use strict';
/**
 * With the model catalog on, the model lookup answers an Anthropic client's own model name (12-11): Claude Code looks
 * its model up (GET /v1/models/claude-sonnet-5-5) before it sends, and Codes' hosted review stopped at that 404 even
 * after /v1/messages ran the name on the router's pick (AI #826). The lookup answers what the request will run, under
 * the name asked; an OpenAI client's unknown name and an exact id that does not exist are still 404.
 */
const assert = require('assert');
const t = require('node:test');
const { boot, request, token, ALL } = require('./helpers');

t.test('an Anthropic client\'s own model name is found; unknown exact ids and OpenAI lookups are not', async () => {
    const h = await boot({ env: { AI_MODEL_CATALOG: '1' } });
    try {
        const tok = token('live', ALL);
        const anthropic = { 'anthropic-version': '2023-06-01' };
        const claude = await request(h.base, 'GET', '/v1/models/claude-sonnet-5-5', { tok, headers: anthropic });
        assert.strictEqual(claude.status, 200, claude.text);
        assert.strictEqual(claude.body.type, 'model');
        assert.strictEqual(claude.body.id, 'claude-sonnet-5-5', 'answered under the name asked');
        assert.strictEqual(claude.body.runs_as, 'openvibe/auto');
        const pin = await request(h.base, 'GET', `/v1/models/${encodeURIComponent('acme/nothing@rev9')}`, { tok, headers: anthropic });
        assert.strictEqual(pin.status, 404, 'an exact id that does not exist is still not found');
        const openai = await request(h.base, 'GET', '/v1/models/claude-sonnet-5-5', { tok });
        assert.strictEqual(openai.status, 404, 'an OpenAI client\'s unknown name is still not found');
        // The same name then runs (AI #826).
        const ran = await request(h.base, 'POST', '/v1/messages', { tok, headers: anthropic, body: { model: 'claude-sonnet-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] } });
        assert.strictEqual(ran.status, 200, ran.text);
    } finally { await h.stop(); }
});
