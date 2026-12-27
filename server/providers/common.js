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
 * refusal, a gateway's raw error page, a streamed error). What an error keeps of it is decided in one place:
 *
 *   - the class of the failure (balance, auth, rate limit, gone …) is read once, from the provider's own words before
 *     anything is redacted or cut, and kept as a typed field (failureClass): what is shown never decides what it means;
 *   - the message is the provider's words with every secret redacted (also URL- and JSON-encoded, before the cut, so a
 *     key cut in half cannot survive), control characters out, at most 500 characters; when a secret would still be in
 *     it, the message is a typed summary instead (HTTP status and the provider's code) — it fails closed;
 *   - the saved body is never the provider's body: it is a typed summary { error: { type, code, status, param,
 *     message } } of short machine words and that sanitized message, nothing else.
 *
 * An error the adapter writes itself ("the picture was blocked by Gemini's safety rules", an AiError) never holds a
 * key and is never rewritten. A secret of eight characters or more is replaced wherever it appears; a shorter one only
 * where it stands alone: no credential under eight characters is accepted (server/credentials.js, server/vault.js), so
 * a short one is a test's made-up key, and replacing it inside words would rewrite the app's own sentences.
 */
const REDACTED = '[redacted]';
const MESSAGE_MAX = 500;
const AUTH_HEADER = /^(authorization|proxy-authorization|x-api-key|x-goog-api-key|api-key)$/i;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Credential shapes that are not the key itself but still part of one: a provider's masked echo (sk-proj-****abcd,
// maskedEchoes below), a bearer token, a key in a query string. They run over the whole upstream text (up to 8 MB from a
// person's own endpoint), so each must take linear time.
const CREDENTIAL_SHAPES = [
    [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
    [/([?&](?:key|api_key|apikey|access_token|token)=)[^&\s"'<>]+/gi, `$1${REDACTED}`],
];

// Character classes by code: [A-Za-z0-9_] is a word character, a key's visible part adds '-', the tail adds '*'.
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isEchoBody = (c) => isWord(c) || c === 45;
const isEchoTail = (c) => isEchoBody(c) || c === 42;
// The prefix of a masked echo: sk-, rk-, pk- or ak- (s, r, p, a, then k and '-').
const isEchoPrefix = (t, q) => t.charCodeAt(q + 1) === 107 && t.charCodeAt(q + 2) === 45 && [115, 114, 112, 97].includes(t.charCodeAt(q));

/**
 * A provider's masked echo of a key replaced by [redacted]: what /\b(?:sk|rk|pk|ak)-[A-Za-z0-9_-]*\*{3,}[A-Za-z0-9_*-]*\/g
 * replaces, found from the stars instead of from every "sk-". As a regular expression it was tried again from each
 * "sk-" to the end of the run, so a page of "sk-sk-sk-…" took quadratic time (200 KB held the event loop for 9 seconds,
 * and a person's own endpoint may answer 8 MB). Here each stretch between two runs of stars is walked a bounded number
 * of times.
 */
function maskedEchoes(t) {
    let out = '';
    let from = 0;   // copied to out up to here
    let at = 0;     // where the next run of stars is looked for
    for (let s = t.indexOf('***', at); s !== -1; s = t.indexOf('***', at)) {
        let r = s;
        while (r > at && isEchoBody(t.charCodeAt(r - 1))) r--;   // the run of key characters right before the stars
        let p = -1;
        for (let q = r; q + 3 <= s; q++) {
            if (isEchoPrefix(t, q) && (q === 0 || !isWord(t.charCodeAt(q - 1)))) { p = q; break; }
        }
        let e = s;
        if (p === -1) {
            while (e < t.length && t.charCodeAt(e) === 42) e++;   // no echo ends in these stars: look past them
        } else {
            while (e < t.length && isEchoTail(t.charCodeAt(e))) e++;
            out += t.slice(from, p) + REDACTED;
            from = e;
        }
        at = e;
    }
    return from === 0 ? t : out + t.slice(from);
}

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

/** Each secret with the forms it takes in a URL and in JSON, longest first (one secret inside another). */
function secretList(secrets) {
    const out = new Set();
    for (const x of (Array.isArray(secrets) ? secrets : [secrets])) {
        if (x == null || String(x) === '') continue;
        const s = String(x);
        out.add(s);
        if (s.length >= 8) {
            out.add(encodeURIComponent(s));
            out.add(JSON.stringify(s).slice(1, -1));
        }
    }
    return [...out].sort((a, b) => b.length - a.length);
}

// A short secret counts only where it stands alone: not inside a word in any language (modèle, Schlüssel), so the app's
// own localized sentences are never rewritten.
const alone = (secret) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_-])${escapeRe(secret)}(?![\\p{L}\\p{M}\\p{N}_-])`, 'gu');

/** The text with every secret, and every credential shape, replaced by [redacted]. */
function redact(text, secrets) {
    let t = String(text == null ? '' : text);
    for (const secret of secretList(secrets)) {
        if (!t.includes(secret)) continue;
        t = secret.length >= 8 ? t.split(secret).join(REDACTED) : t.replace(alone(secret), REDACTED);
    }
    t = maskedEchoes(t);
    for (const [shape, by] of CREDENTIAL_SHAPES) t = t.replace(shape, by);
    return t;
}

/** Does this text still hold a secret (by the same rule redact() uses)? Text that could not be read counts as holding one. */
function holdsSecret(text, secrets) {
    if (text == null) return true;
    const t = String(text).split(REDACTED).join(' ');
    return secretList(secrets).some(s => (s.length >= 8 ? t.includes(s) : alone(s).test(t)));
}

/**
 * The provider's words fit to keep: secrets redacted before the cut, control characters out, at most max characters.
 * Null when a secret would still be in it (the caller says something typed instead).
 */
function sanitize(text, secrets, max = MESSAGE_MAX) {
    const t = redact(text, secrets).replace(/[\u0000-\u0008\u000b-\u001f\u007f]+/g, ' ').trim();
    if (holdsSecret(t, secrets)) return null;
    return t.length > max ? t.slice(0, max) : t;
}

/** A provider's short machine word (an error code, type or status, a block reason), or null: anything else is not one. */
function token(value, secrets = []) {
    if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) < 1e6 ? value : null;
    if (typeof value !== 'string' || !TOKEN_RE.test(value)) return null;
    return holdsSecret(value, secrets) || value.includes(REDACTED) ? null : value;
}

/** The provider's own error object inside its answer (OpenAI/Anthropic { error: {…} }, or the answer itself). */
function innerOf(j) {
    if (!j || typeof j !== 'object' || Array.isArray(j)) return {};
    return j.error && typeof j.error === 'object' && !Array.isArray(j.error) ? j.error : j;
}

/** The typed summary an error keeps instead of the provider's body: short machine words and a sanitized message. */
function typedSummary(j, message, secrets) {
    const inner = innerOf(j);
    const error = {};
    for (const k of ['type', 'code', 'status', 'param']) {
        const v = token(inner[k], secrets);
        if (v != null) error[k] = v;
    }
    if (typeof message === 'string' && message) error.message = message;
    return { error };
}

/** What is said when the provider's words cannot be kept: the status and the provider's code, never its text. */
function summarySentence(status, summary) {
    const e = (summary && summary.error) || {};
    const word = e.code != null ? e.code : e.type != null ? e.type : e.status;
    return `${status ? `HTTP ${status}` : 'the provider reported an error'}${word != null ? ` (${word})` : ''}`;
}

/** The class of a failure read from the provider's raw words (server/providers/failure.js), before anything is redacted. */
function rawClass(status, code, message, body) {
    const { classifyFailure } = require('./failure');   // failure.js requires this file: it is loaded by the time this runs
    const c = classifyFailure(new ProviderError(String(message || ''), { status, code, body }));
    return (c && c.class) || null;
}

/**
 * The error for an upstream's refusal (a non-2xx answer, or an error event in a stream): status and code from the HTTP
 * status (so retries are unchanged), the failure class from the provider's raw words, and a message and saved body that
 * are sanitized and typed as described above.
 */
function upstreamError(status, text, secrets) {
    const raw = String(text == null ? '' : text);
    let j = {};
    try { j = raw ? JSON.parse(raw) : {}; } catch { j = { raw }; }
    if (!j || typeof j !== 'object') j = { raw: j };
    const said = !Array.isArray(j) && j.error ? (j.error.message || j.error) : null;
    // The words the class is read from are the ones it was always read from: the provider's own message, or the first
    // 200 characters of a page that is not JSON (a gateway page's footer must not make a 502 read as auth).
    const rawMessage = said != null ? (typeof said === 'string' ? said : JSON.stringify(said)) : `${status ? `HTTP ${status}: ` : ''}${raw.slice(0, 200)}`;
    const code = status === 401 || status === 403 ? 'provider.auth' : 'provider.http';
    const failureClass = rawClass(status, code, rawMessage, j);
    let message = said != null ? sanitize(rawMessage, secrets) : (() => { const t = sanitize(raw, secrets, 200); return t == null ? null : `${status ? `HTTP ${status}: ` : ''}${t}`; })();
    const innerMessage = innerOf(j).message;
    const bodyMessage = typeof innerMessage === 'string' ? sanitize(innerMessage, secrets) : (said != null ? message : null);
    const body = typedSummary(j, bodyMessage, secrets);
    if (!message) message = summarySentence(status, body);
    const err = new ProviderError(message, { status, code, body });
    if (failureClass) err.failureClass = failureClass;
    return err;
}

/** What says that a request never left: no address, no route, no connection. Nothing was asked, so nothing can be billed. */
const NEVER_SENT = /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL|ERR_INVALID_URL|UND_ERR_CONNECT_TIMEOUT)$/;
/**
 * A line that broke, as this service's error; notSent when the request certainly never left (else it may still be billed).
 * The words are the runtime's, and can carry what was sent (a key in a URL or a header): sanitized like any refusal.
 */
function unreachable(err, what = 'connection failed', secrets = []) {
    const e = new ProviderError(`${what}: ${sanitize(err && err.message, secrets, 300) ?? REDACTED}`, { code: 'provider.unreachable' });
    if (NEVER_SENT.test(String((err && err.cause && err.cause.code) || (err && err.code) || ''))) e.notSent = true;
    return e;
}

async function postJson(url, headers, body, { signal, timeoutMs = 30000, fetchImpl = globalThis.fetch, secrets = [], physical = null } = {}) {
    const hidden = [...secretsOf(headers), ...secretList(secrets)];
    const bytes = JSON.stringify(body);
    // The guarded caller owns a ticket for this exact body, never for a logical adapter invocation.
    // No redirects: one admission cannot authorize a second request to another endpoint.
    const ticket = physical ? await physical.before(body, { signal }) : null;
    let res, j, err, text;
    try {
        try {
            res = await fetchImpl(url, { method: 'POST', headers: { 'User-Agent': AGENT, 'Content-Type': 'application/json', ...headers }, body: bytes,
                signal: deadline(signal, timeoutMs), ...(physical ? { redirect: 'error' } : {}) });
        } catch (e) {
            throw describeAbort(e, signal, timeoutMs) || unreachable(e, undefined, hidden);
        }
        try { text = await res.text(); } catch (e) {
            throw describeAbort(e, signal, timeoutMs) || unreachable(e, 'read failed', hidden);
        }
        // The raw answer is parsed even on a refusal: the physical ledger reads its usage counters (numbers only).
        // What leaves this function is main's sanitized, typed upstreamError, never the raw body.
        try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text }; }
        if (!res.ok) throw upstreamError(res.status, text, hidden);
        return j;
    } catch (e) {
        err = e;
        throw e;
    } finally {
        if (physical) await physical.after(ticket, { response: res, payload: j, error: err });
    }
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
        throw describeAbort(err, signal, timeoutMs) || unreachable(err, undefined, hidden);
    }
    let text;
    try { text = await res.text(); } catch (err) {
        throw describeAbort(err, signal, timeoutMs) || unreachable(err, 'read failed', hidden);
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
    // Read once from the provider's raw words when the error was made (upstreamError): what is shown never decides it.
    if (typeof err.failureClass === 'string' && err.failureClass) return err.failureClass === 'balance';
    const { code, message } = wordsOf(err);
    if ((err.status === 403 || err.status === 429) && /insufficient_quota|billing/i.test(`${code} ${message}`)) return true;
    if (LIMIT_RE.test(message) || (QUOTA_RE.test(message) && limitUntil(err) != null)) return true;
    return BALANCE_RE.test(`${code} ${message}`);
}

function wordsOf(err) {
    const body = err && err.body && typeof err.body === 'object' ? err.body : {};
    const inner = body.error && typeof body.error === 'object' ? body.error : body;
    const code = String((inner && (inner.code || inner.type)) || (err && err.code) || '');
    const message = String((inner && inner.message) || body.message || (err && err.message) || '');
    return { code, message };
}

/*
 * The provider stopped this key until a date: Anthropic answers HTTP 400 (invalid_request_error) "You have reached your
 * specified workspace API usage limits. You will regain access on 2027-01-01 at 00:00 UTC." From 12-18 01:39 UTC every
 * call to anthropic said so and read as a bad request: the router tried it 1,584 times before each fallback. A spend or
 * usage limit always means the provider's state; "quota exceeded" does only when it names the date it comes back (a
 * per-minute quota with "retry in 41s" stays ordinary capacity).
 */
const LIMIT_RE = /reached\s+(your|its|the)\s+(specified\s+)?(workspace\s+|organi[sz]ation\s+|monthly\s+)?(api\s+)?(usage|spend(ing)?)\s+limits?|regain\s+access|(usage|spend(ing)?)\s+limits?\s+(has\s+been\s+|have\s+been\s+)?(reached|exceeded)/i;
const QUOTA_RE = /quota\s+(has\s+been\s+)?(exceeded|reached|used\s+up)|(exceeded|reached|used\s+up)\s+(your|its|the)\s+([a-z]+\s+){0,2}quota/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// A date glued to a name is part of that name (gpt-4o-2024-08-06), and one after "version" names an API version: neither says when access returns.
const DATE_RE = /(?<![\w.:/-])(?<!version\s{1,3})(\d{4})-(\d{2})-(\d{2})(?:(?:T|\s+at\s+|\s+)(\d{1,2}):(\d{2})(?::(\d{2}))?)?/;
const WORD_DATE_RE = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?:,?\s+(?:at\s+)?(\d{1,2}):(\d{2}))?/i;

/**
 * The moment (ms, UTC) a limit answer says access comes back, or null when it names none. Only a limit answer is read:
 * a date in any other error says nothing about when the key works again. A time without a zone is read as UTC.
 */
function limitUntil(err) {
    if (!err) return null;
    const { message } = wordsOf(err);
    if (!LIMIT_RE.test(message) && !QUOTA_RE.test(message)) return null;
    let at = null;
    const iso = DATE_RE.exec(message);
    if (iso) at = Date.UTC(+iso[1], +iso[2] - 1, +iso[3], +(iso[4] || 0), +(iso[5] || 0), +(iso[6] || 0));
    else {
        const w = WORD_DATE_RE.exec(message);
        if (w) at = Date.UTC(+w[3], MONTHS.indexOf(w[1].slice(0, 3).toLowerCase()), +w[2], +(w[4] || 0), +(w[5] || 0));
    }
    return Number.isFinite(at) && at > 0 ? at : null;
}

/** Everything a value says, as text, with errors read through (message, stack, cause); null when it cannot be read. */
function readable(value) {
    if (typeof value === 'string') return value;
    try {   // a circular value throws, and is not readable
        return JSON.stringify(value, (k, v) => {
            if (typeof v === 'bigint') return String(v);
            if (v instanceof Error) return { ...v, name: v.name, message: v.message, stack: v.stack, cause: v.cause };
            return v;
        }) ?? '';
    } catch { return null; }
}

/** Typed fields scrubKey never changes: a status number and the class read when the error was made. */
const KEPT_AS_IS = new Set(['status', 'failureClass']);

/**
 * The last net for an adapter that was given a key, over every error it throws. An error that does not hold the key
 * (by the same rule as redact()) is returned exactly as it was, the very same object: an error the app wrote itself
 * keeps its message, code, status and every other field. One that does hold it fails closed: the message is sanitized
 * or, if that cannot be done, becomes a typed summary; the stack is redacted or cut to its first line; the body becomes
 * the typed summary (or nothing, when even that would hold it or the body cannot be read); any other field that holds
 * it is sanitized (text) or removed. The status and the failure class are never changed, so the failure keeps its
 * meaning.
 */
function scrubKey(err, apiKey) {
    const secrets = secretList(apiKey);
    if (!secrets.length || !err || typeof err !== 'object') return err;
    const names = Object.getOwnPropertyNames(err).filter(n => !KEPT_AS_IS.has(n));
    if (!names.includes('message') && typeof err.message === 'string') names.push('message');
    const holding = names.filter(n => holdsSecret(readable(err[n]), secrets));
    if (!holding.length) return err;
    const set = (name, value) => {
        const d = Object.getOwnPropertyDescriptor(err, name);
        if (value === undefined) { try { delete err[name]; } catch { /* not configurable */ } return; }
        if (d && !d.writable && !d.set && d.configurable) Object.defineProperty(err, name, { ...d, value });
        else err[name] = value;
    };
    for (const name of holding) {
        if (name === 'message') {
            const m = sanitize(err.message, secrets);
            set('message', m || summarySentence(err.status, { error: { code: token(err.code, secrets) } }));
        } else if (name === 'stack') {
            const s = typeof err.stack === 'string' ? sanitize(err.stack, secrets, 8000) : null;
            set('stack', s || `${err.name || 'Error'}: ${err.message}`);
        } else if (name === 'body') {
            let parsed = err.body;
            if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { parsed = {}; } }
            const inner = innerOf(parsed);
            const summary = typedSummary(parsed, typeof inner.message === 'string' ? sanitize(inner.message, secrets) : null, secrets);
            set('body', readable(summary) != null && !holdsSecret(readable(summary), secrets) ? summary : null);
        } else if (name === 'code') {
            set('code', 'provider.error');
        } else {
            const v = err[name];
            set(name, typeof v === 'string' ? (sanitize(v, secrets) ?? undefined) : undefined);
        }
    }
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
    // Lifecycle reference: vercel/ai (Apache-2.0), 8956ca55ed9c31b4b7680621a10ad0269f9629b1,
    // provider-utils/delay.ts: cancellation before the wait and cleanup on both ways out.
    return new Promise((resolve, reject) => {
        const cancelled = () => new ProviderError('cancelled', { code: 'provider.cancelled' });
        if (signal && signal.aborted) { reject(cancelled()); return; }
        const cleanup = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
        const onAbort = () => { cleanup(); reject(cancelled()); };
        const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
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

module.exports = { unreachable,
    AGENT,
    schemaInstruction, ProviderError, scrubKey, redact, sanitize, token, secretsOf, upstreamError, deadline, describeAbort, postJson, getJson, retryable, approxTokens, estimateUsage, sleep, insufficientBalance, limitUntil };
