'use strict';
// network.avatar_tune (12-12, the owner on a feed card of a new profile picture: "ask auto AI enhance avatar with preview
// on upload new image"): one vision look gives gentle corrections and a square crop the browser applies, shown beside
// the original. Every value the model sends is kept inside its range; no JSON leaves the picture as it is; the workflow is seeded on
// the vision route with its template, and its output schema takes what the hook makes.
const assert = require('assert');
const avatar = require('../server/workflows/avatar');
const { POSTPROCESS } = require('../server/workflows/hooks');
const schemas = require('../server/schemas');

const tuned = POSTPROCESS['network.avatar_tune']({ text: 'Sure: {"worth":true,"exposure":0.9,"contrast":-1,"saturation":"0.2","warmth":-0.5,"crop":{"x":-0.2,"y":0.3,"size":5},"note":"  Brighter,\\n warmer and centred on the face, with more words than fit in the note at all, far more than twelve  "}' });
assert.deepStrictEqual(tuned, { worth: true, exposure: 0.4, contrast: -0.4, saturation: 0.2, warmth: 0, crop: { x: 0, y: 0.3, size: 1 }, note: 'Brighter, warmer and centred on the face, with more words than fit in the note at all, far more than twelve' }, 'every value inside its range');
assert.deepStrictEqual(POSTPROCESS['network.avatar_tune']({ text: 'I cannot tell.' }), { worth: false, exposure: 0, contrast: 0, saturation: 0, warmth: 0, crop: { x: 0, y: 0, size: 1 } }, 'no JSON: leave it as it is');
const keep = POSTPROCESS['network.avatar_tune']({ json: { worth: false } });
assert.deepStrictEqual(keep, { worth: false, exposure: 0, contrast: 0, saturation: 0, warmth: 0, crop: { x: 0, y: 0, size: 1 } }, 'a good picture: nothing changes, the whole picture');

const wf = avatar.workflows.find((w) => w.key === 'network.avatar_tune');
const tpl = avatar.templates.find((x) => x.key === 'network.avatar_tune');
assert.ok(wf && tpl, 'the workflow and its template');
assert.strictEqual(tpl.default_route, 'background.vision', 'the vision route Live\'s frames use');
assert.deepStrictEqual([wf.steps[0].kind, wf.steps[0].image, wf.steps[0].template, wf.steps[0].postprocess], ['llm', 'image', 'network.avatar_tune', 'network.avatar_tune']);
assert.strictEqual(wf.cache_mode, 'none', 'each picture is new');
for (const out of [tuned, keep]) {
    const r = schemas.validate(wf.output_schema, out);
    assert.ok(r.valid, `the output schema takes it (${JSON.stringify(r.errors)})`);
}
assert.ok(/"worth"/.test(tpl.user_prompt) && /JSON/.test(tpl.user_prompt), 'the template asks for the JSON');
assert.ok(/Never suggest changing the person/.test(tpl.system_prompt), 'the face stays theirs');
console.log('avatar tune: values kept in range, no JSON leaves it as it is, seeded on the vision route, the schema takes the output');
