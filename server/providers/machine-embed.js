'use strict';
/**
 * An embedding model that exists only on a Link machine (plan 3.3b, 12-11): CLIP for private Find, on the shared node
 * (OpenVibe.Vision's CLIP server behind Link's ai plugin 0.6.0), never on production (rule 11-17). Texts and images go
 * to one 512-d space. There is no host fallback: the host has no CLIP. Images travel as {image: base64}; Link takes at
 * most 8 images an answer, so they go in batches of 8 (texts with them).
 *
 *   createMachineEmbedProvider(record, { machines, machine, subject, model }) → { key, kind, embed, supports }
 */
const BATCH = 8;

function createMachineEmbedProvider(record, { machines, machine, subject, model } = {}) {
    async function embed(req = {}) {
        if (!machines || typeof machines.embed !== 'function' || !machine) {
            throw Object.assign(new Error(`${record.key}: no machine is named for this model`), { status: 503, code: 'provider.unavailable' });
        }
        const input = Array.isArray(req.input) ? req.input : [req.input];
        const out = { vectors: [], model: model || req.model, usage: { input: 0, output: 0, cached: 0 }, machine };
        for (let i = 0; i < input.length; i += BATCH) {
            const r = await machines.embed({ machine, subject, model: model || req.model, input: input.slice(i, i + BATCH), signal: req.signal, timeoutMs: req.timeoutMs });
            out.vectors.push(...r.vectors);
        }
        return out;
    }
    return { key: record.key, kind: 'machine-embed', synthetic: false, embed, supports: (f) => f === 'embed' || f === 'embed_image', machine };
}

module.exports = { createMachineEmbedProvider, BATCH };
