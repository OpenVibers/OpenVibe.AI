'use strict';
const assert = require('node:assert/strict');
const { sseEvents, sseFrames, createAccumulator } = require('../server/providers/stream');

async function* chunks(text, width) {
    const bytes = Buffer.from(text);
    for (let i = 0; i < bytes.length; i += width) yield bytes.subarray(i, i + width);
}
async function collect(iterator) { const rows = []; for await (const row of iterator) rows.push(row); return rows; }

(async () => {
    let checks = 0;
    const failures = [];
    for (const ending of ['\n', '\r\n', '\r']) {
        for (const width of [1, 7, 4096]) {
            try {
                const wire = [
                    ': keepalive', 'event: content_block_delta', 'data: {"type":"content_block_delta",',
                    'data: "delta":{"text":"café 🦆"}}', '',
                    'data: {"choices":[{"index":0,"delta":{"content":"hello"}}]}', '',
                    'data: [DONE]', '', 'data: {"ignored":true}', '', '',
                ].join(ending);
                const frames = await collect(sseFrames(chunks(wire, width)));
                assert.equal(frames.length, 2, 'exactly two events before DONE');
                assert.equal(frames[0].event, 'content_block_delta');
                assert.equal(frames[0].data.delta.text, 'café 🦆');
                const events = await collect(sseEvents(chunks(wire, width)));
                assert.deepEqual(events, frames.map((frame) => frame.data), 'both providers receive the same complete JSON events');
                const accumulator = createAccumulator();
                for (const event of events) for (const choice of event.choices || []) accumulator.add(choice);
                assert.equal(accumulator.result()[0].message.content, 'hello');
                checks++;
            } catch (error) { failures.push(error); console.error(`  ✗ ending=${JSON.stringify(ending)} width=${width}: ${error.message}`); }
        }
    }
    const tail = await collect(sseFrames(chunks('data: {"ok":true}\n\ndata: {"partial":', 1)));
    assert.deepEqual(tail, [{ event: null, data: { ok: true } }], 'an incomplete last line never invents an event');
    // unterminated-event: a complete JSON data line and its line ending, then EOF without the blank line. The frame was
    // never dispatched, so neither reader may hand it on as a delta.
    let unterminated = 0;
    for (const ending of ['\n', '\r\n', '\r']) {
        for (const width of [1, 4096]) {
            const wires = [
                `data: {"choices":[{"index":0,"delta":{"content":"uncommitted"}}]}${ending}`,
                `event: content_block_delta${ending}data: {"type":"content_block_delta","delta":{"text":"uncommitted"}}${ending}`,
                `data: {"choices":[{"index":0,"delta":{"content":"kept"}}]}${ending}${ending}data: {"choices":[{"index":0,"delta":{"content":"uncommitted"}}]}${ending}`,
            ];
            for (const [n, wire] of wires.entries()) {
                const label = `unterminated-event ending=${JSON.stringify(ending)} width=${width} wire=${n}`;
                const events = await collect(sseEvents(chunks(wire, width)));
                const frames = await collect(sseFrames(chunks(wire, width)));
                const committed = n === 2 ? 1 : 0;
                assert.equal(events.length, committed, `${label}: sseEvents emits only blank-terminated events`);
                assert.equal(frames.length, committed, `${label}: sseFrames emits only blank-terminated frames`);
                assert.ok(!JSON.stringify([events, frames]).includes('uncommitted'), `${label}: the open frame is dropped`);
                unterminated++;
            }
        }
    }
    assert.equal(failures.length, 0, `${failures.length} framing cases failed`);
    console.log(`provider-sse-framing: ${checks + 1 + unterminated} checks passed`);
})().catch((error) => { console.error(error); process.exitCode = 1; });
