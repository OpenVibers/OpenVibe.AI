'use strict';
/**
 * Bounded reads of a fetch() answer (plan 238: bound agent web and VOD transfer).
 *
 * `await res.arrayBuffer()` pulls the whole body before a size check can refuse it, so a capped read of a
 * private screenshot, a VOD frame or a web thumbnail could still move gigabytes. readCapped() refuses on a
 * declared Content-Length above the cap without reading the body, and otherwise stops reading (and cancels the
 * stream) as soon as the bytes pass the cap. A body within the cap is returned whole, as before.
 */

/**
 * → Buffer, or throws an Error with code 'body.too_large' (observedBytes: what was declared or read). With `signal`,
 * an abort while the body is being read cancels it and throws the abort's reason: a streamed answer (the guarded
 * fetch's stream: true) is no longer watched by the request's own signal once its headers are in, so a deadline
 * would otherwise not reach a body that stalls.
 */
async function readCapped(res, maxBytes, { signal = null } = {}) {
    const tooLarge = (observedBytes) => Object.assign(new Error(`the answer is larger than ${maxBytes} bytes`), { code: 'body.too_large', observedBytes });
    const aborted = () => (signal.reason instanceof Error ? signal.reason : Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const cancel = async () => { try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* already closed */ } };
    if (signal && signal.aborted) { await cancel(); throw aborted(); }
    const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
    if (Number.isFinite(declared) && declared > maxBytes) { await cancel(); throw tooLarge(declared); }
    if (!res.body || typeof res.body.getReader !== 'function') {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > maxBytes) throw tooLarge(buf.length);
        return buf;
    }
    const reader = res.body.getReader();
    const onAbort = () => { reader.cancel().catch(() => { /* already closed */ }); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
        const chunks = [];
        let n = 0;
        for (;;) {
            const { done, value } = await reader.read();
            // A cancel on abort ends the read as if the body were done: that is not a whole body.
            if (signal && signal.aborted) throw aborted();
            if (done) break;
            n += value.length;
            if (n > maxBytes) {
                try { await reader.cancel(); } catch { /* already closed */ }
                throw tooLarge(n);
            }
            chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
        return Buffer.concat(chunks, n);
    } finally {
        if (signal) signal.removeEventListener('abort', onAbort);
    }
}

const MiB = 1024 * 1024;

/**
 * The set limits of the other full-body reads: a provider's audio or picture and a search source's picture. Each is
 * well past the largest normal answer, so a normal read is whole; past it, the read stops instead of filling memory.
 */
const LIMITS = Object.freeze({
    // 4,096 characters (the speech route's limit) of 44.1 kHz 16-bit WAV at ElevenLabs' slowest pace is about 35 MiB.
    providerAudio: 64 * MiB,
    // A 2K PNG from an image model is under 16 MiB.
    providerImage: 32 * MiB,
    // Pixabay's largest picture (largeImageURL) is 1,280 px wide, about 1 MiB.
    searchImage: 16 * MiB,
});

module.exports = { readCapped, LIMITS };
