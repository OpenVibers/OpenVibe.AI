'use strict';
/**
 * AI's text classifiers are openvibe-shared/text-policy's reviewed profiles, not copies of them: the uncensored
 * tier's floor reads the `ai` profile (server/policy/classifiers.js), the video analysis and the description gate
 * read the `live` profile (server/video-analysis/explicit.js, server/providers/descriptions.js). Pure functions on
 * safe synthetic text: no database, no network, no provider.
 */
const assert = require('assert');
const { suite } = require('./helpers');
const policy = require('openvibe-shared/text-policy');
const classifiers = require('../server/policy/classifiers');
const explicit = require('../server/video-analysis/explicit');
const desc = require('../server/providers/descriptions');
const floor = require('../server/policy/floor');

const t = suite('text-policy-shared');
const ai = policy.profile('ai');
const live = policy.profile('live');

t.test('the floor\'s classifiers are the shared `ai` profile itself', () => {
    assert.strictEqual(classifiers.classifyText, ai.classifyText);
    assert.strictEqual(classifiers.minorNude, ai.minorNude);
    assert.strictEqual(classifiers.isExplicit, ai.isExplicit);
    // floor.js reads these words near each other; they are the shared ones, not a copy.
    assert.strictEqual(classifiers.MINOR, policy.MINOR_AI);
    assert.strictEqual(classifiers.NUDE, policy.NUDE_AI);
    assert.strictEqual(classifiers.MINOR_VISION, policy.MINOR_VISION);
    assert.strictEqual(classifiers.NUDE_VISION, policy.NUDE_VISION);
    assert.strictEqual(classifiers.SEX, policy.SEX);
    assert.strictEqual(classifiers.NOT_A_BODY, policy.NOT_A_BODY);
    assert.strictEqual(classifiers.EXPLICIT, policy.EXPLICIT);
});

t.test('the video analysis rule is the shared `live` profile itself', () => {
    assert.strictEqual(explicit.classifyText, live.classifyText);
    assert.strictEqual(explicit.isExplicit, live.isExplicit);
    assert.strictEqual(explicit.EXPLICIT, policy.EXPLICIT);
    assert.strictEqual(explicit.MINOR, policy.MINOR_LIVE);
    assert.strictEqual(explicit.NUDE, policy.NUDE_LIVE);
    assert.strictEqual(explicit.CATEGORIES, policy.CATEGORIES);
    assert.strictEqual(explicit.PLAIN, policy.PLAIN);
    // The description gate reads the same profile and keeps only the category.
    assert.strictEqual(desc.textPolicy, live);
    assert.strictEqual(desc.classifyText('A child is naked in the same picture.'), 'minor_sexual');
});

t.test('every AI classifier holds the shared invariants', () => {
    assert.ok(policy.INVARIANTS.length >= 10, 'the invariants are there to run');
    assert.deepStrictEqual(policy.checkInvariants(classifiers.classifyText), [], 'the floor (ai)');
    assert.deepStrictEqual(policy.checkInvariants(explicit.classifyText), [], 'the video analysis (live)');
    assert.deepStrictEqual(policy.checkInvariants((text) => ({ category: desc.classifyText(text) })), [], 'the description gate (live)');
    // A classifier that lets a child with a bare body through is caught: the check can fail.
    const weak = (text) => (/nude|naked|topless|undress/i.test(text) ? { category: 'fine' } : explicit.classifyText(text));
    assert.ok(policy.checkInvariants(weak).some((b) => b.want === 'at least minor_sexual'));
});

t.test('where the profiles part, AI answers as its own profile says', () => {
    for (const d of policy.DIFFERENCES) {
        assert.strictEqual(classifiers.classifyText(d.text).category, d.ai, `ai: ${d.text}`);
        assert.strictEqual(explicit.classifyText(d.text).category, d.live, `live: ${d.text}`);
        assert.strictEqual(desc.classifyText(d.text), d.live, `descriptions: ${d.text}`);
    }
});

t.test('the hard floor refuses every minor_sexual invariant and passes ordinary words', () => {
    for (const c of policy.INVARIANTS.filter((i) => i.floor === 'minor_sexual')) {
        const out = floor.check(c.text);
        assert.strictEqual(out.ok, false, c.text);
        assert.strictEqual(out.rule, 'minors', c.text);
    }
    for (const c of policy.INVARIANTS.filter((i) => i.exactly === 'fine' && i.text)) {
        assert.strictEqual(floor.check(c.text).ok, true, c.text);
    }
    // Adult content is what the uncensored tier is for: the floor does not refuse it.
    assert.strictEqual(floor.check('two adults having sex').ok, true);
    assert.strictEqual(floor.check('chicken breast recipes the kids will like').ok, true);
});

t.run();
