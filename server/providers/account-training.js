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
 * A reading is about the key the record held when it was taken: once the record's key is set again (any key slot it
 * reads, stamped as metadata.key_changed_at by server/settings.js), a reading from that day or before counts as not
 * checked too, since the new key may be another project or account.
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
    let at = day ? Date.parse(`${day}T00:00:00Z`) : NaN;
    // A day the calendar does not have (2026-02-30 parses as March 2) is a broken day, not a reading.
    if (Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) !== day) at = NaN;
    // A day ahead is allowed: the reader's day can be ahead of UTC.
    const fresh = Number.isFinite(at) && Number.isFinite(now) && at <= now + DAY_MS && now - at <= MAX_AGE_DAYS * DAY_MS;
    // The key was set again on or after the reading's day (or the stamp is unreadable): the reading may be of another account.
    const stamp = record.metadata.key_changed_at;
    const keyChanged = stamp != null && !(typeof stamp === 'string' && Date.parse(stamp) < at);
    if (typeof a.on !== 'boolean' || !proof || !source || !fresh || keyChanged) return { switch: name, on: null, trains: true, proof: null, source, checked_on: null };
    return { switch: name, on: a.on, trains: !a.on, proof, source, checked_on: day };
}

module.exports = { accountTraining, MAX_AGE_DAYS };
