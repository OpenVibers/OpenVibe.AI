'use strict';
/**
 * The host's own local models, answered by a Link machine (plan §AD.23 step 2; the owner, 2026-11-17: "all that should
 * be able to be processed via link on the shared node"). Production ran two llama.cpp chat servers next to every site
 * on a four-core host with its swap full; the shared node (ov-node-01, eight cores) runs the same models in its own
 * model server and opens no port. With AI_LOCAL_LLM_MACHINE (and AI_LOCAL_LLM2_MACHINE) naming a Bot machine, the `local`
 * (and `local2`) provider's chat goes there through OpenVibe.Bot as the machine's owner (server/machines.js: Bot checks
 * the machine is theirs and that "Let my AI use this computer's models" is on). The host's own server answers when the
 * machine cannot, until it is turned off. Receipts, the local gate and the logs are the provider's, as before.
 *
 * With `embedModel` (AI_LOCAL_EMBED_MACHINE_MODEL, 11-18) the provider's embeddings go to the same machine, in batches
 * of EMBED_BATCH, asked twice before the host's own embedding server; the vectors keep the model name asked for (the
 * node runs the host's own file, so a stored vector and a new one compare as before).
 *
 * JSON (11-29) goes to the machine too: the host's own servers are off since the move, so every summary and every
 * structured answer asked of `local` failed ("connection failed") and went to a paid provider. The schema travels in the
 * instructions (as for a gateway with no json_schema) and the answer must parse as JSON, or the host is asked.
 *
 * Every request after the first one for the same call (asking the machine again, then the host's own server) is first
 * put to req.sendAgain() when the pool passes it (the shared local model's caller budget, server/budget/local-share.js):
 * false means the caller's time is spent, and the last failure is the answer, with nothing more sent.
 *
 *   machineBacked(adapter, { machines, machine, subject, model, embedModel, log }) → the adapter, through the machine
 */
const { schemaInstruction } = require('./common');
const MACHINE_RE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const RETRY_MS = Number(process.env.AI_LOCAL_LLM_MACHINE_RETRY_MS) >= 0 ? Number(process.env.AI_LOCAL_LLM_MACHINE_RETRY_MS) : 2500;

const EMBED_BATCH = 32;   // Link takes 64 texts an answer, and 450 KB: 32 vectors of 384 numbers are about 125 KB

const textOf = (content) => (Array.isArray(content) ? content.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n') : String(content == null ? '' : content));

/** The JSON a small model wrote: inside a ``` fence or around words, the outermost object or array; null when none parses. */
function jsonOf(text) {
    const s = String(text || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    const starts = [s.indexOf('{'), s.indexOf('[')].filter((i) => i >= 0);
    if (!starts.length) return null;
    const from = Math.min(...starts);
    const to = s.lastIndexOf(s[from] === '{' ? '}' : ']');
    if (to <= from) return null;
    const body = s.slice(from, to + 1);
    try { JSON.parse(body); return body; } catch { return null; }
}

function machineBacked(adapter, { machines, machine, subject, model, embedModel = '', log = console } = {}) {
    if (!adapter || !machines || !MACHINE_RE.test(String(machine || '')) || !SUBJECT_RE.test(String(subject || ''))) return adapter;
    const embedHere = !!embedModel && typeof adapter.embed === 'function' && typeof machines.embed === 'function';
    if (!model && !embedHere) return adapter;
    const lastWarn = new Map();   // per message, at most once a minute
    const spent = new WeakSet();   // failures that stopped because the caller's budget was spent: no host fallback
    /** Whether another request may be sent for this call; when not, `err` is thrown as the call's answer. */
    const mayAgain = (req, err) => {
        if (typeof req.sendAgain !== 'function' || req.sendAgain()) return;
        const out = err && typeof err === 'object' ? err : new Error(String(err));
        spent.add(out);
        throw out;
    };
    async function chat(req = {}) {
        // A picture or a tool call goes to the host's own server as before: the machine answers text (JSON included).
        if (req.image || (req.openai && req.openai.tools)) return adapter.chat(req);
        const hint = req.json ? (schemaInstruction(req.json) || 'Answer with one JSON object and nothing else.') : '';
        const sys = [...(req.system || []).map((x) => x && x.text), hint].filter(Boolean).join('\n\n');
        const messages = [
            ...(sys ? [{ role: 'system', content: sys }] : []),
            ...(req.messages || []).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user', content: textOf(m.content) })),
        ];
        const ask = () => machines.chat({ machine, subject, model, messages, maxTokens: req.maxTokens, temperature: req.temperature, signal: req.signal, timeoutMs: req.timeoutMs });
        const out = (r) => {
            let text = r.text || '';
            if (req.json) {
                const body = jsonOf(text);
                if (body == null) throw Object.assign(new Error('the machine\'s model did not answer with JSON'), { code: 'machine.not_json' });
                text = body;
            }
            return { incomplete: r.incomplete, text, json: null, model: r.model || model, usage: r.usage || { input: 0, output: 0, cached: 0 }, machine: r.machine || machine };
        };
        try {
            return out(await ask());
        } catch (first) {
            if (req.signal && req.signal.aborted) throw first;
            // A Link machine that drops for a moment (an update, a reconnect) is asked once more before the host's own
            // server, which is off when the work has moved to the node (11-18: a summary at 17:26 fell back to the
            // analyser's measurements because both missed). The miss is logged either way.
            warn(first, 'asking again');
            await new Promise((ok) => setTimeout(ok, RETRY_MS));
            mayAgain(req, first);
            return out(await ask());
        }
    }
    /**
     * The OpenAI pass-through (`complete`: /v1/chat/completions and Exchange, 11-29). It went to the host's own server
     * even with a machine named, so openvibe/private (held to local/local2 since #715) failed "connection failed". Text
     * and JSON go to the machine through chat() above; tool calls stay on the host. The answer is one OpenAI choice; a
     * streamed call gets it as one delta (the machine answers whole).
     */
    async function completeOn(req = {}) {
        const o = req.openai || {};
        const rf = o.response_format && typeof o.response_format === 'object' ? o.response_format : null;
        const json = rf && rf.type === 'json_schema' && rf.json_schema ? { name: rf.json_schema.name, schema: rf.json_schema.schema }
            : rf && rf.type === 'json_object' ? { name: 'result' } : null;
        const r = await chat({
            messages: (Array.isArray(o.messages) ? o.messages : []).map((m) => ({ role: m && m.role, content: m && m.content })),
            json, maxTokens: req.maxTokens || o.max_tokens || o.max_completion_tokens || null,
            temperature: req.temperature != null ? req.temperature : (o.temperature != null ? o.temperature : null),
            signal: req.signal, timeoutMs: req.timeoutMs, sendAgain: req.sendAgain,
        });
        const message = { role: 'assistant', content: r.text };
        if (typeof req.onDelta === 'function') {
            req.onDelta({ index: 0, delta: { role: 'assistant', content: r.text }, finish_reason: null, model: r.model });
            req.onDelta({ index: 0, delta: {}, finish_reason: 'stop', model: r.model });
        }
        return { completion: { choices: [{ index: 0, message, finish_reason: 'stop' }], system_fingerprint: null }, text: r.text, model: r.model, serviceTier: null, usage: r.usage, machine: r.machine };
    }
    async function completeOrHost(req = {}) {
        const o = req.openai || {};
        if (req.image || (Array.isArray(o.tools) && o.tools.length) || typeof adapter.complete !== 'function') return adapter.complete(req);
        try {
            return await completeOn(req);
        } catch (err) {
            if ((req.signal && req.signal.aborted) || spent.has(err)) throw err;
            mayAgain(req, err);
            warn(err, 'the host\'s own server answers');
            return adapter.complete(req);
        }
    }
    async function chatOrHost(req = {}) {
        if (req.image || (req.openai && req.openai.tools)) return adapter.chat(req);
        try {
            return await chat(req);
        } catch (err) {
            if ((req.signal && req.signal.aborted) || spent.has(err)) throw err;
            mayAgain(req, err);
            warn(err, 'the host\'s own server answers');
            return adapter.chat(req);
        }
    }
    async function embedOn(req = {}) {
        const input = Array.isArray(req.input) ? req.input : [req.input];
        const out = { vectors: [], model: req.model || embedModel, usage: { input: 0, output: 0, cached: 0 }, machine };
        for (let i = 0; i < input.length; i += EMBED_BATCH) {
            const part = input.slice(i, i + EMBED_BATCH);
            const ask = () => machines.embed({ machine, subject, model: embedModel, input: part, signal: req.signal, timeoutMs: req.timeoutMs });
            let r;
            try {
                r = await ask();
            } catch (first) {
                if (req.signal && req.signal.aborted) throw first;
                warn(first, 'asking again');
                await new Promise((ok) => setTimeout(ok, RETRY_MS));
                mayAgain(req, first);
                r = await ask();
            }
            out.vectors.push(...r.vectors);
            out.usage.input += (r.usage && r.usage.input) || 0;
        }
        return out;
    }
    async function embedOrHost(req = {}) {
        try {
            return await embedOn(req);
        } catch (err) {
            if ((req.signal && req.signal.aborted) || spent.has(err)) throw err;
            mayAgain(req, err);
            warn(err, 'the host\'s own embedding server answers');
            return adapter.embed(req);
        }
    }
    function warn(err, then) {
        const now = Date.now();
        if (now - (lastWarn.get(then) || 0) <= 60000) return;
        lastWarn.set(then, now);
        const say = `[ai] ${adapter.key} on ${machine}: ${String((err && (err.detail || err.message)) || err).slice(0, 200)}; ${then}`;
        if (log && typeof log.warn === 'function') log.warn(say); else console.warn(say);   // eslint-disable-line no-console
    }
    return { ...adapter, ...(model ? { chat: chatOrHost, ...(typeof adapter.complete === 'function' ? { complete: completeOrHost } : {}) } : {}), ...(embedHere ? { embed: embedOrHost } : {}), machine };
}

module.exports = { machineBacked };
