'use strict';
/**
 * A person's own machine as their model (AI on your own machines: contracts 0.219.0 bot.command@1 kind ai and the
 * capability bot.machine.ai; 0.220.0 the credential provider node). One chat completion goes through OpenVibe.Bot,
 * POST /api/v1/machines/:id/commands with kind ai, as OpenVibe.AI acting for the person (X-OV-Subject), to the machine's
 * own model server (OpenVibe Link's ai plugin: Ollama, LM Studio, llama.cpp). Bot checks that the machine is theirs and
 * that they turned on "Let my AI use this computer's models"; the prompt never reaches anyone else's machine.
 *
 * Machine `any` (contracts 0.221.0): whichever of the person's own machines is on, lets their AI use its models and
 * offers the model, from Bot's list for OpenVibe.AI (GET /api/v1/machines, only those with the switch on). The fastest
 * at that model goes first (computer.ai_speed, OpenVibe Link v0.29.0), then the others; one that is busy, away or fails
 * hands over to the next. Never anyone else's machine, never another provider.
 *
 * Off without OV_BOT_INTERNAL_URL or a client secret: a credential with provider node is then refused, never sent
 * elsewhere. → chat({ machine, subject, model, messages, maxTokens, temperature, signal, timeoutMs, tools, toolChoice })
 *   -> { text, message, finish, model, usage: { input, output, cached }, machine, tried: [{ machine, error }] }
 *
 * Tools (contracts 0.277.0, plan L55 C3): an agent's loop on the person's own model. The command carries the tools and
 * the calls already made; the machine hands back the calls its model asked for (message.tool_calls) and runs none. Only
 * a machine whose Link says computer.ai.tools (v0.36.0) is asked: with machine any the others are passed over, and a
 * named machine without it is refused with what to update.
 */
const textStatus = require('./providers/text-status');
const { AiError } = require('./util');

const MACHINE_RE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const ANY = 'any';
const MAX_TRIED = 5;   // machines tried for one answer with machine any
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// Read-aloud on the person's own machine (bot.command@1 1.2.0): its limits, and the sound Link may answer with.
const SPEECH_VOICE_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const SPEECH_MAX_CHARS = 1000;
const SPEECH_MAX_AUDIO = 384 * 1024;   // Link holds the sound to 360 KB so it fits Bot's 512 KB answer
const SPEECH_MIMES = new Set(['audio/mpeg', 'audio/wav', 'audio/ogg']);

function createMachineModels({ config, env = process.env, fetchImpl = globalThis.fetch, tokens: override = null }) {
    const base = String((config.bot && config.bot.url) || '').replace(/\/+$/, '');
    const secret = env.OV_OAUTH_CLIENT_SECRET || '';
    const enabled = Boolean(base && (override || secret));
    let tokens = override;
    const tokenClient = () => {
        if (!tokens) {
            const { createServiceTokenClient } = require('openvibe-sdk/auth');
            const network = String(config.networkInternalUrl || 'http://127.0.0.1:4000').replace(/\/+$/, '');
            tokens = createServiceTokenClient({ tokenUrl: `${network}/oauth/token`, clientId: env.OV_OAUTH_CLIENT_ID || 'ai', clientSecret: secret, scope: { 'openvibe.bot': 'bot.machine.ai' }, fetch: fetchImpl });
        }
        return tokens;
    };

    const headersFor = (token, subject) => ({ Authorization: `Bearer ${token}`, 'X-OV-Subject': subject, Accept: 'application/json' });

    /** The person's machines that may answer with `model`, the fastest at it first (Bot lists only those switched on). */
    async function listed(subject, signal) {
        const token = await tokenClient().getToken({ audience: 'openvibe.bot' });
        let res;
        try {
            res = await fetchImpl(`${base}/api/v1/machines`, { headers: headersFor(token, subject), signal: signal || AbortSignal.timeout(10000) });
        } catch (err) {
            throw new AiError(503, 'machine.unreachable', `OpenVibe.Bot did not answer: ${String(err && err.message || err).slice(0, 200)}`);
        }
        const body = await res.json().catch(() => null);
        if (!res.ok) throw new AiError(res.status === 403 ? 403 : 502, (body && body.code) || 'machine.refused', String((body && (body.detail || body.title)) || `OpenVibe.Bot answered ${res.status}`).slice(0, 300));
        // An answer that is not Bot's list (a proxy's page, {} or a list that is not one) is Bot failing, never "none of
        // the person's machines": that would tell them their computers are off.
        if (!body || typeof body !== 'object' || !Array.isArray(body.machines)) throw new AiError(502, 'machine.failed', 'OpenVibe.Bot did not answer with a list of machines');
        return body.machines;
    }

    async function candidates(subject, model, signal, { tools = false } = {}) {
        const machines = await listed(subject, signal);
        const speedAt = (m) => {
            const s = m.computer && m.computer.ai_speed;
            return s && s.model === model && Number(s.tokens_per_s) > 0 ? Number(s.tokens_per_s) : 0;
        };
        return machines
            .filter((m) => m && MACHINE_RE.test(String(m.id)) && m.online && m.ai_models !== false && m.computer && m.computer.ai
                && m.computer.ai.ready !== false && Array.isArray(m.computer.ai.models) && m.computer.ai.models.includes(model)
                && (!tools || m.computer.ai.tools === true))
            .sort((a, b) => speedAt(b) - speedAt(a))
            .map((m) => m.id);
    }

    async function chat(args) {
        if (!enabled) throw new AiError(503, 'machine.unavailable', 'a person\'s own machine cannot be reached from this service (OV_BOT_INTERNAL_URL)');
        const { machine, subject, model, signal = null } = args;
        if (!(MACHINE_RE.test(String(machine)) || machine === ANY) || !SUBJECT_RE.test(String(subject))) throw new AiError(422, 'credential.invalid', 'a node credential names a dev_ machine of a usr_ person, or any of theirs');
        const tools = Array.isArray(args.tools) && args.tools.length > 0;
        if (machine !== ANY) {
            if (tools) {
                // A Link older than v0.36.0 would drop the tools and answer in words: say what to update instead.
                const m = (await listed(subject, signal)).find((x) => x && x.id === machine);
                if (m && m.computer && m.computer.ai && m.computer.ai.tools !== true) throw new AiError(422, 'machine.no_tools', 'this computer\'s OpenVibe Link cannot pass tools to its model yet: update it to v0.36.0 or newer');
            }
            return { ...(await once(machine, args)), machine, tried: [] };
        }
        const ids = (await candidates(subject, model, signal, { tools })).slice(0, MAX_TRIED);
        if (!ids.length) throw new AiError(503, 'machine.none', `none of the person's own machines is on with ${String(model).slice(0, 120)} and lets their AI use it${tools ? ', with an OpenVibe Link that can pass tools (v0.36.0 or newer)' : ''}`);
        const tried = [];
        for (const id of ids) {
            try {
                return { ...(await once(id, args)), machine: id, tried };
            } catch (err) {
                if (signal && signal.aborted) throw err;
                if (err && err.status === 422) throw err;
                tried.push({ machine: id, error: String((err && (err.code || err.message)) || err).slice(0, 120) });
            }
        }
        throw new AiError(503, 'machine.none', `none of the person's own machines answered (${tried.map((x) => `${x.machine}: ${x.error}`).join('; ').slice(0, 400)})`);
    }

    async function once(machine, { subject, model, messages, maxTokens = null, temperature = null, signal = null, timeoutMs = 120000, tools = null, toolChoice = null, community = false }) {
        // The ack wire has no extra field for "this is the machine's offer to the network" (bot.command@1's value is
        // closed), so the model carries the community/ prefix; the Link ai plugin strips it before its model server
        // sees it and enforces the offer. The prefix never reaches the local model.
        const asked = community && !String(model).startsWith('community/') ? `community/${model}` : model;
        const value = { model: asked, messages, ...(maxTokens ? { max_tokens: Math.min(32768, Math.max(1, Math.round(maxTokens))) } : {}), ...(temperature != null ? { temperature: Math.min(2, Math.max(0, Number(temperature))) } : {}),
            ...(Array.isArray(tools) && tools.length ? { tools, ...(toolChoice === 'none' || toolChoice === 'auto' ? { tool_choice: toolChoice } : {}) } : {}) };
        const body = await post(machine, subject, value, { signal, timeoutMs });
        const d = body.data || {};
        const u = d.usage || {};
        const said = String((d.message && d.message.content) || '');
        const calls = d.message && Array.isArray(d.message.tool_calls) && d.message.tool_calls.length ? d.message.tool_calls : null;
        // The whole message too, for a chat completion: the calls the model asked for, if any (none ran on the machine).
        const message = { role: 'assistant', content: calls && !said.trim() ? null : said, ...(calls ? { tool_calls: calls } : {}) };
        // For a community offer the model is evidence: the model server's own word, never the request's, because
        // verification compares what the machine SAID it served, and an echo proves nothing. The Link ai plugin
        // fills its answer's `model` with the requested one when its model server names none, so that field equal
        // to the request is not evidence; a different id can only have come from the server. An explicit
        // `reported_model` (the model server's own field, passed through untouched) is evidence either way.
        // Missing stays missing (null). The person's own machine is not verified: its run keeps the model Bot
        // names, or the one asked for, as before.
        const bare = (m) => String(m).replace(/^community\//, '');
        const named = typeof d.model === 'string' && d.model ? bare(d.model) : null;
        const reported = typeof d.reported_model === 'string' && d.reported_model ? bare(d.reported_model)
            : named && named !== bare(model) ? named : null;
        return { ...textStatus.openAi(d), text: said.trim(), message, finish: typeof d.finish_reason === 'string' ? d.finish_reason : (calls ? 'tool_calls' : 'stop'), model: community ? reported : (d.model || model), usage: { input: u.prompt_tokens || 0, output: u.completion_tokens || 0, cached: 0 } };
    }

    /** One `ai` command to a machine through Bot as the person (X-OV-Subject) → Bot's ack body; a refusal or a miss throws. */
    async function post(machine, subject, value, { signal = null, timeoutMs = 120000, privatePayload = false } = {}) {
        const token = await tokenClient().getToken({ audience: 'openvibe.bot' });
        let res;
        try {
            res = await fetchImpl(`${base}/api/v1/machines/${encodeURIComponent(machine)}/commands`, {
                method: 'POST',
                headers: { ...headersFor(token, subject), 'Content-Type': 'application/json' },
                body: JSON.stringify({ kind: 'ai', value, ms: Math.min(600000, Math.max(5000, timeoutMs)) }),
                ...(privatePayload ? { redirect: 'error', cache: 'no-store' } : {}),
                signal: signal || AbortSignal.timeout(Math.min(610000, timeoutMs + 10000)),
            });
        } catch (err) {
            throw new AiError(503, 'machine.unreachable', `OpenVibe.Bot did not answer: ${String(err && err.message || err).slice(0, 200)}`);
        }
        const body = await res.json().catch(() => null);
        if (!res.ok) {
            const code = (body && body.code) || 'machine.refused';
            const why = (body && (body.detail || body.reason || body.title)) || `OpenVibe.Bot answered ${res.status}`;
            throw new AiError(res.status === 404 ? 404 : res.status === 403 ? 403 : 502, code, String(why).slice(0, 300));
        }
        if (!body || body.result !== 'ack') throw new AiError(502, 'machine.failed', `the machine did not answer: ${String((body && (body.reason || body.result)) || 'no answer').slice(0, 200)}`);
        return body;
    }

    /**
     * Vectors from a model on one named machine (contracts 0.448.0: bot.command@1's ai value { model, input }; Link
     * v0.82.0 answers { model, embeddings, usage }). → { vectors, model, usage }, in the order of `input`.
     */
    async function embed({ machine, subject, model, input, signal = null, timeoutMs = 60000, privatePayload = false } = {}) {
        if (!enabled) throw new AiError(503, 'machine.unavailable', 'a person\'s own machine cannot be reached from this service (OV_BOT_INTERNAL_URL)');
        if (!MACHINE_RE.test(String(machine)) || !SUBJECT_RE.test(String(subject)) || !model) throw new AiError(422, 'credential.invalid', 'an embedding on a machine names a dev_ machine of a usr_ person and a model');
        // A text, or (plan 3.3b, CLIP) {text} / {image: base64} as Link's ai plugin 0.6.0 takes them; anything else is text.
        const texts = (Array.isArray(input) ? input : [input]).map((x) => (x && typeof x === 'object' && !Array.isArray(x) && (typeof x.image === 'string' || typeof x.text === 'string')
            ? (typeof x.image === 'string' ? { image: x.image } : { text: x.text }) : String(x == null ? '' : x)));
        if (!texts.length) return { vectors: [], model, usage: { input: 0, output: 0, cached: 0 } };
        const body = await post(machine, subject, { model: String(model), input: texts }, { signal, timeoutMs, privatePayload });
        const d = body.data || {};
        if (privatePayload && d.model !== model) throw new AiError(502, 'machine.failed', 'the machine did not identify the requested model');
        if (!Array.isArray(d.embeddings) || d.embeddings.length !== texts.length || !d.embeddings.every((v) => Array.isArray(v) && v.length)) {
            throw new AiError(502, 'machine.failed', 'the machine gave no embeddings');
        }
        const u = d.usage || {};
        return { vectors: d.embeddings, model: d.model || model, usage: { input: u.prompt_tokens || u.total_tokens || 0, output: 0, cached: 0 } };
    }

    /**
     * Read-aloud in a voice on the person's own machine (plan 141; contracts bot.command@1 1.2.0's speech value
     * { model, input, voice, speed? }, Link ai plugin 0.7.0). Only a machine of theirs that is on, lets their AI use
     * it, says ai.speech and lists both the voice and the model is asked, one after another; never anyone else's
     * machine and never another voice. The words are sent once a machine and kept nowhere here.
     *   → { audio: Buffer, mimeType, model, voice, machine }
     */
    async function speak({ subject, model, voice, input, speed = 1, signal = null, timeoutMs = 60000 } = {}) {
        if (!enabled) throw new AiError(503, 'machine.unavailable', 'a person\'s own machine cannot be reached from this service (OV_BOT_INTERNAL_URL)');
        if (!SUBJECT_RE.test(String(subject)) || typeof model !== 'string' || !model || model.length > 200 || !SPEECH_VOICE_RE.test(String(voice))
            || typeof input !== 'string' || !input.trim() || input.length > SPEECH_MAX_CHARS || !(Number(speed) >= 0.5 && Number(speed) <= 2)) {
            throw new AiError(422, 'input.invalid', `a reading on your own computer is 1 to ${SPEECH_MAX_CHARS} characters, a voice and a model it lists, at a speed of 0.5 to 2`);
        }
        const machines = await listed(subject, signal);
        const ids = machines.filter((m) => m && MACHINE_RE.test(String(m.id)) && m.online && m.ai_models !== false && m.computer && m.computer.ai
            && m.computer.ai.ready !== false && m.computer.ai.speech === true && Array.isArray(m.computer.ai.voices) && m.computer.ai.voices.includes(voice)
            && Array.isArray(m.computer.ai.models) && m.computer.ai.models.includes(model)).map((m) => m.id).slice(0, MAX_TRIED);
        if (!ids.length) throw new AiError(503, 'machine.none', 'none of your own computers is on with this voice and lets your AI use it');
        const value = { model, input, voice, ...(Number(speed) !== 1 ? { speed: Number(speed) } : {}) };
        const tried = [];
        for (const id of ids) {
            try {
                const d = (await post(id, subject, value, { signal, timeoutMs, privatePayload: true })).data || {};
                const audio = typeof d.audio === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(d.audio) ? Buffer.from(d.audio, 'base64') : null;
                if (d.model !== model || d.voice !== voice || !SPEECH_MIMES.has(d.mime_type) || !audio || !audio.length || audio.length > SPEECH_MAX_AUDIO) {
                    throw new AiError(502, 'machine.failed', 'the machine gave no reading in that voice');
                }
                return { audio, mimeType: d.mime_type, model, voice, machine: id };
            } catch (err) {
                if (signal && signal.aborted) throw err;
                if (err && (err.status === 403 || err.status === 422)) throw err;
                tried.push(String((err && err.code) || 'machine.failed').slice(0, 60));
            }
        }
        throw new AiError(503, 'machine.none', `none of your own computers read it (${tried.join(', ')})`);
    }

    /**
     * The person's computers that let their AI use their models, for their own settings page: name, whether it is on,
     * its models (with kinds: what each one does, modelKind) and whether its Link can pass tools. [] when Bot cannot be
     * reached.
     */
    async function mine(subject, signal = null) {
        if (!enabled || !SUBJECT_RE.test(String(subject))) return [];
        const list = await listed(subject, signal || AbortSignal.timeout(5000)).catch(() => []);
        return list.filter((m) => m && MACHINE_RE.test(String(m.id)) && m.ai_models !== false && m.computer && m.computer.ai).map((m) => ({
            id: m.id, name: String(m.name || 'A computer').slice(0, 80), online: !!m.online,
            models: Array.isArray(m.computer.ai.models) ? m.computer.ai.models.filter((x) => typeof x === 'string').slice(0, 40) : [],
            kinds: kindsOf(m.computer.ai),
            tools: m.computer.ai.tools === true,
        }));
    }

    return { enabled, chat, embed, speak, mine };
}

/**
 * What a machine's model does (12-13, UI note #693: Blog's picture picker listed seven of ov-node-01's models, text,
 * embedding and CLIP ones, as ways to draw a cover). Link reports Ollama's models by name only, and the models it
 * serves itself with an `embedding` flag; the rest is told by the name's well-known families.
 *   → 'embedding' | 'image' | 'chat'
 */
const EMBEDDING_NAME = /(^|[^a-z])(embed|embedding|bge|e5|gte|minilm|clip|siglip|nomic-embed|mxbai|arctic-embed|rerank)([^a-z]|$)/i;
const IMAGE_NAME = /(^|[^a-z])(flux|stable-diffusion|sdxl|sd3|sd-?1\.5|sd-?2|playground-v|kandinsky|dall-?e)([^a-z]|$)/i;
function modelKind(name, served = null) {
    if (served && served.embedding === true) return 'embedding';
    const n = String(name || '');
    if (EMBEDDING_NAME.test(n)) return 'embedding';
    if (IMAGE_NAME.test(n)) return 'image';
    return 'chat';
}
function kindsOf(ai) {
    const served = new Map((Array.isArray(ai && ai.serving) ? ai.serving : []).filter((s) => s && typeof s.model === 'string').map((s) => [s.model, s]));
    const out = {};
    for (const m of (Array.isArray(ai && ai.models) ? ai.models : []).filter((x) => typeof x === 'string').slice(0, 40)) out[m] = modelKind(m, served.get(m));
    return out;
}

module.exports = { createMachineModels, modelKind, kindsOf };
