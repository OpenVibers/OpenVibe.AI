'use strict';
// A machine's models are offered only for what they do (12-13, UI note #693): Blog's picture picker listed seven of
// ov-node-01's models, text, embedding and CLIP ones, as ways to draw a cover. Link names Ollama's models only and
// flags the ones it serves itself as embeddings; machines.js tells each model's kind (modelKind, kindsOf) and choices
// keeps a text, code or vision task to chat models and an image task to image models.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { createMachineModels, modelKind, kindsOf } = require('../server/machines');

(async () => {
    // The kinds, by Link's own flag first and by the name's well-known families.
    const expect = {
        'llama3.2:3b': 'chat', 'qwen2.5-coder:7b': 'chat', 'gemma3:4b': 'chat', 'deepseek-r1:8b': 'chat', 'phi4-mini': 'chat',
        'nomic-embed-text': 'embedding', 'mxbai-embed-large:latest': 'embedding', 'bge-m3': 'embedding', 'all-minilm': 'embedding',
        'snowflake-arctic-embed': 'embedding', 'e5-large': 'embedding', 'clip-vit-b-32': 'embedding', 'siglip-base': 'embedding',
        'flux.1-schnell': 'image', 'sdxl-turbo': 'image', 'stable-diffusion-3.5': 'image',
    };
    for (const [name, kind] of Object.entries(expect)) assert.strictEqual(modelKind(name), kind, name);
    assert.strictEqual(modelKind('vision', { embedding: true }), 'embedding', 'a model Link serves as an embedding');
    assert.deepStrictEqual(kindsOf({ models: ['llama3.2:3b', 'vision'], serving: [{ model: 'vision', embedding: true, state: 'ready' }] }), { 'llama3.2:3b': 'chat', vision: 'embedding' });
    assert.deepStrictEqual(kindsOf(null), {});

    // mine(): Bot's machine list, as ov-node-01 reports it, comes back with each model's kind.
    const machinesFromBot = [{ id: 'dev_01M78BBJ86HVWY7Y66DJ394GZC', name: 'ov-node-01', online: true, computer: { ai: {
        models: ['llama3.2:3b', 'qwen2.5:7b', 'nomic-embed-text', 'clip'], serving: [{ model: 'clip', embedding: true, state: 'ready' }], tools: true } } }];
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ machines: machinesFromBot }) });
    const mm = createMachineModels({ config: { bot: { url: 'http://bot.test' } }, env: {}, fetchImpl, tokens: { getToken: async () => 'svc-token' } });
    const [mine] = await mm.mine('usr_01ARZ3NDEKTSV4RRFFQ69G5FAV');
    assert.deepStrictEqual(mine.kinds, { 'llama3.2:3b': 'chat', 'qwen2.5:7b': 'chat', 'nomic-embed-text': 'embedding', clip: 'embedding' });

    // choices: the machine rows follow the task's kind (the loop, read from the source: the full service needs a database).
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'choices', 'index.js'), 'utf8');
    assert.ok(/const wants = resolved\.task\.kind === 'image' \? 'image' : resolved\.task\.kind === 'search' \? null : 'chat';/.test(src), 'image tasks want image models, the rest chat ones');
    assert.ok(/const kind = \(machine\.kinds && machine\.kinds\[model\]\) \|\| require\('\.\.\/machines'\)\.modelKind\(model\);\s*\n\s*if \(!wants \|\| kind !== wants\) continue;/.test(src), 'a machine model of another kind is skipped');
    console.log('machine model kinds: told by Link\'s flag and the name; text tasks get chat models, pictures image models');
})().catch((e) => { console.error(e); process.exit(1); });
