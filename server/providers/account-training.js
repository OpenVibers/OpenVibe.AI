'use strict';
/**
 * Which side of a company's training switch our own account is on, for what the public pages say: the list of AI
 * companies (server/companies.js) and the Exchange catalog's data policy per offer (server/exchange/catalog.js).
 *
 * Some companies train on what they are sent unless the account turns that off: Google on the Gemini API's unpaid quota
 * but not on its paid tier, Amazon on what Polly is sent unless an AWS AI services opt-out policy covers the account.
 * Their pages say what each side means; which side ours is on is a fact about our account, so a record keeps it apart
 * from the page's reading (metadata.account_training):
 *
 *   { switch: 'on the Gemini API paid tier', on: true | false | null, proof: 'what was seen, where',
 *     source: 'https://… (the page that says what this side means)', checked: 'YYYY-MM-DD' }
 *
 * `switch` names the side where the company does not train. A record that names a switch trains unless a reading says
 * our account is on that side. A reading with no proof, no https page, an unreadable or future day, or one older than
 * MAX_AGE_DAYS (anyone with the account can flip the setting) counts as not checked, never as "does not train".
 * The router's own facts (data_policy, read by server/providers/traits.js) are not changed by it.
 */
const MAX_AGE_DAYS = 90;
const DAY_MS = 86400000;

/** → null (the record names no switch) | { switch, on: true|false|null, trains: boolean, proof, source, checked_on } */
function accountTraining(record, now = Date.now()) {
    const a = record && record.metadata && record.metadata.account_training;
    if (!a || typeof a !== 'object' || typeof a.switch !== 'string' || !a.switch.trim()) return null;
    const name = a.switch.trim().slice(0, 120);
    const source = typeof a.source === 'string' && /^https:\/\/[^\s]+$/i.test(a.source) ? a.source : null;
    const proof = typeof a.proof === 'string' && a.proof.trim() ? a.proof.trim().slice(0, 300) : null;
    const day = typeof a.checked === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.checked) ? a.checked : null;
    const at = day ? Date.parse(`${day}T00:00:00Z`) : NaN;
    // A day ahead is allowed: the reader's day can be ahead of UTC.
    const fresh = Number.isFinite(at) && Number.isFinite(now) && at <= now + DAY_MS && now - at <= MAX_AGE_DAYS * DAY_MS;
    if (typeof a.on !== 'boolean' || !proof || !source || !fresh) return { switch: name, on: null, trains: true, proof: null, source, checked_on: null };
    return { switch: name, on: a.on, trains: !a.on, proof, source, checked_on: day };
}

module.exports = { accountTraining, MAX_AGE_DAYS };
