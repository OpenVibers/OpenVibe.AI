'use strict';
/**
 * Streamed Chat Completions (POST /v1/chat/completions with stream: true): read an upstream's server-sent events and
 * put the answer back together, so a streamed run ends with the same completion, usage and record as one that was not.
 *
 *   sseEvents(body)       async iterator of the JSON objects in `data:` lines, until `data: [DONE]` (a web
 *                         ReadableStream or any async iterable of bytes)
 *   sseFrames(body)       async iterator of { event, data } for a stream that names its events (`event: message_start`),
 *                         as Anthropic's Messages API does, until the stream ends
 *   createAccumulator()   add(choiceDelta) for each chunk's choices; result() → the choices as a non-streamed answer
 *                         (content concatenated, tool calls assembled by index with their arguments joined)
 */

async function* sseEvents(body) {
    for await (const frame of sseFrames(body)) if (frame.data !== null) yield frame.data;
}

// Framing reference: rexxars/eventsource-parser (MIT), f46b5575f72682527ed936763983bdda0e1283f5.
// SSE allows LF, CR and CRLF; a CR ends the line now, even when its LF arrives in the next byte chunk.
async function* sseLines(body) {
    const dec = new TextDecoder();
    let buf = '';
    let skipLF = false;
    for await (const part of body) {
        buf += dec.decode(part, { stream: true });
        if (skipLF && buf.length) {
            if (buf[0] === '\n') buf = buf.slice(1);
            skipLF = false;
        }
        let i;
        while ((i = buf.search(/[\r\n]/)) >= 0) {
            const line = buf.slice(0, i);
            const cr = buf[i] === '\r';
            buf = buf.slice(i + 1);
            if (cr) {
                if (buf[0] === '\n') buf = buf.slice(1);
                else if (!buf.length) skipLF = true;
            }
            yield line;
        }
    }
}

/**
 * Server-sent events that carry their own name, as Anthropic's Messages API does:
 *
 *   event: content_block_delta
 *   data: {"type":"content_block_delta",...}
 *
 * Yields { event, data } per frame (data parsed, null when it is not JSON). The frame's `event:` line wins; a stream that
 * sends only `data:` (some Anthropic-compatible endpoints) is named by the data object's own `type`.
 */
async function* sseFrames(body) {
    let event = null;
    let data = [];
    const flush = () => {
        const out = { event, data: null };
        const raw = data.join('\n').trim();
        if (raw && raw !== '[DONE]') { try { out.data = JSON.parse(raw); } catch { out.data = null; } }
        event = null;
        data = [];
        return raw === '[DONE]' ? null : out;
    };
    for await (const line of sseLines(body)) {
        if (line === '') {
            const frame = flush();
            if (frame === null) return;
            if (frame.event || frame.data !== null) yield frame;
            continue;
        }
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    // A frame is dispatched only by its blank line: one still open when the stream ends was never committed, even when
    // its data lines are complete JSON, so it is dropped (as the SSE spec and eventsource-parser do).
}

function createAccumulator() {
    const choices = new Map();
    return {
        add(c) {
            const i = Number(c.index) || 0;
            const cur = choices.get(i) || { index: i, message: { role: 'assistant', content: null }, finish_reason: null, tools: [] };
            const d = c.delta || {};
            if (d.role) cur.message.role = d.role;
            if (typeof d.content === 'string') cur.message.content = (cur.message.content || '') + d.content;
            if (Array.isArray(d.tool_calls)) {
                for (const t of d.tool_calls) {
                    const k = Number(t.index) || 0;
                    const slot = cur.tools[k] || (cur.tools[k] = { id: '', type: 'function', function: { name: '', arguments: '' } });
                    if (t.id) slot.id = t.id;
                    if (t.type) slot.type = t.type;
                    if (t.function) {
                        if (t.function.name) slot.function.name += t.function.name;
                        if (t.function.arguments) slot.function.arguments += t.function.arguments;
                    }
                }
            }
            if (c.finish_reason) cur.finish_reason = c.finish_reason;
            choices.set(i, cur);
        },
        result() {
            return [...choices.values()].sort((a, b) => a.index - b.index).map((c) => {
                const tools = c.tools.filter(Boolean);
                return { index: c.index, message: { ...c.message, ...(tools.length ? { tool_calls: tools } : {}) }, finish_reason: c.finish_reason || (tools.length ? 'tool_calls' : 'stop') };
            });
        },
    };
}

module.exports = { sseEvents, sseFrames, createAccumulator };
