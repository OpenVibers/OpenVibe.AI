'use strict';
/**
 * OpenVibe Memory M2a: the person's memory store (spec research-2026-10-30/memory-m2-spec.md).
 *
 * The text belongs to one person. It is sealed with AI_MEMORY_KEY (AES-256-GCM, `m1:` + iv + tag + body) and bound
 * to owner, item id and scope as additional data, so a row moved to another person or scope does not decrypt. The
 * dedupe MAC is HMAC-SHA256 of the normalized text, keyed from the same secret through HKDF-SHA256 (info
 * `memory-mac`), so dedupe never needs plaintext. Plaintext exists only while one request runs: it is never logged,
 * never in an error message, never in a span or an event payload.
 *
 * The API:
 *   POST   /api/v1/memory/items:batch     import up to 200 items (person token, or a service acting on_behalf_of)
 *   GET    /api/v1/memory/items           the person's own items (?scope=&status=&q=; q is in-process, max 2,000 rows)
 *   GET    /api/v1/memory/items/:id
 *   PATCH  /api/v1/memory/items/:id       text, kind, scope or status
 *   DELETE /api/v1/memory/items/:id
 *   DELETE /api/v1/memory/items?source=&scope=  everything from one source, in one scope (a project), or both; a note
 *                                         another source also holds in its own words keeps that source and stays
 *   POST   /api/v1/memory/items/:id/split   undo a merge: the item and the one it swallowed go apart again
 *   POST   /api/v1/memory/items/:id/settle  the person settles a conflict: { keep: <id> } keeps one and archives the rest of
 *                                         the conflict both belong to now; the same settle sent again gets its receipt
 *   GET    /api/v1/memory/reads         the person's own read log: who read, for what, how many notes (never ids, never text)
 *   GET    /api/v1/memory/profile?scope=  the cached profile, rebuilt by the cheap tier only when its items_hash moved,
 *                                         at most once an hour per owner and scope; the person sees their own, an agent
 *                                         with ai.memory.read sees a scope its grant names, audited in memory_reads
 *   GET    /api/v1/memory/search?q=&scopes=  for agents (ai.memory.read + on_behalf_of): active items only, in the
 *                                         granted scopes, at most 8, audited in memory_reads with ids and never text
 *   GET    /api/v1/memory/import/providers  the cloud walkthroughs and the extraction prompt (M3, person token only)
 *   POST   /api/v1/memory/import/preview   parse and redact an export into a sealed two-hour draft (M3)
 *   POST   /api/v1/memory/import/:id/commit  keep the ticked candidates and delete the draft (M3)
 *   DELETE /api/v1/memory/import/:id       throw the draft away (M3)
 *   GET    /api/v1/memory/services         the connected memory services, without any key (M5)
 *   PUT    /api/v1/memory/services/:provider  store or replace mem0/Letta/Zep's key, sealed, then test it (M5)
 *   DELETE /api/v1/memory/services/:provider  forget the key (M5)
 *   POST   /api/v1/memory/services/:provider/sync  read the service and put its notes in the store (M5)
 *   GET    /api/v1/memory/discover?sources=  read only the named services and show what is new; writes nothing
 *   GET    /api/v1/memory/export?scope=&source=  the one portable file (ai.memory-export@1), decrypted for its owner (M5)
 *   POST   /api/v1/memory/import:preview   what that file would do to the store (new, same, conflict, skip); writes nothing
 *   POST   /api/v1/memory/import           import that same file, redacted and deduped again, in one transaction (M5); with
 *                                         keep + file_hash + store_revision, only the items the person ticked in the
 *                                         preview they saw, and only while the store is still the one it compared; the
 *                                         same approval sent again after it committed gets its receipt (memory_receipts)
 *   GET    /api/v1/memory/shared           the stores other people shared with this person (M5)
 *   GET    /api/v1/memory/stores/:owner    one shared store's active notes, after canView (M5)
 *   *      /api/v1/memory-store/:id/share  the uniform openvibe-sdk/share routes (M5, server/memory/sharing.js)
 *
 * Every SQL query that reads or changes a memory table is scoped by `owner = $…` (test/memory.test.js greps for it).
 * The account export decrypts the person's own items for their own export; deletion removes the rows.
 *
 * M2c (this stage): the meaning of an item.
 *   - Every new or edited item gets an embedding from AI's own embed route, called in-process (the platform's
 *     budget, never the person's allowance). The vector is stored sealed, with the same AES-256-GCM scheme as the
 *     text and the AAD `memory|<owner>|<id>|<scope>|emb`: an embedding leaks meaning (a nearest neighbour inverts
 *     it), so it is as private as the text it came from, and only this module ever opens it.
 *   - Two active items of one owner and scope that say the same thing (cosine at least 0.92) become one item with
 *     two sources: the newer text wins, the older row is archived and keeps its id in `merged_into`. The person can
 *     split them again (POST /items/:id/split).
 *   - Two active items that are near each other but disagree (cosine 0.75 to 0.92) are judged by one cheap-tier
 *     call that sees only those two notes, and both are marked `status = 'conflict'` with a `conflict_with` link:
 *     a conflict never reaches an agent. The person settles it (POST /items/:id/settle { keep }).
 *   - The profile is built from at most 60 active notes, newest first, is stored as written and is at most about a
 *     thousand tokens. It is cached by items_hash and rebuilt at most once an hour per owner and scope.
 *   - The store's own maintenance runs in the background (server/memory/jobs.js): owner by owner, with a per-run
 *     cap, off in test mode and off in a drill.
 */
const crypto = require('crypto');
const express = require('express');
const { ids, http, capabilities, validate } = require('openvibe-contracts');
const { verifyUserToken } = require('openvibe-sdk/auth');
const { redact, onlySecret } = require('openvibe-sdk/redact');
const { AiError, iso, sha256 } = require('../util');
const { bearer, isAppClaims, principalSubject } = require('../auth');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SCOPE_RE = /^(user|project:[a-z0-9][a-z0-9._-]{0,63})$/;
const SOURCE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const KINDS = ['preference', 'fact', 'project_rule', 'procedure', 'decision', 'lesson'];
const STATUSES = ['active', 'suggested', 'archived', 'conflict'];
/** Items from these sources were produced by an AI, so they are suggestions and are stored as written. */
const AI_SOURCES = new Set(['actor', 'vibe', 'know']);
const PROFILE_INTERVAL_MS = 60 * 60 * 1000;
/* M2c: the meaning of an item. Two items of one owner and scope that say the same thing (cosine at least
 * SAME_MEANING) become one item with two sources; two that are near each other but disagree (CONFLICT_MIN to
 * SAME_MEANING) are marked and hidden until the person settles them. */
const SAME_MEANING = 0.92;
const CONFLICT_MIN = 0.75;
const EMBED_ROUTE = 'default.embedding';
const CHEAP_ROUTE = 'default.chat';
const PROFILE_ITEMS = 60;          // the profile is built from at most this many notes, newest first
const PROFILE_MAX_TOKENS = 1000;   // and the result is at most about this many tokens
const PROFILE_MAX_CHARS = 4000;
const RECONCILE_ROWS = 200;        // the rows compared per owner and scope
const PROFILE_ID = 'profile';
const MAX_BATCH = 200;
const MAX_LIST = 2000;
const MAX_SEARCH = 8;

const READ_CAP = (claims) => capabilities.check(claims, 'ai.memory.read');
const WRITE_CAP = (claims) => capabilities.check(claims, 'ai.memory.write');

function unauthorized(detail) { return new AiError(401, 'token.invalid', detail || 'a Network token (audience openvibe.ai) or a person token is required'); }

/** The grant a service token names for an agent's memory search: `user` always, plus the exact scopes it lists. */
function grantedScopes(claims) {
    const out = new Set(['user']);
    const list = Array.isArray(claims.memory_scopes) ? claims.memory_scopes : Array.isArray(claims.scopes) ? claims.scopes : [];
    for (const s of list) if (typeof s === 'string' && SCOPE_RE.test(s)) out.add(s);
    const project = claims.project_slug || claims.project;
    if (typeof project === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(project)) out.add(`project:${project}`);
    // A run that names its project in its namespace grant (project:demo or project.demo) may read that project's scope.
    for (const n of Array.isArray(claims.ns) ? claims.ns : []) {
        const m = /^project[:.]([a-z0-9][a-z0-9._-]{0,63})$/.exec(String(n));
        if (m) out.add(`project:${m[1]}`);
    }
    return out;
}

function createMemory({ db, config, clock = { now: () => Date.now() }, log = console, registry = null, pool = null, buildProfile = null }) {
    let macCache = null;
    let macCacheFor = null;

    /** The 64-hex key, or 503: no default key is ever invented. */
    function secretKey() {
        const hex = String(config.memoryKey || '');
        if (!/^[0-9a-f]{64}$/i.test(hex)) throw new AiError(503, 'memory.unavailable', 'memory is not configured on this service (AI_MEMORY_KEY)');
        return Buffer.from(hex, 'hex');
    }
    function assertConfigured() { secretKey(); }
    function macKey() {
        const hex = String(config.memoryKey || '');
        if (macCacheFor !== hex || !macCache) {
            macCache = Buffer.from(crypto.hkdfSync('sha256', secretKey(), Buffer.alloc(0), Buffer.from('memory-mac'), 32));
            macCacheFor = hex;
        }
        return macCache;
    }

    /** `memory|<owner>|<id>|<scope>`: a row moved to another owner or scope does not open. */
    function aadFor(owner, id, scope) { return `memory|${owner}|${id}|${scope}`; }

    function seal(plain, aad) {
        const iv = crypto.randomBytes(12);
        const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
        c.setAAD(Buffer.from(aad));
        const body = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
        return `m1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${body.toString('base64')}`;
    }

    /** Opens a sealed value; every failure is the same, and no plaintext or ciphertext goes into the error. */
    function open(sealed, aad) {
        const parts = String(sealed || '').split(':');
        if (parts.length !== 4 || parts[0] !== 'm1') throw new AiError(500, 'memory.unreadable', 'a memory row does not open');
        try {
            const d = crypto.createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(parts[1], 'base64'));
            d.setAAD(Buffer.from(aad));
            d.setAuthTag(Buffer.from(parts[2], 'base64'));
            return Buffer.concat([d.update(Buffer.from(parts[3], 'base64')), d.final()]).toString('utf8');
        } catch { throw new AiError(500, 'memory.unreadable', 'a memory row does not open'); }
    }

    /**
     * The statements below write PostgreSQL's `$n` placeholders, which is what the spec's owner-scope grep looks for;
     * the SDK's db layer compiles SQLite-style `?` placeholders, so this adapter maps the written `$n` to `?` and
     * passes the arguments in the order the statement names them.
     */
    function q(sql) {
        const order = [];
        let text = '';
        let last = 0;
        for (const m of sql.matchAll(/\$(\d+)/g)) {
            text += sql.slice(last, m.index) + '?';
            order.push(Number(m[1]) - 1);
            last = m.index + m[0].length;
        }
        text += sql.slice(last);
        const stmt = db.prepare(text);
        const args = (values) => order.map((i) => values[i]);
        return {
            get: (...values) => stmt.get(...args(values)),
            all: (...values) => stmt.all(...args(values)),
            run: (...values) => stmt.run(...args(values)),
        };
    }

    const normalize = (text) => String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    const macOf = (text) => crypto.createHmac('sha256', macKey()).update(normalize(text)).digest('hex');
    // ── M2c: the meaning of an item ───────────────────────────────────────────────────────────────────────────
    /** The AAD of a vector: the text's AAD with the `|emb` suffix, so a vector never opens as text. */
    function embAad(owner, id, scope) { return aadFor(owner, id, scope) + '|emb'; }

    /** The sources of a row, as a list. */
    const sourceList = (value) => String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
    /**
     * The sources whose own words a row holds: every source of a row that was never merged, and the row's own list
     * (`source_own`) once a merge added the sources of the note it swallowed (their words stay in that archived row).
     */
    const ownSources = (row) => sourceList(row.source_own ? row.source_own : row.source);

    /** Cosine similarity of two vectors; 0 when they do not fit each other (a different length, an empty one). */
    function cosine(a, b) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
        let dot = 0, na = 0, nb = 0;
        for (let i = 0; i < a.length; i++) {
            const x = Number(a[i]) || 0;
            const y = Number(b[i]) || 0;
            dot += x * y; na += x * x; nb += y * y;
        }
        if (!na || !nb) return 0;
        return dot / (Math.sqrt(na) * Math.sqrt(nb));
    }

    /** The vector of a row, opened in-process; null when the row has none or it does not open. */
    function vectorOf(row, owner) {
        if (!row || !row.embedding_enc) return null;
        try {
            const v = JSON.parse(open(row.embedding_enc, embAad(owner, row.id, row.scope)));
            return Array.isArray(v) && v.length ? v : null;
        } catch { return null; }
    }

    /**
     * The embeddings of a few texts, from AI's own embed route, called in-process (never over HTTP to itself):
     * the platform's own budget, never the person's allowance. The texts travel in the request and nowhere else:
     * the pool is not asked to log the request, so the notes are not stored a second time.
     */
    async function embedTexts(texts) {
        const list = (texts || []).map((t) => String(t == null ? '' : t));
        if (!list.length || !registry || !pool) return { model: null, vectors: [] };
        const route = await registry.resolveRoute(EMBED_ROUTE);
        if (!route || route.disabled) return { model: null, vectors: [] };
        const exec = await pool.execute(route, 'embed', { input: list, timeoutMs: route.timeout_ms || 30000 },
            { routeKey: route.key, routeVersion: route.version });
        const vectors = (exec.result && exec.result.vectors) || [];
        if (vectors.length !== list.length) return { model: exec.model || null, vectors: [] };
        return {
            model: exec.model || null,
            vectors: vectors.map((v) => (Array.isArray(v) ? v.map((n) => Number(n)) : null)),
        };
    }

    /** Seals a vector under the item's AAD and stores it with the model that produced it. */
    async function storeEmbedding(owner, row, vector, model) {
        if (!row || !Array.isArray(vector) || !vector.length) return false;
        const payload = JSON.stringify(vector.map((n) => Math.round((Number(n) || 0) * 1e6) / 1e6));
        await q('UPDATE memory_items SET embedding_enc = $1, embedding_model = $2 WHERE owner = $3 AND id = $4')
            .run(seal(payload, embAad(owner, row.id, row.scope)), model || null, owner, row.id);
        return true;
    }

    /** The active items of one owner and scope, newest first, with the vectors they have. */
    async function scopeItems(owner, scope) {
        const rows = await q("SELECT * FROM memory_items WHERE owner = $1 AND scope = $2 AND status = 'active' ORDER BY updated_at DESC LIMIT " + RECONCILE_ROWS)
            .all(owner, scope);
        const out = [];
        for (const row of rows) {
            const vector = vectorOf(row, owner);
            if (vector) out.push({ row, vector });
        }
        return out;
    }

    /** The newer of two items wins; the older one is archived and keeps its id in `merged_into`. */
    function newerFirst(a, b) {
        const at = Date.parse(a.row.updated_at || a.row.created_at || '') || 0;
        const bt = Date.parse(b.row.updated_at || b.row.created_at || '') || 0;
        if (at !== bt) return at > bt ? [a, b] : [b, a];
        return String(a.row.id) > String(b.row.id) ? [a, b] : [b, a];
    }

    /** One item with two sources: the winner keeps its text, the loser is archived and points at the winner. */
    async function mergePair(owner, winner, loser) {
        const at = iso(clock.now());
        const own = winner.row.source_own ? sourceList(winner.row.source_own) : sourceList(winner.row.source);
        const union = [...new Set([...sourceList(winner.row.source), ...sourceList(loser.row.source)])];
        await db.tx(async () => {
            await q('UPDATE memory_items SET source = $1, source_own = $2, updated_at = $3 WHERE owner = $4 AND id = $5')
                .run(union.join(',').slice(0, 500), own.join(',').slice(0, 500), at, owner, winner.row.id);
            await q('UPDATE memory_items SET status = $1, merged_into = $2, updated_at = $3 WHERE owner = $4 AND id = $5')
                .run('archived', winner.row.id, at, owner, loser.row.id);
        });
        return winner.row.id;
    }

    /** A JSON answer, wherever the provider put it. */
    function parseJsonAnswer(value) {
        if (value && typeof value === 'object') return value;
        const text = String(value == null ? '' : value).trim();
        if (!text) return null;
        try { return JSON.parse(text); } catch { /* a model that answered in prose */ }
        const found = /\{[\s\S]*\}/.exec(text);
        if (found) { try { return JSON.parse(found[0]); } catch { return null; } }
        return null;
    }

    /**
     * One cheap-tier call: do these two notes disagree? The call sees these two notes and nothing else: never
     * another person's item, never a third note. The answer is `{ conflict, why }`.
     */
    async function judgePair(owner, a, b) {
        if (!registry || !pool) return { conflict: false, why: '' };
        const route = await registry.resolveRoute(CHEAP_ROUTE);
        if (!route || route.disabled) return { conflict: false, why: '' };
        const textA = open(a.text_enc, aadFor(owner, a.id, a.scope));
        const textB = open(b.text_enc, aadFor(owner, b.id, b.scope));
        const schema = {
            type: 'object', additionalProperties: false, required: ['conflict', 'why'],
            properties: { conflict: { type: 'boolean' }, why: { type: 'string' } },
        };
        const prompt = [
            'Two notes from the same person. Do they disagree?',
            'Answer conflict true only when the two notes cannot both be true as they stand.',
            'Notes about the same thing that are compatible, or that differ only in wording or in detail, are not a conflict.',
            'Answer with conflict (true or false) and why (one short sentence).',
            '',
            'Note A:', textA,
            '',
            'Note B:', textB,
        ].join('\n');
        const exec = await pool.execute(route, 'chat', {
            system: [{ text: 'You judge whether two notes from one person contradict each other. You answer with the schema you are given and nothing else.' }],
            messages: [{ role: 'user', content: prompt }],
            json: { name: 'conflict', schema, strict: true },
            maxTokens: 200, temperature: 0, timeoutMs: 20000,
        }, { routeKey: route.key, routeVersion: route.version });
        const parsed = parseJsonAnswer(exec.result && (exec.result.json || exec.result.text));
        // `judged`: the model gave a yes or a no. An answer without one is never read as "no conflict".
        return { conflict: Boolean(parsed && parsed.conflict === true), judged: Boolean(parsed && typeof parsed.conflict === 'boolean'), why: String((parsed && parsed.why) || '').slice(0, 300) };
    }

    /** A pair's key: the smaller id first, with each note's updated_at. */
    function pairKey(a, b) {
        return String(a.id) < String(b.id) ? [a.id, b.id, a.updated_at, b.updated_at] : [b.id, a.id, b.updated_at, a.updated_at];
    }

    /** True when this pair was judged not to conflict and neither note changed since. */
    async function pairJudged(owner, a, b) {
        const [x, y, xt, yt] = pairKey(a, b);
        const row = await q('SELECT 1 AS hit FROM memory_pair_checks WHERE owner = $1 AND a_id = $2 AND b_id = $3 AND a_updated_at = $4 AND b_updated_at = $5')
            .get(owner, x, y, String(xt || ''), String(yt || ''));
        return Boolean(row);
    }

    /**
     * A "no conflict" is kept with both notes' updated_at, so the pair is asked again only after one of them changed.
     * The verdict comes back seconds after the notes were read: it is kept only while both notes are still there as
     * they were judged (a note deleted, edited or erased with its account meanwhile leaves no row behind). The two
     * notes are held (FOR KEY SHARE) until the row is written, so a delete waits for it and its own cleanup sees it.
     */
    async function recordPair(owner, a, b) {
        const [x, y, xt, yt] = pairKey(a, b);
        await q(`WITH live AS (
                     SELECT m.id FROM memory_items m
                      WHERE m.owner = $1 AND ((m.id = $2 AND m.updated_at = $4) OR (m.id = $3 AND m.updated_at = $5))
                      FOR KEY SHARE)
                 INSERT INTO memory_pair_checks (owner, a_id, b_id, a_updated_at, b_updated_at, checked_at)
                 SELECT $1, $2, $3, $4, $5, $6 WHERE (SELECT count(*) FROM live) = 2
                 ON CONFLICT (owner, a_id, b_id) DO UPDATE SET a_updated_at = excluded.a_updated_at, b_updated_at = excluded.b_updated_at, checked_at = excluded.checked_at`)
            .run(owner, x, y, String(xt || ''), String(yt || ''), iso(clock.now()));
    }

    /** The judged pairs of notes that are deleted go with them (in the delete's own transaction). */
    async function dropPairs(owner, ids) {
        if (!ids.length) return;
        await q('DELETE FROM memory_pair_checks WHERE owner = $1 AND (a_id = ANY($2::text[]) OR b_id = ANY($2::text[]))').run(owner, ids);
    }

    /**
     * The items of a conflict are marked, so none reaches an agent. A pair points at each other; a group of more
     * (several texts for one file and heading) is a star: every other item points at the first one, and the first
     * one at the second, so the person settles the whole group at once (settle follows the links both ways). A
     * profile of that scope may hold a marked note's text, so it is dropped in the same transaction.
     */
    async function markConflict(owner, aId, ...others) {
        const rest = others.filter((id) => id && id !== aId);
        if (!rest.length) return;
        const at = iso(clock.now());
        await db.tx(async () => {
            await q("UPDATE memory_items SET status = 'conflict', conflict_with = $1, updated_at = $2 WHERE owner = $3 AND id = $4")
                .run(rest[0], at, owner, aId);
            await q("UPDATE memory_items SET status = 'conflict', conflict_with = $1, updated_at = $2 WHERE owner = $3 AND id = ANY($4::text[])")
                .run(aId, at, owner, rest);
            await q('DELETE FROM memory_profiles WHERE owner = $1 AND scope IN (SELECT scope FROM memory_items WHERE owner = $1 AND id = ANY($2::text[]))')
                .run(owner, [aId, ...rest]);
        });
    }

    /**
     * Every item of the conflict `id` belongs to, in its scope: the links are followed both ways, through items that
     * are still marked `conflict` (an item settled earlier keeps a link to the one that was kept, and is not part of
     * it any more). At most 200 items.
     */
    async function conflictGroup(owner, row) {
        const group = new Map([[row.id, row]]);
        const queue = [row];
        while (queue.length && group.size < 200) {
            const cur = queue.shift();
            const next = await q("SELECT * FROM memory_items WHERE owner = $1 AND scope = $2 AND status = 'conflict' AND (id = $3 OR conflict_with = $4)")
                .all(owner, row.scope, cur.conflict_with || '', cur.id);
            for (const n of next) if (!group.has(n.id)) { group.set(n.id, n); queue.push(n); }
        }
        return group;
    }

    /**
     * One owner and one scope: the pairs that say the same thing become one item, and the pairs that are near each
     * other but disagree are marked. `maxModelCalls` caps the cheap-tier calls of this run (0: nothing is judged).
     * Two items are only compared when their vectors come from the same model: two vector spaces are never mixed.
     */
    async function reconcileScope(owner, scope, { maxModelCalls = 0 } = {}) {
        const items = await scopeItems(owner, scope);
        const out = { merged: 0, conflicts: 0, calls: 0 };
        // A judged pair whose note is gone is not kept: ids of notes that were deleted go too.
        if (maxModelCalls > 0) {
            await q(`DELETE FROM memory_pair_checks p WHERE p.owner = $1
                     AND NOT (EXISTS (SELECT 1 FROM memory_items m WHERE m.owner = p.owner AND m.id = p.a_id)
                          AND EXISTS (SELECT 1 FROM memory_items m WHERE m.owner = p.owner AND m.id = p.b_id))`).run(owner);
        }
        if (items.length < 2) return out;
        const gone = new Set();
        for (let i = 0; i < items.length; i++) {
            if (gone.has(items[i].row.id)) continue;
            for (let j = i + 1; j < items.length; j++) {
                if (gone.has(items[j].row.id)) continue;
                if ((items[i].row.embedding_model || '') !== (items[j].row.embedding_model || '')) continue;
                const cos = cosine(items[i].vector, items[j].vector);
                if (cos >= SAME_MEANING) {
                    const [winner, loser] = newerFirst(items[i], items[j]);
                    await mergePair(owner, winner, loser);
                    gone.add(loser.row.id);
                    out.merged++;
                    continue;
                }
                if (cos >= CONFLICT_MIN && out.calls < maxModelCalls) {
                    if (await pairJudged(owner, items[i].row, items[j].row)) continue;
                    out.calls++;
                    const verdict = await judgePair(owner, items[i].row, items[j].row);
                    if (!verdict.conflict && verdict.judged) await recordPair(owner, items[i].row, items[j].row);
                    if (verdict.conflict) {
                        await markConflict(owner, items[i].row.id, items[j].row.id);
                        gone.add(items[i].row.id);
                        gone.add(items[j].row.id);
                        out.conflicts++;
                    }
                }
            }
        }
        return out;
    }

    /** The items of an owner and scope that have no vector yet: they are embedded and stored (the platform's budget). */
    async function embedMissing(owner, scope, limit = 50) {
        const cap = Math.max(0, Math.min(Number(limit) || 0, RECONCILE_ROWS));
        if (!cap) return 0;
        const rows = await q("SELECT * FROM memory_items WHERE owner = $1 AND scope = $2 AND status = 'active' AND embedding_enc IS NULL ORDER BY updated_at DESC LIMIT " + cap)
            .all(owner, scope);
        if (!rows.length) return 0;
        const texts = rows.map((r) => open(r.text_enc, aadFor(owner, r.id, r.scope)));
        const { model, vectors } = await embedTexts(texts);
        let stored = 0;
        for (let i = 0; i < rows.length; i++) {
            if (!vectors[i]) continue;
            if (await storeEmbedding(owner, rows[i], vectors[i], model)) stored++;
        }
        return stored;
    }

    /**
     * After an import: every new item gets an embedding, and the scope is settled. The import never spends a
     * judgement on its own (the job does that, with its cap); it only merges what says the same thing.
     */
    async function embedAndReconcile(owner, ids, scopes) {
        const out = { embedded: 0, merged: 0, conflicts: 0 };
        if (!ids.length) return out;
        const rows = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = ANY($2::text[])').all(owner, ids);
        const texts = rows.map((r) => open(r.text_enc, aadFor(owner, r.id, r.scope)));
        const { model, vectors } = await embedTexts(texts);
        for (let i = 0; i < rows.length; i++) {
            if (!vectors[i]) continue;
            if (await storeEmbedding(owner, rows[i], vectors[i], model)) out.embedded++;
        }
        for (const scope of scopes) {
            const r = await reconcileScope(owner, scope, { maxModelCalls: 0 });
            out.merged += r.merged;
            out.conflicts += r.conflicts;
        }
        return out;
    }

    function validateScope(scope, fallback = 'user') {
        const s = String(scope == null || scope === '' ? fallback : scope);
        if (!SCOPE_RE.test(s)) throw new AiError(422, 'input.invalid', 'scope must be `user` or `project:<slug>` (never an absolute path)');
        return s;
    }
    function validateKind(kind, fallback = 'fact') {
        const k = String(kind == null || kind === '' ? fallback : kind);
        if (!KINDS.includes(k)) throw new AiError(422, 'input.invalid', `kind must be one of ${KINDS.join(', ')}`);
        return k;
    }
    function validateStatus(status, fallback = 'active') {
        const s = String(status == null || status === '' ? fallback : status);
        if (!STATUSES.includes(s)) throw new AiError(422, 'input.invalid', `status must be one of ${STATUSES.join(', ')}`);
        return s;
    }
    function validateSource(source) {
        const s = String(source == null ? '' : source).trim();
        if (!SOURCE_RE.test(s)) throw new AiError(422, 'input.invalid', 'source must be an adapter id or service name');
        return s;
    }
    function validateSourceRef(ref) {
        if (ref == null) return null;
        if (typeof ref !== 'object' || Array.isArray(ref)) throw new AiError(422, 'input.invalid', 'source_ref must be { path, heading }');
        const out = {};
        if (ref.path != null) out.path = String(ref.path).slice(0, 500);
        if (ref.heading != null) out.heading = String(ref.heading).slice(0, 300);
        if (!out.path && !out.heading) throw new AiError(422, 'input.invalid', 'source_ref must name a path or a heading');
        return out;
    }
    function validateTime(value, fallback) {
        if (value == null) return fallback;
        const d = new Date(value);
        if (Number.isNaN(d.getTime())) throw new AiError(422, 'input.invalid', 'a time is not an ISO date-time');
        return d.toISOString();
    }

    function itemView(row) {
        const text = open(row.text_enc, aadFor(row.owner, row.id, row.scope));
        let sourceRef = null;
        if (row.source_ref_enc) {
            try { sourceRef = JSON.parse(open(row.source_ref_enc, aadFor(row.owner, row.id, row.scope))); } catch (err) { throw err instanceof AiError ? err : new AiError(500, 'memory.unreadable', 'a memory row does not open'); }
        }
        return {
            id: row.id, owner: row.owner, scope: row.scope, kind: row.kind, text,
            source: row.source, sources: sourceList(row.source), source_ref: sourceRef, status: row.status, confidence: Number(row.confidence),
            seen_at: row.seen_at, created_at: row.created_at, updated_at: row.updated_at,
            machine: row.machine || null,
            // M2c: the links. merged_into names the item this one was merged into (it is archived); conflict_with
            // names the item this one conflicts with (both are hidden from an agent until the person settles them).
            merged_into: row.merged_into || null,
            conflict_with: row.conflict_with || null,
            ...(AI_SOURCES.has(String(row.source).split(',')[0]) ? { no_looks: true } : {}),
        };
    }

    function requireScope(req, scope) {
        if (req.principal.kind === 'user') return;
        if (!grantedScopes(req.principal.claims).has(scope)) throw new AiError(403, 'memory.scope_denied', `the token's grant does not name ${scope}`);
    }

    /**
     * Import up to 200 items. Dedupe is by text_mac within owner and scope; a repeat updates seen_at and the source.
     * `before`, when given, runs inside the write's own transaction first: a throw there writes nothing.
     */
    async function batch(req, owner, { before = null } = {}) {
        assertConfigured();
        const items = req.body && req.body.items;
        if (!Array.isArray(items) || items.length < 1 || items.length > MAX_BATCH) throw new AiError(422, 'input.invalid', `items must be an array of 1 to ${MAX_BATCH} items`);
        const at = iso(clock.now());
        const prepared = prepareItems(req, items, at);
        const written = await db.tx(async () => {
            if (before) await before();
            return await writePrepared(owner, prepared, at);
        });
        // The write has committed: the answer is built from it even when the reads after it fail.
        const out = await afterWrite(owner, written);
        return { items: out, count: written.created + written.deduped, created: written.created, deduped: written.deduped };
    }

    /** Redact and refuse before writing anything: one secret-only item refuses the whole write. */
    function prepareItems(req, items, at) {
        const serviceCaller = req.principal.kind !== 'user';
        return items.map((raw, index) => {
            if (!raw || typeof raw !== 'object') throw new AiError(422, 'input.invalid', `items[${index}] is not an object`);
            const clean = redact(String(raw.text == null ? '' : raw.text)).text;
            if (!clean.trim()) throw new AiError(422, 'input.invalid', `items[${index}].text is empty`);
            if (onlySecret(clean)) throw new AiError(422, 'memory.secret_only', `items[${index}] is only a secret and is refused`);
            const scope = validateScope(raw.scope, 'user');
            requireScope(req, scope);
            // A service writes under its own name, never a body source; the person's own token keeps the body source.
            const serviceSource = req.principal.subject && req.principal.subject.id
                ? req.principal.subject.id
                : String(req.principal.sub || '').replace(/^svc:/, '');
            const source = validateSource(serviceCaller ? serviceSource : (raw.source || 'person'));
            // A service is an agent: what it writes is a suggestion, stored as written. A person may mark their own item
            // as AI-produced too (the Link imports what a coding tool wrote).
            const aiMade = serviceCaller || raw.no_looks === true || AI_SOURCES.has(source);
            // One memory (plan §V.1, 11-23): a service may keep a note active when the person said it, in their own words,
            // in their own message (Actor's remember checks the text is in the person's message and that the run read
            // nothing from outside). Anything else a service writes stays a suggestion the person keeps or lets go.
            // What a person says about themselves or how to work (fact, preference, procedure, decision); a lesson or a
            // project rule a service drew from work stays a suggestion.
            const personSaid = serviceCaller && raw.person_said === true && ['fact', 'preference', 'procedure', 'decision'].includes(raw.kind || 'fact');
            let text = clean;
            text = String(text == null ? '' : text);
            if (!text.trim()) throw new AiError(422, 'input.invalid', `items[${index}].text is empty`);
            if (onlySecret(text)) throw new AiError(422, 'memory.secret_only', `items[${index}] is only a secret and is refused`);
            const askedConfidence = raw.confidence == null ? null : Number(raw.confidence);
            const ceiling = personSaid ? 0.9 : serviceCaller ? 0.5 : 1;
            const confidence = askedConfidence == null || !Number.isFinite(askedConfidence)
                ? ceiling
                : Math.max(0, Math.min(ceiling, askedConfidence));
            return {
                id: `mem_${ids.ulid()}`,
                scope,
                kind: validateKind(raw.kind),
                text,
                mac: macOf(text),
                source,
                sourceRef: validateSourceRef(raw.source_ref),
                // A service or an AI may only suggest until the person accepts it; the body cannot raise that, except a
                // service's person_said note (above): the person's own words, active at once, never above 0.9.
                status: personSaid ? 'active' : serviceCaller || aiMade ? 'suggested' : validateStatus(raw.status, 'active'),
                confidence,
                seenAt: validateTime(raw.seen_at, at),
                machine: raw.machine == null ? null : String(raw.machine).slice(0, 100),
            };
        });
    }

    /** A source_ref as one comparable value: null, or its path and heading. */
    const refKeyOf = (ref) => (ref ? JSON.stringify([ref.path || '', ref.heading || '']) : null);
    /** The opened source_ref of a row, or null. */
    function refOfRow(row) {
        if (!row || !row.source_ref_enc) return null;
        try { return JSON.parse(open(row.source_ref_enc, aadFor(row.owner, row.id, row.scope))); } catch (err) { throw err instanceof AiError ? err : new AiError(500, 'memory.unreadable', 'a memory row does not open'); }
    }

    /**
     * The rows of one owner and scope that hold one text, in the one order every caller uses: a row that is not
     * archived first, then the oldest, then by id. The first is the text's anchor: what a preview shows as `same`
     * and what a repeat from another place is attached to.
     */
    async function rowsWithText(owner, scope, mac) {
        return await q("SELECT * FROM memory_items WHERE owner = $1 AND scope = $2 AND text_mac = $3 ORDER BY CASE WHEN status = 'archived' THEN 1 ELSE 0 END, created_at ASC, id ASC")
            .all(owner, scope, mac);
    }
    const anchorFirst = (a, b) => ((a.status === 'archived') - (b.status === 'archived'))
        || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0)
        || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

    /**
     * Write prepared items. The caller holds the transaction, so a write of many items is all or nothing.
     *
     * A text already in that scope is found by a targeted lookup: the row that holds it at the same place (the same
     * source_ref, or none on both sides) takes the repeat and its source. The same words from another place are a
     * distinct provenance: they get a row of their own with their own source_ref, archived into the text's anchor
     * the way a merge leaves it, so an agent still sees one note while an export or delete by source finds the
     * place that source said them, and a later file from that place is compared with what it said there.
     */
    async function writePrepared(owner, prepared, at) {
        const out = [];
        const createdIds = [];
        const scopes = new Set();
        let created = 0;
        let deduped = 0;
        for (const it of prepared) {
            const holders = await rowsWithText(owner, it.scope, it.mac);
            if (holders.length) {
                const wanted = refKeyOf(it.sourceRef);
                const prev = holders.find((r) => refKeyOf(refOfRow(r)) === wanted);
                if (prev) {
                    const sources = sourceList(prev.source);
                    if (!sources.includes(it.source)) sources.push(it.source);
                    const own = prev.source_own ? sourceList(prev.source_own) : null;
                    if (own && !own.includes(it.source)) own.push(it.source);
                    await q('UPDATE memory_items SET seen_at = $1, updated_at = $2, source = $3, source_own = $4 WHERE owner = $5 AND id = $6')
                        .run(it.seenAt > prev.seen_at ? it.seenAt : prev.seen_at, at, sources.join(',').slice(0, 500), own ? own.join(',').slice(0, 500) : null, owner, prev.id);
                    deduped++;
                    // A repeat of a place that was attached to an anchor answers with the note an agent sees.
                    const shown = prev.status === 'archived' && prev.merged_into ? holders.find((r) => r.id === prev.merged_into) : null;
                    out.push(itemView(await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, (shown || prev).id)));
                    continue;
                }
                const anchor = holders[0];
                await q(`INSERT INTO memory_items (id, owner, scope, kind, text_enc, text_mac, source, source_ref_enc, status, confidence, seen_at, created_at, updated_at, machine, merged_into)
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`)
                    .run(it.id, owner, it.scope, it.kind, seal(it.text, aadFor(owner, it.id, it.scope)), it.mac, it.source,
                        it.sourceRef ? seal(JSON.stringify(it.sourceRef), aadFor(owner, it.id, it.scope)) : null,
                        'archived', it.confidence, it.seenAt, at, at, it.machine, anchor.id);
                const union = [...new Set([...sourceList(anchor.source), it.source])];
                await q('UPDATE memory_items SET seen_at = $1, updated_at = $2, source = $3, source_own = $4 WHERE owner = $5 AND id = $6')
                    .run(it.seenAt > anchor.seen_at ? it.seenAt : anchor.seen_at, at, union.join(',').slice(0, 500), ownSources(anchor).join(',').slice(0, 500), owner, anchor.id);
                deduped++;
                out.push(itemView(await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, anchor.id)));
                continue;
            }
            await q(`INSERT INTO memory_items (id, owner, scope, kind, text_enc, text_mac, source, source_ref_enc, status, confidence, seen_at, created_at, updated_at, machine)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`)
                .run(it.id, owner, it.scope, it.kind, seal(it.text, aadFor(owner, it.id, it.scope)), it.mac, it.source,
                    it.sourceRef ? seal(JSON.stringify(it.sourceRef), aadFor(owner, it.id, it.scope)) : null,
                    it.status, it.confidence, it.seenAt, at, at, it.machine);
            created++;
            createdIds.push(it.id);
            scopes.add(it.scope);
            out.push(itemView(await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, it.id)));
        }
        return { out, createdIds, scopes, created, deduped };
    }

    /**
     * After the write has committed: embeddings and the merge of what says the same thing, then the fresh views.
     * Nothing here may fail the answer: the write is already committed, so an error now would hide what was written
     * from the caller and make a retry look like a new write. The views read inside the transaction stand instead.
     */
    async function afterWrite(owner, { out, createdIds, scopes }) {
        // M2c: every new item gets an embedding, and the scopes it touched are settled: what says the same thing
        // becomes one item with two sources. The import spends no judgement of its own: the job does that, with
        // its cap. A failed embedding never fails the import: the job embeds the item later.
        try { await embedAndReconcile(owner, createdIds, [...scopes]); }
        catch (err) { log.warn(`[memory] the embedding of a new item did not finish (${err && err.code ? err.code : 'error'}); the job will do it`); }
        // The answer shows the state after the merge: an item that was swallowed is archived and points at the winner.
        const fresh = out.slice();
        try {
            for (let i = 0; i < fresh.length; i++) {
                const row = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, fresh[i].id);
                if (row) fresh[i] = itemView(row);
            }
        } catch (err) {
            log.warn(`[memory] the views after a committed write were not read again (${err && err.code ? err.code : 'error'}); the answer shows the write itself`);
            return out;
        }
        return fresh;
    }

    async function list(req, owner) {
        assertConfigured();
        const scope = req.query.scope ? validateScope(req.query.scope) : null;
        if (scope) requireScope(req, scope);
        const status = req.query.status ? validateStatus(req.query.status) : null;
        const allowed = [...grantedScopes(req.principal.claims)];
        let sql = 'SELECT * FROM memory_items WHERE owner = $1';
        const args = [owner];
        if (scope) { args.push(scope); sql += ` AND scope = $${args.length}`; }
        else if (req.principal.kind !== 'user') { args.push(allowed); sql += ` AND scope = ANY($${args.length}::text[])`; }
        if (status) { args.push(status); sql += ` AND status = $${args.length}`; }
        sql += ' ORDER BY updated_at DESC LIMIT 2000';
        const rows = await q(sql).all(...args);
        const searchText = req.query.q == null ? '' : String(req.query.q).slice(0, 200);
        const items = [];
        for (const row of rows.slice(0, MAX_LIST)) {
            const view = itemView(row);
            if (!searchText || view.text.toLowerCase().includes(searchText.toLowerCase())) items.push(view);
            if (items.length >= 200) break;
        }
        return { items, count: items.length };
    }

    async function get(req, owner, id) {
        assertConfigured();
        const row = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, id);
        if (!row) throw new AiError(404, 'memory.not_found', 'no such memory item');
        requireScope(req, row.scope);
        return { item: itemView(row) };
    }

    async function patch(req, owner, id) {
        assertConfigured();
        const row = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, id);
        if (!row) throw new AiError(404, 'memory.not_found', 'no such memory item');
        requireScope(req, row.scope);
        const body = req.body || {};
        const sets = [];
        const args = [];
        const add = (column, value) => { args.push(value); sets.push(`${column} = $${args.length}`); };
        let nextScope = row.scope;
        let nextText = null;
        if (body.scope !== undefined) {
            nextScope = validateScope(body.scope);
            requireScope(req, nextScope);
            add('scope', nextScope);
        }
        if (body.kind !== undefined) add('kind', validateKind(body.kind));
        if (body.status !== undefined) add('status', validateStatus(body.status));
        if (body.text !== undefined) {
            const clean = redact(String(body.text)).text;
            if (!clean.trim()) throw new AiError(422, 'input.invalid', 'text is empty');
            if (onlySecret(clean)) throw new AiError(422, 'memory.secret_only', 'an item that is only a secret is refused');
            nextText = clean;
            if (onlySecret(nextText)) throw new AiError(422, 'memory.secret_only', 'an item that is only a secret is refused');
            add('text_enc', seal(nextText, aadFor(owner, row.id, nextScope)));
            add('text_mac', macOf(nextText));
        }
        if (body.source !== undefined) {
            // The person names the note's own source. The sources of the notes merged into it stay in its list (their
            // words are in those archived rows), but are never counted among its own: an export or delete by the
            // source it had before no longer finds it.
            const own = validateSource(body.source);
            const kids = await q("SELECT source FROM memory_items WHERE owner = $1 AND merged_into = $2 AND status = 'archived'").all(owner, row.id);
            const union = [...new Set([own, ...kids.flatMap((k) => sourceList(k.source))])];
            add('source', union.join(',').slice(0, 500));
            add('source_own', kids.length ? own : null);
        }
        if (body.source_ref !== undefined) {
            const ref = validateSourceRef(body.source_ref);
            add('source_ref_enc', ref ? seal(JSON.stringify(ref), aadFor(owner, row.id, nextScope)) : null);
        }
        if (!sets.length) throw new AiError(422, 'input.invalid', 'nothing to change: send text, kind, scope, status, source or source_ref');
        args.push(iso(clock.now()));
        const updatedAt = `$${args.length}`;
        // Re-seal when the scope changed even if only the scope was sent: the AAD names it.
        if (nextScope !== row.scope && nextText === null && !sets.some((s) => s.startsWith('text_enc'))) {
            const text = open(row.text_enc, aadFor(owner, row.id, row.scope));
            add('text_enc', seal(text, aadFor(owner, row.id, nextScope)));
            if (row.source_ref_enc) {
                const ref = open(row.source_ref_enc, aadFor(owner, row.id, row.scope));
                add('source_ref_enc', seal(ref, aadFor(owner, row.id, nextScope)));
            }
        }
        args.push(owner, row.id);
        // A profile built from the old text, kind or scope will not match its items_hash again: it is dropped in the
        // same transaction as the edit, so no answer can leave the old profile standing beside the new note.
        const scopes = [...new Set([row.scope, nextScope])];
        await db.tx(async () => {
            await q(`UPDATE memory_items SET ${sets.join(', ')}, updated_at = ${updatedAt} WHERE owner = $${args.length - 1} AND id = $${args.length}`).run(...args);
            await q('DELETE FROM memory_profiles WHERE owner = $1 AND scope = ANY($2::text[])').run(owner, scopes);
        });
        // M2c: a new text is a new meaning: the item is embedded again, and its scope is settled (what says the same
        // thing becomes one item). A failed embedding never fails the edit: the job embeds the item later.
        if (nextText !== null) {
            const fresh = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, row.id);
            try {
                const { model, vectors } = await embedTexts([nextText]);
                if (vectors[0]) await storeEmbedding(owner, fresh, vectors[0], model);
                await reconcileScope(owner, nextScope, { maxModelCalls: 0 });
            } catch (err) { log.warn(`[memory] the embedding of an edited item did not finish (${err && err.code ? err.code : 'error'}); the job will do it`); }
        }
        return { item: itemView(await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, row.id)) };
    }

    /**
     * Before rows of a conflict are deleted: the rest of each conflict they belong to stays one conflict among
     * itself (relinked as a star, so it can still be settled at once), and a note left alone has nothing to disagree
     * with any more, so it waits as a suggestion for the person. Only the current group of a removed row changes;
     * the scopes that changed are returned. Runs inside the caller's transaction, before the delete.
     */
    async function releaseConflicts(owner, removed, goneIds) {
        const touched = new Set();
        const seen = new Set();
        for (const row of removed) {
            if (row.status !== 'conflict' || seen.has(row.id)) continue;
            const group = await conflictGroup(owner, row);
            for (const k of group.keys()) seen.add(k);
            const rest = [...group.values()].filter((r) => !goneIds.has(r.id)).sort(anchorFirst);
            if (!rest.length) continue;
            touched.add(row.scope);
            const at = iso(clock.now());
            if (rest.length === 1) {
                await q("UPDATE memory_items SET status = 'suggested', conflict_with = NULL, updated_at = $1 WHERE owner = $2 AND id = $3").run(at, owner, rest[0].id);
                continue;
            }
            await q("UPDATE memory_items SET status = 'conflict', conflict_with = $1, updated_at = $2 WHERE owner = $3 AND id = $4").run(rest[1].id, at, owner, rest[0].id);
            await q("UPDATE memory_items SET status = 'conflict', conflict_with = $1, updated_at = $2 WHERE owner = $3 AND id = ANY($4::text[])")
                .run(rest[0].id, at, owner, rest.slice(1).map((r) => r.id));
        }
        return touched;
    }

    async function remove(req, owner, id) {
        assertConfigured();
        // The row is read in the transaction that deletes it: the scope whose profile is dropped and the conflict
        // that is released are the row's current ones, not what an earlier read saw.
        const deleted = await db.tx(async () => {
            const row = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, id);
            if (!row) throw new AiError(404, 'memory.not_found', 'no such memory item');
            requireScope(req, row.scope);
            // The same words from another place are archived rows attached to this note: the person sees one note,
            // so deleting it deletes those copies of its words too, and nothing of that text is left to export.
            const copies = (await q("SELECT id FROM memory_items WHERE owner = $1 AND merged_into = $2 AND scope = $3 AND text_mac = $4 AND status = 'archived'")
                .all(owner, row.id, row.scope, row.text_mac)).map((r) => r.id);
            const gone = [row.id, ...copies];
            const touched = await releaseConflicts(owner, [row], new Set(gone));
            await q('DELETE FROM memory_items WHERE owner = $1 AND id = ANY($2::text[])').run(owner, gone);
            await dropPairs(owner, gone);
            await q('DELETE FROM memory_profiles WHERE owner = $1 AND scope = ANY($2::text[])').run(owner, [...new Set([row.scope, ...touched])]);
            return gone.length;
        }, { isolation: 'serializable' });
        return { deleted };
    }

    /**
     * Delete precisely: everything from one source, everything in one scope (a project), or both at once.
     *
     * A source is taken out of what it said, never out of what another source said too: a note that another source
     * also holds in its own words stays, with that source removed from it (`unlinked`), and only a note no other
     * source holds is deleted. A note that was merged into a deleted one keeps its own words and sources and comes
     * back (`restored`). The profiles of every scope that changed are dropped in the same transaction.
     */
    async function removeBySource(req, owner) {
        assertConfigured();
        if (!req.query.source && !req.query.scope) throw new AiError(422, 'input.invalid', 'name a source, a scope, or both');
        const source = req.query.source ? validateSource(req.query.source) : null;
        const scope = req.query.scope ? validateScope(req.query.scope) : null;
        if (scope) requireScope(req, scope);
        const args = [owner];
        let filters = '';
        if (source) { args.push(source); filters += ` AND string_to_array(source, ',') @> ARRAY[$${args.length}]::text[]`; }
        if (scope) { args.push(scope); filters += ` AND scope = $${args.length}`; }
        return await db.tx(async () => {
            const at = iso(clock.now());
            const rows = await q(`SELECT id, scope, source, source_own, status, conflict_with, created_at FROM memory_items WHERE owner = $1${filters}`).all(...args);
            const touched = new Set();
            const gone = [];
            const goneRows = [];
            let unlinked = 0;
            for (const row of rows) {
                touched.add(row.scope);
                const rest = source ? sourceList(row.source).filter((s) => s !== source) : [];
                const ownRest = source ? ownSources(row).filter((s) => s !== source) : [];
                if (!rest.length || !ownRest.length) { gone.push(row.id); goneRows.push(row); continue; }
                await q('UPDATE memory_items SET source = $1, source_own = $2, updated_at = $3 WHERE owner = $4 AND id = $5')
                    .run(rest.join(',').slice(0, 500), row.source_own ? ownRest.join(',').slice(0, 500) : null, at, owner, row.id);
                unlinked++;
            }
            let restored = 0;
            if (gone.length) {
                // A note merged into a deleted one comes back in the scope that note is in now; one left behind in
                // another scope (its winner was moved) is not changed by a delete that named this scope. A delete
                // that names no scope brings it back too: otherwise it stays archived behind a note that is gone.
                const scopeOf = new Map(goneRows.map((r) => [r.id, r.scope]));
                const kids = await q("SELECT id, scope, merged_into FROM memory_items WHERE owner = $1 AND status = 'archived' AND merged_into = ANY($2::text[]) AND NOT (id = ANY($2::text[]))")
                    .all(owner, gone);
                for (const kid of kids) {
                    if (scope && scopeOf.get(kid.merged_into) !== kid.scope) continue;
                    await q("UPDATE memory_items SET status = 'active', merged_into = NULL, updated_at = $1 WHERE owner = $2 AND id = $3").run(at, owner, kid.id);
                    touched.add(kid.scope);
                    restored++;
                }
                for (const s of await releaseConflicts(owner, goneRows, new Set(gone))) touched.add(s);
                await q('DELETE FROM memory_items WHERE owner = $1 AND id = ANY($2::text[])').run(owner, gone);
                await dropPairs(owner, gone);
            }
            if (touched.size) await q('DELETE FROM memory_profiles WHERE owner = $1 AND scope = ANY($2::text[])').run(owner, [...touched]);
            return { deleted: gone.length, unlinked, restored };
        });
    }

    /** Which of these text MACs the owner already holds in one scope (any status): a discovery's `same`. */
    async function knownMacs(owner, scope, macs) {
        if (!macs.length) return new Set();
        const rows = await q('SELECT DISTINCT text_mac FROM memory_items WHERE owner = $1 AND scope = $2 AND text_mac = ANY($3::text[])').all(owner, scope, [...new Set(macs)]);
        return new Set(rows.map((r) => r.text_mac));
    }

    /** Items from one scope, active only: what a profile is built from and what an agent may see. */
    async function activeRows(owner, scope) {
        return await q("SELECT * FROM memory_items WHERE owner = $1 AND scope = $2 AND status = 'active' ORDER BY updated_at DESC LIMIT " + PROFILE_ITEMS).all(owner, scope);
    }

    function itemsHash(macs) {
        return sha256([...macs].sort().join('\n'));
    }

    async function summarize({ owner, scope, items }) {
        if (buildProfile) return await buildProfile({ owner, scope, items });
        const notes = items.map((it) => `- (${it.kind}) ${it.text}`).join('\n').slice(0, 40000);
        const prompt = [
            `Write a short profile of the person from their own memory notes for ${scope}.`,
            'Rules: summarize only what the notes say. Never guess or infer facts about the person.',
            'Write at most 600 words and do not add a title.',
            '',
            notes,
        ].join('\n');
        if (!registry || !pool) return notes.split('\n').slice(0, 40).join('\n').slice(0, 4000);
        // The platform's own cheap route, called in-process: no run row, no on_behalf_of and no person attribution,
        // so the notes are not stored again (a run's input would keep their plaintext) and the person's allowance is
        // not spent. A route of its own would be the cheap tier; default.chat is the service's smallest chat pool.
        const route = await registry.resolveRoute('default.chat');
        if (!route || route.disabled) throw new AiError(503, 'memory.profile_failed', 'no route is available to build a profile');
        const exec = await pool.execute(route, 'summarize', {
            system: [{ text: 'You write short, faithful profiles of a person from their own notes. Never guess and never add a fact the notes do not state.', cache: true }],
            messages: [{ role: 'user', content: prompt }],
            maxTokens: PROFILE_MAX_TOKENS,
            temperature: 0.2,
            timeoutMs: 30000,
        }, { routeKey: route.key, routeVersion: route.version });
        return String((exec.result && exec.result.text) || '');
    }

    /**
     * The builder: the profile of one owner and scope. The cache is keyed by the items_hash (the MACs of the items
     * it was built from) and is rebuilt only when that hash moved and the cache is at least an hour old: at most one
     * build per owner and scope per hour, on the platform's own budget.
     */
    /** What a profile was built from: every note's id, text MAC, kind and last change, in order. */
    const notesFingerprint = (rows) => sha256(JSON.stringify(rows.map((r) => [r.id, r.text_mac, r.kind, r.updated_at])));
    const PROFILE_BUILD_TRIES = 3;

    /**
     * A build takes a while (a model call), and the notes may change meanwhile: a note is deleted, edited, merged or
     * marked, and that change drops the cached profile. The build is therefore stored only if the notes are still
     * the ones it read, checked in the same serializable transaction as the write, so a build that started before a
     * change never puts the old notes back into the cache. A build that lost the race is done again from the notes
     * as they are now; after a few tries the answer is 503 and nothing stale is served or stored.
     */
    async function profileFor(owner, scope) {
        for (let attempt = 0; attempt < PROFILE_BUILD_TRIES; attempt++) {
            const rows = await activeRows(owner, scope);
            const hash = itemsHash(rows.map((r) => r.text_mac));
            const now = clock.now();
            const cached = await q('SELECT * FROM memory_profiles WHERE owner = $1 AND scope = $2').get(owner, scope);
            if (cached) {
                const age = now - Date.parse(cached.built_at);
                const fresh = Number.isFinite(age) && age < PROFILE_INTERVAL_MS;
                if (fresh || cached.items_hash === hash) {
                    const text = open(cached.text_enc, aadFor(owner, PROFILE_ID, scope));
                    return { profile: { scope, text, items_hash: cached.items_hash, built_at: cached.built_at }, rebuilt: false };
                }
            }
            const read = notesFingerprint(rows);
            const text = rows.length
                ? String((await summarize({ owner, scope, items: rows.map((r) => ({ kind: r.kind, text: open(r.text_enc, aadFor(owner, r.id, r.scope)) })) })) || '').slice(0, PROFILE_MAX_CHARS)
                : '';
            const builtAt = iso(now);
            const stored = await db.tx(async () => {
                if (notesFingerprint(await activeRows(owner, scope)) !== read) return false;
                await q(`INSERT INTO memory_profiles (owner, scope, text_enc, items_hash, built_at) VALUES ($1, $2, $3, $4, $5)
                    ON CONFLICT (owner, scope) DO UPDATE SET text_enc = excluded.text_enc, items_hash = excluded.items_hash, built_at = excluded.built_at`)
                    .run(owner, scope, seal(text, aadFor(owner, PROFILE_ID, scope)), hash, builtAt);
                return true;
            }, { isolation: 'serializable' });
            if (stored) return { profile: { scope, text, items_hash: hash, built_at: builtAt }, rebuilt: true };
            log.warn('[memory] the notes changed while a profile was built; it is built again from the notes as they are now');
        }
        throw new AiError(503, 'memory.profile_busy', 'the notes changed while the profile was built: try again');
    }

    async function profile(req, owner) {
        assertConfigured();
        const scope = validateScope(req.query.scope, 'user');
        requireScope(req, scope);
        const out = await profileFor(owner, scope);
        // An agent's profile is a read of the notes it was built from: audit it the way search is audited, with the
        // ids only. The person reading their own profile is not an audited agent read.
        if (req.principal.kind !== 'user') {
            const rows = await activeRows(owner, scope);
            await q('INSERT INTO memory_reads (id, owner, actor, purpose, scopes, item_ids, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)')
                .run(`mrd_${ids.ulid()}`, owner, req.principal.sub, readPurpose(req), JSON.stringify([scope]), JSON.stringify(rows.map((r) => r.id)), iso(clock.now()));
        }
        return { profile: out.profile };
    }

    /** The purpose an agent names for a read, the same for search and for the profile. */
    function readPurpose(req) {
        const purpose = req.query.purpose == null ? (req.query.task == null ? null : String(req.query.task)) : String(req.query.purpose);
        return purpose ? purpose.slice(0, 200) : null;
    }

    /** An agent's search: active items only, the granted scopes, at most 8, and one memory_reads row with ids only. */
    async function search(req, owner) {
        assertConfigured();
        const raw = req.query.scopes == null || req.query.scopes === '' ? 'user' : String(req.query.scopes);
        const scopes = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))];
        if (!scopes.length) throw new AiError(422, 'input.invalid', 'scopes must name at least one scope');
        for (const s of scopes) {
            validateScope(s);
            requireScope(req, s);
        }
        const searchText = req.query.q == null ? '' : String(req.query.q).slice(0, 500).toLowerCase();
        const rows = await q("SELECT * FROM memory_items WHERE owner = $1 AND status = 'active' AND scope = ANY($2::text[]) ORDER BY updated_at DESC LIMIT 200").all(owner, scopes);
        const items = [];
        for (const row of rows) {
            const view = itemView(row);
            if (!searchText || view.text.toLowerCase().includes(searchText)) items.push(view);
            if (items.length >= MAX_SEARCH) break;
        }
        if (req.principal.kind !== 'user') {
            await q('INSERT INTO memory_reads (id, owner, actor, purpose, scopes, item_ids, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)')
                .run(`mrd_${ids.ulid()}`, owner, req.principal.sub, readPurpose(req), JSON.stringify(scopes), JSON.stringify(items.map((i) => i.id)), iso(clock.now()));
        }
        return { items, count: items.length };
    }

    /**
     * Undo a merge: the item and the one it swallowed go apart again. The archived item keeps its own text and its
     * own sources, and the winner's source list goes back to what it was before the merge.
     */
    async function split(req, owner, id) {
        assertConfigured();
        const row = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, id);
        if (!row) throw new AiError(404, 'memory.not_found', 'no such memory item');
        requireScope(req, row.scope);
        const children = await q("SELECT * FROM memory_items WHERE owner = $1 AND merged_into = $2 AND status = 'archived' ORDER BY created_at ASC")
            .all(owner, row.id);
        if (!children.length) throw new AiError(409, 'memory.not_split', 'this item was not merged with another one');
        const at = iso(clock.now());
        // The profile is dropped and the answer read in the same transaction as the split: nothing after the commit
        // can fail the answer or leave the merged profile standing.
        return await db.tx(async () => {
            for (const child of children) {
                await q('UPDATE memory_items SET status = $1, merged_into = $2, updated_at = $3 WHERE owner = $4 AND id = $5')
                    .run('active', null, at, owner, child.id);
            }
            const own = row.source_own ? sourceList(row.source_own) : sourceList(row.source);
            await q('UPDATE memory_items SET source = $1, updated_at = $2 WHERE owner = $3 AND id = $4')
                .run(own.join(',').slice(0, 500), at, owner, row.id);
            await q('DELETE FROM memory_profiles WHERE owner = $1 AND scope = $2').run(owner, row.scope);
            const ids = [row.id, ...children.map((c) => c.id)];
            const items = (await q('SELECT * FROM memory_items WHERE owner = $1 AND id = ANY($2::text[])').all(owner, ids)).map(itemView);
            return { items, count: items.length, split: children.length };
        });
    }

    /**
     * The person settles a conflict: the item they keep becomes active again, and every other item of that conflict
     * is archived and points at it. A pair is settled as before; a group (several texts for one file and heading)
     * is settled at once, so no item is left marked against one that was already settled.
     */
    async function settle(req, owner, id) {
        assertConfigured();
        const keep = String((req.body && req.body.keep) || '').trim();
        const receiptId = `settle:${sha256(JSON.stringify([id, keep]))}`;
        // Everything is read and decided in one transaction: both items must be marked `conflict` now and belong to
        // the same conflict now. A settle sent against a store that moved since (an item already settled, then
        // marked again with another one) is refused and changes nothing; the same settle sent again after it
        // committed gets its receipt back. The answer is built inside the transaction, so a read after the commit
        // can never turn a committed settle into an error.
        return await db.tx(async () => {
            const row = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, id);
            if (!row) throw new AiError(404, 'memory.not_found', 'no such memory item');
            requireScope(req, row.scope);
            if (!keep) throw new AiError(422, 'input.invalid', 'keep must name the item that stays');
            if (keep === id) throw new AiError(422, 'input.invalid', 'keep must name the other item of the conflict');
            const other = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, keep);
            if (!other || other.scope !== row.scope) throw new AiError(404, 'memory.not_found', 'no such memory item');
            const viewOf = async (itemId) => {
                const r = await q('SELECT * FROM memory_items WHERE owner = $1 AND id = $2').get(owner, itemId);
                return r ? itemView(r) : null;
            };
            const group = row.status === 'conflict' && other.status === 'conflict' ? await conflictGroup(owner, row) : null;
            if (!group || !group.has(other.id)) {
                const prior = await receiptGet(owner, receiptId);
                if (prior) return { kept: await viewOf(prior.kept_id), archived: await viewOf(id), archived_ids: prior.archived_ids, replayed: true };
                throw new AiError(409, 'memory.not_conflict', 'these two items are not in the same conflict now');
            }
            const at = iso(clock.now());
            const losers = [row.id, ...[...group.keys()].filter((k) => k !== row.id && k !== other.id)];
            await q('UPDATE memory_items SET status = $1, conflict_with = $2, updated_at = $3 WHERE owner = $4 AND id = $5')
                .run('active', null, at, owner, other.id);
            await q('UPDATE memory_items SET status = $1, conflict_with = $2, updated_at = $3 WHERE owner = $4 AND id = ANY($5::text[])')
                .run('archived', other.id, at, owner, losers);
            await q('DELETE FROM memory_profiles WHERE owner = $1 AND scope = $2').run(owner, row.scope);
            await receiptPut(owner, receiptId, 'settle', { kept_id: other.id, archived_ids: losers });
            return { kept: await viewOf(other.id), archived: await viewOf(row.id), archived_ids: losers };
        }, { isolation: 'serializable' });
    }

    /* ── Receipts: what a committed review or settle did, for the same request sent again ─────────────────── */

    const RECEIPT_DAYS = 7;
    const receiptCutoff = () => iso(clock.now() - RECEIPT_DAYS * 24 * 60 * 60 * 1000);
    /** A receipt answers for seven days; an older one is gone, whether or not it was pruned yet. */
    async function receiptGet(owner, id) {
        const r = await q('SELECT body FROM memory_receipts WHERE owner = $1 AND id = $2 AND created_at >= $3').get(owner, id, receiptCutoff());
        if (!r) return null;
        try { return JSON.parse(r.body); } catch { return null; }
    }
    /** The receipts of one owner older than seven days are deleted (on each write, and by the job for every owner). */
    async function pruneReceipts(owner) {
        const old = await q('SELECT COUNT(*)::int AS n FROM memory_receipts WHERE owner = $1 AND created_at < $2').get(owner, receiptCutoff());
        await q('DELETE FROM memory_receipts WHERE owner = $1 AND created_at < $2').run(owner, receiptCutoff());
        return Number(old && old.n) || 0;
    }
    /** Written inside the transaction of the change it describes: it exists exactly when the change committed. */
    async function receiptPut(owner, id, kind, body) {
        const now = clock.now();
        await pruneReceipts(owner);
        await q(`INSERT INTO memory_receipts (owner, id, kind, body, created_at) VALUES ($1, $2, $3, $4, $5)
            ON CONFLICT (owner, id) DO UPDATE SET kind = excluded.kind, body = excluded.body, created_at = excluded.created_at`)
            .run(owner, id, kind, JSON.stringify(body), iso(now));
    }

    /**
     * The owners the job has work for. This is the one statement that is not scoped by an owner: it returns owner
     * identifiers and nothing else (no item, no text, no id), so it cannot carry one person's data out. Every other
     * query of the job is owner-scoped.
     */
    async function ownersForJobs(limit) {
        const cap = Math.max(1, Math.min(Number(limit) || 1, 500));
        return await q('SELECT owner, MAX(updated_at) AS last_seen FROM memory_items WHERE owner IS NOT NULL AND owner <> $1 GROUP BY owner ORDER BY last_seen DESC LIMIT $2')
            .all('', cap);
    }

    /** The scopes of one owner that hold items. */
    async function scopesFor(owner, limit) {
        const cap = Math.max(1, Math.min(Number(limit) || 1, 50));
        const rows = await q('SELECT DISTINCT scope FROM memory_items WHERE owner = $1 ORDER BY scope LIMIT $2').all(owner, cap);
        return rows.map((r) => r.scope);
    }

    /** Rebuilds the profile of one owner and scope when it is due (the same rule as the route). */
    async function refreshProfile(owner, scope) {
        assertConfigured();
        return await profileFor(owner, scope);
    }
    /**
     * The person's own read log (M2b): who read their memory, for what, in which scopes, how many notes and when.
     * It never carries the note ids and never the text: only the count of what was read. A service token may not
     * read it (it is the person's own audit), so the route is person-only.
     */
    async function reads(req, owner) {
        assertConfigured();
        const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
        const rows = await q('SELECT id, actor, purpose, scopes, item_ids, created_at FROM memory_reads WHERE owner = $1 ORDER BY created_at DESC LIMIT $2').all(owner, limit);
        const list = rows.map((r) => {
            const scopes = [];
            try { const parsed = JSON.parse(r.scopes || '[]'); if (Array.isArray(parsed)) for (const s of parsed) scopes.push(String(s).slice(0, 80)); } catch { /* a row without scopes */ }
            let count = 0;
            try { const parsed = JSON.parse(r.item_ids || '[]'); if (Array.isArray(parsed)) count = parsed.length; } catch { /* a row without ids */ }
            return {
                id: String(r.id || ''),
                actor: String(r.actor || '').slice(0, 120),
                purpose: r.purpose == null ? null : String(r.purpose).slice(0, 200),
                scopes: scopes.slice(0, 10),
                count,
                created_at: r.created_at,
            };
        });
        return { reads: list, count: list.length };
    }

    /* ── Memory M5: the portable file and a shared store ──────────────────────────────────────────────── */

    const PORTABLE_FORMAT = 'openvibe.memory-export@1';
    const PORTABLE_ITEMS = 10000;

    /**
     * The one portable file: every item the person has, with no id, owner, merge or conflict link. Each item names
     * a source that said its words: `source=` takes the notes that source holds in its own words, written under that
     * source (a note it only reached through a merge is the archived row that keeps its own words).
     */
    async function portableExport(req, owner) {
        assertConfigured();
        const scope = req.query.scope ? validateScope(req.query.scope) : null;
        const source = req.query.source ? validateSource(req.query.source) : null;
        const args = [owner];
        let sql = 'SELECT * FROM memory_items WHERE owner = $1';
        if (scope) { args.push(scope); sql += ` AND scope = $${args.length}`; }
        if (source) { args.push(source); sql += ` AND string_to_array(COALESCE(NULLIF(source_own, ''), source), ',') @> ARRAY[$${args.length}]::text[]`; }
        // The notes an agent sees come before the archived rows. The same words from another place are an archived
        // row attached to the note that holds them, and an import attaches a repeat to the first row it finds: an
        // archived copy first would take in the note itself, and the file would come back with that note archived.
        sql += " ORDER BY CASE WHEN status = 'archived' THEN 1 ELSE 0 END, created_at DESC LIMIT " + PORTABLE_ITEMS;
        const items = [];
        for (const row of await q(sql).all(...args)) {
            const v = itemView(row);
            items.push({
                text: v.text, kind: v.kind, scope: v.scope, source: source || ownSources(row)[0] || 'person',
                ...(v.source_ref ? { source_ref: v.source_ref } : {}),
                status: v.status, confidence: v.confidence,
                ...(v.machine ? { machine: v.machine } : {}),
                ...(v.seen_at ? { seen_at: v.seen_at } : {}),
                ...(v.created_at ? { created_at: v.created_at } : {}),
            });
        }
        return { format: PORTABLE_FORMAT, version: 1, exported_at: iso(clock.now()), items };
    }

    /**
     * Read a portable file into rows: `{ index, item }` for an item the store would take, `{ index, skip }` for one it
     * would not (empty, or only a secret). The review fields (`keep`, `file_hash`, `store_revision`) travel beside the
     * file, never inside it, so the file itself is still exactly ai.memory-export@1.
     */
    function readPortable(body) {
        const { keep, file_hash: fileHash, store_revision: storeRevision, ...file } = body && typeof body === 'object' ? body : {};
        if (file.format !== PORTABLE_FORMAT || Number(file.version) !== 1) throw new AiError(422, 'input.invalid', `the file must be ${PORTABLE_FORMAT}, version 1`);
        // The contract is the rule, not this function: ai.memory-export@1 (Contracts 0.308.0).
        const check = validate('ai.memory-export@1', file);
        if (!check.valid) throw new AiError(422, 'input.invalid', 'that JSON is not an ai.memory-export@1 file', { errors: check.errors.slice(0, 5) });
        const raw = file.items;
        if (!Array.isArray(raw)) throw new AiError(422, 'input.invalid', 'items must be an array');
        if (raw.length > PORTABLE_ITEMS) throw new AiError(422, 'input.invalid', `a portable file holds at most ${PORTABLE_ITEMS} items`);
        const rows = raw.map((item, index) => {
            if (!item || typeof item !== 'object') return { index, skip: 'empty' };
            const text = String(item.text == null ? '' : item.text);
            if (!text.trim()) return { index, skip: 'empty' };
            const clean = redact(text).text;
            if (!clean.trim() || onlySecret(clean)) return { index, skip: 'secret_only' };
            return { index, item: {
                text: clean.slice(0, 8000),
                kind: validateKind(item.kind),
                scope: validateScope(item.scope, 'user'),
                source: validateSource(item.source || 'portable'),
                ...(item.source_ref != null ? { source_ref: validateSourceRef(item.source_ref) } : {}),
                status: item.status === 'conflict' ? 'suggested' : validateStatus(item.status, 'active'),
                confidence: item.confidence == null ? 1 : Math.max(0, Math.min(1, Number(item.confidence) || 0)),
                ...(item.machine != null ? { machine: String(item.machine).slice(0, 100) } : {}),
                ...(item.seen_at != null ? { seen_at: validateTime(item.seen_at, null) } : {}),
            } };
        });
        return { rows, keep, fileHash, storeRevision, hash: sha256(raw) };
    }

    /**
     * Compare a file's rows with the person's store, without writing. `same` when the text is already in that scope
     * (`existing` is the row the import would attach it to, found the way the write finds it); `conflict` when one
     * source, file and heading (`source_ref`) would hold more than one text: the store already holds a different one
     * (`existing`, and every one in `stored`), or the file itself offers different texts for it (`alternatives`, their
     * indexes); otherwise `new`.
     *
     * The lookups are targeted and complete: every row of the file's scopes that holds one of the file's texts, and
     * every row whose own source said something at one of the file's places (a place a source reached only through
     * a merge counts for the note that holds it now). No row cap, so a large store is compared whole.
     *
     * `revision` is bound to what the person is shown and to the current state of every row it depends on: each
     * item's change, its `existing`, its `stored` (id, kind, status, text MAC) and `alternatives`, and for every
     * matched row its id, scope, kind, text MAC, status, sources, place, links and last change. An approval given on
     * one preview is refused once any of that has moved. `groups` lists, per file and heading, the stored ids and the
     * file's indexes that would conflict.
     */
    async function diffPortable(owner, rows, fileHash) {
        const wanted = rows.filter((r) => r.item);
        const scopes = [...new Set(wanted.map((r) => r.item.scope))];
        const macs = [...new Set(wanted.map((r) => macOf(r.item.text)))];
        const placed = wanted.filter((r) => r.item.source_ref);
        const placeScopes = [...new Set(placed.map((r) => r.item.scope))];
        const placeSources = [...new Set(placed.map((r) => r.item.source))];
        const withText = scopes.length
            ? await q('SELECT * FROM memory_items WHERE owner = $1 AND scope = ANY($2::text[]) AND text_mac = ANY($3::text[])').all(owner, scopes, macs)
            : [];
        const withPlace = placed.length
            ? await q("SELECT * FROM memory_items WHERE owner = $1 AND scope = ANY($2::text[]) AND source_ref_enc IS NOT NULL AND (status <> 'archived' OR merged_into IS NOT NULL) AND string_to_array(COALESCE(NULLIF(source_own, ''), source), ',') && $3::text[]")
                .all(owner, placeScopes, placeSources)
            : [];
        const byId = new Map();
        for (const row of [...withText, ...withPlace]) byId.set(row.id, row);
        // A place held by a row that was attached to another (a merge, or the same words from another place) is
        // held by the note an agent sees: that is the one a different text from that place disagrees with.
        const missing = [...new Set(withPlace.filter((r) => r.status === 'archived' && r.merged_into && !byId.has(r.merged_into)).map((r) => r.merged_into))];
        if (missing.length) for (const row of await q('SELECT * FROM memory_items WHERE owner = $1 AND id = ANY($2::text[])').all(owner, missing)) byId.set(row.id, row);

        const anchors = new Map();
        for (const row of withText.slice().sort(anchorFirst)) {
            const k = `${row.scope}|${row.text_mac}`;
            if (!anchors.has(k)) anchors.set(k, row);
        }
        const refKey = (scope, source, ref) => JSON.stringify([scope, source, ref.path || '', ref.heading || '']);
        const byRef = new Map();
        const placeRows = new Map();
        for (const row of withPlace) {
            const ref = refOfRow(row);
            if (!ref) continue;
            let holder = row;
            if (row.status === 'archived') {
                holder = byId.get(row.merged_into);
                if (!holder || holder.status === 'archived' || holder.scope !== row.scope) continue;
            }
            for (const s of ownSources(row)) {
                const key = refKey(row.scope, s, ref);
                if (!byRef.has(key)) { byRef.set(key, []); placeRows.set(key, []); }
                placeRows.get(key).push(row);
                if (!byRef.get(key).some((o) => o.id === holder.id)) byRef.get(key).push(holder);
            }
        }
        for (const list of byRef.values()) list.sort(anchorFirst);
        // First pass: same, or a candidate for a file and heading.
        const groups = new Map();
        const first = rows.map((r) => {
            if (!r.item) return { r };
            const mac = macOf(r.item.text);
            const same = anchors.get(`${r.item.scope}|${mac}`);
            if (same) return { r, mac, same };
            const key = r.item.source_ref ? refKey(r.item.scope, r.item.source, r.item.source_ref) : null;
            if (key) {
                if (!groups.has(key)) groups.set(key, { key, stored: (byRef.get(key) || []).map((o) => ({ id: o.id })), file: [] });
                groups.get(key).file.push({ index: r.index, mac });
            }
            return { r, mac, key };
        });
        const touched = new Map();
        const items = first.map(({ r, mac, same, key }) => {
            if (!r.item) return { index: r.index, change: 'skip', reason: r.skip };
            const it = r.item;
            const view = { index: r.index, text: it.text, kind: it.kind, scope: it.scope, source: it.source, source_ref: it.source_ref || null, status: it.status };
            if (same) {
                for (const o of withText) if (o.scope === it.scope && o.text_mac === mac) touched.set(o.id, o);
                return { ...view, change: 'same', existing: { id: same.id } };
            }
            const g = key ? groups.get(key) : null;
            const alternatives = g ? g.file.filter((f) => f.index !== r.index && f.mac !== mac).map((f) => f.index) : [];
            if (g && (g.stored.length || alternatives.length)) {
                const holders = byRef.get(key) || [];
                for (const o of holders) touched.set(o.id, o);
                for (const o of placeRows.get(key) || []) touched.set(o.id, o);
                const stored = holders.map((o) => {
                    const v = itemView(o);
                    return { id: o.id, text: v.text, kind: o.kind, status: o.status };
                });
                return { ...view, change: 'conflict', existing: stored[0] || null, stored, alternatives };
            }
            return { ...view, change: 'new' };
        });
        const state = (o) => [o.id, o.scope, o.kind, o.text_mac, o.status, o.source, o.source_own || null,
            o.source_ref_enc ? sha256(o.source_ref_enc) : null, o.conflict_with || null, o.merged_into || null, o.updated_at];
        const shown = items.map((d) => [d.index, d.change, d.reason || null, d.existing ? d.existing.id : null,
            (d.stored || []).map((s) => [s.id, s.kind, s.status, touched.get(s.id) ? touched.get(s.id).text_mac : null]), d.alternatives || null]);
        // The owner is part of the revision: an approval is bound to the store it was shown against, so a preview
        // made by one account is refused when another account sends it (an account switched between the two).
        const revision = sha256(JSON.stringify([owner, fileHash || null,
            [...touched.values()].map(state).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)), shown]));
        return { items, revision, groups: [...groups.values()].filter((g) => g.stored.length + new Set(g.file.map((f) => f.mac)).size > 1) };
    }

    /** The preview of an import: what each item would do to the store. Nothing is written and no text is logged. */
    async function previewPortable(req, owner) {
        assertConfigured();
        const { rows, hash } = readPortable(req.body);
        const { items, revision } = await diffPortable(owner, rows, hash);
        const counts = { new: 0, same: 0, conflict: 0, skip: 0 };
        for (const it of items) counts[it.change]++;
        return { format: PORTABLE_FORMAT, version: 1, preview: true, file_hash: hash, store_revision: revision, counts, items };
    }

    /**
     * Import the same document. Every item goes through the store's own preparation, so it is redacted, deduped by
     * its text MAC and sealed under the importing person, and the whole file is written in one transaction: a
     * failure anywhere writes nothing, so the same import can simply be sent again. A conflict cannot come alone (its
     * pair did not travel), so it is imported as a suggestion.
     *
     * A reviewed import names the items the person ticked (`keep`, indexes into `items`), the `file_hash` and the
     * `store_revision` of the preview they saw. Any one of the three makes it a reviewed import, and then all three
     * are required: a different file, or a store that moved since that preview, is refused before anything is
     * written, and an unticked item is never written. Kept items that conflict (with what the store holds for the
     * same source, file and heading, or with each other) are marked as one conflict in the same transaction, so none
     * of them reaches an agent until the person settles it.
     *
     * The receipt of a reviewed import is written in that transaction too. The same approval sent again (the answer
     * was lost after the commit) gets that receipt back with `replayed: true` instead of 409 from the store its own
     * write moved; nothing is written twice. A store that is exactly where the approval saw it again (the person
     * deleted what it wrote) runs the approval again. Work after the commit (embeddings, merges) never fails the
     * answer.
     */
    async function importPortable(req, owner) {
        assertConfigured();
        const { rows, keep, fileHash, storeRevision, hash } = readPortable(req.body);
        let chosen = rows.filter((r) => r.item);
        const skipped = rows.length - chosen.length;
        let left = 0;
        const reviewed = keep !== undefined || fileHash !== undefined || storeRevision !== undefined;
        let receiptId = null;
        if (reviewed) {
            if (fileHash !== hash) throw new AiError(409, 'memory.file_changed', 'this is not the file that was previewed: preview it again');
            if (!Array.isArray(keep) || keep.some((k) => !Number.isInteger(k) || k < 0 || k >= rows.length)) throw new AiError(422, 'input.invalid', 'keep must list indexes into items');
            if (typeof storeRevision !== 'string' || !storeRevision) throw new AiError(409, 'memory.store_changed', 'a reviewed import names the store_revision of its preview: preview it again');
            const ticked = new Set(keep);
            left = chosen.filter((r) => !ticked.has(r.index)).length;
            chosen = chosen.filter((r) => ticked.has(r.index));
            receiptId = `import:${sha256(JSON.stringify([hash, storeRevision, [...ticked].sort((a, b) => a - b)]))}`;
        }
        const at = iso(clock.now());
        const principal = { kind: 'user', subject: { type: 'user', id: owner.slice('user:'.length) }, claims: {} };
        const prepared = prepareItems({ principal }, chosen.map((r) => r.item), at);
        const done = await db.tx(async () => {
            let groups = [];
            if (reviewed) {
                const diff = await diffPortable(owner, rows, hash);
                if (storeRevision !== diff.revision) {
                    // The store moved. When this very approval is what moved it, the answer is its receipt; otherwise
                    // the approval is stale. (A store that is back where the approval saw it runs the approval again.)
                    const prior = await receiptGet(owner, receiptId);
                    if (prior) return { replay: prior };
                    throw new AiError(409, 'memory.store_changed', 'the store changed since this file was previewed: preview it again');
                }
                groups = diff.groups;
            }
            const w = await writePrepared(owner, prepared, at);
            const idOf = new Map(chosen.map((r, j) => [r.index, w.out[j]]));
            let conflicts = 0;
            for (const g of groups) {
                const kept = [...new Set(g.file.map((f) => idOf.get(f.index)).filter((v) => v && v.status !== 'archived').map((v) => v.id))];
                if (!kept.length) continue;
                const members = [...new Set([...g.stored.map((o) => o.id), ...kept])];
                if (members.length < 2) continue;
                await markConflict(owner, members[0], ...members.slice(1));
                conflicts += kept.filter((id) => !g.stored.some((o) => o.id === id)).length;
            }
            const receipt = { format: PORTABLE_FORMAT, version: 1, imported: w.created + w.deduped, created: w.created, deduped: w.deduped, skipped, ...(reviewed ? { left, conflicts } : {}) };
            if (reviewed) await receiptPut(owner, receiptId, 'import', receipt);
            return { w, receipt };
        }, reviewed ? { isolation: 'serializable' } : undefined);
        if (done.replay) return { ...done.replay, replayed: true };
        await afterWrite(owner, done.w);
        return done.receipt;
    }

    /** Active items of a store another person shared with the viewer. The caller has already checked canView. */
    async function sharedList(owner, { scope = null } = {}) {
        assertConfigured();
        if (!/^user:usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(owner))) throw new AiError(404, 'memory.not_found', 'no such shared store');
        const args = [owner];
        let sql = "SELECT * FROM memory_items WHERE owner = $1 AND status = 'active'";
        if (scope) { validateScope(scope); args.push(scope); sql += ` AND scope = $${args.length}`; }
        sql += ' ORDER BY updated_at DESC LIMIT 200';
        const items = (await q(sql).all(...args)).map(itemView);
        return { items, count: items.length };
    }

    /** The person's own export only: decrypted items, profiles and read ids (never another person's rows). */
    async function exportFor(subject) {
        assertConfigured();
        const owner = `user:${subject}`;
        const items = (await q('SELECT * FROM memory_items WHERE owner = $1 ORDER BY created_at DESC LIMIT 5000').all(owner)).map(itemView);
        const profiles = (await q('SELECT * FROM memory_profiles WHERE owner = $1 ORDER BY built_at DESC').all(owner))
            .map((r) => ({ scope: r.scope, text: open(r.text_enc, aadFor(owner, PROFILE_ID, r.scope)), items_hash: r.items_hash, built_at: r.built_at }));
        const reads = await q('SELECT id, actor, purpose, scopes, item_ids, created_at FROM memory_reads WHERE owner = $1 ORDER BY created_at DESC LIMIT 5000').all(owner);
        return [
            { name: 'memory-items.json', content: items },
            { name: 'memory-profiles.json', content: profiles },
            { name: 'memory-reads.json', content: reads.map((r) => ({ ...r, scopes: JSON.parse(r.scopes || '[]'), item_ids: JSON.parse(r.item_ids || '[]') })) },
        ];
    }

    return {
        assertConfigured, batch, list, get, patch, remove, removeBySource, profile, search, exportFor, reads,
        split, settle, aadFor, macOf, seal, open, knownMacs,
        // M5: the one portable file, its import, and the read of a store somebody shared.
        portableExport, importPortable, previewPortable, sharedList,
        // The store's own maintenance (server/memory/jobs.js) drives the store through these.
        ownersForJobs, scopesFor, embedMissing, reconcileScope, refreshProfile, profileFor, pruneReceipts,
    };
}

/**
 * The memory routes. A person's own Network token acts for themselves; a service token needs the capability and
 * names the person with `on_behalf_of`, but it may only search and read the profile of a granted scope (both
 * audited) and import suggestions. Every other route is person-only: a service gets 403 `capability.denied`.
 */
function memoryRouter({ memory, memoryImport = null, services = null, sharing = null, auth, config, clock = { now: () => Date.now() }, log = console, sendError }) {
    const r = express.Router();
    // Memory M3: an export zip is raw bytes (or one multipart form) and can be a few MB. The same route also takes
    // pasted text as JSON, which the app-level JSON parser has already read.
    const importBody = express.raw({
        type: ['multipart/form-data', 'application/zip', 'application/x-zip-compressed', 'application/octet-stream', 'text/plain'],
        limit: '25mb',
    });
    function guard(check) {
        return async function memoryGuard(req, res, next) {
            const ctx = req.ov;
            const token = bearer(req);
            if (!token) return http.sendProblem(res, 401, 'token.missing', { detail: 'a person token or a service token (audience openvibe.ai) is required', ctx });
            let service = { ok: false };
            try { service = await auth.verify(token); } catch (err) { service = { ok: false, code: 'token.invalid', reason: 'invalid token' }; }
            if (service.ok && !isAppClaims(service.claims)) {
                const decision = check(service.claims);
                if (!decision.allowed) return http.sendProblem(res, 403, decision.code || 'capability.denied', { detail: decision.reason || 'the capability is not granted', ctx });
                req.principal = { kind: 'service', sub: service.claims.sub, subject: principalSubject(service.claims.sub), cap: service.claims.cap, ns: service.claims.ns || [], jti: service.claims.jti, claims: service.claims };
                return next();
            }
            if (service.ok) return http.sendProblem(res, 403, 'capability.denied', { detail: 'app tokens are not accepted on this route', ctx });
            // A person's Network token: the same key and issuer, no principal type. The subject is subject_id (usr_).
            try {
                const claims = await verifyUserToken(token, {
                    ...(config.networkPublicKey ? { publicKey: config.networkPublicKey } : { jwks: config.networkJwksUrl }),
                    issuer: config.issuer,
                    audience: ['openvibe.network', 'openvibe.ai'],
                    now: clock.now(),
                    log,
                });
                const subject = SUBJECT_RE.test(String(claims.subject_id || '')) ? claims.subject_id : (SUBJECT_RE.test(String(claims.sub || '')) ? claims.sub : '');
                if (!subject) throw new AiError(401, 'token.invalid', 'the person token has no usr_ subject');
                req.principal = { kind: 'user', sub: claims.sub, subject: { type: 'user', id: subject }, claims };
                return next();
            } catch (err) {
                return http.sendProblem(res, err.status || 401, err.code || 'token.invalid', { detail: err.detail || 'invalid token', ctx });
            }
        };
    }
    const run = (fn) => async (req, res) => {
        try { res.set('Cache-Control', 'no-store').json(await fn(req)); } catch (err) { sendError(res, err, req.ov); }
    };
    /**
     * The person's own routes. A service with the read or write capability may only search and read the profile (the
     * audited agent reads) and import suggestions; it may not browse, patch or delete the person's memory. The guard
     * runs after `guard`, which has set req.principal.
     */
    function personOnly(req, res, next) {
        if (req.principal.kind === 'service') {
            return http.sendProblem(res, 403, 'capability.denied', { detail: "this route is for the person's own token", ctx: req.ov });
        }
        return next();
    }
    r.post('/api/v1/memory/items\\:batch', guard(WRITE_CAP), run(async (req) => await memory.batch(req, ownerOf(req))));
    r.get('/api/v1/memory/items', guard(READ_CAP), personOnly, run(async (req) => await memory.list(req, ownerOf(req))));
    r.get('/api/v1/memory/items/:id', guard(READ_CAP), personOnly, run(async (req) => await memory.get(req, ownerOf(req), req.params.id)));
    r.patch('/api/v1/memory/items/:id', guard(WRITE_CAP), personOnly, run(async (req) => await memory.patch(req, ownerOf(req), req.params.id)));
    r.delete('/api/v1/memory/items/:id', guard(WRITE_CAP), personOnly, run(async (req) => await memory.remove(req, ownerOf(req), req.params.id)));
    r.delete('/api/v1/memory/items', guard(WRITE_CAP), personOnly, run(async (req) => await memory.removeBySource(req, ownerOf(req))));
    // M4: an agent with ai.memory.read may read the profile of a scope its grant names. The profile is a summary of
    // that scope's active notes, so it is the same grant as search, and it is audited with the ids only.
    r.get('/api/v1/memory/profile', guard(READ_CAP), run(async (req) => await memory.profile(req, ownerOf(req))));
    // M2b: the person's own read log (who read their memory, and how much of it). Person-only, like the other
    // browsing routes: a service has no business in the person's audit.
    r.get('/api/v1/memory/reads', guard(READ_CAP), personOnly, run(async (req) => await memory.reads(req, ownerOf(req))));
    r.get('/api/v1/memory/search', guard(READ_CAP), run(async (req) => await memory.search(req, ownerOf(req))));
    // M3: the guided cloud import. Person-only: a service token cannot see a person's export, hold a draft or keep
    // what it finds. The preview stores only the sealed draft; the commit goes through the same batch as M2a.
    if (memoryImport) {
        r.get('/api/v1/memory/import/providers', guard(READ_CAP), personOnly, run(async () => memoryImport.providers()));
        r.post('/api/v1/memory/import/preview', guard(WRITE_CAP), personOnly, importBody, run(async (req) => await memoryImport.preview(req, ownerOf(req))));
        r.post('/api/v1/memory/import/:id/commit', guard(WRITE_CAP), personOnly, run(async (req) => await memoryImport.commit(req, ownerOf(req), req.params.id)));
        r.delete('/api/v1/memory/import/:id', guard(WRITE_CAP), personOnly, run(async (req) => await memoryImport.discard(ownerOf(req), req.params.id)));
    }
    // M2c: undo a merge, and settle a conflict. Both are the person's own: a service may only search and suggest.
    r.post('/api/v1/memory/items/:id/split', guard(WRITE_CAP), personOnly, run(async (req) => await memory.split(req, ownerOf(req), req.params.id)));
    r.post('/api/v1/memory/items/:id/settle', guard(WRITE_CAP), personOnly, run(async (req) => await memory.settle(req, ownerOf(req), req.params.id)));

    /* ── Memory M5: the memory services, the portable file and team sharing ───────────────────────────── */

    const unavailable = (what) => { throw new AiError(503, 'memory.services_unavailable', `${what} is not configured on this service`); };
    const subjectOf = (req) => req.principal.subject.id;

    r.get('/api/v1/memory/services', guard(READ_CAP), personOnly, run(async (req) => {
        if (!services) unavailable('the memory-service connections');
        return await services.list(subjectOf(req));
    }));
    r.put('/api/v1/memory/services/:provider', guard(WRITE_CAP), personOnly, run(async (req) => {
        if (!services) unavailable('the memory-service connections');
        return await services.put(subjectOf(req), String(req.params.provider), req.body);
    }));
    r.delete('/api/v1/memory/services/:provider', guard(WRITE_CAP), personOnly, run(async (req) => {
        if (!services) unavailable('the memory-service connections');
        return await services.remove(subjectOf(req), String(req.params.provider));
    }));
    r.post('/api/v1/memory/services/:provider/sync', guard(WRITE_CAP), personOnly, run(async (req) => {
        if (!services) unavailable('the memory-service connections');
        // Bytes the JSON parser did not read (text/plain, a form) would leave the body empty, which means "sync
        // everything": they are refused before the service is read.
        const bytes = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
        if (bytes && !req.is(['application/json', 'application/*+json'])) {
            throw new AiError(415, 'input.unsupported_media_type', 'send the sync body as application/json, or send no body');
        }
        return await services.sync(subjectOf(req), String(req.params.provider), req.body);
    }));

    // Discovery: read-only and opt-in per source. Only the services the person names are read, and nothing is written.
    r.get('/api/v1/memory/discover', guard(READ_CAP), personOnly, run(async (req) => {
        if (!services) unavailable('the memory-service connections');
        return await services.discover(subjectOf(req), req.query.sources);
    }));

    // The one portable file. Person-only: it is the person's own plaintext, decrypted for their own export.
    r.get('/api/v1/memory/export', guard(READ_CAP), personOnly, run(async (req) => await memory.portableExport(req, ownerOf(req))));
    r.post('/api/v1/memory/import\\:preview', guard(WRITE_CAP), personOnly, run(async (req) => await memory.previewPortable(req, ownerOf(req))));
    r.post('/api/v1/memory/import', guard(WRITE_CAP), personOnly, run(async (req) => await memory.importPortable(req, ownerOf(req))));

    // Team sharing: what is shared with the person, and one shared store's active notes (never through a search).
    const shareViewer = (req) => (req.principal.kind === 'user' ? { subject: { type: 'user', id: subjectOf(req) }, staff: false } : null);
    r.get('/api/v1/memory/shared', guard(READ_CAP), personOnly, run(async (req) => {
        if (!sharing) unavailable('memory sharing');
        return { stores: await sharing.sharedStores(shareViewer(req)) };
    }));
    r.get('/api/v1/memory/stores/:owner', guard(READ_CAP), personOnly, run(async (req) => {
        if (!sharing) unavailable('memory sharing');
        const owner = String(req.params.owner || '');
        if (!SUBJECT_RE.test(owner)) throw new AiError(404, 'memory.not_found', 'no such shared store');
        if (!await sharing.canView(shareViewer(req), owner)) throw new AiError(404, 'memory.not_found', 'no such shared store');
        const out = await memory.sharedList(`user:${owner}`, { scope: req.query.scope ? String(req.query.scope) : null });
        return { owner, ...out };
    }));

    // The owner is resolved after the guard has set the principal.
    function ownerOf(req) {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const supplied = body.on_behalf_of != null ? body.on_behalf_of : req.query && req.query.on_behalf_of;
        if (req.principal.kind === 'user') {
            if (supplied != null && supplied !== req.principal.subject.id) throw new AiError(403, 'capability.denied', 'a person token acts only for its own owner');
            return `user:${req.principal.subject.id}`;
        }
        const claimed = req.principal.claims.on_behalf_of;
        if (supplied != null && claimed != null && String(supplied) !== String(claimed)) throw new AiError(403, 'capability.denied', 'on_behalf_of does not match the token');
        const person = claimed != null ? claimed : supplied;
        if (person == null || !SUBJECT_RE.test(String(person))) throw new AiError(422, 'input.invalid', 'on_behalf_of must name a usr_ subject');
        return `user:${person}`;
    }
    return r;
}

module.exports = { createMemory, memoryRouter, PROFILE_INTERVAL_MS, PROFILE_ITEMS, SAME_MEANING, CONFLICT_MIN };
