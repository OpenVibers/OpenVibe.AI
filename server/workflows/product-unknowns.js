'use strict';
/**
 * Deals and Coupons keep an unknown unknown (plan 85: "Deals and Coupons valid merchant/price/restrictions/staleness",
 * "honest source/unknown"). Their prompts say a price is null unless a source states it and an expiry nobody stated
 * stays unknown, but until now nothing checked the answer: a model could hand OpenVibe.Deals a price with no source,
 * or OpenVibe.Coupons a code no source names, and the draft carried it as if it were found. These hooks run on every
 * answer, the stub's included, before the output schema check:
 *
 *   deals.enrich_deal      a price whose own `citations` name none of the given sources is cleared (amount, currency
 *                          and observed_at null) and the gap says why; a cited price with no observation time says
 *                          in gaps that its age is unknown, so Deals cannot show it as fresh
 *   coupons.extract_coupon a code no given source is cited for is left out; an expiry that is not a date, or that
 *                          contradicts expiry_known, becomes unknown (expires_at null, expiry_known false)
 *
 * Nothing is filled in: a hook only takes away what the sources do not back, and says so in gaps.
 *
 * The check belongs to the workflow, not to one version's step: a run pinned to a version made before the step named
 * it, a run queued by the previous release, or a version an admin edited gets the same check in engine.execute
 * (`uncheckedHook`), and such a version is never answered from, or written to, the run cache (server/runs.js).
 */
const { parseJsonLoose } = require('../util');

const MAX_GAPS = 20;

/** The citation indices that name one of the `count` given sources. */
function validCites(list, count) {
    return Array.isArray(list) ? [...new Set(list.filter((i) => Number.isInteger(i) && i >= 0 && i < count))] : [];
}

/**
 * A stated date or time, written as ISO 8601 (2026-12-31, 2026-12-31T23:59:00Z), or null. Date.parse alone reads
 * "12/31", "Expires 5" or "1" as days of 2001 and rolls 2026-02-30 over to March 2, so the day is checked too.
 */
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
function statedTime(v) {
    if (typeof v !== 'string') return null;
    const s = v.trim();
    const m = ISO_TIME.exec(s);
    if (!m || !Number.isFinite(Date.parse(s))) return null;
    const day = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return day.getUTCFullYear() === Number(m[1]) && day.getUTCMonth() === Number(m[2]) - 1 && day.getUTCDate() === Number(m[3]) ? s : null;
}

/** The hook's own gaps come first, so a model that already filled every gap cannot push out why something was removed. */
function withGaps(out, add) {
    const had = Array.isArray(out.gaps) ? out.gaps.map(String) : [];
    const gaps = [...new Set([...add, ...had])];
    return { ...out, gaps: gaps.slice(0, MAX_GAPS) };
}

function answerOf(r) {
    const j = r.json || parseJsonLoose(r.text);
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null;
}

function sourceCount(input) {
    return Array.isArray(input && input.sources) ? input.sources.length : 0;
}

function deal(r, input) {
    const out = answerOf(r);
    if (!out) return null;
    // An answer without a price object is malformed, not "no price": it goes on to fail the output schema check.
    const price = out.price;
    if (!price || typeof price !== 'object' || Array.isArray(price)) return out;
    const n = sourceCount(input);
    const cites = validCites(price.citations, n);
    const amount = typeof price.amount === 'number' && Number.isFinite(price.amount) && price.amount >= 0 ? price.amount : null;
    const add = [];
    let next;
    if (amount == null || !cites.length) {
        if (price.amount != null) add.push('No cited source states the price, so it is left empty.');
        next = { amount: null, currency: null, observed_at: null, citations: [] };
    } else {
        next = { amount, currency: price.currency ?? null, observed_at: statedTime(price.observed_at), citations: cites };
        if (!next.observed_at) add.push('The sources do not say when the price was seen, so how old it is is unknown.');
    }
    return withGaps({ ...out, price: next }, add);
}

function coupons(r, input) {
    const out = answerOf(r);
    // No coupons list is a malformed answer, not "no coupons": the run fails as output.empty.
    if (!out || !Array.isArray(out.coupons)) return null;
    const n = sourceCount(input);
    const add = [];
    const kept = [];
    let uncited = 0;
    for (const c of out.coupons) {
        if (!c || typeof c !== 'object') continue;
        const cites = validCites(c.citations, n);
        if (!String(c.code || '').trim() || !cites.length) { uncited++; continue; }
        const at = statedTime(c.expires_at);
        const known = Boolean(at) && c.expiry_known === true;
        if (!known && ((typeof c.expires_at === 'string' && c.expires_at.trim()) || c.expiry_known === true)) add.push(`The expiry of ${String(c.code).trim().slice(0, 64)} is not a stated date, so it is unknown.`);
        kept.push({ ...c, citations: cites, expires_at: known ? at : null, expiry_known: known });
    }
    if (uncited) add.push(`${uncited === 1 ? 'A code' : `${uncited} codes`} no cited source states ${uncited === 1 ? 'was' : 'were'} left out.`);
    return withGaps({ ...out, coupons: kept }, add);
}

const POSTPROCESS = { 'deals.enrich_deal': deal, 'coupons.extract_coupon': coupons };

/** The check a version of this workflow still needs because none of its steps runs it, or null. */
function uncheckedHook(wf) {
    const hook = wf && Object.prototype.hasOwnProperty.call(POSTPROCESS, wf.key) ? POSTPROCESS[wf.key] : null;
    if (!hook) return null;
    return (Array.isArray(wf.steps) ? wf.steps : []).some((s) => s && s.postprocess === wf.key) ? null : hook;
}

module.exports = { POSTPROCESS, uncheckedHook, statedTime };
