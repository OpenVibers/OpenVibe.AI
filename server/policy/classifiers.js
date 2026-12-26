'use strict';
/**
 * The house text classifiers the uncensored tier's floor reads: the `ai` profile of `openvibe-shared/text-policy`.
 *
 * They came here on 2026-11-06 as copies of OpenVibe.Live's `server/ai/explicit.js` and OpenVibe.Vision's
 * `server/vision/review.js` (with the words the floor on main already carried, and on 11-08 the body compounds that
 * are not a body). On 2026-12-22 those copies moved, unchanged, into one reviewed shared module, where this file's
 * rule is the `ai` profile; this file now only names it, so the floor cannot drift from the reviewed source. A
 * change to a word is a change to `openvibe-shared` and its pin, not to this file.
 *
 *   Live    server/ai/explicit.js    EXPLICIT, MINOR, NUDE, minorNude(), isExplicit()
 *   Vision  server/vision/review.js  MINOR_VISION, NUDE_VISION, SEX, classifyText() → fine | sex_acts | minor_sexual
 *
 * What a caller may use:
 *
 *   minorNude(text)     a child and a bare body in the same text (Live's rule, the hard line nudity never moves)
 *   classifyText(text)  the category of a text: `fine`, `sex_acts` or `minor_sexual` (Vision's rule)
 *
 * `isExplicit` is here because it is Live's own rule (sex acts, whatever the age), but it is NOT a floor rule:
 * the uncensored tier exists for adult content, and the floor is about children, consent and weapons.
 */

const policy = require('openvibe-shared/text-policy');

const ai = policy.profile('ai');

module.exports = {
    EXPLICIT: policy.EXPLICIT,
    MINOR: ai.MINOR,
    NUDE: ai.NUDE,
    MINOR_VISION: policy.MINOR_VISION,
    NUDE_VISION: policy.NUDE_VISION,
    SEX: policy.SEX,
    CATEGORIES: policy.CATEGORIES,
    NOT_A_BODY: policy.NOT_A_BODY,
    minorNude: ai.minorNude,
    isExplicit: ai.isExplicit,
    classifyText: ai.classifyText,
};
