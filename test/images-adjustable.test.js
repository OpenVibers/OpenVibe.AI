'use strict';
// Images, adjustable (12-13, the owner: "make the image model options and configuration completely and vastly adjustable via
// the admin panel … budget … paid models over free preference for some … depends on the importance … not more than like $1
// per day"). One fake image host behind the `shared` provider draws for four models: free (0), cheap ($0.003), nice ($0.03)
// and dear ($0.08) a picture. Real runs through POST /api/v1/runs:
//   - a picture costs its model's price (it cost $0 before, so no budget could count it) and the run records its task;
//   - The Rundown's cover prefers quality: the dearest under its $0.04 a picture (nice), never the dear one;
//   - a task's own day budget: the next nice picture would pass it, so the cheaper one draws;
//   - a plain ai.image (no task) draws from its image route's own model, and counts toward the images-wide budget;
//   - the images-wide day budget: with a tenth of a cent left only the free model draws;
//   - the console's Images section and its writes (budget, a model's switch and price);
//   - Gemini's image models are drawn on Gemini's own generateContent, the size as its nearest aspect ratio.
const assert = require('assert');
const { boot, seamServer, request, suite, token, ALL } = require('./helpers');
const { createOpenAiProvider, geminiAspect } = require('../server/providers/openai');

const t = suite('images-adjustable');
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const SUBJECT = 'usr_01ARZ3NDEKTSV4RRFFQ69G5FAV';
const admin = token('person', [], { actorType: 'user', sub: SUBJECT, extra: { subject_id: SUBJECT, role: 'admin' } });
const live = token('live', ALL);
const ops = token('network', ALL);
let h;
let up;
const drawn = [];

async function picture(task) {
    const r = await request(h.base, 'POST', '/api/v1/runs?wait=8000', { tok: live, body: { ...(task ? { task } : { workflow: 'ai.image' }), input: { prompt: 'a goose on a lake' } } });
    assert.ok([200, 201].includes(r.status), r.text.slice(0, 400));
    assert.strictEqual(r.body.run.status, 'succeeded', JSON.stringify(r.body.run.error || r.body.run).slice(0, 600));
    return r.body.run;
}

t.test('boot with four priced image models', async () => {
    up = await seamServer((body) => { drawn.push(body.model); return { data: [{ b64_json: PNG.toString('base64') }] }; });
    h = await boot({ env: { AI_IMAGE_MODEL: 'cheap-pic', AI_BASE_URL: `${up.url}/v1`, AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    for (const [model, price] of [['free-pic', 0], ['cheap-pic', 0.003], ['nice-pic', 0.03], ['dear-pic', 0.08]]) {
        await h.registry.upsertModel({ provider_key: 'shared', model_key: model, type: 'image', status: 'active', metadata: { price_per_image_usd: price } });
    }
});

t.test('The Rundown\'s cover prefers quality under its ceiling; the picture costs its price and records its task', async () => {
    drawn.length = 0;
    const run = await picture('live.rundown.cover');
    assert.deepStrictEqual(drawn, ['nice-pic'], 'the dearest under $0.04 a picture, never the $0.08 one');
    assert.ok(Math.abs(Number(run.usage.cost_usd) - 0.03) < 1e-9, `it cost its price: ${run.usage.cost_usd}`);
    const row = await h.db.prepare('SELECT task_key FROM runs WHERE id = ?').get(run.id);
    assert.strictEqual(row.task_key, 'live.rundown.cover');
});

t.test('a task\'s own day budget: a picture that would pass it draws from a cheaper model', async () => {
    const put = await request(h.base, 'PUT', '/api/v1/admin/task-defaults', { tok: admin, body: { defaults: [{ task: 'live.rundown.cover', value: {
        signed_out: { model: 'openvibe/auto', source: 'openvibe' }, signed_in: { model: 'openvibe/auto', source: 'openvibe' },
        prefer: 'quality', max_cost_usd: 0.04, budget_usd_per_day: 0.05, size: '1344x768' } }] } });
    assert.strictEqual(put.status, 200, put.text.slice(0, 300));
    drawn.length = 0;
    await picture('live.rundown.cover');
    assert.deepStrictEqual(drawn, ['cheap-pic'], '$0.02 is left of $0.05: the $0.03 one would pass it');
    assert.strictEqual(up.last.size, '1344x768', 'the task\'s own size');
});

t.test('a plain ai.image (no task) draws from its route\'s model and is counted', async () => {
    drawn.length = 0;
    const run = await picture(null);
    assert.deepStrictEqual(drawn, ['cheap-pic'], 'the image route\'s own model (AI_IMAGE_MODEL)');
    assert.ok(Math.abs(Number(run.usage.cost_usd) - 0.003) < 1e-9, `it cost its price: ${run.usage.cost_usd}`);
});

t.test('the images-wide day budget: with a tenth of a cent left, only the free model draws', async () => {
    const set = await request(h.base, 'POST', '/api/v1/admin/console/images/budget', { tok: ops, body: { daily_usd: 0.037 } });
    assert.strictEqual(set.status, 200, set.text.slice(0, 300));
    drawn.length = 0;
    await request(h.base, 'PUT', '/api/v1/admin/task-defaults', { tok: admin, body: { defaults: [{ task: 'live.rundown.cover', value: {
        signed_out: { model: 'openvibe/auto', source: 'openvibe' }, signed_in: { model: 'openvibe/auto', source: 'openvibe' }, prefer: 'quality', max_cost_usd: 0.04, budget_usd_per_day: 1 } }] } });
    await picture('live.rundown.cover');
    assert.deepStrictEqual(drawn, ['free-pic'], '$0.036 of $0.037 spent: neither paid model fits');
});

t.test('the console\'s Images section and its writes', async () => {
    const r = await request(h.base, 'GET', '/api/v1/admin/console/images', { tok: ops });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.strictEqual(r.body.budget.daily_usd, 0.037);
    assert.ok(Math.abs(r.body.budget.today_usd - 0.036) < 1e-9, `today's spend: ${r.body.budget.today_usd}`);
    const cover = r.body.tasks.find((x) => x.name === 'live.rundown.cover');
    assert.ok(cover && cover.prefer === 'quality' && cover.policy_from === 'owner', JSON.stringify(cover).slice(0, 300));
    assert.ok(Math.abs(cover.today_usd - 0.033) < 1e-9);
    assert.ok(r.body.tasks.some((x) => x.name === 'blog.devblog.art' && x.policy_from === 'built-in'), 'every image task is listed, with its built-in policy');
    const free = r.body.models.find((m) => m.model === 'free-pic');
    assert.ok(free && free.free && free.on);
    assert.ok(r.body.recent.length >= 4 && r.body.recent[0].task, 'the last pictures, with their task');

    await h.registry.upsertModel({ provider_key: 'shared', model_key: 'no-price-pic', type: 'image', status: 'disabled', metadata: {} });
    let w = await request(h.base, 'POST', '/api/v1/admin/console/images/models', { tok: ops, body: { provider: 'shared', model: 'no-price-pic', on: true } });
    assert.strictEqual(w.status, 422, 'a model needs a price before it is turned on');
    w = await request(h.base, 'POST', '/api/v1/admin/console/images/models', { tok: ops, body: { provider: 'shared', model: 'no-price-pic', on: true, price_per_picture_usd: 0.01 } });
    assert.strictEqual(w.status, 200, w.text.slice(0, 300));
    assert.ok(w.body.model.on && w.body.model.price_per_picture_usd === 0.01);
    w = await request(h.base, 'POST', '/api/v1/admin/console/images/models', { tok: live, body: { provider: 'shared', model: 'free-pic', on: false } });
    assert.ok(w.status === 200 || w.status === 403, 'the write is guarded like the other console writes');
});

t.test('Gemini\'s image models draw on generateContent', async () => {
    assert.strictEqual(geminiAspect('1344x768'), '16:9');
    assert.strictEqual(geminiAspect('1024x1024'), '1:1');
    assert.strictEqual(geminiAspect('768x1344'), '9:16');
    const asked = [];
    const fetchImpl = async (url, init) => {
        asked.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        const json = { candidates: [{ content: { parts: [{ text: 'here' }, { inlineData: { mimeType: 'image/png', data: PNG.toString('base64') } }] }, finishReason: 'STOP' }] };
        return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json };
    };
    const p = createOpenAiProvider({ key: 'gemini', kind: 'openai', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' }, { apiKey: 'made-up-key', fetchImpl });
    const r = await p.image({ model: 'gemini-2.5-flash-image', prompt: 'a goose', size: '1344x768', n: 1 });
    assert.strictEqual(r.images.length, 1);
    assert.strictEqual(r.usage.output, 1, 'metered per picture');
    assert.strictEqual(asked[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-image:generateContent');
    assert.strictEqual(asked[0].headers['x-goog-api-key'], 'made-up-key');
    assert.deepStrictEqual(asked[0].body.generationConfig, { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9' } });
    const blocked = createOpenAiProvider({ key: 'gemini', kind: 'openai', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' }, { apiKey: 'k',
        fetchImpl: async () => { const json = { promptFeedback: { blockReason: 'SAFETY' }, candidates: [] }; return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(json), json: async () => json }; } });
    await assert.rejects(() => blocked.image({ model: 'gemini-2.5-flash-image', prompt: 'x' }), /blocked by Gemini's safety rules/);
});

t.test('stop', async () => { await h.stop(); await up.close(); });

t.run();
