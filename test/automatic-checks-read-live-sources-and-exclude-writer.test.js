'use strict';
const assert = require('assert/strict');
const { readSources, finish, CHECKS, modelKey } = require('../server/workflows/automatic-publication');

(async () => {
    const source = { source_type: 'wiki', url: 'https://example.org/article', content: 'A stale invented claim.' };
    const body = 'The current source supports a carefully limited description. '.repeat(4);
    const input = await readSources({ writer_model: 'writer-v1', sources: [source] }, {
        fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/plain' } }), now: () => 1800000000000,
    });
    assert.equal(input.sources[0].content, body.trim());
    assert.match(input.sources[0].provenance.sha256, /^[a-f0-9]{64}$/);
    assert.equal(modelKey('openai/writer-v1'), modelKey('writer-v1'));
    await assert.rejects(readSources({ sources: [source] }), /writer model is unknown/);
    await assert.rejects(readSources({ writer_model: 'writer', sources: [source] }, { fetchImpl: async () => new Response('', { status: 404 }) }), /did not answer/);
    await assert.rejects(readSources({ writer_model: 'writer', sources: [{ ...source, source_type: 'news.article', snippet: 'Invented quote' }] }, {
        fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/plain' } }),
    }), /could not be confirmed/);
    const out = { decision: 'approved', problems: [], gaps: [], checks: Object.fromEntries(CHECKS.map((k) => [k, true])) };
    assert.throws(() => finish(out, input, { model: 'openai/writer-v1' }), /independent/);
    assert.throws(() => finish(out, input, { model: 'reader', synthetic: true }), /independent/);
    assert.equal(finish(out, input, { model: 'reader' }).decision, 'approved');
    assert.equal(finish({ ...out, checks: { ...out.checks, safe: false } }, input, { model: 'reader' }).decision, 'rejected');
    assert.equal(finish({ ...out, gaps: ['unknown number'] }, input, { model: 'reader' }).decision, 'rejected');
    console.log('ok - automatic checks fetch current evidence and require an independent reader');
})().catch((err) => { console.error(err); process.exitCode = 1; });
