'use strict';
/**
 * Image embeddings for private Find (plan 3.3b, 12-11): CLIP runs on the shared node (Vision's CLIP server behind Link's
 * ai plugin 0.6.0), never on production. With AI_CLIP_MACHINE the `clip` provider and the default.image_embedding route
 * exist; an ai.embed run with an image takes that route and its items reach the machine as they were sent, images in
 * batches of 8; texts alone keep default.embedding. Without CLIP an image has no route and says so. Bot's client passes
 * {image} items through (it used to turn every item into a string).
 */
const assert = require('assert');
const t = require('node:test');
const { boot, request, token, ALL } = require('./helpers');
const { createMachineEmbedProvider } = require('../server/providers/machine-embed');

const MACHINE = 'dev_01M78BBJ86HVWY7Y66DJ394GZC';
const OWNER = 'usr_01KKT9AC60KM7CRTB3WN1Z8P56';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

function fakeMachines() {
    const asked = [];
    return {
        asked,
        enabled: true,
        chat: async () => { throw new Error('no chat here'); },
        embed: async (a) => { asked.push(a); return { vectors: a.input.map((x) => [typeof x === 'object' && x.image ? 1 : 0, 0.5]), model: a.model, usage: { input: 0, output: 0, cached: 0 } }; },
    };
}

t.test('the adapter: texts and images to the machine as sent, images 8 at a time, no host behind it', async () => {
    const m = fakeMachines();
    const a = createMachineEmbedProvider({ key: 'clip' }, { machines: m, machine: MACHINE, subject: OWNER, model: 'clip-vit-b-32' });
    assert.strictEqual(a.supports('embed_image'), true);
    const input = ['a red car', ...Array.from({ length: 9 }, () => ({ image: PNG }))];
    const out = await a.embed({ input });
    assert.strictEqual(out.vectors.length, 10);
    assert.deepStrictEqual(m.asked.map((x) => x.input.length), [8, 2], 'batches of 8');
    assert.deepStrictEqual(m.asked[0].input[0], 'a red car');
    assert.deepStrictEqual(m.asked[0].input[1], { image: PNG });
    assert.deepStrictEqual([m.asked[0].machine, m.asked[0].subject, m.asked[0].model], [MACHINE, OWNER, 'clip-vit-b-32']);
    const none = createMachineEmbedProvider({ key: 'clip' }, { machines: m, machine: '', subject: OWNER });
    await assert.rejects(none.embed({ input: ['x'] }), /no machine is named/);
});

t.test('in AI: an ai.embed run with an image takes CLIP on the machine; texts alone keep their route', async () => {
    const m = fakeMachines();
    const h = await boot({ env: { AI_CLIP_MACHINE: MACHINE, AI_CLIP_MACHINE_SUBJECT: OWNER }, machineModels: m });
    try {
        const r = await request(h.base, 'POST', '/v1/embeddings', { tok: token('live', ALL), body: { input: ['a red car', { image: PNG }, { text: 'a dog' }] } });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.body.data.map((d) => d.embedding), [[0, 0.5], [1, 0.5], [0, 0.5]]);
        assert.strictEqual(r.body.x_openvibe.provider, 'clip');
        assert.deepStrictEqual(m.asked[0].input, ['a red car', { image: PNG }, { text: 'a dog' }], 'the items reach the machine as sent');
        // A text query in CLIP's space (private Find by words): model clip-vit-b-32 takes the image route for texts too.
        const words = await request(h.base, 'POST', '/v1/embeddings', { tok: token('live', ALL), body: { model: 'clip-vit-b-32', input: ['a red car'] } });
        assert.strictEqual(words.status, 200, words.text);
        assert.strictEqual(words.body.x_openvibe.provider, 'clip');
        assert.deepStrictEqual(m.asked[1].input, ['a red car']);
        m.asked.length = 1;
        // Texts alone keep default.embedding: CLIP is not asked.
        const plain = await request(h.base, 'POST', '/v1/embeddings', { tok: token('live', ALL), body: { input: ['just text'] } });
        assert.strictEqual(plain.status, 200, plain.text);
        assert.notStrictEqual(plain.body.x_openvibe.provider, 'clip');
        assert.strictEqual(m.asked.length, 1);
    } finally { await h.stop(); }
});

t.test('without CLIP an image has no route, and says so', async () => {
    const h = await boot({});
    try {
        const r = await request(h.base, 'POST', '/v1/embeddings', { tok: token('live', ALL), body: { input: [{ image: PNG }] } });
        assert.strictEqual(r.status, 503, r.text);
        assert.match(r.text, /default\.image_embedding/);
    } finally { await h.stop(); }
});

t.test('Bot\'s client passes {image} and {text} items through, and plain values stay texts', async () => {
    const { createMachineModels } = require('../server/machines');
    const sent = [];
    const reply = { result: 'ack', data: { model: 'clip-vit-b-32', embeddings: [[0.1], [0.2], [0.3]] } };
    const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => reply }; };
    const m = createMachineModels({ config: { bot: { url: 'http://127.0.0.1:9' } }, env: {}, fetchImpl, tokens: { getToken: async () => 'tok' } });
    await m.embed({ machine: MACHINE, subject: OWNER, model: 'clip-vit-b-32', input: [{ image: PNG }, { text: 'a dog' }, 7] });
    assert.deepStrictEqual(sent[0].value.input, [{ image: PNG }, { text: 'a dog' }, '7']);
});
