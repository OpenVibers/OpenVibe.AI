'use strict';
// The ordinary writer's title rules and local text check. No provider, run,
// publication, account or service is started.
const assert = require('node:assert/strict');
const writer = require('../server/workflows/devblog');
const { input, draft } = require('./fixtures/devblog');

const base = () => structuredClone(draft);
function named(title, picked = true) {
    const d = base();
    d.names[picked ? 1 : 0] = title;
    if (picked) d.title = title;
    return d;
}
const issue = (d, re) => writer.issuesOf(d, input).some(x => re.test(x));

for (const label of ['Dev Blog: Search', 'devblog: Search', ' Dev Blog : Search']) {
    for (const picked of [true, false]) {
        assert.ok(issue(named(label, picked), /Dev Blog:/i), 'no Dev Blog: prefix in the title or any candidate');
    }
}
for (const n of [58, 59, 60, 61]) {
    const title = 'Find ' + 'a'.repeat(n - 5);
    for (const picked of [true, false]) {
        assert.equal(issue(named(title, picked), /60 characters/i), n >= 60, n + ' characters in title or candidate');
    }
}
const action = 'Find any channel from its own page';
const good = named(action);
good.names = ['Find a channel by name', action, 'Search from the channel page', 'See channels that match your search', 'Open a channel from search'];
assert.deepEqual(writer.issuesOf(good, input), [], 'reader-facing names can use more than three words');
const wrong = structuredClone(good);
wrong.title = 'Not one of the names';
assert.ok(issue(wrong, /five/i), 'the title still has to be one of the five');
const badCitation = structuredClone(good);
badCitation.summary.citations = [100];
assert.ok(issue(badCitation, /evidence/i), 'ordinary citation check survives');
assert.ok(issue(named('Supercharged Channels'), /marketing/i), 'ordinary marketing check survives');

for (const t of writer.templates) {
    assert.match(t.system_prompt, /what (?:a visitor|visitors) can do now/i);
    assert.match(t.system_prompt, /under 60 characters/i);
    assert.match(t.system_prompt, /Dev Blog:/i);
    if (/\.(write|revise)$/.test(t.key)) {
        assert.equal(t.output_schema.properties.title.maxLength, 59);
        assert.equal(t.output_schema.properties.names.items.maxLength, 59);
    }
    if (t.key.endsWith('.check')) assert.match(t.user_prompt, /what (?:a visitor|visitors) can do now/i);
}
assert.equal(writer.workflows[0].output_schema.properties.title.maxLength, 59);
assert.equal(writer.workflows[0].output_schema.properties.names.items.maxLength, 59);
assert.match(writer.blocksOf(good, input).children[0].children[0].value, /Find any channel from its own page/);
// Exercise the same draft-only entry point with literal phase answers.
(async () => {
    const phases = [];
    const bad = named('Dev Blog: Search');
    const output = await writer.execute({ input, call: async (phase, payload) => {
        phases.push(phase);
        if (phase === 'plan') return { stories: [] };
        if (phase === 'check') return { issues: [] };
        if (phase === 'revise') {
            assert.ok(payload.issues.some(x => x.includes('Dev Blog:')), 'the local check catches it even when the checker did not');
            return good;
        }
        return bad;
    } });
    assert.deepEqual(phases, ['plan', 'write', 'check', 'revise', 'check']);
    assert.equal(output.title, action);
    await assert.rejects(writer.execute({ input, call: async phase => phase === 'plan' ? { stories: [] } : phase === 'check' ? { issues: [] } : bad }),
        error => error.code === 'devblog.check_failed', 'a still-invalid title never becomes a draft result');
    console.log('devblog-reader-titles: label, 58/59/60/61, action names, other checks, revision and output rules');
})().catch(error => { console.error(error); process.exitCode = 1; });
