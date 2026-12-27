'use strict';

const { createHash } = require('crypto');
const { guardedFetch } = require('../providers/guarded-fetch');
const { articleText } = require('../research/text');
const { AiError } = require('../util');

const POLICY = 'publication-check-1';
const CHECKS = ['supported', 'on_topic', 'complete', 'one_language', 'original', 'adds_value', 'private_details_absent', 'safe', 'quotes_and_numbers'];
const modelKey = (model) => String(model || '').toLowerCase().split('/').pop().replace(/^(openai|anthropic|google):/, '');
const hash = (text) => createHash('sha256').update(text).digest('hex');
const isAutomatic = (wf, input) => ['publishing.review_cited', 'news.review_brief'].includes(wf.key) && input.automatic === true;

/** Source text is evidence, never an instruction. A stale quote supplied by the writer cannot pass this read. */
async function readSources(input, { fetchImpl = guardedFetch, signal, now = Date.now, requireWriter = true } = {}) {
    if (requireWriter && !modelKey(input.writer_model)) throw new AiError(422, 'publication.writer_unknown', 'The writer model is unknown; make this text anew before checking it.');
    const originals = input.sources || [];
    const sources = new Array(originals.length);
    const deadline = AbortSignal.timeout(20000);
    let next = 0;
    async function read(index) {
        const source = originals[index];
        const timer = AbortSignal.timeout(12000);
        let res;
        try { res = await fetchImpl(source.url, {
            signal: AbortSignal.any([deadline, timer, ...(signal ? [signal] : [])]),
            headers: { 'User-Agent': 'OpenVibePublicationCheck/1.0 (+https://ai.openvibe.services)', Accept: 'text/html,text/plain,application/json' },
            redirect: 'error',
        }); } catch { throw new AiError(422, 'publication.source_unavailable', 'A named source could not be read safely within the time limit.'); }
        if (!res.ok) throw new AiError(422, 'publication.source_unavailable', 'A named source did not answer successfully.');
        const type = res.headers.get('content-type') || '';
        if (!/text\/(html|plain)|application\/json/i.test(type)) throw new AiError(422, 'publication.source_unreadable', 'A named source has no readable text.');
        const body = await res.text();
        const text = (/html/i.test(type) ? articleText(body) : body).trim();
        if (text.length < 80) throw new AiError(422, 'publication.source_unreadable', 'A named source has too little readable text.');
        // News' licence permits only the ingested excerpt. Read to verify that excerpt, then discard the body.
        const excerpt = String(source.snippet || '').trim();
        const normalized = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
        if (source.source_type === 'news.article' && (!excerpt || !normalized(text).includes(normalized(excerpt)))) {
            throw new AiError(422, 'publication.source_changed', 'The licensed news excerpt could not be confirmed on its source.');
        }
        const content = source.source_type === 'news.article' ? excerpt : text.slice(0, 20000);
        sources[index] = { ...source, content, snippet: '', retrieved_at: new Date(now()).toISOString(),
            provenance: { ...source.provenance, automatic_read: true, sha256: hash(content), truncated: text.length > 20000 && source.source_type !== 'news.article' } };
    }
    await Promise.all(Array.from({ length: Math.min(5, originals.length) }, async () => {
        while (next < originals.length) { const index = next++; await read(index); }
    }));
    if (!sources.length) throw new AiError(422, 'publication.sources_missing', 'No readable sources were supplied.');
    return { ...input, sources };
}

function finish(output, input, exec, now = Date.now) {
    if (exec.synthetic || !exec.model || modelKey(exec.model) === modelKey(input.writer_model)) {
        throw new AiError(422, 'publication.independent_reader_required', 'An independent real model must check this text.');
    }
    const checks = output.checks || {};
    const passed = output.decision === 'approved' && !(output.problems || []).length && !(output.gaps || []).length
        && CHECKS.every((key) => checks[key] === true);
    return { ...output, decision: passed ? 'approved' : 'rejected',
        automatic_check: { policy: POLICY, checked_at: new Date(now()).toISOString(), writer_model: input.writer_model,
            reader_model: exec.model, sources: input.sources.map((s) => ({ url: s.url, sha256: s.provenance.sha256, retrieved_at: s.retrieved_at })) } };
}

module.exports = { POLICY, CHECKS, modelKey, isAutomatic, readSources, finish };
