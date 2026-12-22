'use strict';
/**
 * Bounded reads of a fetch() answer (plan 238: bound agent web and VOD transfer).
 *
 * `await res.arrayBuffer()` pulls the whole body before a size check can refuse it, so a capped read of a
 * private screenshot, a VOD frame or a web thumbnail could still move gigabytes. readCapped() refuses on a
 * declared Content-Length above the cap without reading the body, and otherwise stops reading (and cancels the
 * stream) as soon as the bytes pass the cap. A body within the cap is returned whole, as before.
 */

/** → Buffer, or throws an Error with code 'body.too_large' (observedBytes: what was declared or read). */
async function readCapped(res, maxBytes) {
    const tooLarge = (observedBytes) => Object.assign(new Error(`the answer is larger than ${maxBytes} bytes`), { code: 'body.too_large', observedBytes });
    const cancel = async () => { try { if (res.body && typeof res.body.cancel === 'function') await res.body.cancel(); } catch { /* already closed */ } };
    const declared = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
    if (Number.isFinite(declared) && declared > maxBytes) { await cancel(); throw tooLarge(declared); }
    if (!res.body || typeof res.body.getReader !== 'function') {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > maxBytes) throw tooLarge(buf.length);
        return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let n = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length;
        if (n > maxBytes) {
            try { await reader.cancel(); } catch { /* already closed */ }
            throw tooLarge(n);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, n);
}

module.exports = { readCapped };
