'use strict';

const MIN = 12;
const MAX = 24;
const LENGTH = 60;
const PHRASE = /^\p{Lu}[\p{L}\p{M}]*(?:[-'’][\p{L}\p{M}]+)*(?: [\p{L}][\p{L}\p{M}]*(?:[-'’][\p{L}\p{M}]+)*){0,3}$/u;

const heroActivitiesSchema = {
    type: 'array', minItems: MIN, maxItems: MAX,
    items: { type: 'string', minLength: 1, maxLength: LENGTH, pattern: PHRASE.source },
};

// A provider that leaves this optional result out or supplies too little evidence must
// not discard working audience and quip copy. Live independently applies home-page policy.
function heroActivitiesOf(values) {
    if (!Array.isArray(values)) return null;
    const out = [], seen = new Set();
    for (const raw of values) {
        if (typeof raw !== 'string') continue;
        const phrase = raw.normalize('NFC').trim().replace(/\s+/g, ' ');
        if (phrase.length > LENGTH || !PHRASE.test(phrase)) continue;
        const key = phrase.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(phrase);
        if (out.length === MAX) break;
    }
    return out.length >= MIN ? out : null;
}

module.exports = { heroActivitiesSchema, heroActivitiesOf };
