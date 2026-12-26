'use strict';

const { parseJsonLoose } = require('../util');

const KEY = 'live.viewers.plan.v3';
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', additionalProperties: false, properties, required });
const string = (maxLength) => ({ type: 'string', minLength: 1, maxLength });
const array = (items, maxItems) => ({ type: 'array', maxItems, items });
const nullable = (schema) => ({ anyOf: [schema, { type: 'null' }] });
const number = (minimum, maximum, type = 'number') => ({ type, minimum, maximum });
const fraction = number(0, 1);
const lines = number(0, 8, 'integer');
const bot = { ...string(80), pattern: '^[a-zA-Z0-9_.-]+$' };
const momentKinds = {
    speech: ['question', 'joke', 'exclamation', 'story'],
    audio: ['sound'], vision: ['scene_change', 'ocr'],
    chat: ['question', 'mention', 'raid', 'follow'],
    highlight: ['salient'], milestone: ['milestone'], manual: ['nudge'],
};

// Every context slot is explicit. Empty arrays are real observations of no evidence;
// null chat style means no adequate local cohort, not absent or raw chat data.
const INPUT = object({
    stable: object({
        bots: array(object({ bot, persona: string(180), style: string(120), identity: string(200) }, ['bot', 'persona', 'style']), 20),
        channel: object({
            personality: string(500), tone: string(160), language: string(24),
            emotes: string(24), blocklist: string(500), max_words: number(1, 80, 'integer'),
        }, ['max_words']),
    }),
    volatile: object({
        moment: { anyOf: [{ type: 'null' }, ...Object.entries(momentKinds).map(([source, kinds]) =>
            object({ source: { const: source }, kind: { enum: kinds }, salience: nullable(fraction) }))] },
        transcript_last_minute: array(object({ age_sec: number(0, 60, 'integer'), text: string(180) }), 6),
        human_chat_style: nullable(object({ median_words: number(1, 240), emote_rate: fraction, question_rate: fraction })),
        bot_prior_lines: array(object({ bot, lines: array(string(140), 3) }), 20),
        rundown: array(object({ topic: string(100), take: { type: 'string', maxLength: 180 }, salience: nullable(fraction) }), 3),
        recent_sound: nullable(string(40)),
        // An addressed streamer prompt uses live.viewers.reply before a V3 director pass, even near the tick.
        local_wake_kinds: array({ enum: ['viewer', 'bot'] }, 2),
        budget: object({ mode: { enum: ['normal', 'economy', 'replies_only', 'streamer_only'] }, max_lines: lines, bot_share: nullable(fraction) }),
        banned_topics: array(string(64), 18),
        highlight_salience: nullable(fraction),
    }),
    max_lines: lines,
    temperature: number(0, 2),
}, ['stable', 'volatile', 'max_lines']);

const targets = ['bot', 'streamer', 'ambient'];
const OUTPUT = object({
    skip: { type: 'boolean', description: 'true when nothing is worth saying' },
    notes: { type: 'string', description: 'one short line of director reasoning (logged only)' },
    lines: { minItems: 0, ...array(object({
        bot: { type: 'string', description: 'username of the speaking AI viewer' },
        target: { type: 'string', enum: targets },
        reply_to: { type: ['string', 'null'], description: 'another eligible AI viewer for a bot reply; otherwise null' },
        thread: { type: ['string', 'null'], description: '"new" for a new bot thread; otherwise null' },
        topic: { type: ['string', 'null'], description: 'topic label when thread is "new"' },
        delay_ms: number(0, 45000, 'integer'), text: { type: 'string' },
        reason: { type: 'string', description: 'why this bot speaks now' },
    }), 8) },
    threads_close: array({ type: 'string' }, 0),
});

const quiet = (notes = '') => ({ skip: true, notes, lines: [], threads_close: [] });

function localResult({ stable, volatile, max_lines: n }) {
    // create() has validated the stored workflow input schema before this hook.
    const roster = new Set(stable.bots.map(({ bot: name }) => name));
    if (n !== volatile.budget.max_lines || roster.size !== stable.bots.length
        || volatile.bot_prior_lines.some(({ bot: name }) => !roster.has(name))) return null;
    // Restricted modes belong to Live's direct replies, not this aggregate planner.
    // Short-circuit the shared preparation step before interactive or batch routing.
    const ambientMode = ['normal', 'economy'].includes(volatile.budget.mode);
    if (!ambientMode || !n || !volatile.moment || !roster.size) return quiet();
}

// Admission can omit spend estimates only for a version whose entire execution is this hook.
// A renamed workflow, a different prepare hook, or an additional step still needs the usual hold.
function noInference(wf, input) {
    const step = wf.key === KEY && wf.steps.length === 1 ? wf.steps[0] : null;
    if (step?.kind !== 'llm' || step.template !== KEY || step.prepare !== KEY) return false;
    try { return localResult(input) !== undefined; }
    catch { return false; } // an administratively changed input schema must not broaden the exemption
}

function prepare({ stable, volatile, max_lines: n }) {
    const output = localResult({ stable, volatile, max_lines: n });
    if (output !== undefined) return { output };
    return {
        vars: { stable: JSON.stringify(stable), volatile: JSON.stringify(volatile), max_lines: n },
        params: { max_tokens: 70 * n + 120 },
    };
}

function postprocess(r, input) {
    const p = r.json || parseJsonLoose(r.text) || {};
    const max = input.max_lines;
    if (!Array.isArray(p.lines) || p.lines.length > max) return quiet('invalid plan length');
    const notes = String(p.notes || '').slice(0, 200);
    if (p.skip !== false || !p.lines.length) return quiet(notes);
    const roster = new Set(input.stable.bots.map(({ bot: name }) => name));
    const str = (v, n) => typeof v === 'string' ? v.trim().slice(0, n) || null : null;
    const result = [];
    for (const l of p.lines) {
        if (!l || !roster.has(l.bot) || !str(l.text, 500) || !targets.includes(l.target)) continue;
        if (l.target === 'bot' && (l.reply_to === l.bot || !roster.has(l.reply_to))) continue;
        result.push({
            bot: l.bot, target: l.target, reply_to: l.target === 'bot' ? l.reply_to : null,
            thread: l.target === 'bot' && l.thread === 'new' ? 'new' : null, topic: str(l.topic, 80),
            delay_ms: Math.max(0, Math.min(45000, Math.round(Number(l.delay_ms) || 0))),
            text: str(l.text, 500), reason: String(l.reason || '').slice(0, 120),
        });
    }
    return result.length ? { skip: false, notes, lines: result, threads_close: [] } : quiet(notes);
}

module.exports = { KEY, INPUT, OUTPUT, noInference, prepare, postprocess };
