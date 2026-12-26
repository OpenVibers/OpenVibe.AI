'use strict';
/**
 * A hardware and runtime trial for the shared local model service (plan new 243). Before any machine is bought for
 * local inference, run real OpenVibe tasks on the candidate (llama.cpp, vLLM or any OpenAI-compatible server on the
 * machine under test) and set what it did against what it costs in total, beside DeepSeek Flash's API price.
 *
 *   runTrial({ url, model, repeats, concurrency, fetchImpl })  → { model, attempts, wall_ms }
 *   judge(trial, { hardware, targetTps, minSuccess, budgetUsd })  → the verdict
 *
 * Raw token speed alone does not pass: the tasks must succeed (tool calls included), one stream must decode at least
 * as fast as the DeepSeek-Flash-class target the operator measured, the machine must cost no more than the $500 point,
 * and a completed task must cost no more than the same tokens bought from the API at its cheapest list price. The
 * verdict is evidence only: `purchase_approved` is always false, and buying stays the owner's decision.
 */
const { sseEvents, createAccumulator } = require('./providers/stream');
const { decodeTps } = require('./providers/metrics');
const { stepById } = require('./setup/catalog');

const HOURS_PER_MONTH = 730;
const MIN_REPEATS = 3;
const UNFINISHED = new Set(['length', 'content_filter', 'error']);
const MIN_STREAM_SPAN_MS = 2;

const words = (text) => String(text || '').trim().split(/\s+/).filter(Boolean);
const lower = (text) => String(text || '').trim().toLowerCase();
function json(text) { try { return JSON.parse(String(text || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { return null; } }

// Real work the network sends to a chat model, each with a check that does not need another model to grade it.
const TASKS = Object.freeze([
    { id: 'chat-classify', kind: 'classify',
        messages: [{ role: 'user', content: 'Classify this live chat message as exactly one word: question, greeting, spam or other.\nMessage: "hey all, how do I turn on captions here?"' }],
        check: (m) => /^question\b/.test(lower(m.content)) },
    { id: 'title-extract', kind: 'extract',
        messages: [{ role: 'user', content: 'Return only JSON {"game": string, "language": string (English name)} for this stream title: "Celeste any% speedrun, en español"' }],
        check: (m) => { const j = json(m.content); return !!j && /celeste/i.test(j.game) && /spanish/i.test(j.language); } },
    { id: 'chat-summary', kind: 'summarize',
        messages: [{ role: 'user', content: 'Summarize this chat in one sentence of at most 30 words.\nana: the raid from Kiko just landed\nbo: welcome raiders!\nkiko: thanks, loved the jazz set\nana: next song is a request from bo' }],
        check: (m) => words(m.content).length > 3 && words(m.content).length <= 30 && /raid/i.test(m.content) },
    { id: 'rule-check', kind: 'moderate',
        messages: [{ role: 'user', content: 'The room rule is "no links". Does this message break it? Answer yes or no.\nMessage: "free followers at https://spam.example now"' }],
        check: (m) => /^yes\b/.test(lower(m.content)) },
    { id: 'set-title', kind: 'tool',
        messages: [{ role: 'user', content: 'Rename my stream to "Late night jazz".' }],
        tools: [{ type: 'function', function: { name: 'set_title', description: 'Set the stream title',
            parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } } }],
        check: (m) => { const call = (m.tool_calls || [])[0]; const args = call && json(call.function.arguments); return !!(call && call.function.name === 'set_title' && args && /late night jazz/i.test(args.title)); } },
]);

const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** One task once, streamed, so the first token's time is measured. A failure is an attempt that counts, not an exception. */
async function attempt(task, { url, model, fetchImpl, timeoutMs }) {
    const started = Date.now();
    let ttftMs = null;
    let lastTokenMs = null;
    let tokenDeltas = 0;
    let finish = null;
    let usage = null;
    try {
        const res = await fetchImpl(`${url}/v1/chat/completions`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
            body: JSON.stringify({ model, messages: task.messages, ...(task.tools ? { tools: task.tools } : {}),
                temperature: 0, max_tokens: 256, stream: true, stream_options: { include_usage: true } }),
        });
        if (!res.ok || !res.body) return { task: task.id, kind: task.kind, ok: false, error: `HTTP ${res.status}` };
        const acc = createAccumulator();
        for await (const chunk of sseEvents(res.body)) {
            if (chunk.usage) usage = chunk.usage;
            for (const c of chunk.choices || []) {
                const d = c.delta || {};
                // A thinking model (llama.cpp and vLLM stream its thoughts as reasoning_content) counts those tokens in
                // completion_tokens, so its first token is the first thought: started at the answer, the decode window
                // would hold all the tokens and only the answer's time.
                if (d.content || (Array.isArray(d.tool_calls) && d.tool_calls.length) || d.reasoning_content || d.reasoning) {
                    lastTokenMs = Date.now() - started;
                    if (ttftMs === null) ttftMs = lastTokenMs;
                    tokenDeltas++;
                }
                if (c.finish_reason) finish = c.finish_reason;
                acc.add(c);
            }
        }
        const latencyMs = Date.now() - started;
        const message = (acc.result()[0] || {}).message || {};
        // A count the server left out, or sent as something other than a number, is unknown, not 0: a candidate that
        // omits its prompt count would otherwise be priced on tokens it never reported and pass on a cost made up here.
        const tokensIn = usage ? count(usage.prompt_tokens) : null;
        const tokensOut = usage ? count(usage.completion_tokens) : null;
        // An answer cut off at max_tokens, or a stream that never said it finished (an error mid-answer), is not a done
        // task, however well its first words pass the check.
        const finished = finish !== null && !UNFINISHED.has(finish);
        // One stream's speed needs tokens that arrived as they were made. An answer held back and sent at once (a buffering
        // proxy, a runtime that does not stream tool calls) arrives in one burst: its decode window is the burst, not the work.
        const streamed = tokenDeltas >= 2 && lastTokenMs - ttftMs >= MIN_STREAM_SPAN_MS;
        return { task: task.id, kind: task.kind, ok: finished && Boolean(task.check(message)), finish_reason: finish, ttft_ms: ttftMs, latency_ms: latencyMs,
            tokens_in: tokensIn, tokens_out: tokensOut, decode_tps: streamed ? decodeTps({ ttftMs, latencyMs, outputTokens: tokensOut }) : null };
    } catch (err) {
        return { task: task.id, kind: task.kind, ok: false, error: err && err.name === 'TimeoutError' ? 'timed out' : String(err && err.message || err) };
    }
}

/** Every task `repeats` times, interleaved, on `concurrency` streams at once; the wall time is for the whole run. */
async function runTrial({ url, model, repeats = MIN_REPEATS, concurrency = 1, tasks = TASKS, fetchImpl = fetch, timeoutMs = 120000 }) {
    if (!/^https?:\/\/[^\s/]+/.test(String(url || ''))) throw new TypeError('url must be the http(s) address of the server under test');
    // fetch refuses a user or password in the address and its error repeats the whole address, password included, into
    // every attempt of the verdict the owner is handed: refuse it here, without echoing it. The address is read the way
    // fetch reads it, which drops tabs and line breaks and keeps spaces in the user part, so `op\t:pw@host` is a user too;
    // whitespace or a control character anywhere is refused outright, and no error here repeats the address.
    if (/[\s\x00-\x1f\x7f-\x9f]/.test(url)) throw new TypeError('url must not contain spaces or control characters');
    let parsed;
    try { parsed = new URL(url); } catch { throw new TypeError('url must be the http(s) address of the server under test'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new TypeError('url must be the http(s) address of the server under test');
    if (parsed.username || parsed.password || /^https?:\/\/[^/?#]*@/.test(url)) throw new TypeError('url must not carry a user or password');
    const queue = [];
    for (let r = 0; r < repeats; r++) queue.push(...tasks);
    const attempts = [];
    const started = Date.now();
    const worker = async () => { while (queue.length) attempts.push(await attempt(queue.shift(), { url: url.replace(/\/+$/, '').replace(/\/v1$/, ''), model, fetchImpl, timeoutMs })); };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    return { model: model || null, repeats, concurrency, tasks: tasks.length, attempts, wall_ms: Date.now() - started };
}

function median(values) {
    const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    if (!v.length) return null;
    const mid = Math.floor(v.length / 2);
    return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}
const round = (v, digits = 6) => (v == null ? null : Math.round(v * 10 ** digits) / 10 ** digits);
const positive = (v) => Number.isFinite(Number(v)) && Number(v) > 0;

/** The machine's total cost per hour it works: the price spread over its life and the hours it works, plus power, idle hours included. */
function hourlyCost({ price_usd, watts, idle_watts, usd_per_kwh, life_months = 36, busy_hours_per_day = 8 }) {
    // Not raised to an hour: half an hour a day carries the price over half an hour, not a whole one (judge refuses 0 and below).
    const busyShare = Math.min(24, busy_hours_per_day) / 24;
    const busyHours = life_months * HOURS_PER_MONTH * busyShare;
    const powerPerBusyHour = (watts + idle_watts * (1 - busyShare) / busyShare) / 1000 * usd_per_kwh;
    return price_usd / busyHours + powerPerBusyHour;
}

function judge(trial, { hardware = {}, targetTps, minSuccess = 0.9, budgetUsd = 500, api = stepById('chat').recommended } = {}) {
    const reasons = [];
    const missing = ['price_usd', 'watts', 'idle_watts', 'usd_per_kwh'].filter((k) => hardware[k] == null || hardware[k] === '' || !(Number(hardware[k]) >= 0));
    if (missing.length) reasons.push(`measure and give the hardware's ${missing.join(', ')}`);
    // A life of no months or fewer, or busy hours outside one day, would spread the price over nothing or less.
    const life = hardware.life_months === undefined ? 36 : Number(hardware.life_months);
    const busy = hardware.busy_hours_per_day === undefined ? 8 : Number(hardware.busy_hours_per_day);
    const unusable = [!positive(life) && 'life_months above 0', !(positive(busy) && busy <= 24) && 'busy_hours_per_day above 0 and at most 24'].filter(Boolean);
    if (unusable.length) reasons.push(`give the hardware's ${unusable.join(', ')}`);
    if (!positive(targetTps)) reasons.push('give the DeepSeek-Flash-class target in tokens per second, as measured');
    const attempts = trial.attempts || [];
    const done = attempts.filter((a) => a.ok);
    const tools = attempts.filter((a) => a.kind === 'tool');
    const successRate = attempts.length ? done.length / attempts.length : 0;
    const toolRate = tools.length ? tools.filter((a) => a.ok).length / tools.length : null;
    const decode = median(done.map((a) => a.decode_tps));
    const outTotal = attempts.reduce((n, a) => n + (a.tokens_out || 0), 0);
    const counted = attempts.filter((a) => a.tokens_in != null && a.tokens_out != null);
    if (trial.repeats < MIN_REPEATS) reasons.push(`run each task at least ${MIN_REPEATS} times (ran ${trial.repeats})`);
    if (!done.length) reasons.push('no task succeeded');
    else if (successRate < minSuccess) reasons.push(`${done.length} of ${attempts.length} tasks succeeded, below ${Math.round(minSuccess * 100)}%`);
    if (toolRate !== null && toolRate < minSuccess) reasons.push(`valid tool calls ${Math.round(toolRate * 100)}%, below ${Math.round(minSuccess * 100)}%`);
    if (counted.length < attempts.length) reasons.push('the server did not report token counts for every task');
    if (positive(targetTps) && (decode === null || decode < Number(targetTps))) reasons.push(`one stream decodes ${decode === null ? 'an unknown number of' : round(decode, 1)} tokens/s, below the ${targetTps} target`);
    if (Number(hardware.price_usd) > budgetUsd) reasons.push(`the machine costs $${hardware.price_usd}, above the $${budgetUsd} point`);
    const wallHours = trial.wall_ms / 3.6e6;
    const localPerTask = !missing.length && !unusable.length && done.length ? hourlyCost({ ...hardware, life_months: life, busy_hours_per_day: busy, price_usd: Number(hardware.price_usd), watts: Number(hardware.watts), idle_watts: Number(hardware.idle_watts), usd_per_kwh: Number(hardware.usd_per_kwh) }) * wallHours / done.length : null;
    // The same tokens bought from the API, every attempt counted and the API assumed never to fail: the bar is the API at its best.
    const p = api.price;
    // Priced only when every task reported both counts: an average over the tasks that did would leave out the rest.
    const apiPerTask = done.length && counted.length && counted.length === attempts.length ? counted.reduce((n, a) => n + (a.tokens_in * p.in_per_mtok + a.tokens_out * p.out_per_mtok) / 1e6, 0) / counted.length : null;
    if (localPerTask !== null && apiPerTask !== null && localPerTask > apiPerTask) reasons.push(`a completed task costs $${round(localPerTask, 8)} here, more than $${round(apiPerTask, 8)} from ${api.label}`);
    return {
        qualifies: reasons.length === 0, reasons, purchase_approved: false,
        note: 'Evidence only. Buying hardware needs the owner\'s approval; this trial never approves it.',
        measured: { model: trial.model, attempts: attempts.length, completed: done.length, success_rate: round(successRate, 3), tool_call_validity: round(toolRate, 3),
            ttft_p50_ms: median(done.map((a) => a.ttft_ms)), decode_tps_p50: round(decode, 1), concurrency: trial.concurrency,
            sustained_tps: trial.wall_ms > 0 ? round(outTotal / (trial.wall_ms / 1000), 1) : null, wall_ms: trial.wall_ms },
        cost: { local_usd_per_completed_task: round(localPerTask, 8), api_usd_per_completed_task: round(apiPerTask, 8), api: api.label, api_price: p.text, budget_usd: budgetUsd },
    };
}

module.exports = { TASKS, MIN_REPEATS, runTrial, judge, hourlyCost };
