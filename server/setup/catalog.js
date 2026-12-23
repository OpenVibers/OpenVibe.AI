'use strict';
/**
 * The Setup page's own catalogue (OpenVibe.Network /admin/ai/setup).
 *
 * One step per job the estate needs. Each step names the registry route products already use, the
 * provider and model the network recommends, why (six words at most), and what the price means.
 * These are the provider's own published list prices, read on the day named; when the registry has
 * a model row its price wins, so the page never shows a stale number beside a live one.
 *
 * The page is a guided setup, not a second registry: it writes the provider key into
 * ai.provider_keys and the model into the route, then tests through the route's own placement.
 * server/api/setup.js is the API.
 */
const { keyPage } = require('../owner-inputs');

const CHECKED = '2026-11-12';
/** The day the new providers' own prices and terms were read (their own pages, 2026-11-13). */
const READ = '2026-11-13';

/**
 * Altare Inference, read on 2026-11-13 (https://docs.altare.gg/inference/pricing): the Always Free
 * plan now carries no Token Plan and no plan credit, so there is no free inference left. The $10 a
 * month Starter is a Token Plan for interactive coding only — its fair-use terms say it is not for
 * bots, scheduled jobs, CI or other pipelines, reselling or sharing outside the team — and images,
 * speech, transcription, embeddings and rerank are never covered by a Token Plan. The only way in is
 * prepaid API credit ($5 to $1,000 at a time, never expires) spent at list price.
 *
 * So Altare is not recommended here: the network runs bots, schedules and resold work, which the
 * plan forbids, and the credit route buys the same models dearer than their owner. The provider
 * stays in the pool (server/providers/pool-providers.js), where the owner may still use it for their
 * own work, and its free claims are gone from that record too.
 */
const ALTARE_NOTE = 'Read 2026-11-13 on https://docs.altare.gg/inference/pricing: Altare\'s Always Free plan has no Token Plan and no plan credit, so there is no free inference. The $10 a month Starter is a Token Plan for interactive coding only — its fair-use terms say it is not for bots, scheduled jobs, CI or other pipelines, reselling or sharing outside the team — and images, speech, transcription, embeddings and rerank are never covered by a Token Plan. The network may only use Altare from prepaid API credit ($5 to $1,000 at a time, never expires), at list price.';

const SOURCES = Object.freeze({
    deepseek: 'https://api-docs.deepseek.com/quick_start/pricing',
    gemini: 'https://ai.google.dev/gemini-api/docs/pricing',
    openaiImages: 'https://platform.openai.com/docs/pricing',
    openaiAudio: 'https://platform.openai.com/docs/pricing',
    googleSpeech: 'https://cloud.google.com/text-to-speech/pricing',
    polly: 'https://aws.amazon.com/polly/pricing/',
    openaiEmbed: 'https://platform.openai.com/docs/pricing',
    brave: 'https://brave.com/search/api/',
    tavily: 'https://www.tavily.com/pricing',
    serper: 'https://serper.dev/pricing',
    altare: 'https://inference.altare.global/v1/models',
    geminiDecision: 'https://blog.google/innovation-and-ai/technology/developers-tools/gemini-decisions-api/',
    fal: 'https://fal.ai/models/fal-ai/flux/schnell',
    bfl: 'https://bfl.ai/pricing',
    cloudflare: 'https://developers.cloudflare.com/ai/models/',
    replicate: 'https://replicate.com/pricing',
    recraft: 'https://www.recraft.ai/docs/api-reference/models/recraft-v4-1',
    ideogram: 'https://ideogram.ai/pricing',
    elevenLabs: 'https://elevenlabs.io/pricing/api',
    geminiSpeech: 'https://ai.google.dev/gemini-api/docs/pricing',
    deepgram: 'https://deepgram.com/pricing',
    voyage: 'https://docs.voyageai.com/docs/pricing',
});

/** A price in the page's plain words; `unit` is what the number is per. */
const tokenPrice = (inPerMtok, outPerMtok, cached = null) => ({
    kind: 'tokens', in_per_mtok: inPerMtok, out_per_mtok: outPerMtok, cached_per_mtok: cached,
    unit: '1M tokens', text: `$${inPerMtok} in · $${outPerMtok} out per 1M tokens`,
});
const picturePrice = (usd) => ({ kind: 'image', per_image_usd: usd, unit: 'picture', text: `$${usd} per picture` });
const minutePrice = (usd) => ({ kind: 'minute', per_minute_usd: usd, unit: 'minute', text: `$${usd} per minute` });
const charsPrice = (usd) => ({ kind: 'characters', per_million_chars_usd: usd, unit: '1M characters', text: `$${usd} per 1M characters` });
const searchPrice = (usd) => ({ kind: 'search', per_1000_usd: usd, unit: '1,000 searches', text: `$${usd} per 1,000 searches` });
/** A price the provider sells by the credit, not by the unit we meter. */
const creditPrice = (usd) => ({ kind: 'credit', per_credit_usd: usd, unit: 'credit', text: `$${usd} per credit` });
const FREE = { kind: 'free', text: 'free', unit: null };

/**
 * One offer: where the key comes from, what it costs and whether it can be recommended.
 * `extra.checked` says the day that offer's own price was read; without it the offer is read on
 * the catalogue's own day.
 */
function offer(provider, model, label, price, source, extra = {}) {
    return { provider, model, label, price, source, checked: CHECKED, ...extra };
}

// The web engines of the search step: [adapter and provider id, label, extra]. The price is the rate card's (what one
// request costs, shown per 1,000) and its source; an engine's free allowance goes in the note.
const SEARCH_ENGINES = [
    ['deepseek', 'DeepSeek Search', { why: 'the same key as DeepSeek chat' }],
    ['jina', 'Jina (search and page reading)', {}],
    ['serper', 'Serper (Google results)', {}],
    ['parallel', 'Parallel (for agents)', {}],
    ['dataforseo', 'DataForSEO (Google results)', {}],
    ['perplexity', 'Perplexity Search', {}],
    ['mojeek', 'Mojeek (its own index)', {}],
    ['brave', 'Brave Search (its own index)', {}],
    ['you', 'You.com', {}],
    ['exa', 'Exa (meaning, not keywords)', {}],
    ['tavily', 'Tavily', {}],
    ['kagi', 'Kagi', {}],
    ['serpapi', 'SerpApi (Google results)', {}],
    ['searxng', 'SearXNG (your own instance)', { keyless: true, needs_address: true, note: 'Free: a metasearch you host. Give its address on the provider (Providers and keys), no key.' }],
];
function searchOffer(id, label, extra) {
    const card = require('../search/rate-cards').SEED.find((c) => c.engine === id) || {};
    const each = Number(card.price);
    const price = Number.isFinite(each) && each > 0 ? searchPrice(Number((each * 1000).toFixed(2))) : FREE;
    const note = extra.note || (card.included ? `Includes ${card.included}.` : undefined);
    return offer(id, id, label, price, card.source_url || null, { ...extra, ...(note ? { note } : {}) });
}

/**
 * The steps, in the order the page walks them. `route` is the route products already use;
 * `search` has no route (OpenVibe.Search picks a working engine), and `test` says what one tiny
 * real request does so the page can show the answer and its cost.
 */
const STEPS = Object.freeze([
    {
        id: 'chat', name: 'Chat and writing', short: 'Chat', route: 'default.chat', 'capability': 'chat', operation: 'chat', modelType: 'chat',
        what: 'Turns text into an answer, a summary or a draft.',
        uses: 'Every AI answer on the network: chat members, the Rundown\'s writing desk, summaries and site copy.',
        recommended: offer('deepseek', 'deepseek-flash', 'DeepSeek Flash', tokenPrice(0.15, 0.6, 0.003), SOURCES.deepseek,
            { why: 'cheapest that looks good', note: 'The price is DeepSeek\'s off-peak list price; daytime is higher.' }),
        alternatives: [
            offer('deepseek', 'deepseek-chat', 'DeepSeek Chat', tokenPrice(0.26, 0.38), SOURCES.deepseek),
            offer('openai', 'gpt-5-mini', 'GPT-5 mini', tokenPrice(0.25, 2), SOURCES.openaiImages),
        ],
    },
    {
        id: 'vision', name: 'Vision', short: 'Vision', route: 'default.json', 'capability': 'chat', operation: 'chat', modelType: 'chat',
        what: 'Reads a picture and answers with what is in it, usually as JSON.',
        uses: 'Food\'s pantry photos and receipts, Pics\' alt text, and Media\'s picture checks.',
        recommended: offer('gemini', 'gemini-flash-latest', 'Gemini Flash (newest: 3.8)', tokenPrice(0.75, 3.75), SOURCES.gemini,
            { why: 'cheapest that looks good' }),
        alternatives: [
            offer('openai', 'gpt-5-mini', 'GPT-5 mini', tokenPrice(0.25, 2), SOURCES.openaiImages),
            offer('anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', tokenPrice(4, 20, 0.2), 'https://platform.claude.com/docs/en/models/opus-5-5/overview'),
        ],
    },
    {
        id: 'image', name: 'Images', short: 'Images', route: 'default.image', 'capability': 'image', operation: 'image', modelType: 'image',
        what: 'Makes a picture from a description.',
        uses: 'The Rundown\'s episode pictures, Vibe\'s picture button, chat personas\' faces.',
        recommended: offer('openai', 'gpt-image-1', 'OpenAI gpt-image-1', picturePrice(0.04), SOURCES.openaiImages,
            { why: 'cheapest that looks good', note: 'A 1024 px picture at medium quality. Small sizes may be refused; the page shows it at 256 px.' }),
        alternatives: [
            // 12-11 (the owner: "implement all the image models we can … interconnected with OpenVibe.exchange"): Cloudflare
            // serves Workers AI's own models and many third-party ones on one account and one token; prices are the ones
            // Cloudflare's model pages publish (read 2026-12-11), per 1024 px picture.
            ...[
                ['@cf/black-forest-labs/flux-1-schnell', 'FLUX.1 [schnell] on Workers AI', 0.0007, { why: 'free each day within limits', note: 'Billed in Neurons: about 58 Neurons for a 1024 px picture at 4 steps, inside the 10,000 free each day; past it $0.011 per 1,000 Neurons.' }],
                ['pruna/p-image', 'Pruna P-Image', 0.005, { why: 'cheapest third-party picture' }],
                ['black-forest-labs/flux-3-image-klein', 'FLUX 3 Image Klein', 0.009, { note: '$0.009 for the first megapixel, $0.001667 for each more.' }],
                ['xai/grok-imagine-image', 'Grok Imagine Image', 0.02, { note: 'Zero data retention.' }],
                ['bytedance/seedream-4.0', 'Seedream 4.0', 0.03],
                ['black-forest-labs/flux-2-pro-preview', 'FLUX.2 [pro]', 0.03, { note: '$0.03 for the first megapixel, $0.015 for each more.' }],
                ['recraft/recraftv4-1', 'Recraft V4.1', 0.035, { note: 'Zero data retention.' }],
                ['google/nano-banana', 'Nano Banana (Gemini image)', 0.039, { note: 'Billed by tokens: $30 per million output tokens, about 1,290 tokens a picture.' }],
                ['black-forest-labs/flux-1-kontext-pro', 'FLUX.1 Kontext [pro]', 0.04],
                ['bytedance/seedream-4.5', 'Seedream 4.5', 0.04],
                ['klingai/kling-v4-image', 'Kling Image 4.0', 0.063],
                ['recraft/recraftv4-1-vector', 'Recraft V4.1 SVG', 0.08, { svg: true, icons: true, note: 'Editable SVG. Zero data retention.' }],
            ].map(([model, name, usd, extra]) => offer('cloudflare', model, `${name} on Cloudflare`, picturePrice(usd), SOURCES.cloudflare + model.replace(/^@cf\//, '@cf/'),
                { checked: '2026-12-11', key_page: { url: 'https://dash.cloudflare.com/profile/api-tokens', how: 'Create a token with Workers AI (and AI Gateway) permissions; put the account id in the base address.' }, ...(extra || {}) })),
            // Replicate's official models, at the prices its pricing page and model pages publish (read 2026-12-11).
            ...[
                ['black-forest-labs/flux-schnell', 'FLUX.1 [schnell]', 0.003, { why: 'cheap and quick', note: '$3.00 a thousand pictures.' }],
                ['black-forest-labs/flux-dev', 'FLUX.1 [dev]', 0.025],
                ['ideogram-ai/ideogram-v3-turbo', 'Ideogram V3 Turbo', 0.03, { note: 'Good with words in the picture.' }],
                ['black-forest-labs/flux-1.1-pro', 'FLUX1.1 [pro]', 0.04],
                ['recraft-ai/recraft-v3', 'Recraft V3', 0.04],
                ['ideogram-ai/ideogram-v3-quality', 'Ideogram V3 Quality', 0.09],
            ].map(([model, name, usd, extra]) => offer('replicate', model, `${name} on Replicate`, picturePrice(usd), `https://replicate.com/${model}`,
                { checked: '2026-12-11', key_page: { url: 'https://replicate.com/account/api-tokens', how: 'Create an API token and paste it here.' }, ...(extra || {}) })),
            // Stability's own models through Comfy's compatibility host (2026-12-10 move), at Stability's published per-picture
            // prices, which it says stay the same (Codex's Outbox/stability-api-1211.md, read 2026-12-11).
            ...[
                ['sd3.5-flash', 'Stable Diffusion 3.5 Flash', 0.025, { why: 'Stability\'s cheapest' }],
                ['stable-image-core', 'Stable Image Core', 0.03],
                ['sd3.5-medium', 'Stable Diffusion 3.5 Medium', 0.035],
                ['sd3.5-large-turbo', 'Stable Diffusion 3.5 Large Turbo', 0.04],
                ['sd3.5-large', 'Stable Diffusion 3.5 Large', 0.065],
                ['stable-image-ultra', 'Stable Image Ultra', 0.08, { why: 'Stability\'s best' }],
            ].map(([model, name, usd, extra]) => offer('stability', model, `${name} on Stability (Comfy)`, picturePrice(usd), 'https://platform.stability.ai/pricing',
                { checked: '2026-12-11', key_page: { url: 'https://platform.comfy.org/', how: 'Sign in to Comfy, create a workspace API key, and paste it here (Stability\'s API moved to Comfy on 2026-12-10).' }, ...(extra || {}) })),
            // Gemini's image models on the paid tier (12-13, ai.google.dev/gemini-api/docs/pricing): 2.5 Flash Image is
            // 1,290 output tokens at $30 a million (about $0.039 a 1K picture, retiring 2027-03-15); 3.1 Flash Image is
            // $0.067 a 1K picture ($0.045 at 0.5K); 3 Pro Image is $0.134. Imagen 4 was shut down on 2026-08-17.
            offer('gemini', 'gemini-2.5-flash-image', 'Gemini 2.5 Flash Image (Nano Banana, paid tier)', picturePrice(0.039), SOURCES.gemini,
                { why: 'the cheapest Gemini picture', checked: '2026-12-13', note: 'About $0.039 a 1024×1024 picture (1,290 tokens at $30 a million). Google retires it on 2027-03-15.' }),
            offer('gemini', 'gemini-3.1-flash-image', 'Gemini 3.1 Flash Image (Nano Banana 2, paid tier)', picturePrice(0.067), SOURCES.gemini,
                { checked: '2026-12-13', note: '$0.067 a 1K picture, $0.045 at 0.5K, $0.101 at 2K.' }),
            offer('gemini', 'gemini-3-pro-image', 'Gemini 3 Pro Image (Nano Banana Pro, paid tier)', picturePrice(0.134), SOURCES.gemini,
                { why: 'Google\'s best pictures', checked: '2026-12-13', note: '$0.134 a 1K or 2K picture, $0.24 at 4K.' }),
            offer('xai', 'grok-2-image', 'xAI Grok Image', picturePrice(0.07), 'https://docs.x.ai/docs/models'),
            offer('fal', 'flux-schnell', 'FLUX.1 [schnell] on fal', picturePrice(0.003), SOURCES.fal,
                { why: 'the cheapest picture we found', checked: READ,
                  key_page: { url: 'https://fal.ai/dashboard/keys', how: 'Sign in, open the API keys page and create a key for the account that pays.' },
                  note: 'FLUX.1 [schnell] is $0.003 per megapixel and fal bills by rounding up to the next whole megapixel; the price shown is one 1024×1024 picture.' }),
            offer('bfl', 'flux-3-image', 'FLUX 3 Image', picturePrice(0.048), SOURCES.bfl,
                { why: 'the model owner itself', checked: READ,
                  key_page: { url: 'https://dashboard.bfl.ai', how: 'Sign in, open the API keys page and create a key for the account that pays.' },
                  note: 'FLUX 3 Image is $0.041 a picture at 768 px, $0.048 at 1K, $0.07 at 1.5K, $0.10 at 2K and $0.607 at 4K; the price shown is the 1K picture. The address BFL answers with is signed and expires after an hour.' }),
            offer('recraft', 'recraftv4_1_vector', 'Recraft vector', picturePrice(0.08), SOURCES.recraft,
                { why: 'SVG and icons', svg: true, icons: true, checked: READ,
                  key_page: { url: 'https://www.recraft.ai/app/api/api-keys', how: 'Sign in, open API tokens and create a token; the account needs a positive units balance.' },
                  note: 'Recraft\'s vector models answer in editable SVG: recraftv4_1_vector is $0.08 a picture, the raster recraftv4_1 is $0.035. The icon studio wants this one.' }),
            offer('ideogram', 'ideogram-4-5', 'Ideogram 4.5', creditPrice(0.01), SOURCES.ideogram,
                { why: 'SVG and strong lettering', svg: true, checked: READ,
                  key_page: { url: 'https://developer.ideogram.ai/', how: 'Sign in, open the API dashboard, add a payment method and credits, then create an API key.' },
                  note: 'Ideogram\'s API is prepaid by credit: $0.01 a credit, and a generation costs the credits its model and rendering settings need — the price list is in your own account\'s Settings, so the network cannot meter an Ideogram picture yet. The same key answers in SVG (ideogram-vector-1).' }),
        ],
    },
    {
        id: 'stt', name: 'Speech to text', short: 'Speech in', route: 'live.stt', 'capability': 'transcribe', operation: 'transcribe', modelType: 'stt',
        what: 'Turns a recording into written words with their times.',
        uses: 'Live\'s stream transcripts, Vibe\'s voice messages, and captions on clips.',
        recommended: offer('whisper', 'whisper.cpp', 'whisper.cpp on this machine', FREE, 'https://github.com/ggerganov/whisper.cpp',
            { why: 'free on our own machine', keyless: true }),
        alternatives: [
            offer('openai', 'whisper-1', 'OpenAI Whisper', minutePrice(0.006), SOURCES.openaiAudio),
            offer('mistral', 'voxtral-mini-latest', 'Mistral Voxtral', minutePrice(0.003), 'https://mistral.ai/pricing'),
            offer('deepgram', 'nova-3', 'Deepgram Nova-3', minutePrice(0.0077), SOURCES.deepgram,
                { why: '$200 free credit, no card', checked: READ,
                  key_page: { url: 'https://console.deepgram.com/', how: 'Sign in, open the API keys page and create a key.' },
                  note: 'A new account starts with $200 of credit, with no card and no minimum. Nova-3 is $0.0077 a minute monolingual and $0.0092 multilingual, pay as you go; the Growth tier is $0.0065.' }),
        ],
    },
    {
        id: 'speech', name: 'Voices', short: 'Voices', route: 'default.speech', 'capability': 'speak', operation: 'speak', modelType: 'speech',
        what: 'Reads text aloud in a natural voice.',
        uses: 'Vibe speaking in Chat and the Dock, and read-aloud across the network.',
        recommended: offer('google-tts', 'gc_neural_chad', 'Google Neural2', charsPrice(16), SOURCES.googleSpeech,
            { why: 'natural voices, fair price', key_page: { url: 'https://console.cloud.google.com/apis/credentials', how: 'Create an API key in a Google Cloud project, then enable the Text-to-Speech API in that project.' },
              note: 'Neural2 is Google\'s mid-tier voice; Standard costs $4 per 1M characters.' }),
        alternatives: [
            offer('gemini-tts', 'gm_kore', 'Gemini voices', charsPrice(16), SOURCES.geminiSpeech,
                { why: 'natural voices, free tier first', checked: '2026-12-05',
                  key_page: { url: 'https://aistudio.google.com/apikey', how: 'Uses the Gemini key from the Vision step; paste the same key here if it asks.' },
                  note: 'Gemini 3.8 Flash speech: 30 voices that follow directions like "say cheerfully". Free on the Gemini free tier; paid use is billed per audio token (about $16 per 1M characters).' }),
            offer('google-tts', 'gc_smooth_operator', 'Google Standard', charsPrice(4), SOURCES.googleSpeech),
            offer('polly', 'pl_joanna_neural', 'Amazon Polly Neural', charsPrice(16), SOURCES.polly,
                { key_page: { url: 'https://console.aws.amazon.com/iam/home#/security_credentials', how: 'Create an access key for a user that may call Polly, then paste the access key id here.' } }),
            offer('elevenlabs', 'eleven_voice', 'ElevenLabs voice', charsPrice(80), SOURCES.elevenLabs,
                { why: 'the best-sounding voices', checked: READ,
                  key_page: { url: 'https://elevenlabs.io/app/settings/api-keys', how: 'Sign in, open Profile, then API keys, and create a key for the account that pays.' },
                  note: 'ElevenLabs bills its API at $0.08 per 1,000 characters for the multilingual models ($40 for Flash and Turbo), so $80 per 1M characters. It replaces its default voices over time, so the voice is read from your own account\'s voice list. A commercial licence starts at the $5 Starter plan; the free plan has none.' }),
        ],
    },
    {
        id: 'embedding', name: 'Embeddings', short: 'Embeddings', route: 'default.embedding', 'capability': 'embed', operation: 'embed', modelType: 'embedding',
        what: 'Turns text into numbers so things can be found by meaning.',
        uses: 'Memory search, wiki and policy matching, and everything that finds an answer by meaning.',
        recommended: offer('openai', 'text-embedding-3-small', 'OpenAI Embedding 3 small', tokenPrice(0.02, 0), SOURCES.openaiEmbed,
            { why: 'cheapest that looks good' }),
        alternatives: [
            offer('local', 'nomic-embed-text', 'nomic-embed-text on this machine', FREE, 'https://ollama.com/library/nomic-embed-text', { keyless: true }),
            offer('gemini', 'gemini-embedding-2', 'Gemini Embedding 2', tokenPrice(0.15, 0), SOURCES.gemini),
            offer('voyage', 'voyage-4-lite', 'Voyage 4 Lite', tokenPrice(0.02, 0), SOURCES.voyage,
                { why: '200M free tokens to start', rerank: true, checked: READ,
                  key_page: { url: 'https://dashboard.voyageai.com/api-keys', how: 'Sign in, open API keys and create a key for the account that pays.' },
                  note: 'The first 200 million tokens of every account are free; voyage-4-lite is $0.02 per 1M tokens, voyage-4 $0.06 and voyage-4-large $0.12. The same key also reranks: rerank-3 is $0.05 per 1M tokens, rerank-3-lite $0.02. The setup has no rerank step yet, so the reranker is not an offer of its own.' }),
        ],
    },
    {
        id: 'search', name: 'Web search', short: 'Search', route: null, 'capability': 'web-search', operation: 'search', modelType: null,
        what: 'Looks up the current web and brings back pages and snippets.',
        uses: 'Deep dives, research answers, and every product that needs today\'s web.',
        recommended: offer('openvibe', 'openvibe', 'OpenVibe Search', FREE, 'https://search.openvibe.network',
            { why: 'included in the network', keyless: true, note: 'Our own index is free to query and needs no key. Any engine below adds the wider web; with several keys, Search picks a working one.' }),
        // Every web engine Search can call, cheapest first, priced from Search's own rate cards (2026-11-15, the owner:
        // "missing configuration for our tons of providers and different methods"; it listed Brave and Tavily only).
        alternatives: SEARCH_ENGINES.map(([id, label, extra]) => searchOffer(id, label, extra))
            .sort((a, b) => (a.price.per_1000_usd ?? 0) - (b.price.per_1000_usd ?? 0)),
    },
    {
        id: 'code', name: 'Code agents (plans)', short: 'Code', route: 'space.build', 'capability': 'chat', operation: 'chat', modelType: 'chat',
        what: 'Plans work and writes code that follows the plan.',
        uses: 'Codes\' plans, Space\'s app builder, and code agents working through OpenVibe.Run.',
        recommended: offer('deepseek', 'deepseek-chat', 'DeepSeek Chat', tokenPrice(0.26, 0.38), SOURCES.deepseek,
            { why: 'cheapest that looks good' }),
        alternatives: [
            offer('gemini', 'gemini-4-hydrogen', 'Gemini 4 Hydrogen', tokenPrice(1.5, 7.5, 0.075), SOURCES.gemini, { why: 'free tier, 1M context',
                note: 'Free on a free AI Studio key, but Google uses the free tier\'s prompts and answers to improve its products: public or synthetic work only (Bench, public repos), never a person\'s code. Paid is $1.50 in / $7.50 out per 1M.' }),
            offer('openai', 'gpt-5-mini', 'GPT-5 mini', tokenPrice(0.25, 2), SOURCES.openaiImages),
            offer('anthropic', 'claude-opus-5-5', 'Claude Opus 5.5', tokenPrice(4, 20, 0.2), 'https://platform.claude.com/docs/en/models/opus-5-5/overview'),
        ],
    },
    {
        id: 'decide', name: 'Decisions (routing and checks)', short: 'Decisions', route: 'decide.fallback', 'capability': 'chat', operation: 'chat', modelType: 'chat',
        what: 'Answers yes/no, one-of-a-list and rubric questions about a text or a picture, with how sure it is.',
        uses: 'POST /api/v1/decisions: routing a request to the right model, moderation checks, grading and tool choice, without a full model writing an answer.',
        recommended: offer('gemini', 'gemini-decision-1', 'Gemini Decision 1', { kind: 'tokens', in_per_mtok: 0.1, out_per_mtok: 0, cached_per_mtok: null, unit: '1M tokens', text: '$0.10 per 1M input tokens, nothing for output' }, SOURCES.geminiDecision,
            { why: 'calibrated and fast', note: 'Google\'s Decisions API answers in one pass, with calibrated probabilities. It has a free tier, which may use what it reads to improve Google\'s products: test with public or synthetic data. Without a Gemini key, the cheap structured route below answers text instead, uncalibrated.' }),
        // The fallback route's own model: Gemini Decision 1 is Google's Decisions API, not a chat model, so it never sits
        // on decide.fallback; the route gets the cheap structured model and the Decisions API needs only the Gemini key.
        routeOffer: offer('deepseek', 'deepseek-flash', 'DeepSeek Flash', tokenPrice(0.15, 0.6, 0.003), SOURCES.deepseek),
        alternatives: [
            offer('deepseek', 'deepseek-flash', 'DeepSeek Flash', tokenPrice(0.15, 0.6, 0.003), SOURCES.deepseek),
        ],
    },
]);

const BY_ID = new Map(STEPS.map((s) => [s.id, s]));

/** What each kind is called in the defaults table, in the page's words. */
const KIND_LABELS = Object.freeze({
    chat: 'Chat and writing', vision: 'Vision', image: 'Images', stt: 'Speech to text',
    speech: 'Voices', embedding: 'Embeddings', search: 'Web search', code: 'Code agents (plans)', decide: 'Decisions',
});

function stepById(id) {
    return BY_ID.get(String(id || '')) || null;
}

/** Every offer a step shows: the recommended one first, then the alternatives. */
function offersOf(step) {
    return [step.recommended, ...(step.alternatives || [])];
}

/** The key page for an offer's provider, with the line that says what to press there. */
function keyPageOf(provider) {
    if (!provider) return null;
    try {
        const page = keyPage(provider);
        return page && page.get_it_at ? { url: page.get_it_at, how: page.get_it_how || 'Sign in, open the API keys page and create a key.' } : null;
    } catch {
        return null;
    }
}

module.exports = { STEPS, BY_ID, KIND_LABELS, stepById, offersOf, keyPageOf, CHECKED, READ, ALTARE_NOTE };
