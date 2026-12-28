'use strict';
/**
 * The house rule on explicit content, the same one OpenVibe.Live keeps for clips and moments: the `live` profile of
 * `openvibe-shared/text-policy` (copied there word for word from this file and Live's server/ai/explicit.js on
 * 2026-12-22). Three categories, never more:
 *
 *   fine          allowed, including nudity: a body is not a sex act.
 *   sex_acts      the video shows sex acts or pornography: never public, kept for its owner.
 *   minor_sexual  a child together with nudity or genitals: always blocked, and the operator record
 *                 is made through OpenVibe.Vision. Nothing is reported to an external authority here.
 *
 * What is judged is what a tool found: the caption of a keyframe, the text read off the screen and
 * what was said. Describing people is fine; a word spoken in passing is not a scene. The rule lives in
 * one reviewed place, so a video judged here is judged the same way in Live; a change to a word is a
 * change to `openvibe-shared` and its pin, not to this file.
 */

const policy = require('openvibe-shared/text-policy');

const live = policy.profile('live');

module.exports = {
    /** Sort one or more texts into exactly one category. → { category, reason } */
    classifyText: live.classifyText,
    /** True when any of the texts is sex_acts or minor_sexual. */
    isExplicit: live.isExplicit,
    EXPLICIT: live.SEX,
    MINOR: live.MINOR,
    NUDE: live.NUDE,
    CATEGORIES: policy.CATEGORIES,
    PLAIN: policy.PLAIN,
};
