'use strict';
/**
 * Owner inputs (the owner-setup design of 2026-11-07): what the admin panel's Setup tab shows for AI's keys, and the
 * test hook behind its Test button.
 *
 *   POST /internal/config/:namespace/test/:key   (ai.config.manage, the same guard as the config routes)
 *     → 200 { ok, message, state, source, namespace, key, tested_at }   (409 config.not_set when nothing is set)
 *       An account row (Vertex AI) also answers cap_control { state: none | provider | unknown, providers, message }.
 *       The shape of openvibe-shared 4.125.0's test hook ({ ok, message }, 409 config.not_set) with more beside it:
 *       state is connected (the provider accepted it) or not_working (refused, or no answer); source is where the
 *       value came from: vault (entered in the admin panel) or env (the server's settings file, which the code falls
 *       back to and so is tested too). The value is read on the server, sent only to the provider it belongs to, and
 *       never appears in the answer, a log line or an error: a provider's own message is scrubbed of it and cut to one
 *       short line. It is mounted before the config routes, so a Shared upgrade's own hook never shadows it.
 *       A provider key's answer also carries tested { source, revision } (the ai.provider_keys revision whose saved
 *       value was sent: the revision that saved that value, which later revisions leaving the key alone do not move;
 *       null when that revision cannot be established, never a revision that did not save it),
 *       authorization (accepted | refused | unknown: a timeout, a 408, a 429, a provider with no free check, or a model
 *       list that answers neither 2xx, 402 nor 401/403 proves nothing), availability { state: available | limited | unavailable | unknown, reason } and
 *       setup { active_revision, current: { revision, value }, staged }, and its message ends with the same in words,
 *       within the 300 characters Network's Setup keeps. Its state is connected, not_working or unknown (the key was
 *       neither accepted nor refused), and ok is true only when connected, or when unknown because nothing free can
 *       check the key (Network's Setup reads only ok, so such a key is not shown Not working, as before); a timeout, a
 *       408, a 429, a 5xx or another 4xx stays ok false. A key saved in Setup that does not open,
 *       with no settings-file key behind it, is answered 200 not_working with its revision, not 409 config.not_set.
 *
 * Every test makes one cheap authenticated read: the provider's model list, the GPU marketplace's account or
 * instance list. Nothing is created, rented or spent.
 */
const { PRESETS } = require('./console/presets');
const { GPU_HOSTS, SERVER_HOSTS, ACCOUNTS } = require('./setup/hosts');
const { ovhHeaders, ociHeaders, googleAccessToken } = require('./setup/signing');

// The Setup groups by id (openvibe-shared's OWNER_INPUT_GROUPS, 4.125.0 and the 4.250.0 servers group):
// x-owner-input.group is one of these ids.
const SETUP_GROUPS = Object.freeze(['money', 'ai-providers', 'gpus', 'servers', 'voices', 'chat-apps', 'sign-in-apps',
    'data-sources', 'design-publishing', 'domains', 'legal']);
const TEST_TIMEOUT_MS = 10_000;

/** Where to get a provider's key, by the origin of its base URL: the presets' key pages, and a line on what to pick. */
const KEY_HOW = Object.freeze({
    deepseek: 'Sign in, open API keys and create one. DeepSeek only answers while the account has a topped-up balance.',
    openrouter: 'Create a key; give it a credit limit to cap what OpenVibe can spend through it.',
    groq: 'Create an API key. The free tier is enough to test it; paid limits need billing on the account.',
    gemini: 'Create an API key in a Google Cloud project; turn billing on in that project for paid limits.',
    mistral: 'Create an API key in a workspace on a paid plan (the free Experiment plan works for testing).',
    together: 'Open Settings, API keys, and create a key for the account that pays for it.',
    fireworks: 'Open Account, API keys, and create a key.',
    cerebras: 'Sign in, open API Keys and create one.',
    xai: 'Open API Keys in the xAI console and create a key that may use chat models.',
    openai: 'Create a secret key for the project that pays for it. A restricted key needs Models read and Model capabilities write.',
    anthropic: 'Create a key in the workspace that pays for it (Settings, API keys).',
    'deepseek-anthropic': 'Sign in, open API keys and create one. DeepSeek only answers while the account has a topped-up balance.',
    'minimax-anthropic': 'Open Account, Interface key, and create an API key for the pay-as-you-go plan.',
    tencent: 'Activate TokenHub on a Tencent Cloud international account, open API Key Management and create a key; if you limit its scope, include hy4-flash and hy4.',
});

function originOf(url) {
    try { const u = new URL(String(url || '')); return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : ''; } catch { return ''; }
}

/** { get_it_at, get_it_how } for a provider record ({ key, base_url }): its preset's key page, else its own site. */
function keyPage(provider) {
    const origin = originOf(provider && provider.base_url);
    const preset = PRESETS.find((p) => p.keys && p.base_url && (p.id === (provider && provider.key) || (origin && originOf(p.base_url) === origin && p.base_url.replace(/\/+$/, '') === String(provider.base_url || '').replace(/\/+$/, ''))))
        || PRESETS.find((p) => p.keys && p.base_url && origin && originOf(p.base_url) === origin);
    if (preset) return { get_it_at: preset.keys, get_it_how: KEY_HOW[preset.id] || 'Sign in at the provider, open its API keys page and create a key.' };
    const site = origin && origin.startsWith('https:') ? origin.replace(/\/\/api\./, '//') : null;
    return { get_it_at: site, get_it_how: 'Sign in at the provider, open its API keys page and create a key for the account that pays.' };
}

/** One line, at most 200 characters, with every given secret replaced. */
function oneLine(text, secrets = []) {
    let s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    for (const v of secrets) {
        if (typeof v !== 'string' || v.length < 4) continue;
        s = s.split(v).join('[hidden]');
        if (v.length >= 12) s = s.split(v.slice(0, 12)).join('[hidden]');
    }
    return s.length > 200 ? `${s.slice(0, 199)}…` : s;
}

/** A fetch with a time limit; never throws, answers { status, json, error }. */
async function probe(fetchImpl, url, { headers = {}, method = 'GET', body, timeoutMs = TEST_TIMEOUT_MS } = {}) {
    let res;
    try {
        const h = { 'User-Agent': require('./providers/common').AGENT, Accept: 'application/json', ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
        res = await fetchImpl(url, { method, headers: h, ...(body !== undefined ? { body } : {}), signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
        return { status: 0, json: null, error: err && err.name === 'TimeoutError' ? 'it did not answer within 10 seconds' : `it could not be reached (${(err && (err.code || err.message)) || 'network error'})` };
    }
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, json, error: null };
}

/** The provider's own refusal text, if it sent one. */
function providerSays(json) {
    if (!json || typeof json !== 'object') return '';
    const e = json.error;
    if (typeof e === 'string') return e;
    if (e && typeof e.message === 'string') return e.message;
    if (typeof json.message === 'string') return json.message;
    if (typeof json.detail === 'string') return json.detail;
    return '';
}

function refused(name, r) {
    if (r.error) return `${name} ${r.error}.`;
    const says = providerSays(r.json);
    if (r.status === 401 || r.status === 403) return `${name} refused the key (${r.status})${says ? `: ${says}` : '.'}`;
    if (r.status === 402) return `${name} accepted the key but says the account has no balance (402)${says ? `: ${says}` : '.'}`;
    if (r.status === 429) return `${name} is limiting requests right now (429); try again in a minute.`;
    return `${name} answered ${r.status}${says ? `: ${says}` : '.'}`;
}

// Answers that say nothing about the key: a request timeout (408) and a rate limit (429), beside no answer and a 5xx.
const SAYS_NOTHING = new Set([408, 429]);

/**
 * What a provider's answer proves about the key (plan 35): refused only when it says so (401/403, or the answers its
 * key check names); accepted when it let the key through (402 included: the key opened, the account is empty);
 * unknown for no answer, a 408, a 429 or a 5xx, which say nothing about the key. A model list reads its own answer
 * (testProviderKey): only 2xx and 402 accept a key there.
 */
function authorizationOf(r, no = [401, 403]) {
    if (no.includes(r.status)) return 'refused';
    if (r.status > 0 && r.status < 500 && !SAYS_NOTHING.has(r.status)) return 'accepted';
    return 'unknown';
}

/** The voice each speech provider's key test speaks with (one of its own). */
const SPEECH_TEST_VOICE = Object.freeze({ polly: 'pl_joanna_neural', 'google-tts': 'gc_neural_chad' });

/** Speak "OpenVibe is ready." with the key; ok when audio comes back. The message never carries a secret. */
async function testSpeechKey(provider, key, { fetchImpl, env, name }) {
    const { createSpeechProvider, VOICES, pollyEngineServed } = require('./providers/speech');
    const secrets = [key, env.AI_POLLY_SECRET_ACCESS_KEY].filter(Boolean);
    // A region without Polly's neural voices (us-east-2) is refused before any call, which tested no key at all: there
    // the line is spoken by a standard voice, which every region has.
    let voice = SPEECH_TEST_VOICE[provider.kind];
    if (provider.kind === 'polly' && !pollyEngineServed(VOICES[voice].engine, env.AI_POLLY_REGION || 'us-east-1')) voice = 'pl_joanna_std';
    try {
        const sp = createSpeechProvider(provider, { apiKey: key, fetchImpl, env });
        const out = await sp.speak({ model: provider.key, voice, text: 'OpenVibe is ready.', format: 'mp3', timeoutMs: TEST_TIMEOUT_MS });
        const bytes = out && out.audio ? out.audio.length : 0;
        if (!bytes) return { ok: false, authorization: 'unknown', message: `${name} answered without audio.` };
        return { ok: true, authorization: 'accepted', message: `${name} accepted the key and spoke a test line (${bytes} bytes of audio).` };
    } catch (err) {
        const authorization = err && (err.status === 401 || err.status === 403) ? 'refused' : 'unknown';
        return { ok: false, authorization, message: oneLine(`${name} ${authorization === 'refused' ? 'refused' : 'did not speak'} the test line: ${(err && err.message) || err}`, secrets) };
    }
}

/** A key nobody has: what a provider answers to it is what its answer to a real one is measured against. */
const madeUpKey = () => `ov-made-up-${require('crypto').randomBytes(12).toString('hex')}`;

/**
 * Many providers show their model list to everyone, so "it lists 70 models" says nothing about the key (2026-12-07: twelve of them passed the test
 * with a made-up key). Then the question is one that only a key opens and that costs nothing: a chat with a model that does not exist, and, where
 * the model is looked at before the key, one of its own models with no message. → 'good' | 'bad' | 'unknown' (it answers both keys alike)
 */
async function tellsApart({ fetchImpl, base, headersFor, key, models }) {
    const ask = (k, body) => probe(fetchImpl, `${base}/chat/completions`, { headers: headersFor(k), method: 'POST', body: JSON.stringify(body) });
    const no = (r) => r.status === 401 || r.status === 403;
    const questions = [{ model: 'openvibe-key-check', messages: [{ role: 'user', content: '.' }], max_tokens: 1 }, ...(models.length ? [{ model: models[0], messages: [] }] : [])];
    for (const body of questions) {
        const fake = await ask(madeUpKey(), body);
        if (!no(fake)) continue;   // it does not look at the key here
        const real = await ask(key, body);
        if (real.status === 0 || SAYS_NOTHING.has(real.status) || real.status >= 500) return { verdict: 'unknown', r: real };
        return { verdict: no(real) ? 'bad' : 'good', r: real };
    }
    return { verdict: 'unknown', r: null };
}

/**
 * Test one provider key: the provider's model list, which every OpenAI-compatible API, Anthropic and Gemini serve
 * for free. provider is the registry record; key the value to test.
 */
async function testProviderKey(provider, key, { fetchImpl, env = process.env }) {
    const name = provider.display_name || provider.key;
    // A voice provider has no model list: it speaks one short line with the key (Amazon Polly signs with the key and
    // its secret; 12-05 the generic test asked https://polly.amazonaws.com/models, which does not exist).
    if (SPEECH_TEST_VOICE[provider.kind]) return testSpeechKey(provider, key, { fetchImpl, env, name });
    const base = String(provider.base_url || '').replace(/\/+$/, '');
    if (!base) return { ok: false, message: `${name} has no base URL, so there is nothing to send the key to.` };
    // A provider with no model list (a search API) names one free authenticated read and the answers that mean the key
    // itself was refused; any other answer under 500 means the key got past the provider's check (12-06: Parallel has
    // no /models, so its good key showed Not working on Setup).
    // the stored row, else the pool entry itself: a row seeded before key_check existed has none until its next seed
    // (12-06: Parallel's row, updated before the deploy, still went to /models)
    const ours = (require('./providers/pool-providers').byKey.get(provider.key) || {}).key_check;
    const kc = (provider.metadata && provider.metadata.key_check) || ours;
    // A provider with nothing free to ask says so instead of showing a good key as not working.
    const none = (require('./providers/pool-providers').byKey.get(provider.key) || {}).no_free_check;
    if (none && !kc) return { ok: true, unproven: true, message: `Saved. ${name} has no free way to check a key: ${none}.` };
    if (kc && kc.url) {
        // A second address of the same company (fal.ai's account API beside fal.run) only when this code names it, never from a stored row.
        try { if (new URL(kc.url).origin !== new URL(base).origin && !(ours && ours.also && ours.also === new URL(kc.url).origin)) return { ok: false, message: `${name} has a key-check address on a different origin.` }; }
        catch { return { ok: false, message: `${name} has an invalid key-check address.` }; }
        const header = kc.header || (provider.metadata || {}).auth_header || (provider.auth_mode === 'x-api-key' ? 'x-api-key' : 'Authorization');
        // the scheme the provider wants before the key (Deepgram: "Token"), a POST and its body when the only free check
        // is a request the provider rejects as incomplete (Exa, Voyage: 12-06, all answered 404 to the /models test)
        // basic: the key is login:password; query: a provider that only takes its key in the address (SerpApi), as its adapter does
        const value = kc.basic ? require('./basic-auth').basicAuthOf(key) : header.toLowerCase() === 'authorization' ? `${kc.scheme || 'Bearer'} ${key}` : key;
        const kh = provider.auth_mode === 'none' || kc.query ? {} : { [header]: value };
        const at = new URL(kc.url);
        if (kc.query) at.searchParams.set(kc.query, key);
        const r = await probe(fetchImpl, at.href, { headers: kh, method: kc.method || 'GET', body: kc.body });
        const no = Array.isArray(kc.refused) && kc.refused.length ? kc.refused : [401, 403];
        // refused_code: a provider that says 422 both to a bad key and to an incomplete question (Brave) names the reason in its answer
        const code = r.json && r.json.error && r.json.error.code;
        if (kc.refused_code && code === kc.refused_code) return { ok: false, authorization: 'refused', message: refused(name, { ...r, status: 401 }) };
        const authorization = authorizationOf(r, no);
        if (authorization === 'accepted') return { ok: true, authorization, message: `${name} accepted the key.` };
        return { ok: false, authorization, message: refused(name, r) };
    }
    let url = `${base}/models`;
    let headers = { Authorization: `Bearer ${key}` };
    if (provider.kind === 'anthropic') {
        headers = /anthropic\.com/i.test(base) ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { 'x-api-key': key, Authorization: `Bearer ${key}`, 'anthropic-version': '2023-06-01' };
        if (!/\/v1$/.test(base) && /anthropic\.com/i.test(base)) url = `${base}/v1/models`;
    } else if (provider.key === 'gemini' || provider.kind === 'gemini' || provider.kind === 'gemini-tts' || provider.metadata?.api_family === 'google') {
        // Gemini's voices speak with the Gemini key (12-06: the test asked generativelanguage.googleapis.com/models, 404)
        url = 'https://generativelanguage.googleapis.com/v1beta/models';
        headers = { 'x-goog-api-key': key };
    }
    if (provider.metadata && provider.metadata.models_endpoint) url = provider.metadata.models_endpoint;
    if (provider.auth_mode === 'none') headers = {};
    else if (provider.kind !== 'anthropic' && provider.key !== 'gemini' && provider.kind !== 'gemini' && provider.kind !== 'gemini-tts' && provider.metadata?.api_family !== 'google' && provider.auth_mode === 'x-api-key') headers = { 'x-api-key': key };
    // A configured models endpoint receives a key only on the origin the owner entered it for.
    try { if (new URL(url).origin !== new URL(base).origin) return { ok: false, message: `${name} has a model-list address on a different origin.` }; }
    catch { return { ok: false, message: `${name} has an invalid model-list address.` }; }
    const r = await probe(fetchImpl, url, { headers });
    if (r.status >= 200 && r.status < 300) {
        const list = Array.isArray(r.json) ? r.json : r.json && (Array.isArray(r.json.data) ? r.json.data : Array.isArray(r.json.models) ? r.json.models : null);
        if (!list) return { ok: false, message: `${name} answered without a model list.` };
        const models = list.map(m => m.id || m.name).filter(x => typeof x === 'string');
        const lists = `lists ${list.length} model${list.length === 1 ? '' : 's'}`;
        // The control: does the same list open for a key nobody has? Only where the key is sent as a bearer token or x-api-key of an OpenAI-like API.
        const headersFor = (k) => Object.fromEntries(Object.entries(headers).map(([h, v]) => [h, String(v).split(key).join(k)]));
        if (provider.auth_mode !== 'none' && (headers.Authorization || headers['x-api-key']) && provider.kind !== 'anthropic') {
            const fake = await probe(fetchImpl, url, { headers: headersFor(madeUpKey()) });
            if (fake.status >= 200 && fake.status < 300) {
                const { verdict, r: asked } = await tellsApart({ fetchImpl, base, headersFor, key, models });
                if (verdict === 'bad') return { ok: false, authorization: 'refused', message: refused(name, asked) };
                if (verdict === 'unknown') return { ok: true, unproven: true, message: `${name} ${lists}, but to anyone: nothing free tells whether this key works.`, models };
                if (asked.status === 402) return { ok: true, message: `${name} accepted the key and ${lists}. The account has no balance yet (402).`, models };
            }
        }
        return { ok: true, message: `${name} accepted the key and ${lists}.`, models };
    }
    // The model list itself answered. 402 is the key let through to an empty account (DeepSeek), as the key check and
    // the control above read it: accepted, and the test passes with the balance said. Any other 4xx (404 at a wrong
    // address, 400, 422) checked no key, so it proves nothing either way; only 401/403 refuse it.
    if (r.status === 402) return { ok: true, authorization: 'accepted', message: refused(name, r) };
    return { ok: false, authorization: r.status === 401 || r.status === 403 ? 'refused' : 'unknown', message: refused(name, r) };
}

/**
 * Where a provider key's test stands in the saved settings (plan 35; owner audit 12-08: a test passed on the server's
 * settings file key while the key saved in Setup was refused). Read before the test runs, from the ai.provider_keys
 * store, the vault's opened value, the catalogue and the pool:
 *   active        the namespace's active revision (any provider's change moves it)
 *   revision      the revision that saved the value this key has now: the one whose saved value the test sends when
 *                 the source is vault. It stays the same across later revisions that leave this key alone (another
 *                 provider's key, an address moved and moved back), so a test answer and a later one name the same
 *                 revision for the same saved value; null when Setup holds no key, and null (unknown) when the
 *                 revision that saved it cannot be established (the history could not be read). A revision that never
 *                 saved the key is never named.
 *   saved         in_use (Setup holds a key and it opened) | locked (Setup holds a key that does not open, so the code
 *                 and the test fall back to the settings file) | not_saved | unknown (whether Setup holds a key could
 *                 not be read: it may be a locked one, so the settings file's key behind it is never counted as working)
 *   staged        the newest proposed revision, not active yet, that changes this key or its address (never tested);
 *                 { revision: null, unknown: true } when the proposed revisions could not be read (never null for that)
 *   availability  whether routing may send work to the provider now, apart from its key: available | limited (some of
 *                 its eligible models are paused, the others still route) | unavailable (turned off, every eligible
 *                 model paused, no model left that routing may use, or a chat provider with no catalogue model at
 *                 all) | unknown (its health could not be read, or
 *                 reads a state routing does not name, so nothing is claimed), with the reason in plain words. A
 *                 model's own open circuit pauses that model only, as routing reads it (providers/index.js
 *                 health(key, model)). A search engine of the provider whose circuit is open (a search failed in
 *                 the last minute) is skipped by automatic search, so it counts as paused too (search: the search
 *                 service, whose paused(ids) names them).
 */
async function providerKeyState({ store, key, provider, own, pool = null, registry = null, search = null }) {
    const active = store && store.revision ? store.revision() : null;
    let marker = null;
    let unread = false;
    if (store && !own) {
        try { marker = await store.secretMarker(key); } catch { unread = true; }
    } else if (store) {
        // A key in use: its marker says which address its value is sealed to (savedRevision), nothing more.
        try { marker = await store.secretMarker(key); } catch { unread = true; }
    }
    const saved = own ? 'in_use' : unread ? 'unknown' : marker && marker.fingerprint ? 'locked' : 'not_saved';
    // In a sealed store the marker tells the envelope sent from an older one with the same fingerprint (savedRevision):
    // without it the revision that saved the opened key cannot be established, so none is named.
    const revision = saved === 'not_saved' || saved === 'unknown' || (unread && store.sealed) ? null
        : await savedRevision(store, key, active, { marker, saved });
    let staged = null;
    try { staged = store ? await stagedRevision(store, key, active) : null; } catch { staged = { revision: null, unknown: true }; }
    return { active, revision, saved, staged, availability: await availabilityOf(provider, { pool, registry, search }) };
}

/**
 * Every row of the store's history from the newest down, a page at a time, until visit answers true or the history
 * ends. No page cap: a cap would leave an old enough row unread and the answer wrong. The store pages by revision
 * (newest first, below `before`), so a page that does not move below the last one ends the walk instead of looping.
 * Only an empty page is the end of the history: an answer that is not a list throws (cannot be read), so an unread
 * history never names its oldest row read as the start.
 */
async function walkHistory(store, visit, before = null) {
    for (;;) {
        const rows = await store.history({ limit: 200, before });
        if (!Array.isArray(rows)) throw new Error('the history could not be read');
        if (!rows.length) return;
        for (const s of rows) {
            if (before != null && !(s.revision < before)) return;
            before = s.revision;
            if (await visit(s)) return;
        }
    }
}

/** The newest proposed revision above the active one that changes this key or its address, or null (never tested). */
async function stagedRevision(store, key, active) {
    const origin = key.replace(/\.key$/, '.origin');
    let staged = null;
    await walkHistory(store, async (s) => {
        if (active != null && s.revision <= active) return true;   // every row from here down is older than the active one
        if (s.state !== 'proposed') return false;
        const changes = await store.changes(null, { revision: s.revision });
        if (changes.includes(key) || changes.includes(origin)) { staged = { revision: s.revision }; return true; }
        return false;
    });
    return staged;
}

// The states a revision is in once it took effect: active now, or active once and replaced since.
const IN_EFFECT = new Set(['active', 'superseded', 'rolled_back']);

/**
 * The revision that saved a secret key's current value: from the active revision back through the revisions that took
 * effect, the oldest of the unbroken run that holds the same value (by its marker's fingerprint, never the value).
 * null (unknown, never a guess) when the history cannot be read; null too when the active revision holds no value for
 * the key.
 *
 * In a sealed store the same fingerprint is not yet the same saved value: the same key entered again after its
 * provider moved is a new envelope, sealed to the new address, while the revision it was locked in still holds the
 * old one. The value Setup holds now is sealed to `marker.bound_to`, so a revision holds that same value only where it
 * opens exactly when its own address is that one (a moved-away revision holding it is locked); a revision that opens
 * elsewhere, or is locked at that address, holds another envelope and ends the run.
 */
async function savedRevision(store, key, active, { marker = null, saved = null } = {}) {
    if (active == null || !store || typeof store.history !== 'function') return null;
    const print = (v) => (v && typeof v === 'object' && v.redacted === true && typeof v.fingerprint === 'string' ? v.fingerprint : null);
    const originKey = key.replace(/\.key$/, '.origin');
    const bound = store.sealed && marker && typeof store.changes === 'function' ? String(marker.bound_to || '') : null;
    let want;
    let found = null;
    try {
        await walkHistory(store, async (s) => {
            if (s.revision > active || !IN_EFFECT.has(s.state)) return false;
            const f = print(s.values && s.values[key]);
            if (want === undefined) want = f;
            if (!f || f !== want) return true;
            if (bound !== null && s.revision !== active) {
                const here = typeof s.values[originKey] === 'string' ? s.values[originKey] : '';
                // changes() compares a revision's opened values with the active ones: with the same fingerprint the key
                // differs only where exactly one of the two opens.
                const changed = await store.changes(null, { revision: s.revision });
                if (!Array.isArray(changed)) throw new Error('which revisions opened the key cannot be read');
                const differs = changed.includes(key);
                const opens = saved === 'in_use' ? !differs : differs;
                if (opens !== (here === bound)) return true;
            }
            found = s.revision;
            return false;
        }, active + 1);
        return found;
    } catch { return null; }
}

// The circuit states routing names (providers/index.js circuitBlock): closed and half-open route, open is paused.
const ROUTED = new Set(['closed', 'half_open']);

// The chat adapters (providers/index.js build): routing offers them only as catalogue models.
const CATALOGUE_ROUTED = new Set(['openai', 'responses', 'anthropic', 'gemini']);

/**
 * Whether routing can send work to the provider now, read the way routing reads it; unknown when it cannot be read. For
 * a provider with search engines, the search circuits too: automatic search skips an engine for a minute after it
 * failed (search/index.js circuit.trip), whatever the model pool says.
 */
async function availabilityOf(provider, { pool, registry, search = null }) {
    if (provider.status !== 'active') return { state: 'unavailable', reason: `it is ${provider.status || 'off'} in the provider list` };
    const pooled = await poolAvailabilityOf(provider, { pool, registry });
    const engines = Array.isArray(provider.metadata && provider.metadata.search_adapters) ? provider.metadata.search_adapters.filter((x) => typeof x === 'string') : [];
    if (!engines.length || !search || typeof search.paused !== 'function') return pooled;
    let paused;
    try { paused = await search.paused(engines); } catch { return pooled.state === 'available' ? { state: 'unknown', reason: 'its search health could not be read' } : pooled; }
    if (!Array.isArray(paused) || !paused.length || pooled.state === 'unavailable') return pooled;
    const names = paused.map((p) => p.engine).join(', ');
    const until = Math.max(...paused.map((p) => Number(p.until) || 0));
    const why = `automatic search skips ${names} after a failed search${until ? ` until ${new Date(until).toISOString()}` : ''}`;
    const searchOnly = Array.isArray(provider.capabilities) && !provider.capabilities.some((c) => ['chat', 'speak', 'transcribe', 'embed', 'image'].includes(c));
    if (paused.length === engines.length && searchOnly) return { state: 'unavailable', reason: `paused: ${why}` };
    return { state: 'limited', reason: pooled.reason ? `${pooled.reason}; ${why}` : why };
}

async function poolAvailabilityOf(provider, { pool, registry }) {
    const unknown = { state: 'unknown', reason: 'its health could not be read' };
    if (!pool || typeof pool.health !== 'function' || !registry || typeof registry.listModels !== 'function') return unknown;
    let h;
    let models;
    try {
        h = await pool.health(provider.key, undefined, { readOnly: true });
        models = await registry.listModels({ provider: provider.key });
    } catch { return unknown; }
    if (!h || typeof h.state !== 'string' || !Array.isArray(models)) return unknown;
    const known = (state) => ROUTED.has(state) || state === 'open';
    const marker = (state) => ({ state: 'unknown', reason: `its health reads "${String(state).replace(/[^\w -]/g, '').slice(0, 40)}", which routing does not name` });
    // Routing skips a model that is turned off (model_disabled) or withdrawn by its provider (model_gone): a provider
    // whose every catalogue model is one of those has no route left, whatever its circuits say.
    const eligible = models.filter((m) => m && m.status === 'active' && !(m.metadata && m.metadata.missing_since));
    // A chat provider is offered only through its catalogue models: with none (its model list never synced) routing
    // has nothing of it to send work to. A search engine (its adapter) and a voice provider (a voice pins its own
    // offer, row or not) are reached without catalogue models, so for them an empty catalogue says nothing.
    if (!models.length && CATALOGUE_ROUTED.has(provider.kind)) {
        return { state: 'unavailable', reason: 'no route: it has no model in the catalogue yet; sync its model list' };
    }
    if (models.length && !eligible.length) {
        return { state: 'unavailable', reason: `no route: none of its ${models.length} model${models.length === 1 ? ' is' : 's is'} turned on and still offered` };
    }
    // Per-model circuits when the provider has them (a model with none has no failure of its own); else the legacy
    // provider-wide row, which pauses every model. Half-open is a probe routing still sends, so not paused.
    const circuits = Array.isArray(h.circuits) ? h.circuits.filter(Boolean) : [];
    const rows = new Map(circuits.map((c) => [String(c.model_key || ''), c]));
    if (circuits.length) {
        const odd = eligible.length ? eligible.map((m) => rows.get(m.model_key)).find((c) => c && !known(c.state)) : circuits.find((c) => !known(c.state));
        if (odd) return marker(odd.state);
    } else if (!known(h.state)) return marker(h.state);
    const why = (row) => String((row && row.status_reason) || 'it failed recently');
    if (!eligible.length) return h.state === 'open' ? { state: 'unavailable', reason: `paused: ${why(h)}` } : { state: 'available', reason: null };
    const paused = circuits.length ? eligible.filter((m) => rows.has(m.model_key) && rows.get(m.model_key).state === 'open') : h.state === 'open' ? eligible : [];
    if (!paused.length) return { state: 'available', reason: null };
    const first = rows.get(paused[0].model_key) || h;
    if (paused.length === eligible.length) return { state: 'unavailable', reason: `paused: ${why(first)}` };
    const names = paused.slice(0, 3).map((m) => m.model_key).join(', ') + (paused.length > 3 ? ', …' : '');
    return { state: 'limited', reason: `${paused.length} of ${eligible.length} models paused (${names}): ${why(first)}` };
}

/**
 * The fields and the closing line a provider key's test answer carries beside the provider's own line: which saved
 * value was tested, what the provider said to it (authorization), whether routing can use the provider (availability),
 * and the current and staged revisions. A key saved in Setup that does not open is never reported as working, even
 * when the settings file's key behind it is accepted: that one is named as what was tested instead.
 * authorization is accepted, refused or unknown, three outcomes kept apart: refused only when the provider refused
 * the key; unknown for a timeout, a 429, no answer, or a provider that answers any key alike or has no free check.
 * state follows it (connected | not_working | unknown), never connected for an answer that proves nothing. ok is what
 * Network's Setup dot reads: true for connected, and for an unknown that no free check can ever settle (the hook's ok
 * before plan 35), false otherwise, so a refused, locked or unread saved key is never reported as working. `lines` are in the order they matter: the first (which
 * value and revision were tested) is the one the Setup line must never lose.
 */
function providerKeyReport(name, { ok, unproven, authorization, source, state }) {
    const said = ['accepted', 'refused', 'unknown'].includes(authorization) ? authorization : null;
    const verdict = !source ? 'unknown' : unproven ? 'unknown' : said || (ok ? 'accepted' : 'unknown');
    const tested = { source: source || null, revision: source === 'vault' && state.saved === 'in_use' ? state.revision : null };
    const rev = state.revision != null ? ` (revision ${state.revision})` : '';
    const lines = [];
    // A key in use whose saving revision cannot be established is still the one tested, under no revision.
    if (source === 'vault' && state.saved === 'in_use') {
        lines.push(state.revision != null ? `Tested the key saved in Setup${rev}.` : 'Tested the key saved in Setup; the revision that saved it is unknown.');
    }
    if (state.saved === 'unknown') {
        lines.push(`Whether a key is saved in Setup could not be read, so ${source ? 'the server\'s settings file key was not tested in its place' : 'nothing was tested'}; test again.`);
    }
    if (state.saved === 'locked') {
        lines.push(source
            ? `The key saved in Setup${rev} does not open, so it was not tested and is not used; enter it again.`
            : `Nothing was tested: the key saved in Setup${rev} does not open and the server's settings file has no key behind it; enter it again.`);
    }
    if (source && verdict === 'unknown') lines.push('Unknown: the key was neither accepted nor refused.');
    if (state.staged && state.staged.unknown) lines.push('Whether a revision is staged could not be read; only the active one was tested.');
    else if (state.staged) lines.push(`Revision ${state.staged.revision} is staged, not in use and not tested.`);
    const a = state.availability;
    if (a.state === 'unknown') lines.push(`Whether routing can use ${name} now is unknown: ${a.reason}.`);
    else if (a.state !== 'available') lines.push(`Routing ${a.state === 'limited' ? 'uses only part of' : 'skips'} ${name} now: ${a.reason}.`);
    const outcome = state.saved === 'unknown' ? 'unknown'
        : !source || state.saved === 'locked' || verdict === 'refused' ? 'not_working' : verdict === 'accepted' && ok ? 'connected' : 'unknown';
    // Network's Setup reads only ok (ai-config-proxy.js records it as passed; a failed one is the row's Not working
    // dot). A key that nothing free can check (no free check, or a model list any key opens) keeps the ok the hook
    // always gave it, so a good key there is never shown Not working (12-06, Parallel); its state stays unknown. A
    // saved key that could not be read was not tested, so it never keeps ok.
    const blind = outcome === 'unknown' && state.saved !== 'unknown' && Boolean(unproven) && Boolean(ok);
    return {
        ok: outcome === 'connected' || blind,
        state: outcome,
        line: lines.join(' '),
        lines,
        fields: {
            tested, authorization: verdict, availability: a,
            setup: { active_revision: state.active == null ? null : state.active, current: { revision: state.revision, value: state.saved }, staged: state.staged },
        },
    };
}

// Network's Setup keeps the first 300 characters of a test's message (ai-config-proxy.js TEST_MESSAGE_MAX).
const SETUP_LINE_MAX = 300;

/**
 * One Setup line from the provider's own line and what must survive whole: which value was tested (the settings
 * file's name, or the saved revision) and the report's lines in order. The provider's line is shortened first; a
 * report line that still does not fit is dropped from the end, never the first one.
 */
function fitLine(head, keep, max = SETUP_LINE_MAX) {
    const parts = keep.map((x) => String(x || '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    const minHead = Math.min(head.length, 60);
    while (parts.length > 1 && parts.join(' ').length + minHead + 1 > max) parts.pop();
    const tail = parts.join(' ');
    if (!tail) return head;
    if (!head) return tail.slice(0, max);
    const room = max - tail.length - 1;
    if (room <= 0) return tail.slice(0, max);
    return `${head.length > room ? `${head.slice(0, Math.max(0, room - 1))}…` : head} ${tail}`;
}

/** Test a GPU marketplace key: Vast.ai's current user, RunPod's pod list (both read-only, nothing is rented). */
async function testGpuKey(marketplace, key, { fetchImpl, origin }) {
    if (marketplace === 'vast') {
        const r = await probe(fetchImpl, `${origin || 'https://console.vast.ai'}/api/v0/users/current/`, { headers: { Authorization: `Bearer ${key}` } });
        if (r.status >= 200 && r.status < 300) {
            const credit = r.json && Number.isFinite(Number(r.json.credit)) ? ` The account has $${Number(r.json.credit).toFixed(2)} of credit.` : '';
            return { ok: true, message: `Vast.ai accepted the key.${credit}` };
        }
        return { ok: false, message: refused('Vast.ai', r) };
    }
    const r = await probe(fetchImpl, `${origin || 'https://api.runpod.io'}/v2/pods`, { headers: { Authorization: `Bearer ${key}` } });
    if (r.status >= 200 && r.status < 300) return { ok: true, message: 'RunPod accepted the key.' };
    return { ok: false, message: refused('RunPod', r) };
}

/**
 * The host rows (server/setup/hosts.js): the GPU marketplaces and the servers the owner can configure. The
 * row's own fields are in the catalogue; here they are tested.
 */
const HOST_ROWS = Object.freeze({ gpus: GPU_HOSTS, servers: SERVER_HOSTS });

/** The host row of a group with this id, or null. */
function hostRow(group, id) {
    const list = HOST_ROWS[group] || [];
    return list.find((h) => h.id === String(id || '')) || null;
}

/** The account row with this id (a provider that needs more than one value), or null. */
function accountRow(id) {
    return ACCOUNTS.find((a) => a.id === String(id || '')) || null;
}

/** Fill a row's {placeholders} with the other fields of the same row. */
function fillUrl(url, parts) {
    return String(url || '').replace(/\{(\w+)\}/g, (whole, name) => (parts && parts[name] != null && parts[name] !== '' ? String(parts[name]) : whole));
}

/** The list in an answer: the array the host says it has. */
function listOf(json, name) {
    if (Array.isArray(json)) return json.length;
    if (!json || typeof json !== 'object') return null;
    for (const key of [name, 'data', 'items', 'results', 'offers', 'projects', 'servers']) {
        if (Array.isArray(json[key])) return json[key].length;
    }
    return null;
}

/**
 * Test one host row: one cheap authenticated read of the host's own account, servers or models. Nothing is
 * created, rented or bought. The row's other fields (a consumer key, a region, an organization) are the ones
 * the host asks for; they are read here and never written down.
 */
async function testHostKey(host, key, { fetchImpl, parts = {} } = {}) {
    const spec = host && host.test;
    const name = (host && (host.test && host.test.name)) || (host && host.name) || 'The host';
    if (!spec) return { ok: false, message: `${name} has no public API to read, so there is nothing to test.` };
    let url = fillUrl(spec.url, parts);
    if (spec.regions && parts.region) {
        const region = String(parts.region).trim().toLowerCase();
        if (!Object.hasOwn(spec.regions, region)) return { ok: false, message: `${name}'s region is one of ${Object.keys(spec.regions).join(', ')}.` };
        url = spec.regions[region];
    }
    let headers = {};
    if (spec.auth === 'bearer') headers = { Authorization: `Bearer ${key}` };
    else if (spec.auth === 'basic') headers = { Authorization: `Basic ${Buffer.from(`${parts.user || ''}:${key}`).toString('base64')}` };
    else if (spec.auth === 'x-api-key') headers = { 'X-API-Key': key };
    else if (spec.auth === 'x-auth-token') headers = { 'X-Auth-Token': key };
    else if (spec.auth === 'salad') headers = { 'Salad-Api-Key': key };
    else if (spec.auth === 'verda') {
        const verda = require('./gpu/verda');
        const pair = verda.pairOf(key);
        if (!pair) return { ok: false, message: `${name} needs its client id and client secret as one value: client_id:client_secret.` };
        const t = await probe(fetchImpl, new URL('/v1/oauth2/token', url).href, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', client_id: pair.id, client_secret: pair.secret }) });
        if (!(t.status >= 200 && t.status < 300) || !t.json || !t.json.access_token) return { ok: false, message: refused(name, t) };
        headers = { Authorization: `Bearer ${t.json.access_token}` };
    }
    else if (spec.auth === 'ovh') {
        if (!parts.application_key || !parts.consumer_key) return { ok: false, message: `${name} needs its application key and consumer key before the key can be tested.` };
        headers = ovhHeaders({ applicationKey: parts.application_key, applicationSecret: key, consumerKey: parts.consumer_key, method: 'GET', url });
    } else if (spec.auth === 'oci') {
        if (!parts.tenancy || !parts.user || !parts.fingerprint || !parts.region) {
            return { ok: false, message: `${name} needs its tenancy, user, fingerprint and region before the key can be tested.` };
        }
        headers = ociHeaders({ tenancy: parts.tenancy, user: parts.user, fingerprint: parts.fingerprint, privateKey: key, method: 'GET', url });
    } else return { ok: false, message: `${name} has no way to sign its requests.` };
    const r = await probe(fetchImpl, url, { headers });
    if (r.status >= 200 && r.status < 300) {
        if (!spec.list) return { ok: true, message: `${name} accepted the key.` };
        const items = listOf(r.json, spec.list_path || spec.list);
        if (items == null) return { ok: false, message: `${name} answered without a ${spec.list} list.` };
        const noun = items === 1 ? String(spec.list).replace(/s$/, '') : spec.list;
        return { ok: true, message: `${name} accepted the key and lists ${items} ${noun}.` };
    }
    return { ok: false, message: refused(name, r) };
}

/**
 * Test one account row: a provider that needs more than one value (Vertex AI's service account, project and
 * region). The service account's JSON key buys a short access token from Google and the token is used for
 * one read: the publisher models of that region.
 */
async function testAccountKey(account, key, { fetchImpl, parts = {} } = {}) {
    const spec = account && account.test;
    const name = (account && account.name) || 'The account';
    if (!spec) return { ok: false, message: `${name} has no way to test its key.` };
    let parsed = null;
    try { parsed = typeof key === 'string' ? JSON.parse(key) : key; } catch { parsed = null; }
    if (!parsed || !parsed.client_email) return { ok: false, message: `${name} needs the service account's JSON key, pasted whole.` };
    const project = parts.project || parsed.project_id || '';
    const region = parts.region || '';
    if (!project) return { ok: false, message: `${name} needs the Google Cloud project id before the key can be tested.` };
    if (!region) return { ok: false, message: `${name} needs the region before the key can be tested.` };
    const token = await googleAccessToken({ serviceAccount: parsed, fetchImpl });
    if (!token.ok) return { ok: false, message: token.message };
    const url = fillUrl(spec.url, Object.assign({}, parts, { project, region }));
    const headers = { Authorization: `Bearer ${token.token}`, ...(spec.quota_project ? { 'x-goog-user-project': project } : {}) };
    const r = await probe(fetchImpl, url, { headers });
    if (r.status >= 200 && r.status < 300) {
        const items = listOf(r.json, spec.list_path || spec.list || 'models');
        if (items == null) return { ok: false, message: `${name} answered without a model list.` };
        const noun = items === 1 ? String(spec.list).replace(/s$/, '') : spec.list;
        return { ok: true, message: `${name} accepted the service account and lists ${items} ${noun} in ${region}.` };
    }
    return { ok: false, message: refused(name, r) };
}

/**
 * The test route. `resolve(namespace, key)` answers { value, source } (or null when the namespace/key has no test),
 * `tests[namespace](key, value, ctx)` runs the check. Mounted next to adminRoutes, behind the same guard.
 */
function testRoute({ guard, basePath = '/internal/config', resolve, run, log = console, now = () => Date.now() }) {
    const re = new RegExp(`^${basePath.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}/([^/]+)/test/([^/]+)$`);
    return function handle(req, res, next) {
        if (String(req.method || '').toUpperCase() !== 'POST') return next();
        const m = re.exec(String(req.path || req.url || '').split('?')[0]);
        if (!m) return next();
        guard(req, res, async (err) => {
            if (err) return next(err);
            let namespace = m[1];
            let key = m[2];
            try { namespace = decodeURIComponent(namespace); key = decodeURIComponent(key); } catch { /* keep them as they are */ }
            const found = await Promise.resolve(resolve(namespace, key)).catch(() => null);
            if (!found) return res.status(404).json({ type: 'about:blank', status: 404, code: 'config.test_not_found', detail: `${namespace} has no test for ${key}` });
            const tested_at = new Date(now()).toISOString();
            const base = { namespace, key, source: found.source || null, tested_at };
            // A provider key saved in Setup that does not open, with no settings-file key behind it: nothing to send,
            // but it is set, so the answer names its revision instead of calling it not set. When whether Setup holds a
            // key could not be read, it may be a locked one: the settings file's key is not tested in its place either.
            if (found.keyState && found.name && ((!found.value && found.keyState.saved === 'locked') || found.keyState.saved === 'unknown')) {
                const report = providerKeyReport(found.name, { ok: false, source: null, state: found.keyState });
                (log.info || log.log).call(log, `[config] test ${namespace} ${key}: ${report.state.replace('_', ' ')}`);
                return res.json({ ...base, source: null, ok: false, state: report.state, message: fitLine('', report.lines), ...report.fields });
            }
            // As openvibe-shared 4.125.0's hook: nothing to test is 409 config.not_set (neither entered nor in the settings file).
            if (!found.value) return res.status(409).type('application/problem+json').json({ type: 'about:blank', status: 409, code: 'config.not_set', detail: `${key} is not set, so there is nothing to test` });
            let out;
            try { out = await run(namespace, key, found.value, found); } catch (e) { out = { ok: false, message: `The test could not run: ${(e && e.message) || 'unknown error'}` }; }
            let ok = Boolean(out && out.ok);
            let state = ok ? 'connected' : 'not_working';
            const from = found.source === 'env' && found.env ? `(the value from the server's settings file, ${found.env})` : '';
            const secrets = [found.value, ...(found.secrets || [])];
            const said = (out && out.message) || (ok ? 'It works.' : 'It did not work.');
            let message = oneLine(`${said}${from ? ` ${from}` : ''}`, secrets);
            // A provider key also says which value and saved revision were tested, apart from availability and staged
            // changes. Which value was tested (the settings file's name, the revision) survives Setup's 300 characters
            // whole: the provider's own words are what is shortened.
            let extra = {};
            if (found.keyState && found.name) {
                const report = providerKeyReport(found.name, { ok, unproven: Boolean(out && out.unproven), authorization: out && out.authorization, source: found.source, state: found.keyState });
                ok = report.ok;
                state = report.state;
                extra = report.fields;
                const lines = report.lines.map((x) => oneLine(x, secrets));
                message = fitLine(oneLine(said, secrets), from ? [`${from}${lines.length ? ` ${lines[0]}` : ''}`, ...lines.slice(1)] : lines);
            }
            // An account row also says whether AI holds any cap on it (cap_control; server/setup/account-caps.js).
            const cap = out && out.cap_control;
            if (cap) extra = { ...extra, cap_control: { ...cap, message: oneLine(cap.message, secrets) } };
            (log.info || log.log).call(log, `[config] test ${namespace} ${key}: ${state.replace('_', ' ')}`);
            return res.json({ ...base, ok, state, message, ...extra });
        });
    };
}

module.exports = {
    SETUP_GROUPS, KEY_HOW, keyPage, oneLine, probe, testProviderKey, testGpuKey, testHostKey, testAccountKey,
    providerKeyState, providerKeyReport, authorizationOf, fitLine,
    testRoute, hostRow, accountRow, fillUrl, listOf, HOST_ROWS,
};
