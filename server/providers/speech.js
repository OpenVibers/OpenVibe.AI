'use strict';
/**
 * Speech synthesis providers (the Exchange speech route, `POST /v1/audio/speech`).
 *
 * Two paid providers, each a pool record of its own kind (server/providers/pool-providers.js):
 *
 *   google-tts   Google Cloud Text-to-Speech (`texttospeech.googleapis.com/v1/text:synthesize`).
 *                Auth is the service account (`AI_GOOGLE_TTS_SERVICE_ACCOUNT_JSON`, a JWT minted here)
 *                else the API key (`AI_GOOGLE_TTS_API_KEY`, the record's secret_ref).
 *   gemini-tts   Gemini's speech models (`generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`
 *                with responseModalities AUDIO), on the Gemini API key (the record's secret_ref, `vault:gemini`).
 *                30 prebuilt voices; the answer is WAV (24 kHz mono), raw L16 from older models is wrapped as WAV.
 *   polly        Amazon Polly (`POST polly.{region}.amazonaws.com/v1/speech`, SigV4-signed).
 *                Auth is the access key id (`AI_POLLY_ACCESS_KEY_ID`, the record's secret_ref) plus
 *                `AI_POLLY_SECRET_ACCESS_KEY` and `AI_POLLY_REGION` (default `us-east-1`).
 *   elevenlabs   ElevenLabs (`POST api.elevenlabs.io/v1/text-to-speech/{voice_id}`), the key in the
 *                `xi-api-key` header. The voice is the account's own: ElevenLabs replaces its default
 *                voices and their ids expire, so the voice is read from the account's voice list
 *                (`GET /v2/voices`) by name, once, and remembered.
 *
 * Voices are Chat's voice ids, one to one (so Chat can switch without anyone hearing a difference):
 * `voice` names the entry below, and the entry names the provider, the provider's own voice and the
 * list price per million characters. Prices were read on the providers' own pages on 2026-11-10:
 *
 *   Google (https://cloud.google.com/text-to-speech/pricing): Standard $4, WaveNet $4,
 *     Neural2 $16, Studio $160. Journey has no row on the current page; it is priced at the
 *     Neural2 SKU ($16) until Google publishes one for it.
 *   Polly (https://aws.amazon.com/polly/pricing/): standard $4, neural $16, long-form $100,
 *     generative $30.
 *
 * Metering is per character, like the providers bill: usage.input carries the characters (the rate
 * cards price `in_per_mtok` as dollars per million characters for these models, with the unit named
 * in the model metadata), and `usage.characters` carries the same count for receipts.
 */
const crypto = require('crypto');
const { ProviderError } = require('./common');
const { readCapped, LIMITS } = require('../capped-body');

/** A provider's audio, whole, or a provider.output error once it passes the set limit (plan 238). */
async function audioOf(res, who, signal = null) {
    try { return await readCapped(res, LIMITS.providerAudio, { signal }); } catch (err) {
        if (err && err.code === 'body.too_large') throw new ProviderError(`${who} answered more than ${LIMITS.providerAudio} bytes of audio`, { status: res.status, code: 'provider.output' });
        throw err;
    }
}

const GOOGLE_ENDPOINT = 'https://texttospeech.googleapis.com/v1/text:synthesize';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

// List price, USD per million characters, per provider voice tier (read 2026-11-10, see above).
const GOOGLE_PRICE = { standard: 4, wavenet: 4, neural2: 16, studio: 160, journey: 16 };
const POLLY_PRICE = { standard: 4, neural: 16, 'long-form': 100, generative: 30 };
// ElevenLabs bills the API per character, not per plan credit: $0.08 per 1,000 characters for the
// multilingual models and $0.04 for Flash and Turbo (elevenlabs.io/pricing/api, read 2026-11-13).
// The rate cards price `in_per_mtok` as dollars per million characters for these models.
const ELEVEN_PRICE = { 'multilingual-v2': 80, turbo: 40, flash: 40 };
// Gemini's speech models bill audio output tokens (25 a second of speech), and the free tier on our key covers them
// (2026-12-05). The paid rate for Gemini 2.5 Flash TTS is $10 per million audio tokens (ai.google.dev/gemini-api/docs/pricing);
// at about 15 characters a second that is about $16 per million characters, the price shown until Google lists 3.8's.
// The plain reading's style direction (GEMINI_PLAIN_STYLE) is input text, about 25 tokens a line: at 3.8's $0.50 per
// million input tokens (read 2026-12-28) that is about $0.0125 per thousand lines, within this estimate (3.8's $9 per
// million audio tokens is about $15 per million characters), so the price stays $16.
const GEMINI_TTS_PRICE = 16;
const GEMINI_TTS_MODEL = 'gemini-3.8-flash-tts';
/**
 * How a Gemini voice reads a line (POST /v1/audio/speech `style`). Gemini's speech models act a line out unless told
 * how to read it (12-28: "why does my tts voice sound so sassy"). Gemini 3.8 TTS takes the line as a verbatim transcript
 * in `parts[].text` and the delivery in `parts[].speech_metadata.style` (ai.google.dev/gemini-api/docs/speech-generation,
 * read 2026-12-28), so the direction is never read aloud and the line can never give one: whatever it says is read out.
 *   plain        the default: even, calm, natural, exactly the words. Inline vocal tags in the line (`<laugh>`, `<sigh>`)
 *                lose their angle brackets, so the word is read and no sound is added.
 *   expressive   as before 12-28: no direction, the voice acts the line out, tags and all.
 * Other providers read plainly already and ignore it.
 */
const SPEECH_STYLES = Object.freeze(['plain', 'expressive']);
const GEMINI_PLAIN_STYLE = 'even, calm and natural, like someone reading a chat message aloud; no acting, no added sounds';
// Gemini 3.8 tags are angle-bracketed words (<laugh>, <short pause>); "x < y" and "<3" are not tags and stay as typed.
const GEMINI_TAG = /<([A-Za-z][A-Za-z -]{0,40})>/g;
// Gemini's prebuilt voices and the character Google gives each (ai.google.dev/gemini-api/docs/speech-generation).
const GEMINI_VOICES = [
    ['Zephyr', 'Bright', 'FEMALE'], ['Puck', 'Upbeat', 'MALE'], ['Charon', 'Informative', 'MALE'], ['Kore', 'Firm', 'FEMALE'],
    ['Fenrir', 'Excitable', 'MALE'], ['Leda', 'Youthful', 'FEMALE'], ['Orus', 'Firm', 'MALE'], ['Aoede', 'Breezy', 'FEMALE'],
    ['Callirrhoe', 'Easy-going', 'FEMALE'], ['Autonoe', 'Bright', 'FEMALE'], ['Enceladus', 'Breathy', 'MALE'], ['Iapetus', 'Clear', 'MALE'],
    ['Umbriel', 'Easy-going', 'MALE'], ['Algieba', 'Smooth', 'MALE'], ['Despina', 'Smooth', 'FEMALE'], ['Erinome', 'Clear', 'FEMALE'],
    ['Algenib', 'Gravelly', 'MALE'], ['Rasalgethi', 'Informative', 'MALE'], ['Laomedeia', 'Upbeat', 'FEMALE'], ['Achernar', 'Soft', 'FEMALE'],
    ['Alnilam', 'Firm', 'MALE'], ['Schedar', 'Even', 'MALE'], ['Gacrux', 'Mature', 'FEMALE'], ['Pulcherrima', 'Forward', 'FEMALE'],
    ['Achird', 'Friendly', 'MALE'], ['Zubenelgenubi', 'Casual', 'MALE'], ['Vindemiatrix', 'Gentle', 'FEMALE'], ['Sadachbia', 'Lively', 'MALE'],
    ['Sadaltager', 'Knowledgeable', 'MALE'], ['Sulafat', 'Warm', 'FEMALE'],
];

const googleTierOf = (name) => {
    const n = String(name || '');
    if (/-Studio-/i.test(n)) return 'studio';
    if (/-Journey-/i.test(n)) return 'journey';
    if (/-Neural2-/i.test(n)) return 'neural2';
    if (/-Wavenet-/i.test(n)) return 'wavenet';
    return 'standard';
};

/**
 * Chat's cloud voices, one to one: id → the provider, the provider's own voice, the locale and the
 * list price per million characters. Pitch and speaking rate are Chat's own values (only Vegas and
 * Bass Boss set them); the request's `speed` multiplies the speaking rate.
 */
const VOICES = {
    gc_smooth_operator: { provider: 'google-tts', voice: 'en-US-Standard-D', locale: 'en-US', gender: 'MALE' },
    gc_silicon_sally: { provider: 'google-tts', voice: 'en-US-Standard-C', locale: 'en-US', gender: 'FEMALE' },
    gc_brit_butler: { provider: 'google-tts', voice: 'en-GB-Standard-B', locale: 'en-GB', gender: 'MALE' },
    gc_lady_london: { provider: 'google-tts', voice: 'en-GB-Standard-A', locale: 'en-GB', gender: 'FEMALE' },
    gc_down_under: { provider: 'google-tts', voice: 'en-AU-Standard-B', locale: 'en-AU', gender: 'MALE' },
    gc_sheila: { provider: 'google-tts', voice: 'en-AU-Standard-A', locale: 'en-AU', gender: 'FEMALE' },
    gc_mumbai_mike: { provider: 'google-tts', voice: 'en-IN-Standard-B', locale: 'en-IN', gender: 'MALE' },
    gc_news_anchor: { provider: 'google-tts', voice: 'en-US-Standard-J', locale: 'en-US', gender: 'MALE' },
    gc_podcast_girl: { provider: 'google-tts', voice: 'en-US-Standard-H', locale: 'en-US', gender: 'FEMALE' },
    gc_wave_daddy: { provider: 'google-tts', voice: 'en-US-Wavenet-D', locale: 'en-US', gender: 'MALE' },
    gc_wave_queen: { provider: 'google-tts', voice: 'en-US-Wavenet-F', locale: 'en-US', gender: 'FEMALE' },
    gc_wave_brit: { provider: 'google-tts', voice: 'en-GB-Wavenet-B', locale: 'en-GB', gender: 'MALE' },
    gc_wave_aussie: { provider: 'google-tts', voice: 'en-AU-Wavenet-B', locale: 'en-AU', gender: 'MALE' },
    gc_neural_chad: { provider: 'google-tts', voice: 'en-US-Neural2-D', locale: 'en-US', gender: 'MALE' },
    gc_neural_diva: { provider: 'google-tts', voice: 'en-US-Neural2-F', locale: 'en-US', gender: 'FEMALE' },
    gc_neural_brit_f: { provider: 'google-tts', voice: 'en-GB-Neural2-A', locale: 'en-GB', gender: 'FEMALE' },
    gc_neural_aussie_f: { provider: 'google-tts', voice: 'en-AU-Neural2-A', locale: 'en-AU', gender: 'FEMALE' },
    gc_studio_m: { provider: 'google-tts', voice: 'en-US-Studio-Q', locale: 'en-US', gender: 'MALE' },
    gc_studio_f: { provider: 'google-tts', voice: 'en-US-Studio-O', locale: 'en-US', gender: 'FEMALE' },
    gc_journey_sage: { provider: 'google-tts', voice: 'en-US-Journey-D', locale: 'en-US', gender: 'MALE' },
    gc_journey_oracle: { provider: 'google-tts', voice: 'en-US-Journey-F', locale: 'en-US', gender: 'FEMALE' },
    voice_vegas: { provider: 'google-tts', voice: 'en-US-Neural2-J', locale: 'en-US', gender: 'MALE', pitch: -4.0, speakingRate: 0.9 },
    voice_twofat: { provider: 'google-tts', voice: 'en-US-Neural2-D', locale: 'en-US', gender: 'MALE', pitch: -8.0, speakingRate: 1.0 },
    gc_journey_whisper: { provider: 'google-tts', voice: 'en-US-Journey-O', locale: 'en-US', gender: 'FEMALE' },
    pl_joanna_std: { provider: 'polly', voiceId: 'Joanna', engine: 'standard', locale: 'en-US' },
    pl_matthew_std: { provider: 'polly', voiceId: 'Matthew', engine: 'standard', locale: 'en-US' },
    pl_amy_std: { provider: 'polly', voiceId: 'Amy', engine: 'standard', locale: 'en-GB' },
    pl_brian_std: { provider: 'polly', voiceId: 'Brian', engine: 'standard', locale: 'en-GB' },
    pl_olivia_std: { provider: 'polly', voiceId: 'Olivia', engine: 'standard', locale: 'en-AU' },
    pl_ivy_std: { provider: 'polly', voiceId: 'Ivy', engine: 'standard', locale: 'en-US' },
    pl_joey_std: { provider: 'polly', voiceId: 'Joey', engine: 'standard', locale: 'en-US' },
    pl_kendra_std: { provider: 'polly', voiceId: 'Kendra', engine: 'standard', locale: 'en-US' },
    pl_joanna_neural: { provider: 'polly', voiceId: 'Joanna', engine: 'neural', locale: 'en-US' },
    pl_matthew_neural: { provider: 'polly', voiceId: 'Matthew', engine: 'neural', locale: 'en-US' },
    pl_ruth_neural: { provider: 'polly', voiceId: 'Ruth', engine: 'neural', locale: 'en-US' },
    pl_stephen_neural: { provider: 'polly', voiceId: 'Stephen', engine: 'neural', locale: 'en-US' },
    pl_amy_neural: { provider: 'polly', voiceId: 'Amy', engine: 'neural', locale: 'en-GB' },
    pl_arthur_neural: { provider: 'polly', voiceId: 'Arthur', engine: 'neural', locale: 'en-GB' },
    pl_danielle_neural: { provider: 'polly', voiceId: 'Danielle', engine: 'neural', locale: 'en-US' },
    pl_gregory_neural: { provider: 'polly', voiceId: 'Gregory', engine: 'neural', locale: 'en-US' },
    pl_kevin_neural: { provider: 'polly', voiceId: 'Kevin', engine: 'neural', locale: 'en-US' },
    pl_danielle_long: { provider: 'polly', voiceId: 'Danielle', engine: 'long-form', locale: 'en-US' },
    pl_gregory_long: { provider: 'polly', voiceId: 'Gregory', engine: 'long-form', locale: 'en-US' },
    pl_ruth_long: { provider: 'polly', voiceId: 'Ruth', engine: 'long-form', locale: 'en-US' },
    pl_matthew_gen: { provider: 'polly', voiceId: 'Matthew', engine: 'generative', locale: 'en-US' },
    pl_ruth_gen: { provider: 'polly', voiceId: 'Ruth', engine: 'generative', locale: 'en-US' },
    // ElevenLabs' voices are named, not numbered: the account's own voice list is the authority,
    // because ElevenLabs replaces its default voices over time and the old ids expire.
    eleven_voice: { provider: 'elevenlabs', voiceName: null, engine: 'multilingual-v2', locale: 'en-US', gender: 'FEMALE', label: 'ElevenLabs voice' },
    // Gemini's voices (2026-12-05): gm_<name>, natural and multilingual, on the Gemini key.
    ...Object.fromEntries(GEMINI_VOICES.map(([name, style, gender]) => [`gm_${name.toLowerCase()}`,
        { provider: 'gemini-tts', voiceName: name, engine: GEMINI_TTS_MODEL, style, locale: 'multi', gender, label: `${name} (${style.toLowerCase()})` }])),
};
for (const [id, v] of Object.entries(VOICES)) {
    v.id = id;
    v.price_per_million_chars_usd = v.provider === 'google-tts' ? GOOGLE_PRICE[googleTierOf(v.voice)]
        : v.provider === 'elevenlabs' ? ELEVEN_PRICE[v.engine]
        : v.provider === 'gemini-tts' ? GEMINI_TTS_PRICE : POLLY_PRICE[v.engine];
}

// Polly's entries name a person, not a gender: these are its male voices, the rest are female.
const POLLY_MALE = new Set(['Matthew', 'Brian', 'Joey', 'Stephen', 'Arthur', 'Gregory', 'Kevin', 'Justin', 'Russell']);
const genderOf = (v) => String(v.gender || (v.provider === 'polly' ? (POLLY_MALE.has(v.voiceId) ? 'MALE' : 'FEMALE') : 'FEMALE')).toUpperCase();

/**
 * The Gemini voice that reads for each other voice when that voice's own provider cannot answer (no key): the gender's
 * Gemini voices are dealt out in catalogue order, so the voices of one provider each get a different one. Before 12-23
 * every male voice was read by Charon and every female one by Kore, so all of a provider's equipped voices sounded alike.
 * Across providers a Gemini voice can repeat (23 male voices, 16 male Gemini voices); within one provider it never does.
 */
const GEMINI_BY_GENDER = { MALE: [], FEMALE: [] };
for (const v of Object.values(VOICES)) if (v.provider === 'gemini-tts') GEMINI_BY_GENDER[genderOf(v)].push(v.id);
const STAND_INS = (() => {
    const dealt = { MALE: 0, FEMALE: 0 };
    const out = {};
    for (const v of Object.values(VOICES)) {
        if (v.provider === 'gemini-tts') continue;
        const g = genderOf(v);
        out[v.id] = GEMINI_BY_GENDER[g][dealt[g]++ % GEMINI_BY_GENDER[g].length];
    }
    return Object.freeze(out);
})();

/**
 * The Gemini voices that may read for a voice, in order: its own (STAND_INS) first, then the rest of its gender after it.
 * An operator can switch one Gemini voice off; the voice it stood in for is then read by the next one, not refused.
 */
function standInsOf(id) {
    const first = STAND_INS[id];
    if (!first) return [];
    const list = GEMINI_BY_GENDER[genderOf(VOICES[id])];
    const at = list.indexOf(first);
    return [...list.slice(at), ...list.slice(0, at)];
}

/**
 * The regions where Polly offers each engine beyond standard (AWS's "Feature and region compatibility" tables on the
 * neural, long-form and generative voice pages, read 2026-12-22). Standard voices are in every Polly region. A voice
 * whose engine is not offered in AI_POLLY_REGION is refused before any call, saying so: never sent to a region that
 * would refuse it, and never quietly spoken in another voice. Neural is not in us-east-2 (12-05).
 */
const POLLY_ENGINE_REGIONS = {
    neural: ['us-east-1', 'us-west-2', 'af-south-1', 'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3', 'ap-south-1',
        'ap-southeast-1', 'ap-southeast-2', 'ap-southeast-5', 'ap-southeast-7', 'ca-central-1', 'eu-central-1', 'eu-west-1',
        'eu-west-2', 'eu-west-3', 'eu-south-2', 'eu-central-2', 'us-gov-west-1'],
    'long-form': ['us-east-1'],
    generative: ['us-east-1', 'eu-central-1', 'us-west-2', 'ap-northeast-1', 'ap-northeast-2', 'ap-southeast-1',
        'ap-southeast-2', 'eu-west-2', 'ca-central-1', 'eu-central-2', 'us-gov-west-1'],
};
const pollyEngineServed = (engine, region) => !POLLY_ENGINE_REGIONS[engine] || POLLY_ENGINE_REGIONS[engine].includes(region);

/** The region Polly is asked in (AI_POLLY_REGION, default us-east-1), or null when it is not an AWS region name. */
function pollyRegion(env = process.env) {
    const region = String(env.AI_POLLY_REGION || 'us-east-1');
    return /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/.test(region) ? region : null;
}
/** The one origin the adapter sends a region's requests to (SigV4 signs that host): the key check binds to it. */
const pollyOrigin = (region) => `https://polly.${region}.amazonaws.com`;

/**
 * Why this voice cannot be spoken by Polly here, before anything is sent, or null: its engine is not offered in the
 * configured region. The pool records it as a skip (no request, no failure), so a local refusal never counts against
 * Polly. The words avoid "model ... not supported" on purpose: that phrase would retire the voice's catalogue row.
 */
function pollyRefusal(voiceId, env = process.env) {
    const entry = VOICES[voiceId];
    if (!entry || entry.provider !== 'polly') return null;
    const region = env.AI_POLLY_REGION || 'us-east-1';
    if (pollyEngineServed(entry.engine, region)) return null;
    return `polly has no ${entry.engine} voices in ${region}: ${entry.id} needs AI_POLLY_REGION set to one of ${POLLY_ENGINE_REGIONS[entry.engine].join(', ')}`;
}

const FORMATS = {
    mp3: { google: 'MP3', polly: 'mp3', elevenlabs: 'mp3_44100_128', mime: 'audio/mpeg' },
    ogg_opus: { google: 'OGG_OPUS', polly: 'ogg_vorbis', elevenlabs: 'opus_48000_128', mime: 'audio/ogg' },
    wav: { google: 'LINEAR16', polly: 'pcm', elevenlabs: 'pcm_44100', mime: 'audio/wav' },
};
// "wav" from Polly (pcm) and ElevenLabs (pcm_44100) is headerless 16-bit mono PCM: the adapter adds the RIFF header at
// the rate it asked for, so the bytes labelled audio/wav are a WAV file. Google's LINEAR16 already carries one.
const POLLY_PCM_RATE = 16000;
const ELEVEN_PCM_RATE = 44100;

const payoffOf = (err, def) => { throw err instanceof ProviderError ? err : new ProviderError(def, { code: 'provider.unreachable' }); };

async function postJson(url, headers, body, { fetchImpl, timeoutMs, signal }) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.max(1000, Number(timeoutMs) || 60000));
    try {
        const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body),
            signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal });
        const text = await res.text();
        if (!res.ok) throw new ProviderError(`speech HTTP ${res.status}: ${text.slice(0, 300)}`,
            { status: res.status, code: res.status === 429 ? 'provider.rate_limited' : res.status === 401 || res.status === 403 ? 'provider.auth' : 'provider.http' });
        return JSON.parse(text);
    } catch (err) {
        if (err instanceof ProviderError) throw err;
        throw new ProviderError(`speech request failed: ${String((err && err.message) || err).slice(0, 200)}`,
            { code: err && err.name === 'AbortError' ? 'provider.timeout' : 'provider.unreachable' });
    } finally {
        clearTimeout(timer);
    }
}

/** A Google service-account JWT → an OAuth access token (the server-to-server flow Chat uses). */
async function googleAccessToken(sa, fetchImpl) {
    const now = Math.floor(Date.now() / 1000);
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const sig = crypto.createSign('RSA-SHA256').update(`${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({
        iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform',
        aud: GOOGLE_TOKEN_URL, iat: now, exp: now + 3600 })}`).sign(sa.private_key, 'base64url');
    const form = `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({
        iss: sa.client_email, scope: 'https://www.googleapis.com/auth/cloud-platform',
        aud: GOOGLE_TOKEN_URL, iat: now, exp: now + 3600 })}.${sig}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    try {
        const res = await fetchImpl(GOOGLE_TOKEN_URL, { method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form, signal: ctrl.signal });
        const j = await res.json();
        if (!res.ok || !j.access_token) throw new Error('token refused');
        return j.access_token;
    } catch (err) {
        throw new ProviderError(`google auth failed: ${String((err && err.message) || err).slice(0, 160)}`, { code: 'provider.auth' });
    } finally {
        clearTimeout(timer);
    }
}

/** SigV4 for `POST polly.{region}.amazonaws.com/v1/speech` (the same signing Chat uses). */
function pollyHeaders({ region, accessKey, secretKey, body }) {
    const now = new Date();
    const date = now.toISOString().replace(/[:-]|\.\d{3}/g, '').slice(0, 8);
    const amz = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const host = `polly.${region}.amazonaws.com`;
    const headers = { host, 'x-amz-date': amz, 'content-type': 'application/json' };
    const signed = Object.keys(headers).map((k) => k.toLowerCase()).sort().join(';');
    // Method, path, query, the headers (each line ends in \n, hence the empty item), the signed header names, the body hash.
    const canonical = ['POST', '/v1/speech', '', ...Object.keys(headers).map((k) => `${k.toLowerCase()}:${String(headers[k]).trim()}`).sort(), '',
        signed, crypto.createHash('sha256').update(body).digest('hex')].join('\n');
    const scope = `${date}/${region}/polly/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amz, scope, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
    const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
    const signing = hmac(hmac(hmac(hmac(`AWS4${secretKey}`, date), region), 'polly'), 'aws4_request');
    return { host, headers: { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed}, Signature=${crypto.createHmac('sha256', signing).update(toSign).digest('hex')}` } };
}

/** 16-bit little-endian mono PCM → a WAV file. */
function wavFromPcm(pcm, rate = 24000, channels = 1) {
    const h = Buffer.alloc(44);
    h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
    h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
    h.writeUInt32LE(rate * channels * 2, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34);
    h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, pcm]);
}

function createSpeechProvider(record, { apiKey = '', fetchImpl = globalThis.fetch, env = process.env } = {}) {
    const kind = record.key;
    // The test seam may point these at a local fake (AI_GOOGLE_TTS_BASE_URL / AI_POLLY_BASE_URL);
    // production calls the providers' own hosts.
    const googleBase = String(env.AI_GOOGLE_TTS_BASE_URL || 'https://texttospeech.googleapis.com').replace(/\/+$/, '');
    const pollyBase = String(env.AI_POLLY_BASE_URL || '').replace(/\/+$/, '');
    const elevenBase = String(record.base_url || env.AI_ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io').replace(/\/+$/, '');
    const geminiBase = String(env.AI_GEMINI_TTS_BASE_URL || (kind === 'gemini-tts' && record.base_url) || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');
    const svcAccount = () => {
        const raw = env.AI_GOOGLE_TTS_SERVICE_ACCOUNT_JSON || '';
        if (!raw) return null;
        try { return JSON.parse(raw); } catch { try { return JSON.parse(require('fs').readFileSync(raw, 'utf8')); } catch { return null; } }
    };

    async function speakGoogle(entry, { text, format, speed, timeoutMs, signal }) {
        const f = FORMATS[format] || FORMATS.mp3;
        const body = {
            input: { text },
            voice: { languageCode: entry.locale, name: entry.voice, ssmlGender: entry.gender },
            audioConfig: { audioEncoding: f.google,
                speakingRate: Math.max(0.25, Math.min(4, (entry.speakingRate || 1) * (speed || 1))),
                pitch: Number(entry.pitch) || 0 },
        };
        const sa = svcAccount();
        let url = `${googleBase}/v1/text:synthesize`, headers = { 'Content-Type': 'application/json' };
        if (sa && sa.client_email && sa.private_key) headers.Authorization = `Bearer ${await googleAccessToken(sa, fetchImpl)}`;
        else if (apiKey) url += `?key=${encodeURIComponent(apiKey)}`;
        else throw new ProviderError('google Cloud TTS is not configured', { code: 'provider.auth' });
        const j = await postJson(url, headers, body, { fetchImpl, timeoutMs, signal });
        if (!j.audioContent) throw new ProviderError('google TTS returned no audio', { code: 'provider.output' });
        return { audio: Buffer.from(j.audioContent, 'base64'), mimeType: f.mime };
    }

    // Gemini answers WAV from 3.8 on; older speech models answer raw 16-bit PCM ("audio/l16; rate=24000"), wrapped here.
    async function speakGemini(entry, { text, speed, style, timeoutMs, signal }) {
        if (!apiKey) throw new ProviderError('the Gemini key is not set', { code: 'provider.auth' });
        const model = String(record.default_model && !VOICES[record.default_model] ? record.default_model : entry.engine);
        const plain = style !== 'expressive';
        // Gemini takes pace as a direction, not a number: in speech_metadata.style beside the line, never in the line.
        const pace = speed && speed >= 1.2 ? 'speaking quickly' : speed && speed <= 0.85 ? 'speaking slowly' : '';
        const direction = [plain ? GEMINI_PLAIN_STYLE : '', pace].filter(Boolean).join('; ');
        const line = plain ? text.replace(GEMINI_TAG, '$1') : text;
        const body = {
            contents: [{ role: 'user', parts: [{ text: line, ...(direction ? { speech_metadata: { style: direction } } : {}) }] }],
            generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: entry.voiceName } } } },
        };
        const j = await postJson(`${geminiBase}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, body, { fetchImpl, timeoutMs, signal });
        const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
        const inline = parts.map((p) => p.inlineData || p.inline_data).find((d) => d && d.data);
        if (!inline) throw new ProviderError('Gemini returned no audio', { code: 'provider.output' });
        let audio = Buffer.from(inline.data, 'base64');
        const mime = String(inline.mimeType || inline.mime_type || '');
        if (!/wav/i.test(mime)) {
            const rate = Number((/rate=(\d+)/i.exec(mime) || [])[1]) || 24000;
            audio = wavFromPcm(audio, rate);
        }
        return { audio, mimeType: 'audio/wav' };
    }

    async function speakPolly(entry, { text, format, speed, timeoutMs, signal }) {
        const f = FORMATS[format] || FORMATS.mp3;
        const secret = env.AI_POLLY_SECRET_ACCESS_KEY || '';
        const region = env.AI_POLLY_REGION || 'us-east-1';
        if (!apiKey || !secret) throw new ProviderError('amazon Polly is not configured', { code: 'provider.auth' });
        // The pool skips such a voice before dispatch (refuses below); a direct caller is still never sent to Polly with it.
        const refusal = pollyRefusal(entry.id, env);
        if (refusal) throw new ProviderError(refusal, { code: 'provider.unsupported' });
        const pcm = f.polly === 'pcm';
        const body = JSON.stringify({ OutputFormat: f.polly, ...(pcm ? { SampleRate: String(POLLY_PCM_RATE) } : {}), Text: text, TextType: 'text',
            VoiceId: entry.voiceId, Engine: entry.engine, ...(entry.locale ? { LanguageCode: entry.locale } : {}) });
        const { host, headers } = pollyHeaders({ region, accessKey: apiKey, secretKey: secret, body });
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), Math.max(1000, Number(timeoutMs) || 60000));
        try {
            const url = pollyBase ? `${pollyBase}/v1/speech` : `https://${host}/v1/speech`;
            const res = await fetchImpl(url, { method: 'POST', headers,
                body, signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal });
            const buf = await audioOf(res, 'polly');
            if (!res.ok) throw new ProviderError(`polly HTTP ${res.status}: ${buf.toString('utf8').slice(0, 300)}`,
                { status: res.status, code: res.status === 429 ? 'provider.rate_limited' : res.status === 401 || res.status === 403 ? 'provider.auth' : 'provider.http' });
            // An empty answer stays empty (the step refuses it as no audio), never a header without samples.
            return { audio: pcm && buf.length ? wavFromPcm(buf, POLLY_PCM_RATE) : buf, mimeType: f.mime };
        } catch (err) {
            if (err instanceof ProviderError) throw err;
            payoffOf(err, `polly request failed: ${String((err && err.message) || err).slice(0, 200)}`);
        } finally {
            clearTimeout(timer);
        }
    }

    /** The ElevenLabs model of a voice entry's engine. */
    const ELEVEN_MODELS = { 'multilingual-v2': 'eleven_multilingual_v2', turbo: 'eleven_turbo_v2_5', flash: 'eleven_flash_v2_5' };

    /**
     * The account's own voice list, read once and remembered. ElevenLabs replaces its default voices
     * and their ids expire, so the account's list is the only authority on which voice is there today:
     * the entry's voice by name, else the account's first premade voice.
     */
    let elevenVoiceCache = null;
    async function elevenVoiceId(entry) {
        if (!elevenVoiceCache) {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 20000);
            let res;
            try {
                res = await fetchImpl(`${elevenBase}/v2/voices?page_size=100`, {
                    headers: { 'xi-api-key': apiKey, accept: 'application/json' }, signal: ctrl.signal,
                });
            } catch (err) {
                throw new ProviderError(`elevenlabs voice list failed: ${String((err && err.message) || err).slice(0, 160)}`, { code: 'provider.unreachable' });
            } finally { clearTimeout(timer); }
            const text = await res.text().catch(() => '');
            if (!res.ok) throw new ProviderError(`elevenlabs voice list HTTP ${res.status}: ${text.slice(0, 200)}`, { status: res.status, code: res.status === 401 || res.status === 403 ? 'provider.auth' : 'provider.http' });
            let j = {};
            try { j = text ? JSON.parse(text) : {}; } catch { j = {}; }
            elevenVoiceCache = Array.isArray(j.voices) ? j.voices : [];
        }
        const list = elevenVoiceCache;
        if (!list.length) throw new ProviderError('elevenlabs account has no voices', { code: 'provider.output' });
        if (entry.voiceName) {
            const named = list.find((v) => String(v.name || '').toLowerCase() === String(entry.voiceName).toLowerCase());
            if (!named || !named.voice_id) throw new ProviderError(`elevenlabs has no voice named ${entry.voiceName}`, { code: 'provider.model' });
            return String(named.voice_id);
        }
        const premade = list.find((v) => v.category === 'premade') || list[0];
        if (!premade || !premade.voice_id) throw new ProviderError('elevenlabs account has no voice to speak with', { code: 'provider.output' });
        return String(premade.voice_id);
    }

    /** One line in one ElevenLabs voice: POST /v1/text-to-speech/{voice_id}, the key in xi-api-key. */
    async function speakEleven(entry, { text, format, speed, timeoutMs, signal }) {
        const f = FORMATS[format] || FORMATS.mp3;
        const voiceId = await elevenVoiceId(entry);
        const body = JSON.stringify({
            text, model_id: ELEVEN_MODELS[entry.engine] || ELEVEN_MODELS['multilingual-v2'],
            ...(speed && Number(speed) !== 1 ? { voice_settings: { speed: Number(speed) } } : {}),
        });
        const ctrl = new AbortController();
        const timeout = Math.max(1000, Number(timeoutMs) || 60000);
        const timer = setTimeout(() => ctrl.abort(), timeout);
        const both = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
        // The deadline holds until the audio is read, not only until the headers: a body that trickles would
        // otherwise be read with no end (plan 238).
        try {
            let res;
            try {
                res = await fetchImpl(`${elevenBase}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=${f.elevenlabs}`, {
                    method: 'POST', headers: { 'xi-api-key': apiKey, 'Content-Type': 'application/json', accept: 'audio/mpeg' },
                    body, signal: both,
                });
            } catch (err) {
                throw new ProviderError(`elevenlabs request failed: ${String((err && err.message) || err).slice(0, 200)}`, { code: err && err.name === 'AbortError' ? 'provider.timeout' : 'provider.unreachable' });
            }
            if (!res.ok) {
                const raw = await res.text().catch(() => '');
                throw new ProviderError(`elevenlabs HTTP ${res.status}: ${raw.slice(0, 300)}`, { status: res.status, code: res.status === 401 || res.status === 403 ? 'provider.auth' : 'provider.http' });
            }
            try {
                const audio = await audioOf(res, 'elevenlabs', both);
                // pcm_44100 is headerless: a wav request gets a RIFF WAV file. An empty answer stays empty.
                return { audio: f.elevenlabs === 'pcm_44100' && audio.length ? wavFromPcm(audio, ELEVEN_PCM_RATE) : audio, mimeType: f.mime };
            } catch (err) {
                if (err instanceof ProviderError) throw err;
                if (signal && signal.aborted) throw new ProviderError('cancelled', { code: 'provider.cancelled' });
                if (ctrl.signal.aborted) throw new ProviderError(`elevenlabs audio not read within ${Math.round(timeout / 1000)}s`, { code: 'provider.timeout' });
                throw new ProviderError(`elevenlabs audio read failed: ${String((err && err.message) || err).slice(0, 200)}`, { code: 'provider.unreachable' });
            }
        } finally { clearTimeout(timer); }
    }

    /**
     * Synthesize one line. req: { voice (a VOICES id), text, format, speed, style (SPEECH_STYLES; Gemini only, default
     * plain), model, timeoutMs, signal }. The characters counted are the line's, never the direction's.
     * → { audio (Buffer), mimeType, model, usage }. usage.input carries the characters (the rate
     * cards price these models' `in_per_mtok` as dollars per million characters), and
     * usage.characters carries the same count for the receipt.
     */
    async function speak(req) {
        const entry = VOICES[req.voice];
        if (!entry) throw new ProviderError(`unknown voice ${String(req.voice || '').slice(0, 80)}`, { code: 'provider.model' });
        if (entry.provider !== kind) throw new ProviderError(`voice ${entry.id} is not a ${kind} voice`, { code: 'provider.model' });
        const text = String(req.text || '');
        if (!text.trim()) throw new ProviderError('speech needs text', { code: 'provider.input' });
        const out = entry.provider === 'google-tts' ? await speakGoogle(entry, req)
            : entry.provider === 'elevenlabs' ? await speakEleven(entry, req)
            : entry.provider === 'gemini-tts' ? await speakGemini(entry, req)
            : await speakPolly(entry, req);
        const characters = text.length;
        return { ...out, model: entry.id, usage: { input: characters, output: 0, cached: 0, characters } };
    }

    /** A request this provider refuses before any call ({ reason, message }), or null: the pool skips it before dispatch. */
    function refuses(operation, req) {
        if (operation !== 'speak' || kind !== 'polly' || !req) return null;
        const message = pollyRefusal(req.voice, env);
        return message ? { reason: 'region_unsupported', message } : null;
    }

    return { key: record.key, kind: 'speech', synthetic: false, speak, refuses, supports: (f) => f === 'speak' };
}

module.exports = { createSpeechProvider, pollyHeaders, POLLY_ENGINE_REGIONS, pollyEngineServed, pollyRegion, pollyOrigin, pollyRefusal, VOICES, STAND_INS, standInsOf, FORMATS, googleTierOf, GOOGLE_PRICE, POLLY_PRICE, ELEVEN_PRICE, GEMINI_TTS_PRICE, GEMINI_TTS_MODEL, SPEECH_STYLES, GEMINI_PLAIN_STYLE, GOOGLE_ENDPOINT, wavFromPcm };
