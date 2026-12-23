'use strict';
// Plan 238: the provider and search reads that took a whole answer (Polly and ElevenLabs audio, Cloudflare and
// Replicate pictures, Pixabay's proxied picture) now stop at a set limit. A normal answer is still read whole; a
// declared size past the limit is refused before the body is read; an undeclared body stops being read just past it.
const assert = require('assert');
const { LIMITS } = require('../server/capped-body');
const { createSpeechProvider } = require('../server/providers/speech');
const { createCloudflareProvider } = require('../server/providers/cloudflare');
const { createReplicateProvider } = require('../server/providers/replicate');
const pixabay = require('../server/search/adapters/pixabay');

const MiB = 1024 * 1024;
const CHUNK = new Uint8Array(MiB).fill(7);

/** A body of `chunks` x 1 MiB that counts how many chunks were pulled and whether it was cancelled. */
function countedBody(chunks) {
    const seen = { pulled: 0, cancelled: false };
    const stream = new ReadableStream({
        pull(controller) {
            if (seen.pulled >= chunks) return controller.close();
            seen.pulled++;
            controller.enqueue(CHUNK.slice());
        },
        cancel() { seen.cancelled = true; },
    }, { highWaterMark: 0 });
    return { stream, seen };
}

/** The three answers each read is checked with: normal, declared too large, undeclared too large. */
function cases(limit, type) {
    const over = limit / MiB + 40;
    return [
        { name: 'normal', chunks: 3, headers: { 'content-type': type } },
        { name: 'declared', chunks: over, headers: { 'content-type': type, 'content-length': String(over * MiB) } },
        { name: 'undeclared', chunks: over, headers: { 'content-type': type } },
    ];
}

async function check(label, limit, type, run, refused) {
    for (const c of cases(limit, type)) {
        const { stream, seen } = countedBody(c.chunks);
        const answer = () => new Response(stream, { status: 200, headers: c.headers });
        if (c.name === 'normal') {
            const bytes = await run(answer);
            assert.strictEqual(bytes.length, 3 * MiB, `${label}: a normal answer is read whole`);
            assert.strictEqual(seen.cancelled, false);
            continue;
        }
        await assert.rejects(() => run(answer), refused, `${label}: a ${c.name} answer past ${limit} bytes is refused`);
        assert.strictEqual(seen.cancelled, true, `${label}: the ${c.name} body is cancelled`);
        const most = c.name === 'declared' ? 1 : limit / MiB + 2;
        assert.ok(seen.pulled <= most, `${label}: the ${c.name} read stopped (pulled ${seen.pulled} MiB of ${c.chunks})`);
    }
}

const providerOutput = (e) => e && e.code === 'provider.output' && /larger|more than/.test(e.message);

(async () => {
    // Polly audio.
    await check('polly', LIMITS.providerAudio, 'audio/mpeg', async (answer) => {
        const p = createSpeechProvider({ key: 'polly' }, {
            apiKey: 'AKIDEXAMPLE', fetchImpl: async () => answer(),
            env: { AI_POLLY_SECRET_ACCESS_KEY: 'not-a-secret', AI_POLLY_REGION: 'us-east-1', AI_POLLY_BASE_URL: 'https://polly.test' },
        });
        return (await p.speak({ voice: 'pl_joanna_std', text: 'hello', format: 'mp3' })).audio;
    }, providerOutput);

    // ElevenLabs audio (its voice list first, then the line).
    await check('elevenlabs', LIMITS.providerAudio, 'audio/mpeg', async (answer) => {
        const fetchImpl = async (url) => (String(url).includes('/v2/voices')
            ? new Response(JSON.stringify({ voices: [{ voice_id: 'v1', name: 'Rachel', category: 'premade' }] }), { status: 200 })
            : answer());
        const p = createSpeechProvider({ key: 'elevenlabs', base_url: 'https://el.test' }, { apiKey: 'xi-key', fetchImpl, env: {} });
        return (await p.speak({ voice: 'eleven_voice', text: 'hello', format: 'mp3' })).audio;
    }, providerOutput);

    // ElevenLabs audio that trickles past the request's deadline: the deadline still ends the read once the headers
    // are in (it was cleared with the headers, so the read had no end). Timers are faked: no real wait.
    {
        const timers = new Map();
        let nextId = 1;
        const realSet = global.setTimeout;
        const realClear = global.clearTimeout;
        let reading = null;
        const bodyRead = new Promise((r) => { reading = r; });
        const trickle = new ReadableStream({
            pull(controller) {
                controller.enqueue(new Uint8Array(16));
                reading();
                return new Promise(() => {}); // the next bytes never come
            },
        }, { highWaterMark: 0 });
        const fetchImpl = async (url) => (String(url).includes('/v2/voices')
            ? new Response(JSON.stringify({ voices: [{ voice_id: 'v1', name: 'Rachel', category: 'premade' }] }), { status: 200 })
            : new Response(trickle, { status: 200, headers: { 'content-type': 'audio/mpeg' } }));
        const p = createSpeechProvider({ key: 'elevenlabs', base_url: 'https://el.test' }, { apiKey: 'xi-key', fetchImpl, env: {} });
        global.setTimeout = (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; };
        global.clearTimeout = (id) => { timers.delete(id); };
        let outcome = null;
        try {
            p.speak({ voice: 'eleven_voice', text: 'hello', format: 'mp3', timeoutMs: 5000 })
                .then(() => { outcome = { ok: true }; }, (err) => { outcome = { err }; });
            await bodyRead;
            for (const [id, t] of [...timers]) if (t.ms === 5000) { timers.delete(id); t.fn(); }
            for (let i = 0; i < 50 && !outcome; i++) await new Promise((r) => setImmediate(r));
        } finally {
            global.setTimeout = realSet;
            global.clearTimeout = realClear;
        }
        assert.ok(outcome, 'elevenlabs: a body still trickling at the deadline stops being read');
        assert.ok(outcome.err && outcome.err.code === 'provider.timeout', `elevenlabs: the stalled read is a provider.timeout (${outcome.err && outcome.err.code})`);
    }

    // Cloudflare Workers AI answering the picture itself.
    await check('cloudflare', LIMITS.providerImage, 'image/png', async (answer) => {
        const p = createCloudflareProvider({ key: 'cloudflare', base_url: 'https://api.cloudflare.com/client/v4/accounts/acc123' }, { apiKey: 'tok', fetchImpl: async () => answer() });
        const out = await p.image({ model: '@cf/bytedance/stable-diffusion-xl-lightning', prompt: 'a lighthouse' });
        return Buffer.from(out.images[0].b64, 'base64');
    }, providerOutput);

    // Replicate's picture file, read after the prediction succeeds.
    await check('replicate', LIMITS.providerImage, 'image/png', async (answer) => {
        const fetchImpl = async (url) => (String(url).startsWith('https://replicate.delivery/')
            ? answer()
            : new Response(JSON.stringify({ id: 'p1', status: 'succeeded', output: ['https://replicate.delivery/x/out.png'] }), { status: 201 }));
        const p = createReplicateProvider({ key: 'replicate' }, { apiKey: 'r8_tok', fetchImpl });
        const out = await p.image({ model: 'black-forest-labs/flux-schnell', prompt: 'a lighthouse' });
        return Buffer.from(out.images[0].b64, 'base64');
    }, providerOutput);

    // Pixabay's proxied picture.
    const hits = { hits: [{ id: 4242, tags: 'cat', user: 'someone', pageURL: 'https://pixabay.com/photos/cat-4242/', imageWidth: 1280, imageHeight: 853, largeImageURL: 'https://cdn.pixabay.com/photo/cat_1280.jpg' }] };
    await pixabay.search({ q: 'capped cat', limit: 3 }, { fetchImpl: async () => new Response(JSON.stringify(hits), { status: 200 }), key: 'fixture-key', publicBase: 'https://ai.example' });
    await check('pixabay', LIMITS.searchImage, 'image/jpeg', async (answer) => (await pixabay.image('4242', { fetchImpl: async () => answer() })).body,
        (e) => e && e.status === 502 && e.code === 'search.image_too_large');

    console.log('capped provider reads: Polly, ElevenLabs, Cloudflare, Replicate and Pixabay answers read whole when normal, stopped at their set limits when not; a trickling ElevenLabs body stops at the deadline');
})().catch((e) => { console.error(e); process.exit(1); });
