'use strict';
/**
 * network.avatar_tune (12-12, the owner on a feed card of a new profile picture: "ask auto AI enhance avatar with preview
 * on upload new image"). One look at a new profile picture on the vision route (background.vision, the one Live's frames
 * use): how to make it a better avatar with plain adjustments the browser applies itself, so the person sees "Original |
 * Enhanced" side by side and chooses. Never a generated picture: the face stays theirs, and the cost is one small vision
 * call.
 *
 * Output (hooks.js POSTPROCESS, every value clamped): exposure, contrast and saturation as changes from 1 (-0.4 to 0.4),
 * warmth from 0 to 0.3 (a touch of sepia), a square crop around the face or subject as fractions of the picture
 * { x, y, size }, worth (false when it already looks good), and a short note of what changed.
 */
const { IMAGE } = require('./common-schemas');

const STR = (n) => ({ type: 'string', maxLength: n });
const NUM = (lo, hi) => ({ type: 'number', minimum: lo, maximum: hi });

const templates = [{
    key: 'network.avatar_tune', name: 'Avatar: how to make a profile picture look its best',
    description: 'The vision step of network.avatar_tune: plain adjustments (exposure, contrast, saturation, warmth) and a square crop around the face or subject, applied by the browser.',
    input_schema: { type: 'object' }, output_schema: { type: 'object' },
    system_prompt: 'You are a careful photo editor preparing a profile picture shown as a small circle. You suggest only gentle, natural corrections: fix a dark or washed-out picture, flat contrast, dull or too strong colour, a cold cast; and a square crop that centres the face (or the main subject when there is no face) with a little room around it. Never suggest changing the person, and keep a picture that already looks good as it is.',
    user_prompt: 'Reply ONLY with compact JSON: {"worth":<true if the corrections clearly help, false if it already looks good>,"exposure":<-0.4 to 0.4, 0 keeps it>,"contrast":<-0.4 to 0.4>,"saturation":<-0.4 to 0.4>,"warmth":<0 to 0.3>,"crop":{"x":<left edge, 0 to 1 of the width>,"y":<top edge, 0 to 1 of the height>,"size":<side of the square, 0.2 to 1 of the shorter side>},"note":"<what you changed, under 12 words>"}',
    default_route: 'background.vision', owner: 'network', metadata: { json_name: 'avatar_tune' },
}];

const workflows = [{
    key: 'network.avatar_tune', name: 'Avatar: gentle corrections and a crop, for a preview', namespace: 'network',
    description: 'A new profile picture looked at once on the vision route; the answer is adjustments and a square crop the browser applies, shown beside the original for the person to choose.',
    input_schema: { type: 'object', additionalProperties: false, required: ['image'], properties: { image: IMAGE } },
    output_schema: {
        type: 'object', additionalProperties: false, required: ['worth', 'exposure', 'contrast', 'saturation', 'warmth', 'crop'],
        properties: {
            worth: { type: 'boolean' }, exposure: NUM(-0.4, 0.4), contrast: NUM(-0.4, 0.4), saturation: NUM(-0.4, 0.4), warmth: NUM(0, 0.3),
            crop: { type: 'object', additionalProperties: false, required: ['x', 'y', 'size'], properties: { x: NUM(0, 1), y: NUM(0, 1), size: NUM(0.2, 1) } },
            note: STR(120),
        },
    },
    steps: [{ kind: 'llm', template: 'network.avatar_tune', operation: 'generate', output: 'text', image: 'image', image_max_width: 512, postprocess: 'network.avatar_tune', params: { max_tokens: 200 } }],
    default_route: 'background.vision',
    // Each picture is new: nothing to reuse.
    cache_mode: 'none',
}];

const clampNum = (v, lo, hi, dflt = 0) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };
const round = (n) => Math.round(n * 1000) / 1000;

/** The model's JSON → the workflow's output, every value inside its range; null when there is no JSON at all. */
function tuneOf(j) {
    if (!j || typeof j !== 'object') return null;
    const crop = j.crop && typeof j.crop === 'object' ? j.crop : {};
    const size = clampNum(crop.size, 0.2, 1, 1);
    const out = {
        worth: j.worth === true,
        exposure: round(clampNum(j.exposure, -0.4, 0.4)),
        contrast: round(clampNum(j.contrast, -0.4, 0.4)),
        saturation: round(clampNum(j.saturation, -0.4, 0.4)),
        warmth: round(clampNum(j.warmth, 0, 0.3)),
        // Fractions of the picture; the browser knows its real shape and keeps the square inside it.
        crop: { x: round(clampNum(crop.x, 0, 1)), y: round(clampNum(crop.y, 0, 1)), size: round(size) },
    };
    const note = typeof j.note === 'string' ? j.note.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    if (note) out.note = note;
    return out;
}

module.exports = { templates, workflows, tuneOf };
