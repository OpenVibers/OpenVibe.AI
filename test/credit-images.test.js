// ov-test: own-process
'use strict';
// Pictures a plan credit pays for (12-13): the images-wide budget counts OpenVibe's own money, so a model on a provider whose
// monthly plan credit has some left is neither stopped by the budget nor counted toward it. One fake image host behind
// `shared` with a free model and a $0.03 one; The Rundown's cover prefers quality.
const assert = require('assert');
const { boot, seamServer, request, suite, token, ALL } = require('./helpers');

const t = suite('credit-images');
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const live = token('live', ALL);
const ops = token('network', ALL);
let h;
let up;
const drawn = [];
const picture = async () => {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: live, body: { task: 'live.rundown.cover', input: { prompt: 'a goose' } } });
    assert.strictEqual(r.body.run && r.body.run.status, 'succeeded', r.text.slice(0, 400));
    return r.body.run;
};

t.test('boot, and a budget a paid picture does not fit', async () => {
    up = await seamServer((body) => { drawn.push(body.model); return { data: [{ b64_json: PNG.toString('base64') }] }; });
    h = await boot({ env: { AI_IMAGE_MODEL: 'free-pic', AI_BASE_URL: `${up.url}/v1`, AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    await h.registry.upsertModel({ provider_key: 'shared', model_key: 'free-pic', type: 'image', status: 'active', metadata: { price_per_image_usd: 0 } });
    await h.registry.upsertModel({ provider_key: 'shared', model_key: 'nice-pic', type: 'image', status: 'active', metadata: { price_per_image_usd: 0.03 } });
    const b = await request(h.base, 'POST', '/api/v1/admin/console/images/budget', { tok: ops, body: { daily_usd: 0.001 } });
    assert.strictEqual(b.status, 200, b.text.slice(0, 200));
    drawn.length = 0;
    await picture();
    assert.deepStrictEqual(drawn, ['free-pic'], 'without a credit the $0.03 picture does not fit a $0.001 budget');
});

t.test('with a plan credit on the provider the paid model draws, and is not counted', async () => {
    const c = await request(h.base, 'POST', '/api/v1/admin/console/credits', { tok: ops, body: { provider_key: 'shared', monthly_usd: 100, resets_day: 1 } });
    assert.strictEqual(c.status, 200, c.text.slice(0, 200));
    drawn.length = 0;
    const run = await picture();
    assert.deepStrictEqual(drawn, ['nice-pic'], 'the credit pays: best first again');
    assert.ok(Math.abs(Number(run.usage.cost_usd) - 0.03) < 1e-9, 'the picture still costs its price (the credit\'s own spend)');
    const r = await request(h.base, 'GET', '/api/v1/admin/console/images', { tok: ops });
    assert.strictEqual(r.body.budget.today_usd, 0, `the images budget counted nothing: ${r.body.budget.today_usd}`);
});

t.test('stop', async () => { await h.stop(); await up.close(); });

t.run();
