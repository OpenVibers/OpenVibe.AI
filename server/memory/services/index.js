'use strict';
/**
 * The memory-service connections (Memory M5): mem0, Letta and Zep, each with the person's own key.
 *
 *   GET    /api/v1/memory/services                 the connections, without any key (the last four characters only)
 *   PUT    /api/v1/memory/services/:provider       store or replace the key, then test it
 *   DELETE /api/v1/memory/services/:provider       forget the key
 *   POST   /api/v1/memory/services/:provider/sync  read the service and put what it has into the store; with
 *          { keep: [indexes], discovery_hash } only the notes the person ticked in a discovery, and only if the
 *          service still holds exactly what that discovery showed
 *   GET    /api/v1/memory/discover?sources=a,b     read only the named services and show what is new; writes nothing
 *
 * The key is sealed (server/memory/services/keys.js) and opened only for the duration of one probe or sync. It is
 * never in a URL, a log line, an error or an answer. A sync hands the adapter's items to the store's own batch, so
 * they are redacted again there, deduped by the same text MAC and scoped to the person who connected the service.
 */

const crypto = require('crypto');
const { redact, onlySecret } = require('openvibe-sdk/redact');
const { AiError } = require('../../util');
const { createServiceKeys } = require('./keys');
const { ADAPTERS, PROVIDERS } = require('./adapters');
const { createServiceTransport, assertPublicBaseUrl } = require('./transport');

const MAX_SYNC = 1000;
const BATCH = 200;
const DISCOVER_ITEMS = 200;   // the notes a discovery shows per source; the counts cover every one
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function createMemoryServices({ db, config, clock = { now: () => Date.now() }, log = console, memory, transport = null, lookup = null }) {
    const keys = createServiceKeys({ db, config, clock });
    const guarded = createServiceTransport({ transport, lookup });
    /** The stored base (or the adapter's default), checked again: a legacy row is never sent a key to a private host. */
    async function baseFor(row, adapter) {
        const u = await assertPublicBaseUrl(String((row && row.base_url) || adapter.defaultBaseUrl), { lookup });
        return u.toString().replace(/\/+$/, '');
    }
    const adapterOf = (provider) => {
        // Own names only: `constructor`, `toString` or `__proto__` are an object's, not a memory service's.
        const adapter = Object.prototype.hasOwnProperty.call(ADAPTERS, provider) ? ADAPTERS[provider] : null;
        if (!adapter) throw new AiError(404, 'memory.service_not_found', 'no such memory service');
        return adapter;
    };

    /** The person's connections, one row per provider that has a key. Never a key. */
    async function list(subject) {
        const rows = await keys.list(subject);
        return {
            providers: PROVIDERS.map((id) => {
                const adapter = ADAPTERS[id];
                const row = rows.find((r) => r.provider === id);
                return {
                    provider: id, name: adapter.name, docs: adapter.docs, default_base_url: adapter.defaultBaseUrl,
                    connected: !!row,
                    ...(row || { hint: null, base_url: null, account: null, status: 'untested', checked_at: null, last_error: null, last_sync_at: null, last_sync_count: 0 }),
                };
            }),
        };
    }

    /**
     * Store a key, then test it by reading one page. The URL is judged (and resolved) before anything is stored, so a
     * key is never written for a private or malformed host; a key the service refuses is kept with the connection.
     */
    async function put(subject, provider, body) {
        const adapter = adapterOf(provider);
        const b = body && typeof body === 'object' ? body : {};
        let base = null;
        if (b.base_url != null && b.base_url !== '') {
            // 422 before keys.put: the key must not even be stored for a host that cannot be reached safely.
            base = (await assertPublicBaseUrl(b.base_url, { lookup })).toString().replace(/\/+$/, '');
        }
        if (b.account != null && (typeof b.account !== 'string' || b.account.length > 200)) throw new AiError(422, 'input.invalid', 'account must be a string of at most 200 characters');
        const saved = await keys.put(subject, provider, { key: b.key, base_url: base, account: b.account || null });
        const opened = await keys.openFor(subject, provider);
        let probe;
        try {
            const found = await adapter.list({ key: opened.key, baseUrl: opened.row.base_url, request: guarded.get, limit: 1 });
            probe = { ok: true, count: found.length };
        } catch (err) {
            // A redirect, a blocked answer or an oversized body is the URL's problem, not the key's: forget the row
            // and refuse the save. A refused key stays, with its redacted reason, so the person can replace it.
            if (['memory.service_redirect', 'memory.service_blocked', 'memory.service_too_large'].includes(String(err && err.code))) {
                await keys.remove(subject, provider);
                throw new AiError(422, 'memory.service_url', err.message);
            }
            probe = { ok: false, error: keys.scrub(err && err.message, opened.key) };
            log.warn(`[memory] ${provider} key test failed: ${err && err.code ? err.code : 'error'}`);
        }
        await keys.markProbe(subject, provider, probe);
        const row = (await keys.list(subject)).find((r) => r.provider === provider);
        return { service: row || saved };
    }

    async function remove(subject, provider) {
        adapterOf(provider);
        const gone = await keys.remove(subject, provider);
        if (!gone) throw new AiError(404, 'memory.service_not_found', 'that memory service is not connected');
        return { removed: 1 };
    }

    /** What a read used: the key and the host stored with it. Only a fingerprint; the key itself is never kept. */
    const sourceOf = (key, baseUrl) => crypto.createHash('sha256').update(JSON.stringify([String(key), baseUrl || null])).digest('hex');

    /**
     * Whether the connection still holds the key and host a sync read with. Disconnected, or disconnected and
     * connected again with another key or host, is not the source the notes came from. A lookup that fails throws.
     */
    async function sameSource(subject, provider, source, { hold = false } = {}) {
        let now;
        try { now = await keys.openFor(subject, provider, { hold }); } catch (err) {
            if (err instanceof AiError && err.code === 'memory.service_not_found') return false;
            throw err;
        }
        return sourceOf(now.key, now.row.base_url) === source;
    }

    /**
     * Read one connected service with its key, for this call only. `record` is false for a discovery, which writes
     * nothing at all, not even the connection's health. `onSource` is told the fingerprint of what was read with.
     */
    async function readService(subject, provider, { record = true, onSource = null } = {}) {
        const adapter = adapterOf(provider);
        const view = (await keys.list(subject)).find((r) => r.provider === provider);
        if (!view) throw new AiError(404, 'memory.service_not_found', 'that memory service is not connected');
        // Judge and resolve the base before the key is opened: a refused host never sees the person's key.
        let base = await baseFor(view, adapter);
        const opened = await keys.openFor(subject, provider);
        const { key } = opened;
        // The key goes only to the host stored with it: when the person replaced both while this host was judged, the
        // opened row's own host is judged instead (nothing is sent before that), never the one read a moment earlier.
        if ((opened.row.base_url || null) !== (view.base_url || null)) base = await baseFor(opened.row, adapter);
        if (onSource) onSource(sourceOf(key, opened.row.base_url));
        try {
            return await adapter.list({ key, baseUrl: base, request: guarded.get, limit: MAX_SYNC });
        } catch (err) {
            if (record) await keys.markProbe(subject, provider, { ok: false, error: err && err.message });
            log.warn(`[memory] ${provider} ${record ? 'sync' : 'discovery'} failed: ${err && err.code ? err.code : 'error'}`);
            if (String(err && err.code) === 'memory.service_blocked') {
                throw new AiError(422, 'memory.service_url', 'the service resolves to a non-public address');
            }
            if (String(err && err.code) === 'memory.service_redirect') {
                throw new AiError(502, 'memory.service_redirect', 'the service answered with a redirect');
            }
            throw new AiError(err && err.status === 401 ? 401 : 502, err && err.code ? err.code : 'memory.service_failed',
                err && err.status === 401 ? 'the service refused the key' : 'the memory service did not answer');
        }
    }

    /** The adapter's records as store items. An item that is only a secret is dropped (not a whole batch refused). */
    function toItems(found, provider) {
        const items = [];
        let skipped = 0;
        for (const raw of found) {
            const text = String((raw && raw.text) || '');
            if (!text.trim() || onlySecret(redact(text).text)) { skipped++; continue; }
            items.push({
                text: text.slice(0, 8000), kind: raw.kind, scope: 'user', source: provider,
                source_ref: raw.source_ref || null, confidence: 0.8, ...(raw.seen_at ? { seen_at: raw.seen_at } : {}),
            });
        }
        return { items, skipped };
    }

    /**
     * The items, their redacted text as a discovery shows it, and the hash of exactly the notes it shows (the first
     * DISCOVER_ITEMS, in order). A reviewed sync recomputes this from a fresh read, so it writes only what was seen.
     */
    function shownOf(found, provider) {
        const { items, skipped } = toItems(found, provider);
        const clean = items.map((it) => ({ ...it, text: redact(it.text).text }));
        const shown = clean.slice(0, DISCOVER_ITEMS).map((it) => [it.text, it.kind || null, it.source_ref || null, it.seen_at || null]);
        const hash = crypto.createHash('sha256').update(JSON.stringify([provider, shown])).digest('hex');
        return { items, clean, skipped, hash };
    }

    /**
     * A reviewed sync's choice, judged before anything is read. Naming `keep` or `discovery_hash` makes it reviewed:
     * a malformed one is refused, never read as "sync everything". Only no body or an object is a body: a list, or an
     * object with any other field, is refused too, so a choice sent in the wrong shape never syncs every note.
     */
    function reviewOf(body) {
        if (body == null) return null;
        if (typeof body !== 'object' || Array.isArray(body)) throw new AiError(422, 'input.invalid', 'the sync body must be a JSON object');
        const b = body;
        const extra = Object.keys(b).find((k) => k !== 'keep' && k !== 'discovery_hash');
        if (extra !== undefined) throw new AiError(422, 'input.invalid', 'a sync takes only keep and discovery_hash');
        const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
        if (!has('keep') && !has('discovery_hash')) return null;
        if (!Array.isArray(b.keep) || b.keep.length > DISCOVER_ITEMS || !b.keep.every((i) => Number.isInteger(i) && i >= 0 && i < DISCOVER_ITEMS)) {
            throw new AiError(422, 'input.invalid', `keep must be a list of the note indexes a discovery showed (0 to ${DISCOVER_ITEMS - 1})`);
        }
        if (typeof b.discovery_hash !== 'string' || !/^[0-9a-f]{64}$/.test(b.discovery_hash)) {
            throw new AiError(422, 'input.invalid', 'a reviewed sync needs the discovery_hash its discovery showed');
        }
        return { keep: [...new Set(b.keep)].sort((x, y) => x - y), hash: b.discovery_hash };
    }

    /**
     * Read one connected service and put its notes in the person's store. The adapter sees the decrypted key for this
     * call only; the store's batch does the redaction, the dedupe and the suggestion rule again. A reviewed sync
     * (`keep` + `discovery_hash`) writes only the ticked notes, and nothing when the service's notes have changed.
     */
    async function sync(subject, provider, body) {
        const review = reviewOf(body);
        const owner = `user:${subject}`;
        let source = null;
        const found = await readService(subject, provider, { onSource: (s) => { source = s; } });
        const view = shownOf(found, provider);
        const { skipped } = view;
        let items = view.items;
        if (review) {
            const a = Buffer.from(view.hash);
            const b = Buffer.from(review.hash);
            if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
                throw new AiError(409, 'memory.discovery_changed', 'the service holds different notes now than when you looked: discover again, then choose');
            }
            const shown = Math.min(items.length, DISCOVER_ITEMS);
            if (review.keep.some((i) => i >= shown)) throw new AiError(422, 'input.invalid', 'one of the chosen notes is not in that discovery');
            items = review.keep.map((i) => items[i]);
        }
        let created = 0;
        let deduped = 0;
        for (let i = 0; i < items.length; i += BATCH) {
            const chunk = items.slice(i, i + BATCH);
            // Disconnected (or connected again with another key or host) while this sync read or wrote: the person took
            // the source back, so nothing more is written. The check runs inside the batch's own transaction and holds
            // the connection row until it commits, so a disconnect either comes before it (nothing is written) or waits.
            const out = await memory.batch({
                principal: { kind: 'user', subject: { type: 'user', id: subject }, claims: {} },
                body: { items: chunk },
            }, owner, { before: async () => {
                if (!(await sameSource(subject, provider, source, { hold: true }))) {
                    throw new AiError(409, 'memory.service_disconnected', 'the service was disconnected during the sync; nothing more was written');
                }
            } });
            created += Number(out.created) || 0;
            deduped += Number(out.deduped) || 0;
        }
        // A connection made after this read did not sync: it is not marked as synced.
        if (await sameSource(subject, provider, source)) await keys.markSync(subject, provider, items.length);
        return { provider, found: found.length, ...(review ? { reviewed: true, kept: items.length } : {}), imported: created, deduped, skipped };
    }

    /**
     * Discovery: what the named services hold, and which of it the store already has. Read-only and opt-in per
     * source: only the sources the person names are read, and nothing is written (no item, no sync time, no health).
     * The person sees the redacted text of each new note, so they can decide before a sync.
     */
    async function discover(subject, sourcesParam) {
        const named = [...new Set(String(sourcesParam == null ? '' : sourcesParam).split(',').map((s) => s.trim()).filter(Boolean))];
        if (!named.length) throw new AiError(422, 'memory.sources_required', 'name the sources to read (sources=mem0,letta,zep): nothing is read unless you name it');
        for (const id of named) adapterOf(id);
        memory.assertConfigured();
        const owner = `user:${subject}`;
        const out = [];
        for (const provider of named) {
            let found;
            try { found = await readService(subject, provider, { record: false }); } catch (err) {
                if (!(err instanceof AiError)) throw err;
                out.push({ source: provider, status: err.code === 'memory.service_not_found' ? 'not_connected' : 'failed', code: err.code, detail: err.detail || err.message });
                continue;
            }
            const { clean, skipped, hash } = shownOf(found, provider);
            const macs = clean.map((it) => memory.macOf(it.text));
            const known = await memory.knownMacs(owner, 'user', macs);
            const seen = new Set();
            const notes = clean.map((it, i) => {
                const change = known.has(macs[i]) || seen.has(macs[i]) ? 'same' : 'new';
                seen.add(macs[i]);
                return { index: i, text: it.text, kind: it.kind, change, ...(it.source_ref ? { source_ref: it.source_ref } : {}), ...(it.seen_at ? { seen_at: it.seen_at } : {}) };
            });
            const fresh = notes.filter((n) => n.change === 'new').length;
            out.push({
                source: provider, status: 'read', found: found.length, new: fresh, same: notes.length - fresh, skipped,
                items: notes.slice(0, DISCOVER_ITEMS), truncated: notes.length > DISCOVER_ITEMS, discovery_hash: hash,
            });
        }
        return { read_only: true, sources: out };
    }

    return { list, put, remove, sync, discover, adapterOf, PROVIDERS, SUBJECT_RE };
}

module.exports = { createMemoryServices, SUBJECT_RE };
