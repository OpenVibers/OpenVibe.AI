'use strict';
// The model a Gemini call uses when nothing names one: Google's own alias for its newest Flash (12-05 it answers as
// Gemini 3.8 Flash). A fixed name went stale: Google refuses gemini-2.5-flash to new accounts, and a new key answered
// 404 on every vision call. The alias moves with Google's releases, so a default never has to be edited again.
const DEFAULT_MODEL = 'gemini-flash-latest';
// Thinking room added to a caller's maxTokens on models that think (by thinking level).
const THINK_HEADROOM = { minimal: 512, low: 1024, medium: 4096, high: 8192 };
/**
 * Google Gemini's own API (the native generateContent endpoint), for a provider of kind 'gemini'.
 *
 *   POST {base}/models/{model}:generateContent?key=API_KEY
 *        { contents: [{ role, parts }], systemInstruction, generationConfig }
 *     -> { candidates: [{ content: { parts: [{ text }] } }], usageMetadata, modelVersion }
 *
 * The usage is read from usageMetadata (server/providers/usage.js): promptTokenCount includes
 * cachedContentTokenCount, and thoughtsTokenCount is the thinking. Gemini's OpenAI-compatible endpoint
 * (kind 'openai') does not report the cached tokens, which is why this adapter exists.
 */
const { ProviderError, postJson, schemaInstruction } = require('./common');
const usage = require('./usage');

const effortPolicy = require('../effort/providers');
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const TEXT_OPS = ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich'];

/** The canonical request as Gemini's contents: { role, parts }. */
function contentsOf({ system, messages, image }) {
    const out = [];
    for (const m of messages || []) {
        const role = m.role === 'assistant' ? 'model' : 'user';
        const parts = [];
        if (typeof m.content === 'string') parts.push({ text: m.content });
        else if (Array.isArray(m.content)) for (const p of m.content) if (p && p.type === 'text') parts.push({ text: String(p.text || '') });
        const last = m === (messages || [])[messages.length - 1];
        if (last && image && m.role === 'user') parts.push({ inline_data: { mime_type: image.mediaType, data: image.base64 } });
        if (parts.length) out.push({ role, parts });
    }
    return out;
}

function createGeminiProvider(record, { apiKey = '', fetchImpl = globalThis.fetch } = {}) {
    const baseUrl = String(record.base_url || DEFAULT_BASE_URL).replace(/\/+$/, '');
    const model = (req) => String((req && req.model) || record.default_model || DEFAULT_MODEL).replace(/^models\//, '');
    const caps = new Set(record.capabilities && record.capabilities.length ? record.capabilities : [...TEXT_OPS, 'json', 'vision']);

    async function generate(req) {
        const sysText = ((req.system || []).map((x) => x.text).join('\n'));
        const body = { contents: contentsOf(req) };
        if (sysText) body.systemInstruction = { parts: [{ text: sysText }] };
        const generationConfig = {};
        if (req.maxTokens) generationConfig.maxOutputTokens = req.maxTokens;
        if (req.temperature != null) generationConfig.temperature = req.temperature;
        if (req.json) {
            generationConfig.responseMimeType = 'application/json';
            generationConfig.responseSchema = req.json.schema;
        }
        if (Object.keys(generationConfig).length) body.generationConfig = generationConfig;
        effortPolicy.apply(body, req, { kind: 'gemini' });
        // Gemini 3.x (and the -latest aliases) count their thinking against maxOutputTokens: a short limit was spent
        // thinking and the answer came back empty (12-05: 64 tokens, 61 of them thoughts, "the provider answered with
        // nothing" on every vision test). The caller's limit is for the answer, so thinking gets headroom on top.
        const thinks = /^gemini-([34]|.*-latest$)/.test(model(req));
        // A spend cap's hard limit (req.hardMaxTokens) is all it may write, thinking included: no room on top, no second ask.
        const hard = Number.isSafeInteger(Number(req.hardMaxTokens)) && Number(req.hardMaxTokens) >= 1 ? Number(req.hardMaxTokens) : null;
        if (hard) { body.generationConfig = body.generationConfig || {}; body.generationConfig.maxOutputTokens = Math.min(hard, Number(body.generationConfig.maxOutputTokens) || hard); }
        if (thinks && req.maxTokens && !hard) {
            const level = String((((body.generationConfig || {}).thinkingConfig || {}).thinkingLevel) || '').toLowerCase();
            body.generationConfig = body.generationConfig || {};
            if (!level) body.generationConfig.thinkingConfig = { ...(body.generationConfig.thinkingConfig || {}), thinkingLevel: 'LOW' };
            body.generationConfig.maxOutputTokens = req.maxTokens + (THINK_HEADROOM[level] || THINK_HEADROOM.low);
        }
        const url = `${baseUrl}/models/${encodeURIComponent(model(req))}:generateContent`;
        const headers = apiKey ? { 'x-goog-api-key': apiKey } : {};
        let j = await postJson(url, headers, body, { signal: req.signal, timeoutMs: req.timeoutMs, fetchImpl });
        const textOf = (x) => (((x.candidates && x.candidates[0] && x.candidates[0].content && x.candidates[0].content.parts) || [])
            .map((p) => p && p.text ? p.text : '').join('').trim());
        // Still cut off before any answer: once more with four times the room.
        // The cut-off answer was billed too: its tokens go with the second one's.
        let first = null;
        if (!hard && !textOf(j) && thinks && j.candidates && j.candidates[0] && j.candidates[0].finishReason === 'MAX_TOKENS' && body.generationConfig && body.generationConfig.maxOutputTokens) {
            first = usage.geminiUsage(j.usageMetadata || {});
            body.generationConfig.maxOutputTokens *= 4;
            try { j = await postJson(url, headers, body, { signal: req.signal, timeoutMs: req.timeoutMs, fetchImpl }); } catch (e) {
                if (e && typeof e === 'object') e.usageSoFar = usage.addUsage(first, e.usageSoFar);
                throw e;
            }
        }
        const text = textOf(j);
        const u = usage.addUsage(first, usage.geminiUsage(j.usageMetadata || {}));
        return { text, json: null, model: j.modelVersion || model(req), usage: u };
    }

    const chat = async (req) => {
        const r = await generate(req);
        if (!req.json) return r;
        let json = null;
        try { json = JSON.parse(r.text); } catch { json = null; }
        return { ...r, json };
    };

    const adapter = {
        key: record.key,
        kind: 'gemini',
        supports: (feature) => caps.has(feature),
        chat,
        generate,
    };
    for (const op of TEXT_OPS) if (op !== 'chat') adapter[op] = chat;
    return effortPolicy.wrapAdapter(adapter, { ...record, base_url: baseUrl });
}

module.exports = { createGeminiProvider, DEFAULT_BASE_URL };
