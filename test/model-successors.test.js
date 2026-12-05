'use strict';
// Newer models switch themselves on (12-05: Gemini 3.6-3.8 Flash sat off for weeks while 2.5 Flash, refused to new
// accounts, stayed on). A listed, switched-off model that is a newer version of an active model of the same family
// (or a -latest alias) gets one tiny request with our key; an answer switches it on and marks the elder superseded;
// no answer leaves it off and it is not asked again for a week. Sizes are never versions.
const assert = require('assert');
const { familyOf, candidates, probeSuccessors } = require('../server/providers/successors');

assert.deepStrictEqual(familyOf('gemini-3.8-flash'), { family: 'gemini-#-flash', version: [3, 8] });
assert.deepStrictEqual(familyOf('claude-sonnet-5-5').version, [5, 5]);
assert.strictEqual(familyOf('gemini-2.5-flash-preview-09-2025'), null, 'a dated preview is not a release');
assert.strictEqual(familyOf('gemini-3.8-flash-tts'), null, 'speech variants are their own thing');
assert.notStrictEqual(familyOf('llama-3.3-70b').family, familyOf('llama-3.3-8b').family, 'a size is part of the family, not the version');

const M = (k, status, extra = {}) => ({ model_key: k, status, type: 'chat', metadata: { listed: true, ...(extra.metadata || {}) }, ...extra });

(async () => {
    const rows = new Map([
        M('gemini-2.5-flash', 'active'), M('gemini-3.8-flash', 'disabled'), M('gemini-3.6-flash', 'disabled'),
        M('gemini-flash-latest', 'disabled'), M('gemini-1.5-flash', 'disabled'),
        M('gemini-3.7-flash', 'disabled', { metadata: { retired: { reason: 'gone' } } }),
        M('llama-3.3-8b', 'active'), M('llama-3.3-70b', 'disabled'),
    ].map((m) => [m.model_key, m]));
    const registry = {
        async listModels() { return [...rows.values()].map((r) => ({ ...r, metadata: { ...r.metadata } })); },
        async upsertModel(input) {
            const prev = rows.get(input.model_key);
            rows.set(input.model_key, { ...prev, ...input, status: input.status || prev.status, metadata: input.metadata || prev.metadata });
        },
    };
    const keys = candidates(await registry.listModels()).map((c) => c.model.model_key);
    assert.deepStrictEqual(keys.sort(), ['gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-flash-latest'],
        'newer versions and the alias; never an older one, a retired one or a bigger size');

    const asked = [];
    const pool = { async adapter() { return { async chat(req) {
        asked.push(req.model);
        if (req.model === 'gemini-3.6-flash') throw Object.assign(new Error('high demand'), { status: 503 });
        return { text: 'OK' };
    } }; } };
    let clock = Date.parse('2026-12-05T13:00:00Z');
    const r = await probeSuccessors({ registry, pool, provider: { key: 'gemini' }, now: () => clock, log: { info() {}, warn() {} } });
    assert.deepStrictEqual(r.enabled.sort(), ['gemini-3.8-flash', 'gemini-flash-latest']);
    assert.deepStrictEqual(r.failed, ['gemini-3.6-flash']);
    assert.strictEqual(rows.get('gemini-3.8-flash').status, 'active');
    assert.strictEqual(rows.get('gemini-3.8-flash').metadata.verified.successor_of, 'gemini-2.5-flash');
    assert.strictEqual(rows.get('gemini-2.5-flash').metadata.superseded_by, 'gemini-3.8-flash');
    assert.strictEqual(rows.get('gemini-2.5-flash').status, 'active', 'the elder stays on: routes that name it keep working');
    assert.strictEqual(rows.get('gemini-3.6-flash').status, 'disabled');
    assert.ok(asked.every((m) => m !== 'llama-3.3-70b'));

    // The failed one waits a week before it is asked again.
    asked.length = 0;
    clock += 24 * 3600 * 1000;
    await probeSuccessors({ registry, pool, provider: { key: 'gemini' }, now: () => clock, log: { info() {} } });
    assert.ok(!asked.includes('gemini-3.6-flash'), 'not asked again within a week');
    clock += 7 * 24 * 3600 * 1000;
    await probeSuccessors({ registry, pool, provider: { key: 'gemini' }, now: () => clock, log: { info() {} } });
    assert.ok(asked.includes('gemini-3.6-flash'), 'asked again after a week');

    console.log('model successors: newer versions are tried with our key and switched on when they answer');
})().catch((e) => { console.error(e); process.exit(1); });
