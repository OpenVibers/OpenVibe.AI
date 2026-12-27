'use strict';
/**
 * The Gemini Batch API (BA2).
 *
 * NOT VERIFIED. Gemini's batch documentation page is served to a browser (it redirects into AI Studio),
 * so the endpoint below could not be read on the provider's own page while this was written. The
 * adapter is therefore written but NOT enabled: server/batch/providers/index.js keeps it disabled and
 * the network never sends a file to an endpoint nobody read. When the page can be read, the shape
 * below is the one to check, and the provider is enabled only if it matches.
 *
 * The shape the adapter speaks (the Gemini API's batch mode):
 *
 *   POST {base}/models/{model}:batchGenerateContent   the requests go in the body (inline) or in a
 *                                                      file the File API uploaded, and the answer names
 *                                                      the batch (batches/...).
 *   GET  {base}/{batch name}                          a long-running operation: its metadata.state
 *                                                      (BATCH_STATE_*, the SDKs say JOB_STATE_*), done,
 *                                                      error, and in response (or metadata.output)
 *                                                      either the inlined answers or a responsesFile.
 *   GET  {origin}/download{base path}/{file}:download?alt=media
 *                                                      the responses file: JSONL, one { key, response |
 *                                                      error } per request.
 *
 * The discount on the provider's own page is half the list price, the window is 24 hours, and one
 * batch carries at most 10 000 requests. Those numbers are what the registry records; the endpoint
 * itself is what could not be read.
 */
const { geminiUsage, billedUsage } = require('../../providers/usage');
const textStatus = require('../../providers/text-status');
const BatchProviderError = require('./openai-compatible').BatchProviderError;

/** The window the provider promises for its answers. */
const COMPLETION_WINDOW = '24h';

function textOf(content) {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return String(content == null ? '' : content);
    return content.map((p) => (typeof p === 'string' ? p : (p && (p.text || p.content)) || '')).filter(Boolean).join('\n');
}

/** The OpenAI Chat Completions body the batcher builds -> Gemini's contents/systemInstruction shape. */
function requestOf(body = {}) {
    const fromBody = body.system == null ? '' : (Array.isArray(body.system) ? body.system.map((b) => (typeof b === 'string' ? b : b && b.text || '')).join('\n\n') : String(body.system));
    const contents = [];
    const system = [];
    if (String(fromBody).trim()) system.push(fromBody);
    for (const m of body.messages || []) {
        if (!m || !m.role) continue;
        const text = textOf(m.content);
        if (m.role === 'system') { if (text.trim()) system.push(text); continue; }
        contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text }] });
    }
    return {
        contents: contents.length ? contents : [{ role: 'user', parts: [{ text: '' }] }],
        ...(system.length ? { systemInstruction: { parts: [{ text: system.join('\n\n') }] } } : {}),
        ...(body.temperature != null ? { generationConfig: { temperature: body.temperature } } : {}),
    };
}

/** Where an operation keeps its answers: response (done) or metadata.output (the batch resource). */
function outputOf(b) {
    return (b && b.response) || (b && b.metadata && b.metadata.output) || (b && b.output) || null;
}

/** The inlined answers, whether the API nests them ({ inlinedResponses: [...] }) or not. */
function inlinedOf(b) {
    const inl = outputOf(b) && outputOf(b).inlinedResponses;
    if (Array.isArray(inl)) return inl;
    return (inl && Array.isArray(inl.inlinedResponses)) ? inl.inlinedResponses : [];
}

/** The item id a row answers: the key it was sent with, when the provider echoes it. */
function keyOf(row) {
    const key = row?.metadata?.key ?? row?.request?.customId ?? row?.custom_id ?? row?.key;
    return typeof key === 'string' || typeof key === 'number' ? String(key) : null;
}

/** One answer row -> one item result. A row that cannot be read fails its own item, uncharged. */
function resultOf(row, custom) {
    try {
        const response = row?.response;
        if (row?.error || !response || typeof response !== 'object') {
            const err = (row?.error && typeof row.error === 'object') ? row.error : {};
            return { custom_id: custom, ok: false, error: {
                code: String(err.status || err.code || 'batch.item_failed').slice(0, 80),
                detail: String(err.message || 'the provider failed this request').slice(0, 500),
            } };
        }
        const candidate = response.candidates?.[0];
        const parts = candidate?.content?.parts;
        if (parts != null && (!Array.isArray(parts) || parts.some((p) => !p || typeof p !== 'object'))) throw new Error('unreadable parts');
        const answer = Array.isArray(parts) && parts.length
            ? parts.filter((p) => p && !p.thought).map((p) => (typeof p.text === 'string' ? p.text : '')).join('')
            : String(response.text || '');
        const status = textStatus.gemini(response);
        return {
            custom_id: custom,
            ok: Boolean(candidate || typeof response.text === 'string' || response.promptFeedback?.blockReason),
            ...status, ...(status.incomplete ? { stop_reason: textStatus.stopReason.gemini(response) } : {}), output: { text: answer },
            usage: billedUsage(geminiUsage(response.usageMetadata || {})),
        };
    } catch {
        return { custom_id: custom, ok: false, error: { code: 'batch.item_unreadable', detail: 'the provider\'s answer for this request could not be read' } };
    }
}

function createGeminiAdapter({ baseUrl, apiKey, fetchImpl = globalThis.fetch, limits = {}, timeoutMs = 60000 } = {}) {
    const base = String(baseUrl || '').replace(/\/+$/, '');
    const maxItems = Number(limits.maxItems) > 0 ? Number(limits.maxItems) : 10000;
    const maxBytes = Number(limits.maxBytes) > 0 ? Number(limits.maxBytes) : 100 * 1024 * 1024;

    async function call(method, path, { body = null, raw = false, url = null } = {}) {
        if (!base) throw new BatchProviderError('this provider has no base URL for its batch API');
        const headers = { Accept: raw ? '*/*' : 'application/json' };
        if (apiKey) headers['x-goog-api-key'] = apiKey;
        if (body !== null) headers['Content-Type'] = 'application/json';
        let res;
        try {
            res = await fetchImpl(url || `${base}${path}`, {
                method, headers,
                ...(body !== null ? { body: JSON.stringify(body) } : {}),
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (err) {
            throw new BatchProviderError(`the provider's batch API is unreachable: ${err && err.message}`, { code: 'batch.provider_unreachable', status: 503 });
        }
        const text = await res.text().catch(() => '');
        if (!res.ok) {
            let detail = text.slice(0, 300);
            try { const j = JSON.parse(text); detail = (j && j.error && j.error.message) || detail; } catch { /* keep the text */ }
            throw new BatchProviderError(`the provider's batch API refused the request (${res.status}): ${detail}`, { code: 'batch.provider_refused', status: 502, upstreamStatus: res.status, retryAfter: res.headers?.get('Retry-After') });
        }
        if (raw) return text;
        try { return JSON.parse(text || '{}'); } catch { return {}; }
    }

    /** The file download host sits beside the API: https://host/v1beta -> https://host/download/v1beta. */
    function downloadUrl(file) {
        const u = new URL(base);
        const name = String(file).replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
        return `${u.origin}/download${u.pathname.replace(/\/+$/, '')}/${name}:download?alt=media`;
    }

    return {
        kind: 'gemini',
        limits: { maxItems, maxBytes, oneModelPerFile: true },
        completionWindow: COMPLETION_WINDOW,

        /** The requests, inline. */
        buildFile(items) {
            if (!Array.isArray(items) || !items.length) throw new BatchProviderError('a batch needs at least one request');
            if (items.length > maxItems) throw new BatchProviderError(`this provider takes at most ${maxItems} requests in one batch`, { code: 'batch.too_many_items', status: 422 });
            const requests = items.map((i) => ({ request: requestOf(i.body), metadata: { key: i.customId } }));
            const bytes = Buffer.byteLength(JSON.stringify(requests), 'utf8');
            if (bytes > maxBytes) throw new BatchProviderError(`this provider's limit is ${maxBytes} bytes and this batch is ${bytes}`, { code: 'batch.file_too_large', status: 422 });
            return { requests, bytes };
        },

        async submit({ items, completionWindow = COMPLETION_WINDOW, metadata = null } = {}) {
            const file = this.buildFile(items);
            const model = String(items[0].body.model || '').replace(/^models\//, '');
            if (!model) throw new BatchProviderError('this provider needs one model for the batch');
            const created = await call('POST', `/models/${encodeURIComponent(model)}:batchGenerateContent`, {
                body: { batch: { display_name: (metadata && metadata.display_name) || 'openvibe-batch', input_config: { requests: { requests: file.requests } } } },
            });
            const name = created && created.name;
            if (!name) throw new BatchProviderError('the provider did not name the batch');
            return { batchId: name, bytes: file.bytes, items: items.length };
        },

        async poll({ batchId } = {}) {
            const b = await call('GET', `/${String(batchId || '').replace(/^\//, '')}`);
            const state = String((b.metadata && b.metadata.state) || b.state || 'BATCH_STATE_UNSPECIFIED').toUpperCase();
            const output = outputOf(b);
            const file = output && typeof output.responsesFile === 'string' && output.responsesFile ? output.responsesFile : null;
            const answered = Boolean(file || inlinedOf(b).length);
            // Every terminal state is terminal here too. A cancelled or failed batch may still carry the
            // answers the provider finished (and charged for); the batcher settles those by item.
            let status = 'in_progress';
            if (/SUCCEEDED$/.test(state)) status = 'completed';
            else if (/CANCELLED$/.test(state)) status = 'cancelled';
            else if (/EXPIRED$/.test(state)) status = 'expired';
            else if (/FAILED$/.test(state) || (b.done && b.error)) status = 'failed';
            else if (b.done) status = 'completed';
            return { status, outputFileId: file || (answered || status === 'completed' ? 'inline' : null), errorFileId: null, raw: b };
        },

        async download({ fileId } = {}) {
            // Inline answers are read from the batch itself (parseResults' raw); a file is downloaded.
            if (!fileId || fileId === 'inline') return '';
            return call('GET', '', { raw: true, url: downloadUrl(fileId) });
        },

        /**
         * The answers, in the shape every adapter returns. Inline answers come back in the order of the
         * requests (order: the item ids as they were sent), so an answer without its key is matched by its
         * place; the responses file is matched by key only. One row that cannot be read fails its own item
         * and never the rows beside it.
         */
        parseResults(text, { raw = null, order = null } = {}) {
            const out = [];
            const inline = inlinedOf(raw);
            const byPlace = Array.isArray(order) && order.length === inline.length;
            inline.forEach((row, i) => out.push(resultOf(row, keyOf(row) ?? (byPlace && order[i] != null ? String(order[i]) : null))));
            for (const line of String(text || '').split('\n')) {
                if (!line.trim()) continue;
                let row;
                try { row = JSON.parse(line); } catch { continue; }
                out.push(resultOf(row, keyOf(row)));
            }
            return out.filter((r) => r.custom_id != null);
        },
    };
}

module.exports = { createGeminiAdapter, COMPLETION_WINDOW };
