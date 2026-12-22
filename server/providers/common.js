'use strict';
/**
 * Transport helpers shared by the HTTP provider adapters (ported from OpenVibe.Live
 * server/ai/llm.js): JSON POST with a hard timeout and cancellation, an error type that keeps the
 * HTTP status, the transient-failure test used for the one retry, and the token estimate for
 * self-hosted servers that omit usage.
 */

class ProviderError extends Error {
    constructor(message, { status = null, code = 'provider.error', body = null } = {}) {
        super(message);
        this.status = status;
        this.code = code;
        this.body = body;
    }
}

/** An AbortSignal that fires on the caller's signal OR after timeoutMs. */
function deadline(signal, timeoutMs) {
    const t = AbortSignal.timeout(Math.max(1, timeoutMs));
    return signal ? AbortSignal.any([signal, t]) : t;
}

function describeAbort(err, signal, timeoutMs) {
    if (signal && signal.aborted) return new ProviderError('cancelled', { code: 'provider.cancelled' });
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) return new ProviderError(`no response within ${Math.round(timeoutMs / 1000)}s`, { code: 'provider.timeout' });
    return null;
}

/** Who is asking. Node's own "node" is refused by some (Featherless answers it 404 "Gone." with a good key, 2026-12-07). */
const AGENT = 'OpenVibe.AI/0.1 (+https://ai.openvibe.services)';

/**
 * Upstream text is the provider's, and a provider can echo the key it was sent (an "Incorrect API key provided: sk-…"
 * refusal, a gateway's raw error page, a streamed error): it is redacted where it enters an error, before it is cut to
 * length (a key cut in half no longer matches) and before anything logs it. Only the provider's own words are touched:
 * an error the adapter writes itself ("the picture was blocked by Gemini's safety rules") is never rewritten. A secret
 * of eight characters or more is replaced wherever it appears; a shorter one (a test's made-up key) only where it
 * stands alone, so it cannot eat into the words that classify the failure (auth, balance, rate limit, gone).
 */
const REDACTED = '[redacted]';
const AUTH_HEADER = /^(authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key)$/i;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The credentials a request carries in its headers: the values of its auth headers, without the scheme. */
function secretsOf(headers) {
    const out = [];
    for (const [name, value] of Object.entries(headers || {})) {
        if (!AUTH_HEADER.test(name) || value == null) continue;
        const v = String(value).replace(/^(bearer|basic|token|key)\s+/i, '').trim();
        if (v) out.push(v);
    }
    return out;
}

function secretList(secrets) {
    const list = (Array.isArray(secrets) ? secrets : [secrets]).filter(x => x != null && String(x) !== '').map(String);
    return [...new Set(list)].sort((a, b) => b.length - a.length);   // the longest first: one secret inside another
}

/** The text with every secret replaced by [redacted]. */
function redact(text, secrets) {
    let t = String(text == null ? '' : text);
    for (const secret of secretList(secrets)) {
        if (!t.includes(secret)) continue;
        t = secret.length >= 8 ? t.split(secret).join(REDACTED)
            : t.replace(new RegExp(`(?<![A-Za-z0-9_-])${escapeRe(secret)}(?![A-Za-z0-9_-])`, 'g'), REDACTED);
    }
    return t;
}

/** A parsed upstream body with every secret redacted in its strings (names and values); its shape and types are kept. */
function redactDeep(value, secrets, depth = 0) {
    if (typeof value === 'string') return redact(value, secrets);
    if (!value || typeof value !== 'object' || depth > 20) return value;
    if (Array.isArray(value)) return value.map(v => redactDeep(v, secrets, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(value)) out[redact(k, secrets)] = redactDeep(v, secrets, depth + 1);
    return out;
}

/**
 * The error for an upstream's non-2xx answer: its status and code come from the HTTP status (so retry and failure
 * classification are unchanged), its message and saved body from the upstream's words, redacted before they are cut.
 */
function upstreamError(status, text, secrets) {
    let j = {};
    try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
    if (!j || typeof j !== 'object') j = { raw: j };
    j = redactDeep(j, secrets);
    const msg = (j.error && (j.error.message || j.error)) || `HTTP ${status}: ${redact(text, secrets).slice(0, 200)}`;
    return new ProviderError(typeof msg === 'string' ? msg : JSON.stringify(msg), { status, code: status === 401 || status === 403 ? 'provider.auth' : 'provider.http', body: j });
}

async function postJson(url, headers, body, { signal, timeoutMs = 30000, fetchImpl = globalThis.fetch, secrets = [] } = {}) {
    const hidden = [...secretsOf(headers), ...secretList(secrets)];
    let res;
    try {
        res = await fetchImpl(url, { method: 'POST', headers: { 'User-Agent': AGENT, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: deadline(signal, timeoutMs) });
    } catch (err) {
        throw describeAbort(err, signal, timeoutMs) || new ProviderError(`connection failed: ${redact(err.message, hidden)}`, { code: 'provider.unreachable' });
    }
    let text;
    try { text = await res.text(); } catch (err) {
        throw describeAbort(err, signal, timeoutMs) || new ProviderError(`read failed: ${redact(err.message, hidden)}`, { code: 'provider.unreachable' });
    }
    if (!res.ok) throw upstreamError(res.status, text, hidden);
    let j = {};
    try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
    return j;
}

/**
 * A GET with the same timeout, cancellation and error mapping as postJson: the JSON answers that
 * arrive on their own address (a provider's polling url, a generation's status).
 */
async function getJson(url, headers = {}, { signal, timeoutMs = 30000, fetchImpl = globalThis.fetch, secrets = [] } = {}) {
    const hidden = [...secretsOf(headers), ...secretList(secrets)];
    let res;
    try {
        res = await fetchImpl(url, { method: 'GET', headers: { 'User-Agent': AGENT, Accept: 'application/json', ...headers }, signal: deadline(signal, timeoutMs) });
    } catch (err) {
        throw describeAbort(err, signal, timeoutMs) || new ProviderError(`connection failed: ${redact(err.message, hidden)}`, { code: 'provider.unreachable' });
    }
    let text;
    try { text = await res.text(); } catch (err) {
        throw describeAbort(err, signal, timeoutMs) || new ProviderError(`read failed: ${redact(err.message, hidden)}`, { code: 'provider.unreachable' });
    }
    if (!res.ok) throw upstreamError(res.status, text, hidden);
    let j = {};
    try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
    return j;
}

/**
 * The provider's own answer that its account is out of money: DeepSeek answers HTTP 402 with
 * `{ "error": { "message": "Insufficient Balance" } }`; OpenAI-shaped gateways use 429/403 with
 * `insufficient_quota`, or name a credit balance. This is not the caller's fault and not a transient
 * failure: the provider is exhausted until someone tops it up (server/providers/index.js opens its
 * circuit for the long cooldown and never retries into it).
 */
const BALANCE_RE = /insufficient[\s_-]+(balance|quota|credit|credits|funds)|out\s+of\s+(balance|credit|credits|funds)|credit\s+balance\s+is\s+too\s+low|balance\s+(is\s+)?(too\s+)?low|exceeded\s+your\s+current\s+quota|billing\s+(hard\s+)?limit/i;
function insufficientBalance(err) {
    if (!err) return false;
    if (err.status === 402) return true;
    const body = err.body && typeof err.body === 'object' ? err.body : {};
    const inner = body.error && typeof body.error === 'object' ? body.error : body;
    const code = String((inner && (inner.code || inner.type)) || err.code || '');
    const message = String((inner && inner.message) || body.message || err.message || '');
    if ((err.status === 403 || err.status === 429) && /insufficient_quota|billing/i.test(`${code} ${message}`)) return true;
    return BALANCE_RE.test(`${code} ${message}`);
}

/**
 * The last net for an adapter that was given a key: an error that still carries it (upstream text that reached the
 * error some other way) has it redacted in the message, the stack and the saved body, by the same rule as redact().
 * The error keeps its type, status, code and the rest of its body, so a balance or quota answer is still recognised,
 * and an error the adapter wrote itself (which never holds the key) is returned exactly as it was.
 */
function scrubKey(err, apiKey) {
    const key = apiKey ? String(apiKey) : '';
    if (!key || !err || typeof err !== 'object') return err;
    if (typeof err.message === 'string') {
        const message = redact(err.message, key);
        if (message !== err.message) err.message = message;
    }
    if (typeof err.stack === 'string') {
        const stack = redact(err.stack, key);
        if (stack !== err.stack) err.stack = stack;
    }
    if (err.body != null && typeof err.body === 'object') {
        let text = null;
        try { text = JSON.stringify(err.body); } catch { /* not plain data */ }
        if (text == null) err.body = null;   // a body that cannot be read through is not kept
        else if (text.includes(key) || text.includes(JSON.stringify(key).slice(1, -1))) {
            const body = redactDeep(err.body, key);
            if (JSON.stringify(body) !== text) err.body = body;   // unchanged, the body stays the very object it was
        }
    }
    else if (typeof err.body === 'string') err.body = redact(err.body, key);
    return err;
}

/** Transient failures get one more try on the same provider (Live's rule). */
function retryable(e) {
    if (!e) return false;
    if (e.code === 'provider.cancelled') return false;
    if (e.code === 'provider.timeout' || e.code === 'provider.unreachable') return true;
    if (e.status) return e.status === 429 || e.status >= 500;
    return /fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket/i.test(e.message || '');
}

const approxTokens = (t) => Math.ceil(String(t || '').length / 4);

/** Self-hosted servers often omit usage — estimate so quotas and budgets still mean something. */
function estimateUsage(req, text) {
    const sys = (req.system || []).map(x => x.text).join('');
    const msgs = (req.messages || []).reduce((n, m) => n + approxTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content)), 0);
    return { input: approxTokens(sys) + msgs + (req.image ? 800 : 0), output: approxTokens(text), cached: 0, estimated: true };
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new ProviderError('cancelled', { code: 'provider.cancelled' })); }, { once: true });
    });
}

/**
 * The output schema as an instruction, for a request that cannot carry it as structured output (a gateway or a schema
 * that refuses json_schema steps down to json_object or prose, and the model would otherwise guess the shape).
 */
function schemaInstruction(json) {
    if (!json || !json.schema) return '';
    let text;
    try { text = JSON.stringify(json.schema); } catch { return ''; }
    if (text.length > 12000) text = text.slice(0, 12000);
    return `Answer with one JSON object that matches this JSON Schema exactly: every required property present, no other properties, and the types and limits it gives.\n${text}`;
}

module.exports = {
    AGENT,
    schemaInstruction, ProviderError, scrubKey, redact, redactDeep, secretsOf, upstreamError, deadline, describeAbort, postJson, getJson, retryable, approxTokens, estimateUsage, sleep, insufficientBalance };
