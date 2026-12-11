'use strict';
// The OpenAI-compatible image endpoint for OpenVibe's own services (12-11): Blog's covers asked POST /v1/images/generations
// and every image offer was refused ("No requested model is available"), because this route applied the resale gate to
// everyone. The image hosts are RESTRICTED (Codex's terms review: first-party use only), so a first-party service may use
// them, as the native routes already allowed; an outside caller (a person's own token) still may not.
const assert = require('assert');
const { boot, seamServer, request, suite, token, ALL } = require('./helpers');

const t = suite('compat-image-first-party');
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const SUBJECT = 'usr_01JTESTFIRSTPARTY0000000000';

t.test('a RESTRICTED image host draws for a first-party service, never for an outside caller', async () => {
    const up = await seamServer(() => ({ data: [{ b64_json: PNG.toString('base64') }] }));
    const h = await boot({ env: { AI_IMAGE_MODEL: 'gpt-image-1', AI_BASE_URL: `${up.url}/v1`, AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    try {
        await h.registry.upsertModel({ provider_key: 'shared', model_key: 'gpt-image-1', type: 'image', metadata: { price_per_image_usd: 0.003 } });
        await h.db.prepare("UPDATE providers SET provider_access = 'RESTRICTED' WHERE key = 'shared'").run();
        const body = { prompt: 'a goose on a lake', n: 1, response_format: 'b64_json', max_cost_usd: 0.05 };

        const blog = await request(h.base, 'POST', '/v1/images/generations', { tok: token('blog', ALL), body });
        assert.strictEqual(blog.status, 200, blog.text.slice(0, 300));
        assert.strictEqual(blog.body.data.length, 1);
        assert.strictEqual(up.calls, 1, 'the host drew once');

        const person = token('person', ['ai.run.create', 'ai.run.read'], { actorType: 'user', sub: SUBJECT, extra: { subject_id: SUBJECT } });
        const outside = await request(h.base, 'POST', '/v1/images/generations', { tok: person, body });
        assert.notStrictEqual(outside.status, 200, 'an outside caller is not served from a RESTRICTED host');
        assert.strictEqual(up.calls, 1, 'and the host was not called for it');
        console.log('compat-image-first-party: Blog draws from a RESTRICTED host; a person\'s own token does not');
    } finally { await h.stop(); await up.close(); }
});

t.run();
