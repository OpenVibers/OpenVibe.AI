'use strict';
/**
 * OpenAI-compatible adapter, ported from OpenVibe.Live (server/ai/llm.js _openaiBody/_callOpenAI
 * and server/ai/ai-provider.js transcribe). Covers OpenAI, OpenRouter, Groq, Together and
 * self-hosted llama.cpp / LM Studio / Ollama (OpenAI mode) — anything with the OpenAI REST shape:
 *
 *   chat and every text operation   POST {base}/chat/completions
 *   embed                           POST {base}/embeddings
 *   transcribe                      POST {base}/audio/transcriptions   (Whisper-style)
 *   image                           POST {base}/images/generations     (dall-e-*, gpt-image-1)
 *
 * A chat completion may carry a service tier (`serviceTier`, BA1): a Flex tier is slower and cheaper, and
 * the provider may refuse it. The answer's own service_tier comes back with the result, so the run is
 * priced on the tier that really answered.
 *
 * Structured output steps down json_schema -> json_object -> prose for gateways that lack it
 * (Live's behaviour); prose JSON is repaired by the engine.
 */
const textStatus = require('./text-status');
const fs = require('fs');
const path = require('path');
const { unreachable, AGENT, ProviderError, postJson, deadline, describeAbort, approxTokens, schemaInstruction, scrubKey, sanitize, token, upstreamError } = require('./common');
const { sseEvents, createAccumulator } = require('./stream');
const usageParser = require('./usage');
const effortPolicy = require('../effort/providers');
const { toStrict, fitAnswer } = require('./strict-schema');

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';
const TEXT_OPS = ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich'];

// Gemini 3.x and Google's -latest aliases think out of the same allowance too, also through Gemini's OpenAI-compatible
// endpoint (12-05: production's gemini provider is kind openai; max_tokens 32 came back finish 'length' with no text, so
// every vision test said "the provider answered with nothing").
// Some models write their reasoning into the answer itself (12-05: Gemma 4 through Gemini's OpenAI-compatible endpoint
// answered "<thought>The user wants to know…" before the answer). The thought block is not the answer; an answer cut off
// inside it is empty, so the empty-answer retry gives it room.
function withoutThoughts(text) {
    let t = String(text || '');
    if (!/<(thought|think|thinking)>/i.test(t)) return t;
    t = t.replace(/<(thought|think|thinking)>[\s\S]*?<\/\1>\s*/gi, '');
    return t.replace(/<(thought|think|thinking)>[\s\S]*$/i, '');
}

function isReasoningModel(m) { return /^(gpt-[56]|o\d)/i.test(m || '') || /^(models\/)?(gemini-([3-9]|.*-latest$)|gemma-[4-9])/i.test(m || ''); }
// DeepSeek's V4 models think before they answer, out of max_tokens (they take max_tokens, not max_completion_tokens; the
// router adds the model's registry reserve to it). 12-13: The Rundown's segments (1400 + the 1536 reserve) still came back
// empty 43 times a day after ~11 s of thinking, and each fell through to Claude Opus ($0.72 a day, most of the global
// cap). An empty answer cut off at the cap is asked once more with more room, as the other reasoning models are.
function thinksInMaxTokens(m) { return /^deepseek-(flash|reasoner|v4)/i.test(m || ''); }

/** The thinking room a reasoning model gets on top of the answer's own allowance. */
let lastEmptyLog = 0;
/** At most one line a minute about empty answers (they came by the thousand when it went wrong). */
function emptyLog(line) { const now = Date.now(); if (now - lastEmptyLog > 60000) { lastEmptyLog = now; console.warn(line); } }
const REASONING_HEADROOM = 4096;
const GEMINI_HOST = /(^|\/\/)generativelanguage\.googleapis\.com/i;
const GEMINI_IMAGE = /^(models\/)?gemini-[\w.-]*image/i;
const GEMINI_ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
/** The aspect ratio Gemini takes nearest to a WIDTHxHEIGHT size, or null for none. */
function geminiAspect(size) {
    const m = /^(\d{2,5})x(\d{2,5})$/.exec(String(size || ''));
    if (!m) return null;
    const want = Number(m[1]) / Number(m[2]);
    let best = null;
    for (const a of GEMINI_ASPECTS) {
        const [w, h] = a.split(':').map(Number);
        const d = Math.abs(Math.log((w / h) / want));
        if (!best || d < best.d) best = { a, d };
    }
    return best.a;
}

/** A strict answer brought back to the caller's loose schema: optional nulls out, limits applied (./strict-schema.js). */
function fitted(text, schema) {
    try { return JSON.stringify(fitAnswer(JSON.parse(text), schema)); } catch { return text; }
}

/**
 * The provider routing object of an OpenRouter offer (2026-11-10): only the fields OpenRouter documents,
 * copied from the model offer's own settings. It lets an offer pin one endpoint exactly (only/order, no
 * fallback) or rank by price under a cap, with data collection denied and a quantization filter.
 */
const ROUTING_KEYS = ['order', 'only', 'ignore', 'allow_fallbacks', 'sort', 'max_price', 'data_collection', 'quantizations', 'zdr', 'require_parameters', 'preferred_min_throughput', 'preferred_max_latency', 'enforce_distillable_text'];
function providerRouting(routing) {
    if (!routing || typeof routing !== 'object' || Array.isArray(routing)) return null;
    const out = {};
    for (const key of ROUTING_KEYS) if (routing[key] !== undefined && routing[key] !== null) out[key] = routing[key];
    return Object.keys(out).length ? out : null;
}

/**
 * The routing settings a call must carry or not be made: what keeps a prompt from an upstream (zdr, data_collection
 * deny, only, ignore, no fallbacks past the order) and what caps its price (max_price). The rest (sort, order with
 * fallbacks, quantizations, latency and throughput, require_parameters, distillable text) is a preference.
 */
function bindingRouting(routing) {
    if (!routing) return false;
    const listed = (v) => Array.isArray(v) ? v.length > 0 : v != null && v !== '';
    return routing.zdr === true || String(routing.data_collection || '').toLowerCase() === 'deny'
        || listed(routing.only) || listed(routing.ignore) || routing.allow_fallbacks === false
        || (routing.max_price != null && !(typeof routing.max_price === 'object' && !Array.isArray(routing.max_price) && !Object.keys(routing.max_price).length));
}

/** The most a capped attempt may write, thinking included (req.hardMaxTokens, set by the pool from a spend cap), or null. */
function hardLimit(req) { const n = Number(req && req.hardMaxTokens); return Number.isSafeInteger(n) && n >= 1 ? n : null; }

function buildBody(req, jsonMode) {
    const { model, system, messages, image, json, maxTokens, temperature, cacheKey, baseUrl, serviceTier, routing } = req;
    const msgs = [];
    // Stepped down from json_schema: the schema travels in the instructions instead.
    const hint = json && jsonMode !== 'schema' && jsonMode !== 'strict' ? schemaInstruction(json) : '';
    const sysText = [...(system || []).map(x => x.text), hint].filter(Boolean).join('\n\n');
    if (sysText) msgs.push({ role: 'system', content: sysText });
    messages.forEach((m, i) => {
        const last = i === messages.length - 1;
        if (last && image && m.role === 'user') {
            const parts = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }];
            msgs.push({ role: 'user', content: [...parts, { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.base64}` } }] });
        } else msgs.push({ role: m.role, content: Array.isArray(m.content) ? m.content : String(m.content || '') });
    });
    const body = { model, messages: msgs };
    // A spend cap's hard limit (providers/spend-cap.js) is all the model may write, its thinking included: no room on top.
    const hard = hardLimit(req);
    if (isReasoningModel(model)) {
        // A reasoning model thinks out of the same allowance it answers from. 512 tokens of headroom left nothing to
        // answer with on a longer prompt (2026-11-10 to 11-13: gpt-5-nano answered "ok" with no text on ~80% of the
        // background routes' calls). The allowance is a cap: only the tokens used are billed.
        body.max_completion_tokens = hard || Math.max(maxTokens, 256) + (req.thinkRoom || REASONING_HEADROOM);
        // Gemma thinks without a level: Gemini answers 400 "Thinking level is not supported" (12-05).
        if (!/^(models\/)?gemma-/i.test(model)) body.reasoning_effort = req.retryEffort || (/^gpt-5/i.test(model) ? 'minimal' : 'low');
    } else {
        body.max_tokens = hard || (thinksInMaxTokens(model) && req.thinkRoom && maxTokens ? maxTokens + req.thinkRoom : maxTokens);
        if (temperature != null) body.temperature = temperature;
    }
    // 'strict': a loose schema (strict: false) converted so the answer is decoded against it (./strict-schema.js); a
    // small model only reading a loose schema answered with the schema itself (2026-11-15).
    const strictSchema = json && jsonMode === 'strict' ? toStrict(json.schema) : null;
    if (strictSchema) body.response_format = { type: 'json_schema', json_schema: { name: json.name || 'result', schema: strictSchema, strict: true } };
    else if (json && (jsonMode === 'schema' || jsonMode === 'strict')) body.response_format = { type: 'json_schema', json_schema: { name: json.name || 'result', schema: json.schema, strict: json.strict !== false } };
    else if (json && jsonMode === 'object') body.response_format = { type: 'json_object' };
    if (cacheKey && /api\.openai\.com/i.test(baseUrl)) body.prompt_cache_key = String(cacheKey).slice(0, 64);
    // The service tier (BA1): a Flex tier is slower and cheaper, and the provider may refuse it. The tier
    // travels in the request; the answer says which tier it really ran on (the pool prices that one).
    if (serviceTier) body.service_tier = String(serviceTier);
    const provider = providerRouting(routing);
    if (provider) body.provider = provider;
    if (routing && routing.service_tier && !body.service_tier) body.service_tier = String(routing.service_tier);
    return effortPolicy.apply(body, req, { kind: 'openai', key: 'openai' });
}

/**
 * The Chat Completions body of a complete operation (ai.complete), for a provider batch request too:
 * the caller's own request with the routed model, a reasoning model's allowance, and the Flex tier.
 */
function buildCompleteBody(req = {}) {
    const { model, openai = {}, maxTokens, temperature, serviceTier, routing } = req;
    const o = openai || {};
    const body = { model, messages: o.messages };
    for (const k of ['tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'stop', 'seed', 'top_p', 'presence_penalty', 'frequency_penalty']) {
        if (o[k] !== undefined && o[k] !== null) body[k] = o[k];
    }
    if (isReasoningModel(model)) {
        // max_tokens is the answer the caller wants; a reasoning model thinks first, out of the same allowance. The same
        // room and effort as chat() (buildBody): 1024 tokens of room and low effort left gpt-5-nano no text on a picture
        // with a long question (2026-11-17: every Vision UI review answered "length" with 0 characters, even at 2000).
        // A caller's own effort still wins (effortPolicy.apply below); with tools, low, as before.
        if (hardLimit(req)) body.max_completion_tokens = hardLimit(req);
        else if (maxTokens) body.max_completion_tokens = Math.max(maxTokens, 256) + (req.thinkRoom || REASONING_HEADROOM);
        if (!/^(models\/)?gemma-/i.test(model)) body.reasoning_effort = req.retryEffort || (/^gpt-5/i.test(model) && !body.tools ? 'minimal' : 'low');
        for (const k of ['top_p', 'presence_penalty', 'frequency_penalty']) delete body[k];
    } else {
        if (hardLimit(req)) body.max_tokens = hardLimit(req);
        else if (maxTokens) body.max_tokens = thinksInMaxTokens(model) && req.thinkRoom ? maxTokens + req.thinkRoom : maxTokens;
        if (temperature != null) body.temperature = temperature;
    }
    if (serviceTier) body.service_tier = String(serviceTier);
    const provider = providerRouting(routing);
    if (provider) body.provider = provider;
    if (routing && routing.service_tier && !body.service_tier) body.service_tier = String(routing.service_tier);
    return effortPolicy.apply(body, req, { kind: 'openai', key: 'openai' });
}

function createOpenAiProvider(record, { apiKey = '', fetchImpl = globalThis.fetch } = {}) {
    const baseUrl = String(record.base_url || DEFAULT_BASE_URL).replace(/\/+$/, '');
    // A local llama.cpp process serves one model, so the embedding endpoint may live on another local
    // server (AI_LOCAL_EMBED_URL, seeded as metadata.embed_url). Every other operation stays on base_url.
    const embedBaseUrl = String((record.metadata && record.metadata.embed_url) || baseUrl).replace(/\/+$/, '');
    const headers = () => ({ 'User-Agent': AGENT, ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) });
    const caps = new Set(record.capabilities && record.capabilities.length ? record.capabilities : [...TEXT_OPS, 'json', 'vision', 'embed', 'transcribe', 'image']);

    const noSchema = new Map();   // model (optionally scoped) -> the JSON mode it answered in after refusing json_schema ('object' or null)
    // The provider's own routing (plan 3.3, 12-09): an account-wide promise such as OpenRouter's { zdr: true,
    // data_collection: 'deny' } goes with every call. An offer's routing adds to it but never turns zero retention or
    // 'deny' off, so a provider whose data_policy says retention none because of it stays true to it on every call.
    const recordRouting = providerRouting(record.metadata && record.metadata.routing);
    const routed = (req) => {
        if (!recordRouting) return req;
        const merged = { ...recordRouting, ...(req.routing && typeof req.routing === 'object' && !Array.isArray(req.routing) ? req.routing : {}) };
        if (recordRouting.zdr === true) merged.zdr = true;
        if (recordRouting.data_collection === 'deny') merged.data_collection = 'deny';
        return { ...req, routing: merged };
    };
    // The same routing on the endpoints that do not build a chat body: an embedding or a picture on a gateway goes to
    // the providers it picks just as a chat does (server/exchange/privacy.js labels the record by this routing).
    const withRouting = (body) => (recordRouting ? { ...body, provider: { ...recordRouting } } : body);

    async function chat(req) {
        // A loose schema goes strict first; refused, it goes as the caller wrote it, then json_object, then prose. A
        // model that refused json_schema altogether starts where it last answered, so a gateway without structured
        // output (DeepSeek's API) costs no refused request after the first.
        let jsonMode = req.json ? (req.json.strict === false && toStrict(req.json.schema) ? 'strict' : 'schema') : null;
        const fallbackKey = req.json?.fallbackScope ? JSON.stringify([req.model, req.json.fallbackScope]) : req.model;
        if (jsonMode && noSchema.has(fallbackKey)) jsonMode = noSchema.get(fallbackKey);
        let refused = false;
        for (let attempt = 0; attempt < 4; attempt++) {
            const body = buildBody(routed({ ...req, baseUrl }), jsonMode);
            try {
                const j = await postJson(`${baseUrl}/chat/completions`, headers(), body, { signal: req.signal, timeoutMs: req.timeoutMs, fetchImpl });
                const msg = j.choices && j.choices[0] && j.choices[0].message;
                const text = withoutThoughts(msg && typeof msg.content === 'string' ? msg.content : '').trim();
                const finish = j.choices && j.choices[0] && j.choices[0].finish_reason;
                // A hard limit was paid for once: no second ask with more room (the pool's next offer answers instead).
                if (req.retryEmpty !== false && !text && (isReasoningModel(req.model) || thinksInMaxTokens(req.model)) && !req.thinkRoom && !hardLimit(req)) {
                    // Nothing to show: say why once, then give the model room to finish its thinking and answer.
                    const reasoning = (j.usage && j.usage.completion_tokens_details && j.usage.completion_tokens_details.reasoning_tokens) || 0;
                    emptyLog(`[ai] ${req.model}: an empty answer (finish ${finish || '?'}, ${reasoning} reasoning of ${(j.usage && j.usage.completion_tokens) || 0} completion tokens); trying once with more room`);
                    // The empty answer was billed too: its tokens go with the second one's, on its answer or its error.
                    if (finish === 'length' || reasoning > 0) return usageParser.withFirst(usageParser.openAiCompatibleUsage(j.usage || {}, { baseUrl }), () => chat({ ...req, thinkRoom: REASONING_HEADROOM * 3, retryEffort: 'low' }));
                }
                if (refused && jsonMode !== 'strict' && jsonMode !== 'schema' && req.model && noSchema.size < 500) noSchema.set(fallbackKey, jsonMode);
                return { ...textStatus.openAi(j.choices?.[0]), text: jsonMode === 'strict' ? fitted(text, req.json.schema) : text, json: null, finishReason: finish, reportedModel: j.model, model: j.model || req.model, serviceTier: j.service_tier || null, usage: usageParser.openAiCompatibleUsage(j.usage || {}, { baseUrl }) };
            } catch (e) {
                // Gateways without structured-output support: schema -> json_object -> prose.
                if (e instanceof ProviderError && e.status === 400 && jsonMode && /response_format|json_schema|schema|strict/i.test(e.message)) {
                    jsonMode = jsonMode === 'strict' ? 'schema' : jsonMode === 'schema' ? 'object' : null;
                    refused = true;
                    continue;
                }
                throw e;
            }
        }
        throw new ProviderError('structured output unsupported', { code: 'provider.unsupported' });
    }

    async function embed(req) {
        const j = await postJson(`${embedBaseUrl}/embeddings`, headers(), withRouting({ model: req.model, input: req.input }), { signal: req.signal, timeoutMs: req.timeoutMs, fetchImpl });
        const vectors = (j.data || []).sort((a, b) => a.index - b.index).map(d => d.embedding);
        const u = j.usage || {};
        return { vectors, model: j.model || req.model, usage: { input: u.prompt_tokens || u.total_tokens || 0, output: 0, cached: 0 } };
    }

    async function transcribe(req) {
        if (!req.filePath || !fs.existsSync(req.filePath)) throw new ProviderError('transcription audio file missing', { code: 'provider.input' });
        if (!req.model) throw new ProviderError('transcription model is not configured', { code: 'provider.model' });
        // An audio upload has no place for the provider's routing. A record whose routing binds who may see the
        // recording or what it may cost (bindingRouting: zdr, deny, only, ignore, no fallbacks, a price ceiling) is not
        // sent it without that; the router moves on to the next offer. A preference alone (sort, latency, throughput,
        // quantization) is not a promise, so a provider with only that still transcribes, as before.
        if (bindingRouting(recordRouting)) throw new ProviderError('the provider\'s routing cannot go with an audio upload', { code: 'provider.unsupported' });
        const form = new FormData();
        form.append('file', new Blob([fs.readFileSync(req.filePath)], { type: 'audio/wav' }), path.basename(req.filePath));
        form.append('model', req.model);
        form.append('response_format', 'verbose_json');
        if (req.language && req.language !== 'auto') form.append('language', req.language);
        if (req.prompt) form.append('prompt', String(req.prompt).slice(0, 1000));
        if (req.temperature != null) form.append('temperature', String(req.temperature));
        let res;
        try {
            res = await fetchImpl(`${baseUrl}/audio/transcriptions`, { method: 'POST', headers: headers(), body: form, signal: deadline(req.signal, req.timeoutMs) });
        } catch (err) {
            throw describeAbort(err, req.signal, req.timeoutMs) || unreachable(err, undefined, apiKey);
        }
        const raw = await res.text();
        // The upstream's words are sanitized before they are cut (a key cut at 300 characters would no longer match), and
        // withheld when they cannot be (common.js sanitize).
        if (!res.ok) throw new ProviderError(`Transcribe HTTP ${res.status}: ${sanitize(raw, apiKey, 300) ?? '[redacted]'}`, { status: res.status, code: 'provider.http' });
        // verbose_json has segments; some providers still answer plain text.
        try {
            const j = JSON.parse(raw);
            if (!j || typeof j !== 'object' || (typeof j.text !== 'string' && typeof j.transcript !== 'string'))
                throw new ProviderError('transcription response has no text field', { code: 'provider.output' });
            const segments = Array.isArray(j.segments) ? j.segments.map(s => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || '').trim() })) : [];
            return { text: String(j.text || j.transcript || '').trim(), segments, model: req.model, usage: { input: 0, output: 0, cached: 0 } };
        } catch (err) {
            if (err instanceof ProviderError) throw err;
            return { text: String(raw || '').trim(), segments: [], model: req.model, usage: { input: 0, output: 0, cached: 0 } };
        }
    }

    // OpenAI Images API: metered per image (usage.output = images returned), never per token.
    // dall-e-* answers a URL unless asked for b64_json; gpt-image-1 answers base64 already; dall-e-3 takes only n=1.
    async function images(req) {
        const model = req.model;
        if (!model) throw new ProviderError('image model is not configured', { code: 'provider.model' });
        if (GEMINI_HOST.test(baseUrl) && GEMINI_IMAGE.test(model)) return await geminiImages(req, model);
        const body = { model, prompt: String(req.prompt || ''), n: Math.max(1, Math.min(Number(req.n) || 1, /^dall-e-3/i.test(model) ? 1 : 4)) };
        if (req.size) body.size = String(req.size);
        if (!/^gpt-image-1/i.test(model)) body.response_format = 'b64_json';
        const j = await postJson(`${baseUrl}/images/generations`, headers(), withRouting(body), { signal: req.signal, timeoutMs: req.timeoutMs, fetchImpl });
        const list = (Array.isArray(j.data) ? j.data : []).filter(d => d && (d.b64_json || d.url))
            .map(d => ({ b64: d.b64_json || null, url: d.url || null, revised_prompt: d.revised_prompt || null }));
        if (!list.length) throw new ProviderError('image response has no data', { code: 'provider.output' });
        return { images: list, model: j.model || model, usage: { input: 0, output: list.length, cached: 0 } };
    }

    /**
     * Gemini's image models (12-13: gemini-2.5-flash-image, gemini-3.1-flash-image …) answer only on Gemini's own
     * generateContent, never on its OpenAI-compatible images endpoint (Imagen, which did, was shut down on 2026-08-17).
     * One call a picture; the size becomes the nearest aspect ratio Gemini takes. A refusal says it was blocked.
     */
    async function geminiImages(req, model) {
        const root = baseUrl.replace(/\/openai$/i, '');
        const name = String(model).replace(/^models\//, '');
        const aspect = geminiAspect(req.size);
        const body = { contents: [{ role: 'user', parts: [{ text: String(req.prompt || '') }] }],
            generationConfig: { responseModalities: ['IMAGE'], ...(aspect ? { imageConfig: { aspectRatio: aspect } } : {}) } };
        const n = Math.max(1, Math.min(Number(req.n) || 1, 4));
        const out = [];
        let why = null;
        for (let i = 0; i < n; i += 1) {
            const j = await postJson(`${root}/models/${encodeURIComponent(name)}:generateContent`,
                { 'User-Agent': AGENT, ...(apiKey ? { 'x-goog-api-key': apiKey } : {}) }, body, { signal: req.signal, timeoutMs: req.timeoutMs, fetchImpl });
            const cand = (j && Array.isArray(j.candidates) && j.candidates[0]) || null;
            for (const part of (cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [])) {
                const d = part && (part.inlineData || part.inline_data);
                if (d && d.data) out.push({ b64: d.data, url: null, revised_prompt: null });
            }
            const blocked = (j && j.promptFeedback && j.promptFeedback.blockReason) || (cand && /SAFETY|PROHIBITED|BLOCK/i.test(String(cand.finishReason || '')) ? cand.finishReason : null);
            // The sentence is ours; the reason in it is Gemini's, kept only as its short machine word (SAFETY, OTHER …).
            const reason = blocked ? token(blocked, apiKey) : null;
            if (blocked) why = `the picture was blocked by Gemini's safety rules${reason ? ` (${reason})` : ''}`;
        }
        if (!out.length) throw new ProviderError(why || 'image response has no picture', { code: why ? 'provider.refused' : 'provider.output' });
        return { images: out, model: name, usage: { input: 0, output: out.length, cached: 0 } };
    }

    /**
     * complete (the OpenAI-compatible endpoint, /v1/chat/completions): the caller's Chat Completions request as they
     * wrote it (messages with tool calls and tool results, tools, tool_choice, response_format, stop, seed), sent to
     * this upstream with the routed model. A reasoning model takes max_completion_tokens (with room to think), low
     * reasoning effort and its default temperature.
     * → { completion, text, model, usage }
     */
    async function complete(req) {
        const o = req.openai || {};
        const body = buildCompleteBody(routed({ ...req, openai: o }));
        if (!req.physical && typeof req.onDelta === 'function') return await completeStreaming(body, req);
        const j = await postJson(`${baseUrl}/chat/completions`, headers(), body, { signal: req.signal, timeoutMs: req.timeoutMs, fetchImpl, physical: req.physical });
        if (!Array.isArray(j.choices) || !j.choices.length) throw new ProviderError('completion has no choices', { code: 'provider.output' });
        const msg = j.choices[0].message || {};
        const u = j.usage || {};
        // A reasoning model that thought until the cap and said nothing: once more, with room to finish (as chat() does).
        const said = typeof msg.content === 'string' ? msg.content.trim() : '';
        if (!said && !(Array.isArray(msg.tool_calls) && msg.tool_calls.length) && j.choices[0].finish_reason === 'length' && !req.thinkRoom
            && ((isReasoningModel(req.model) && body.max_completion_tokens) || (thinksInMaxTokens(req.model) && body.max_tokens))) {
            const reasoning = (u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens) || 0;
            emptyLog(`[ai] ${req.model}: an empty completion (finish length, ${reasoning} reasoning of ${u.completion_tokens || 0} completion tokens); trying once with more room`);
            return complete({ ...req, thinkRoom: REASONING_HEADROOM * 3, retryEffort: 'low' });
        }
        return {
            completion: { choices: j.choices, system_fingerprint: j.system_fingerprint || null },
            text: typeof msg.content === 'string' ? msg.content : '',
            model: j.model || req.model,
            serviceTier: j.service_tier || null,
            usage: usageParser.openAiCompatibleUsage(u, { baseUrl }),
        };
    }

    /**
     * complete with stream: true: each upstream chunk's choices go to req.onDelta as they arrive, and the answer is put
     * back together (content joined, tool calls assembled) so the run ends with the same completion as without
     * streaming. Usage comes from the final chunk (stream_options.include_usage); an upstream that sends none is
     * estimated from the text.
     */
    async function completeStreaming(body, req) {
        let res;
        try {
            res = await fetchImpl(`${baseUrl}/chat/completions`, {
                method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream', ...headers() },
                body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
                signal: deadline(req.signal, req.timeoutMs), stream: true,
            });
        } catch (err) {
            throw describeAbort(err, req.signal, req.timeoutMs) || unreachable(err, undefined, apiKey);
        }
        // A refusal before the stream began: the same error (status, code, redacted message and body) as postJson's.
        if (!res.ok) throw upstreamError(res.status, await res.text().catch(() => ''), apiKey);
        const acc = createAccumulator();
        let usage = null;
        let model = req.model;
        let fingerprint = null;
        try {
            for await (const chunk of sseEvents(res.body)) {
                // An error event in the stream is the provider's refusal like any other: classed from its raw words,
                // kept sanitized and typed (no HTTP status: the stream had already begun with 200).
                if (chunk.error) throw upstreamError(null, JSON.stringify({ error: chunk.error }), apiKey);
                if (chunk.model) model = chunk.model;
                if (chunk.system_fingerprint) fingerprint = chunk.system_fingerprint;
                if (chunk.usage) usage = chunk.usage;
                for (const c of chunk.choices || []) {
                    acc.add(c);
                    req.onDelta({ index: Number(c.index) || 0, delta: c.delta || {}, finish_reason: c.finish_reason || null, model });
                }
            }
        } catch (err) {
            if (err instanceof ProviderError) throw err;
            throw describeAbort(err, req.signal, req.timeoutMs) || new ProviderError(`the stream broke: ${sanitize(err && err.message, apiKey, 300) ?? '[redacted]'}`, { code: 'provider.unreachable' });
        }
        const choices = acc.result();
        if (!choices.length) throw new ProviderError('completion has no choices', { code: 'provider.output' });
        const first = choices[0].message;
        const u = usage || {};
        const estimated = !usage;
        const inTok = estimated ? (body.messages || []).reduce((n, m) => n + approxTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')), 0) : (u.prompt_tokens || 0);
        const outTok = estimated ? approxTokens(`${first.content || ''}${JSON.stringify(first.tool_calls || '')}`) : (u.completion_tokens || 0);
        return {
            completion: { choices, system_fingerprint: fingerprint },
            text: typeof first.content === 'string' ? first.content : '',
            model,
            usage: { ...usageParser.openAiCompatibleUsage(estimated ? { prompt_tokens: inTok, completion_tokens: outTok } : u, { baseUrl }), ...(estimated ? { estimated: true } : {}) },
        };
    }

    // The upstream's words are sanitized where they enter an error (postJson, transcribe, the stream). This is the last
    // net for any operation, the same as the Responses adapter's: an error that does not hold the key (everything the
    // app writes itself) comes out as the very same object; one that does fails closed (common.js scrubKey).
    const keyless = (fn) => async (req) => {
        try { return await fn(req); } catch (e) { throw scrubKey(e, apiKey); }
    };
    const adapter = {
        key: record.key,
        kind: 'openai',
        // complete is the chat endpoint as the caller wrote it: any upstream that chats completes; tools are declared.
        supports: (feature) => caps.has(feature) || (feature === 'complete' && caps.has('chat')),
        chat: keyless(chat),
        complete: keyless(complete),
        embed: keyless(embed),
        transcribe: keyless(transcribe),
        image: keyless(images),
    };
    for (const op of TEXT_OPS) if (op !== 'chat') adapter[op] = adapter.chat;   // the engine shapes the prompt per operation
    return effortPolicy.wrapAdapter(adapter, { ...record, base_url: baseUrl });
}

module.exports = {
    hardLimit, createOpenAiProvider, buildBody, buildCompleteBody, fitted, withoutThoughts, geminiAspect, DEFAULT_BASE_URL };
