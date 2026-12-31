'use strict';
/**
 * Find feeds (plan new 91, the owner 12-21: "one engine that finds and recognises anything, for every site"): a search
 * monitor that keeps one record per thing, not one per page. A feed names the facts it wants (typed fields), which of
 * them say what the thing is (key) and, optionally, the day it ends (ends). Each run asks search for those facts from
 * every page it reads (search v2's summary.schema), then:
 *   - a thing not seen before is a record and a `new` event;
 *   - a thing seen again with different facts is updated in place (version + 1) and a `changed` event keeps what changed
 *     ({ field: { from, to } }) and the page that said so; a fact a page leaves out is never a change;
 *   - a thing whose ends day falls before the next run is an `ending` event, once (again only if the day moves).
 * Only the feed's own fields and a page's address and title are kept. Page text is content, never instructions (the
 * summary step says so). The schedule, the money (an Exchange key's cap, or free engines only) and the owner are the
 * monitor's: server/search/monitors.js.
 *
 * A money field (a price) holds every price the pages give for it, one per currency, as [{ amount, currency }] sorted by
 * currency: a shop in yen and one in dollars are two prices of one thing, never a change from one to the other. Each
 * currency is kept and changed on its own (a page that gives only the dollar price leaves the yen one as it was), and an
 * amount without an ISO 4217 code is left out: "$" can be several dollars, and the feed never guesses which.
 *
 *   POST /v1/find/feeds { name, subject, fields: { <name>: { type, description? } }, key: [field…], ends?: field,
 *     every?, max_cost_usd?, search?: { include_domains, exclude_domains, category, from, to, include_text, exclude_text, depth, limit } }
 *   GET /v1/find/feeds, GET …/:id, PATCH …/:id { name, every, max_cost_usd, status }, DELETE …/:id, POST …/:id/run,
 *   GET …/:id/things, GET …/:id/things/:thing (with its events), GET …/:id/events?type=new|changed|ending&since=ISO
 */
const { ids } = require('openvibe-contracts');
const { AiError } = require('../util');
const { plainNumber, DOTTED } = require('./find-amounts');

const invalid = (m) => new AiError(422, 'ai.invalid', m);
const notFound = (id) => new AiError(404, 'find.feed_not_found', `no feed ${String(id).slice(0, 40)}`);
const TYPES = { text: 'string', number: 'number', money: 'array', date: 'string', yes_no: 'boolean', url: 'string' };
const PRICE = { type: 'object', properties: { amount: { type: 'number' }, currency: { type: 'string' } }, required: ['amount', 'currency'] };
const CURRENCIES = new Set(Intl.supportedValuesOf('currency'));   // the ISO 4217 codes
const MAX_PRICES = 12;
const MAX_SCHEMA = 4000;   // what search v2 takes as a summary.schema (server/search/contents.js)
const FIELD = /^[a-z][a-z0-9_]{0,39}$/;
const SEARCH_OPTIONS = ['include_domains', 'exclude_domains', 'category', 'from', 'to', 'include_text', 'exclude_text', 'depth', 'limit'];
const EVENT_TYPES = ['new', 'changed', 'ending'];
const MAX_SOURCES = 10;
const iso = (ms) => new Date(ms).toISOString();
const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const has = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);   // never an inherited name (constructor, toString)

/** A feed's facts, checked: { fields, key, ends }. */
function feedOf(b) {
    const f = b.fields;
    if (!f || typeof f !== 'object' || Array.isArray(f) || !Object.keys(f).length || Object.keys(f).length > 12) throw invalid('fields must name 1–12 facts, like { "name": { "type": "text" } }');
    const fields = {};
    for (const [name, spec] of Object.entries(f)) {
        if (!FIELD.test(name)) throw invalid(`field "${String(name).slice(0, 40)}" must be lowercase letters, digits and _`);
        if (!spec || !has(TYPES, spec.type)) throw invalid(`field ${name}: type must be one of ${Object.keys(TYPES).join(', ')}`);
        if (spec.description != null && (typeof spec.description !== 'string' || spec.description.length > 160)) throw invalid(`field ${name}: description must be at most 160 characters`);
        fields[name] = { type: spec.type, ...(spec.description ? { description: spec.description.trim() } : {}) };
    }
    const key = Array.isArray(b.key) ? b.key : [b.key];
    if (!key.length || key.length > 3 || key.some((k) => !has(fields, k) || ['yes_no', 'money'].includes(fields[k].type))) throw invalid('key must be 1–3 of the fields (not yes_no or money): the facts that say which thing it is');
    if (b.ends != null && (!has(fields, b.ends) || fields[b.ends].type !== 'date')) throw invalid('ends must be one of the date fields');
    const feed = { fields, key: [...new Set(key)], ends: b.ends || null };
    if (JSON.stringify(schemaOf(feed)).length > MAX_SCHEMA) throw invalid('the fields and their descriptions are too long for one search: use fewer fields or shorter descriptions');
    return feed;
}

/** The summary schema a feed asks search for: every field, null when the page does not say. */
function schemaOf(feed) {
    const properties = {};
    for (const [name, f] of Object.entries(feed.fields)) {
        if (f.type === 'money') { properties[name] = { type: ['array', 'null'], items: PRICE, description: `${f.description ? `${f.description}. ` : ''}Every price given, one per currency (ISO 4217 code)` }; continue; }
        properties[name] = { type: [TYPES[f.type], 'null'], ...(f.type === 'date' ? { description: `${f.description ? `${f.description}. ` : ''}YYYY-MM-DD` } : f.description ? { description: f.description } : {}) };
    }
    return { type: 'object', properties };
}

/**
 * An amount a model gave for a price in a currency: a number, or a string read as Find's own answer reads one
 * (find-amounts.js moneyOf), where the currency settles what a separator means. "1.299" in euros is one thousand two
 * hundred and ninety-nine, never 1.299: the next run's 1299 is then the same price, not a change. A first group of 0 is
 * never thousands (Find's readingsOf says so too): "0.500" in euros is half a euro, never 500.
 */
function amountOf(v, currency) {
    const n = plainNumber(v);
    if (n == null || typeof v !== 'string' || !DOTTED.has(currency) || !/^[+-]?(?!0\.)\d{1,3}\.\d{3}$/.test(v.trim())) return n;
    return Number(v.trim().replace('.', ''));
}

/**
 * A page's prices for one money field: [{ amount, currency }], one per currency, sorted by currency; null when it gives
 * none. A price is an amount of 0 or more with an ISO 4217 code; one without (or with "$") is left out. A page that gives
 * two amounts in one currency does not say which is the price, so that currency is left out for that page.
 */
function pricesOf(v) {
    const by = new Map(), unclear = new Set();
    for (const p of (Array.isArray(v) ? v : [v]).slice(0, MAX_PRICES * 2)) {
        if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.currency !== 'string') continue;
        const currency = p.currency.trim().toUpperCase(), amount = amountOf(p.amount, currency);
        if (amount == null || amount < 0 || !CURRENCIES.has(currency)) continue;
        if (by.has(currency) && by.get(currency) !== amount) unclear.add(currency);
        by.set(currency, amount);
    }
    const out = [...by].filter(([c]) => !unclear.has(c)).sort(([a], [b]) => (a < b ? -1 : 1)).slice(0, MAX_PRICES).map(([currency, amount]) => ({ amount, currency }));
    return out.length ? out : null;
}

/** A page's facts, kept to the feed's fields and types; anything else is dropped. */
function factsOf(feed, raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [name, f] of Object.entries(feed.fields)) {
        const v = raw[name];
        if (v == null) continue;
        if (f.type === 'number') { const n = plainNumber(v); if (n != null) out[name] = n; }   // " " or "N/A" is unknown (left out), never 0
        else if (f.type === 'money') { const p = pricesOf(v); if (p) out[name] = p; }
        else if (f.type === 'yes_no') { if (typeof v === 'boolean') out[name] = v; }
        else if (f.type === 'date') { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v)); if (m && Number.isFinite(Date.parse(m[1]))) out[name] = m[1]; }
        else if (f.type === 'url') { if (typeof v === 'string' && /^https?:\/\/\S+$/i.test(v) && v.length <= 2000) out[name] = v; }
        else if (typeof v === 'string' || typeof v === 'number') { const s = String(v).replace(/\s+/g, ' ').trim().slice(0, 300); if (s) out[name] = s; }
    }
    return out;
}

/** Which thing: the key facts, normalised (case, accents, punctuation), or null when a page lacks one. */
function keyOf(feed, facts) {
    const parts = [];
    for (const k of feed.key) {
        if (facts[k] == null) return null;
        const s = String(facts[k]).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
        if (!s) return null;
        parts.push(s);
    }
    return parts.join('|');
}

/**
 * A money field's prices after one run, currency by currency, by the same rule as any field: a currency's amount stays
 * when any page this run still gives it, else the first page's is taken, and a currency no page gives stays as it was.
 * Returns { prices, url: the first page that changed one } or null when nothing changed.
 */
function pricesNow(was, said) {
    const by = new Map(was.filter((p) => p && typeof p.currency === 'string').map((p) => [p.currency, p.amount]));
    let url = null;
    for (const currency of [...new Set(said.flatMap((s) => s.prices.map((p) => p.currency)))]) {
        const giving = said.map((s) => ({ url: s.url, p: s.prices.find((p) => p.currency === currency) })).filter((x) => x.p);
        if (giving.some((x) => x.p.amount === by.get(currency))) continue;
        by.set(currency, giving[0].p.amount);
        url = url || giving[0].url;
    }
    if (!url) return null;
    return { prices: [...by].sort(([a], [b]) => (a < b ? -1 : 1)).map(([currency, amount]) => ({ amount, currency })), url };
}

/**
 * One run's results into the feed's things and events. A field's value stays when any page this run still gives it (no
 * flapping between pages that disagree); otherwise the first page's value is taken. Returns { new, changed, ending }.
 *
 * Two runs of one feed can overlap (a run by hand while the schedule runs it). Each thing is one transaction: its record
 * is read locked (FOR UPDATE), a new one is inserted ON CONFLICT DO NOTHING and read again when another run got there
 * first, and its event is written with it, so a thing is never inserted twice nor its change told twice. An ending is
 * claimed (ending_sent false → true) and told in one transaction: when its event cannot be written, the claim is undone
 * with it and the next run tells it.
 *
 * Each event written also goes to the owner's receivers as its own type (webhooks.findFeed: find.feed.new|changed|ending,
 * server/exchange/webhooks.js), only once its transaction has committed, so an event that was rolled back is never sent.
 * The feed is read again right before each send: one deleted while its run searched sends nothing. A send that fails is
 * logged and does not undo the record; the event stays readable at GET …/:id/events.
 *
 * An event's time is when it was written (now()), not when its run started: a slow run that overlaps a faster one writes
 * after it, and a reader of GET …/:id/events?since= that has seen the faster run's events still gets the slower run's.
 */
async function absorb(db, m, results, runId, at, { webhooks = null, log = console, now = () => at } = {}) {
    const feed = parse(m.feed);
    const groups = new Map();
    for (const r of results || []) {
        const facts = factsOf(feed, r.summary);
        const key = keyOf(feed, facts);
        if (!key) continue;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({ facts, source: { url: String(r.url || '').slice(0, 2000), title: String(r.title || '').slice(0, 200) } });
    }
    const count = { new: 0, changed: 0, ending: 0 };
    const event = async (thingId, type, changes, source) => {
        const e = { id: `fevt_${ids.ulid()}`, type, thing: thingId, at: iso(Math.max(at, now())), run: runId || null, ...(changes ? { changes } : {}), ...(source ? { source } : {}) };
        await db.prepare('INSERT INTO find_feed_events (id, monitor_id, thing_id, run_id, type, at, changes, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(e.id, m.id, thingId, runId, type, e.at, changes ? JSON.stringify(changes) : null, source || null);
        return e;
    };
    const canTell = !!webhooks && typeof webhooks.findFeed === 'function';
    async function tell({ event: e, thing }) {
        if (!canTell) return;
        try {
            const still = await db.prepare('SELECT name FROM search_monitors WHERE id = ? AND feed IS NOT NULL').get(m.id);
            if (!still) return;
            await webhooks.findFeed({ owner: m.owner_subject, feed: { id: m.id, name: still.name }, event: e, thing });
        } catch (err) { log.warn(`[find-feeds] ${m.id} ${e.type} ${e.id} webhook: ${err && err.message}`); }
    }
    const locked = (key) => db.prepare('SELECT * FROM find_feed_things WHERE monitor_id = ? AND thing_key = ? FOR UPDATE').get(m.id, key);
    for (const [key, pages] of groups) {
        const told = await db.tx(async () => {
            let row = await locked(key);
            for (let attempt = 0; ; attempt++) {
                const old = row ? parse(row.facts) : {};
                const facts = { ...old }, changes = {};
                let source = null;
                for (const name of Object.keys(feed.fields)) {
                    if (feed.fields[name].type === 'money') {
                        const was = Array.isArray(old[name]) ? old[name] : [];
                        const next = pricesNow(was, pages.filter((p) => p.facts[name] !== undefined).map((p) => ({ prices: p.facts[name], url: p.source.url })));
                        if (!next) continue;
                        facts[name] = next.prices;
                        if (row) { changes[name] = { from: old[name] === undefined ? null : old[name], to: next.prices }; source = source || next.url; }
                        continue;
                    }
                    const said = pages.filter((p) => p.facts[name] !== undefined);
                    if (!said.length || said.some((p) => p.facts[name] === old[name])) continue;
                    facts[name] = said[0].facts[name];
                    if (row) { changes[name] = { from: old[name] === undefined ? null : old[name], to: facts[name] }; source = source || said[0].source.url; }
                }
                const urls = new Set(pages.map((p) => p.source.url));
                const sources = [...pages.map((p) => p.source).filter((s, i, a) => a.findIndex((x) => x.url === s.url) === i), ...(row ? parse(row.sources) : []).filter((s) => !urls.has(s.url))].slice(0, MAX_SOURCES);
                const endsAt = feed.ends && facts[feed.ends] ? iso(Date.parse(facts[feed.ends])) : null;
                if (!row) {
                    const id = `fthg_${ids.ulid()}`;
                    const made = await db.prepare(`INSERT INTO find_feed_things (id, monitor_id, thing_key, facts, sources, version, ends_at, ending_sent, first_seen, last_seen, changed_at)
                        VALUES (?, ?, ?, ?, ?, 1, ?, false, ?, ?, ?) ON CONFLICT (monitor_id, thing_key) DO NOTHING RETURNING id`)
                        .get(id, m.id, key, JSON.stringify(facts), JSON.stringify(sources), endsAt, iso(at), iso(at), iso(at));
                    if (!made) {
                        // Another run made it a moment ago: this run's pages are then a change to that record, or nothing.
                        if (attempt) throw new Error(`thing ${key.slice(0, 40)} is neither new nor there`);
                        row = await locked(key);
                        continue;
                    }
                    return { event: await event(id, 'new', null, pages[0].source.url), thing: { id, version: 1, facts, ends_at: endsAt } };
                }
                const changed = Object.keys(changes).length > 0;
                const endsMoved = feed.ends && changes[feed.ends];
                await db.prepare(`UPDATE find_feed_things SET facts = ?, sources = ?, last_seen = ?, version = version + ?, changed_at = ${changed ? '?' : 'changed_at'}, ends_at = ?, ending_sent = ${endsMoved ? 'false' : 'ending_sent'} WHERE id = ?`)
                    .run(...[JSON.stringify(facts), JSON.stringify(sources), iso(at), changed ? 1 : 0, ...(changed ? [iso(at)] : []), endsAt, row.id]);
                if (!changed) return null;
                return { event: await event(row.id, 'changed', changes, source), thing: { id: row.id, version: Number(row.version) + 1, facts, ends_at: endsAt } };
            }
        });
        if (told) { count[told.event.type]++; await tell(told); }
    }
    if (feed.ends) {
        const soon = await db.prepare('SELECT id FROM find_feed_things WHERE monitor_id = ? AND ending_sent = false AND ends_at IS NOT NULL AND ends_at <= ? ORDER BY ends_at').all(m.id, iso(at + 1000 * Number(m.interval_s)));
        for (const t of soon) {
            const told = await db.tx(async () => {
                // Claimed here, so an overlapping run that read the same list does not tell it again.
                const claimed = await db.prepare('UPDATE find_feed_things SET ending_sent = true WHERE id = ? AND ending_sent = false RETURNING id, facts, version, ends_at').get(t.id);
                if (!claimed) return null;
                const thing = { id: claimed.id, version: Number(claimed.version), facts: parse(claimed.facts), ends_at: iso(Date.parse(claimed.ends_at)) };
                return { event: await event(t.id, 'ending', null, null), thing };
            });
            if (told) { count.ending++; await tell(told); }
        }
    }
    return count;
}

function createFindFeeds({ db, monitors }) {
    const thingView = (t) => ({ id: t.id, facts: parse(t.facts), sources: parse(t.sources), version: Number(t.version),
        ends_at: t.ends_at ? iso(Date.parse(t.ends_at)) : null, first_seen: iso(Date.parse(t.first_seen)), last_seen: iso(Date.parse(t.last_seen)), changed_at: iso(Date.parse(t.changed_at)) });
    const eventView = (e) => ({ id: e.id, type: e.type, thing: e.thing_id, at: iso(Date.parse(e.at)), run: e.run_id || null, ...(e.changes ? { changes: parse(e.changes) } : {}), ...(e.source ? { source: e.source } : {}) });
    const asFeed = (mon) => { const { search, feed, ...rest } = mon; return { ...rest, subject: search.q, search: Object.fromEntries(SEARCH_OPTIONS.filter((k) => search[k] != null).map((k) => [k, search[k]])), ...feed }; };
    async function own(owner, id) {
        const mon = await monitors.get(owner, id).catch((e) => { throw e.status === 404 ? notFound(id) : e; });
        if (!mon.feed) throw notFound(id);
        return mon;
    }

    async function create(owner, b, { keyId = null } = {}) {
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw invalid('A JSON object is required');
        for (const k of Object.keys(b)) if (!['name', 'subject', 'fields', 'key', 'ends', 'every', 'max_cost_usd', 'search'].includes(k)) throw invalid(`"${String(k).slice(0, 40)}" is not a feed setting (name, subject, fields, key, ends, every, max_cost_usd, search)`);
        if (typeof b.subject !== 'string' || !b.subject.trim() || b.subject.length > 500) throw invalid('subject must say what the feed follows, 1–500 characters');
        const feed = feedOf(b);
        const extra = b.search == null ? {} : b.search;
        if (typeof extra !== 'object' || Array.isArray(extra)) throw invalid('search must be an object');
        for (const k of Object.keys(extra)) if (!SEARCH_OPTIONS.includes(k)) throw invalid(`search.${String(k).slice(0, 40)} is not a feed search setting (${SEARCH_OPTIONS.join(', ')})`);
        const search = { ...extra, q: b.subject.trim(), summary: { query: b.subject.trim(), schema: schemaOf(feed) } };
        return asFeed(await monitors.create(owner, { name: b.name, search, every: b.every, max_cost_usd: b.max_cost_usd }, { keyId, feed }));
    }
    async function list(owner) {
        return { data: (await monitors.list(owner)).data.filter((mon) => mon.feed).map(asFeed) };
    }
    async function get(owner, id) {
        const mon = await own(owner, id);
        const n = await db.prepare('SELECT count(*)::int AS n FROM find_feed_things WHERE monitor_id = ?').get(mon.id);
        return { ...asFeed(mon), things: n ? n.n : 0 };
    }
    async function update(owner, id, b) {
        await own(owner, id);
        if (b && typeof b === 'object' && b.search !== undefined) throw invalid('a feed\'s search is its subject and fields: make a new feed to change them');
        return asFeed(await monitors.update(owner, id, b));
    }
    async function remove(owner, id) { await own(owner, id); return monitors.remove(owner, id); }
    async function runNow(owner, id) { await own(owner, id); return monitors.runNow(owner, id); }
    async function things(owner, id, { limit = 50 } = {}) {
        const mon = await own(owner, id);
        const rows = await db.prepare('SELECT * FROM find_feed_things WHERE monitor_id = ? ORDER BY changed_at DESC, id DESC LIMIT ?').all(mon.id, Math.max(1, Math.min(200, Number(limit) || 50)));
        return { data: rows.map(thingView) };
    }
    async function thing(owner, id, thingId) {
        const mon = await own(owner, id);
        const t = await db.prepare('SELECT * FROM find_feed_things WHERE id = ? AND monitor_id = ?').get(String(thingId || ''), mon.id);
        if (!t) throw new AiError(404, 'find.thing_not_found', `no thing ${String(thingId).slice(0, 40)} in this feed`);
        const history = await db.prepare('SELECT * FROM find_feed_events WHERE thing_id = ? ORDER BY at, id').all(t.id);
        return { ...thingView(t), history: history.map(eventView) };
    }
    async function events(owner, id, { type = null, since = null, limit = 100 } = {}) {
        const mon = await own(owner, id);
        if (type != null && !EVENT_TYPES.includes(type)) throw invalid(`type must be one of ${EVENT_TYPES.join(', ')}`);
        if (since != null && !Number.isFinite(Date.parse(since))) throw invalid('since must be a time, like 2026-12-22T10:00:00Z');
        const rows = await db.prepare(`SELECT * FROM find_feed_events WHERE monitor_id = ?${type ? ' AND type = ?' : ''}${since ? ' AND at > ?' : ''} ORDER BY at DESC, id DESC LIMIT ?`)
            .all(...[mon.id, ...(type ? [type] : []), ...(since ? [iso(Date.parse(since))] : []), Math.max(1, Math.min(500, Number(limit) || 100))]);
        return { data: rows.map(eventView) };
    }
    return { create, list, get, update, remove, runNow, things, thing, events };
}

module.exports = { createFindFeeds, absorb, feedOf, schemaOf, factsOf, keyOf, pricesOf, EVENT_TYPES };
