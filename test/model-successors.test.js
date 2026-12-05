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

    // A retired model the provider still lists is asked again once a week; an answer switches it back on.
    const { retiredDue } = require('../server/providers/successors');
    const t0 = Date.parse('2026-12-01T00:00:00Z');
    const rrows = new Map([
        M('mistral-small-2501', 'disabled', { metadata: { retired: { reason: '404 not found', at: '2026-11-20T00:00:00Z' } } }),
        M('mistral-tiny', 'disabled', { metadata: { retired: { reason: 'gone', at: '2026-11-30T00:00:00Z' } } }),
        M('mistral-old', 'disabled', { metadata: { listed: false, retired: { reason: 'gone', at: '2026-10-01T00:00:00Z' } } }),
        M('mistral-large-2411', 'disabled', { metadata: { retired: { reason: 'gone', at: '2026-11-01T00:00:00Z' } } }),
    ].map((m) => [m.model_key, m]));
    rrows.get('mistral-old').metadata.listed = false;
    assert.deepStrictEqual(retiredDue([...rrows.values()], { now: t0 }).map((m) => m.model_key), ['mistral-large-2411', 'mistral-small-2501'],
        'retired over a week ago and still listed, oldest first');
    const rreg = {
        async listModels() { return [...rrows.values()].map((r) => ({ ...r, metadata: { ...r.metadata } })); },
        async upsertModel(input) { const prev = rrows.get(input.model_key); rrows.set(input.model_key, { ...prev, ...input, status: input.status || prev.status, metadata: input.metadata || prev.metadata }); },
    };
    const rpool = { async adapter() { return { async chat(req) {
        if (req.model === 'mistral-large-2411') throw Object.assign(new Error('404 model not found'), { status: 404 });
        return { text: 'OK' };
    } }; } };
    const rr = await probeSuccessors({ registry: rreg, pool: rpool, provider: { key: 'mistral' }, now: () => t0, log: { info() {} } });
    assert.deepStrictEqual(rr.restored, ['mistral-small-2501']);
    assert.strictEqual(rrows.get('mistral-small-2501').status, 'active');
    assert.strictEqual(rrows.get('mistral-small-2501').metadata.retired, undefined);
    assert.strictEqual(rrows.get('mistral-small-2501').metadata.restored.was_retired.reason, '404 not found');
    assert.strictEqual(rrows.get('mistral-large-2411').status, 'disabled');
    assert.ok(rrows.get('mistral-large-2411').metadata.retired_recheck.at, 'the failed recheck is dated');
    assert.deepStrictEqual(retiredDue([...rrows.values()], { now: t0 + 24 * 3600 * 1000 }).map((m) => m.model_key), [], 'not asked again within the week');

    console.log('model successors: newer versions are tried with our key and switched on when they answer');
})().catch((e) => { console.error(e); process.exit(1); });
