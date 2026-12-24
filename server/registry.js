'use strict';
const { sceneTagOutputSchema } = require('./workflows/scene-tags');
/**
 * Registry: providers, models, routing profiles, prompt templates and workflow definitions,
 * plus the audit log every change writes to.
 *
 * Versioning: routes, templates and workflows are append-only per key. createXVersion() inserts
 * version n+1; the previous version stays readable forever so a run can always be traced to the
 * exact definition that produced it. The version a run uses is the newest one whose status is
 * 'active'. Lifecycle changes (deprecate, archive, disable) are status updates on one version,
 * audited, and never change its content.
 */
const { sha256, parseJson, iso, AiError, secretRefValid, providerSecret } = require('./util');
const schemas = require('./schemas');
const { provenance } = require('./providers/rate-cards');
const { memo: readMemo } = require('./read-memo');

const PROVIDER_KINDS = ['stub', 'openai', 'responses', 'anthropic', 'http', 'whisper', 'google-tts', 'gemini-tts', 'polly',
    'elevenlabs', 'fal', 'bfl', 'recraft', 'ideogram', 'cloudflare', 'replicate', 'stability', 'deepgram', 'voyage', 'machine-embed'];
const BILLING_PROFILES = ['metered', 'subscription', 'payg', 'free', 'byok'];
// AI Exchange D3: who may resell this offer's capacity. Defaults to UNVERIFIED (migrations/0024).
const PROVIDER_ACCESS = ['OWN_DEPLOYMENT', 'AUTHORIZED_WHOLESALE', 'CUSTOMER_BYOK', 'RESTRICTED', 'UNVERIFIED'];
const FEATURES = ['chat', 'complete', 'messages', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'embed', 'vision', 'json', 'tools', 'transcribe', 'image', 'video', 'speech', 'speak', 'rerank', 'web-search', 'image-search', 'embed_image'];
const LIFECYCLE = ['draft', 'active', 'deprecated', 'archived'];
const KEY_RE = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)*$/;
const flag = (v) => v === true || v === 1 || /^(1|true|yes|on)$/i.test(String(v == null ? '' : v));
/** Stable JSON for comparing decoded rows (object key order is not meaningful). */
function stable(value) {
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
    return JSON.stringify(value === undefined ? null : value);
}
async function lockTable(db, table) {
    if (!/^[a-z_]+$/.test(table)) throw new Error('bad table');
    await db.prepare(`LOCK TABLE ${table} IN SHARE ROW EXCLUSIVE MODE`).run();
}

function createRegistry(db, { clock = { now: () => Date.now() }, env = process.env } = {}) {
    const now = () => iso(clock.now());

    // ── Audit ──────────────────────────────────────────────
    const insAudit = db.prepare('INSERT INTO audit_log (at, actor, action, target_type, target_id, trace_id, metadata) VALUES (?, ?, ?, ?, ?, ?, ?)');
    async function audit(actor, action, targetType, targetId, { trace = null, metadata = {} } = {}) {
        await insAudit.run(now(), actor || 'system', action, targetType || null, targetId == null ? null : String(targetId), trace, JSON.stringify(metadata || {}));
    }
    async function listAudit({ action, targetType, targetId, limit = 100, before } = {}) {
        const where = [];
        const args = [];
        if (action) { where.push('action = ?'); args.push(action); }
        if (targetType) { where.push('target_type = ?'); args.push(targetType); }
        if (targetId) { where.push('target_id = ?'); args.push(String(targetId)); }
        if (before) { where.push('id < ?'); args.push(Number(before)); }
        const rows = await db.prepare(`SELECT * FROM audit_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, Math.min(500, limit));
        return rows.map(r => ({ ...r, metadata: parseJson(r.metadata, {}) }));
    }

    // ── Providers ──────────────────────────────────────────
    function decodeProvider(r) {
        if (!r) return null;
        return {
            key: r.key, display_name: r.display_name, kind: r.kind, status: r.status, base_url: r.base_url,
            auth_mode: r.auth_mode, secret_ref: r.secret_ref, default_model: r.default_model,
            capabilities: parseJson(r.capabilities, []), timeout_ms: r.timeout_ms, priority: r.priority,
            // The billing profile and shared pool (migrations/0008): exposed on every provider response; pool_key
            // is a name, never a secret value.
            billing_profile: r.billing_profile || 'metered', pool_key: r.pool_key == null ? null : r.pool_key,
            provider_access: r.provider_access || 'UNVERIFIED',
            metadata: parseJson(r.metadata, {}), origin: r.origin, created_at: r.created_at, updated_at: r.updated_at,
        };
    }
    // Within one candidates() planning pass the same provider/model rows are read for every
    // candidate, several times over (server/read-memo.js): serve those re-reads from the pass's
    // memo, as clones so a caller mutating its row cannot poison the next candidate's. Upserts
    // below delete their entry, and dispatch-time reads outside a planning pass are never memoized.
    const cloneRow = (r) => (r == null ? r : structuredClone(r));
    async function getProvider(key) {
        const m = readMemo(); const k = `provider:${key}`;
        if (m && m.has(k)) return cloneRow(m.get(k));
        const row = decodeProvider(await db.prepare('SELECT * FROM providers WHERE key = ?').get(key));
        if (m) m.set(k, cloneRow(row));
        return row;
    }
    async function listProviders() {
        const m = readMemo();
        if (m && m.has('providers:list')) return m.get('providers:list').map(cloneRow);
        const rows = (await db.prepare('SELECT * FROM providers ORDER BY priority, key').all()).map(decodeProvider);
        if (m) { m.set('providers:list', rows.map(cloneRow)); for (const r of rows) m.set(`provider:${r.key}`, cloneRow(r)); }
        return rows;
    }

    /** Public view: the secret reference name and whether it resolves — never the value. */
    function publicProvider(p, health) {
        if (!p) return null;
        const hasSecret = p.auth_mode === 'none' ? null : Boolean(providerSecret(p, env));
        return { ...p, credentials: hasSecret === null ? 'not_required' : hasSecret ? 'configured' : 'missing', health: health || null };
    }

    function checkProvider(p) {
        if (!KEY_RE.test(p.key || '')) throw new AiError(422, 'ai.invalid', 'provider key must be lowercase dotted/dashed');
        if (!PROVIDER_KINDS.includes(p.kind)) throw new AiError(422, 'ai.invalid', `provider kind must be one of ${PROVIDER_KINDS.join(', ')}`);
        if (!['active', 'disabled'].includes(p.status)) throw new AiError(422, 'ai.invalid', 'provider status must be active or disabled');
        if (!['none', 'bearer', 'x-api-key'].includes(p.auth_mode)) throw new AiError(422, 'ai.invalid', 'auth_mode must be none, bearer or x-api-key');
        if (!secretRefValid(p.secret_ref)) throw new AiError(422, 'ai.invalid', "secret_ref must be 'env:NAME' or 'vault:<provider key>' (a reference, never a secret value)");
        if (p.base_url && !/^https?:\/\/[^\s]+$/i.test(p.base_url)) throw new AiError(422, 'ai.invalid', 'base_url must be an http(s) URL');
        if (!BILLING_PROFILES.includes(p.billing_profile)) throw new AiError(422, 'ai.invalid', `billing_profile must be one of ${BILLING_PROFILES.join(', ')}`);
        if (!PROVIDER_ACCESS.includes(p.provider_access)) throw new AiError(422, 'ai.invalid', `provider_access must be one of ${PROVIDER_ACCESS.join(', ')}`);
        // metadata.billing_profile only seeds the column (upsertProvider), but it is refused here too so an
        // unknown value can never be stored as an inert, silently-ignored profile.
        if (p.metadata && p.metadata.billing_profile !== undefined && !BILLING_PROFILES.includes(p.metadata.billing_profile))
            throw new AiError(422, 'ai.invalid', `metadata.billing_profile must be one of ${BILLING_PROFILES.join(', ')}`);
        // The shared subscription pool is a name, never a secret: the same shape as a provider key.
        if (p.pool_key != null && (typeof p.pool_key !== 'string' || !KEY_RE.test(p.pool_key)))
            throw new AiError(422, 'ai.invalid', 'pool_key must be a lowercase dotted/dashed name');
        if (!Array.isArray(p.capabilities) || p.capabilities.some(f => !FEATURES.includes(f))) throw new AiError(422, 'ai.invalid', `capabilities must be a subset of ${FEATURES.join(', ')}`);
    }

    async function upsertProvider(input, { actor = 'system', origin = 'admin', trace = null } = {}) {
        const prev = await getProvider(input.key);
        const p = {
            key: input.key,
            display_name: input.display_name || (prev && prev.display_name) || input.key,
            kind: input.kind || (prev && prev.kind),
            status: input.status || (prev && prev.status) || 'active',
            base_url: input.base_url !== undefined ? (input.base_url || null) : (prev ? prev.base_url : null),
            auth_mode: input.auth_mode || (prev && prev.auth_mode) || 'none',
            secret_ref: input.secret_ref !== undefined ? (input.secret_ref || null) : (prev ? prev.secret_ref : null),
            default_model: input.default_model !== undefined ? (input.default_model || null) : (prev ? prev.default_model : null),
            capabilities: input.capabilities || (prev && prev.capabilities) || [],
            timeout_ms: Number.isFinite(Number(input.timeout_ms)) ? Math.max(1000, Math.min(600000, Number(input.timeout_ms))) : (prev ? prev.timeout_ms : 30000),
            priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : (prev ? prev.priority : 100),
            // The providers.billing_profile column is the profile the router reads (server/providers/index.js).
            // metadata.billing_profile only seeds it when the row is created; once the column exists it wins, so
            // a later metadata edit can never silently re-route the provider.
            billing_profile: input.billing_profile || (prev && prev.billing_profile) || (input.metadata && input.metadata.billing_profile) || 'metered',
            pool_key: input.pool_key !== undefined ? (input.pool_key || null) : (prev ? prev.pool_key : null),
            // The offer's commercial access (D3): set on the record, never inferred from its billing profile.
            provider_access: input.provider_access || (prev && prev.provider_access) || 'UNVERIFIED',
            metadata: input.metadata || (prev && prev.metadata) || {},
        };
        checkProvider(p);
        const t = now();
        await db.prepare(`INSERT INTO providers (key, display_name, kind, status, base_url, auth_mode, secret_ref, default_model, capabilities, timeout_ms, priority, billing_profile, pool_key, provider_access, metadata, origin, created_at, updated_at)
            VALUES (@key, @display_name, @kind, @status, @base_url, @auth_mode, @secret_ref, @default_model, @capabilities, @timeout_ms, @priority, @billing_profile, @pool_key, @provider_access, @metadata, @origin, @t, @t)
            ON CONFLICT(key) DO UPDATE SET display_name = excluded.display_name, kind = excluded.kind, status = excluded.status, base_url = excluded.base_url,
              auth_mode = excluded.auth_mode, secret_ref = excluded.secret_ref, default_model = excluded.default_model, capabilities = excluded.capabilities,
              timeout_ms = excluded.timeout_ms, priority = excluded.priority, billing_profile = excluded.billing_profile, pool_key = excluded.pool_key,
              provider_access = excluded.provider_access, metadata = excluded.metadata, origin = excluded.origin, updated_at = excluded.updated_at`)
            .run({ ...p, capabilities: JSON.stringify(p.capabilities), metadata: JSON.stringify(p.metadata), origin, t });
        { const m = readMemo(); if (m) { m.delete(`provider:${p.key}`); m.delete('providers:list'); } }
        await audit(actor, prev ? 'provider.update' : 'provider.create', 'provider', p.key, { trace, metadata: { kind: p.kind, status: p.status, base_url: p.base_url, secret_ref: p.secret_ref, origin,
            provider_access: p.provider_access, priority: p.priority, markup_percent: Number(p.metadata && p.metadata.markup_percent) || 0, uncensored: Boolean(p.metadata && p.metadata.uncensored) } });
        return await getProvider(p.key);
    }

    // ── Models ─────────────────────────────────────────────
    function decodeModel(r) {
        if (!r) return null;
        return {
            provider_key: r.provider_key, model_key: r.model_key, display_name: r.display_name, type: r.type, status: r.status,
            context_window: r.context_window, max_output: r.max_output,
            // The price and its platform.rate-card@1 terms (migrations/0004); a NULL date or source is unknown, never filled in.
            cost: { in_per_mtok: r.cost_in_per_mtok, out_per_mtok: r.cost_out_per_mtok, cached_per_mtok: r.cost_cached_per_mtok,
                // The cache write price is optional (L40): it is only in the shape once somebody typed it.
                ...(r.cost_cache_write_per_mtok == null ? {} : { cache_write_per_mtok: r.cost_cache_write_per_mtok }),
                free_allowance: r.free_allowance == null ? 0 : Number(r.free_allowance), reset_period: r.reset_period || 'month',
                effective_from: r.effective_from ?? null, source: r.source ?? null, verified_at: r.verified_at ?? null },
            supports: { json: !!r.supports_json, tools: !!r.supports_tools, streaming: !!r.supports_streaming, vision: !!r.supports_vision },
            metadata: parseJson(r.metadata, {}), created_at: r.created_at, updated_at: r.updated_at,
        };
    }
    async function getModel(providerKey, modelKey) {
        const m = readMemo(); const k = `model:${providerKey}\0${modelKey}`;
        if (m && m.has(k)) return cloneRow(m.get(k));
        const row = decodeModel(await db.prepare('SELECT * FROM models WHERE provider_key = ? AND model_key = ?').get(providerKey, modelKey));
        if (m) m.set(k, cloneRow(row));
        return row;
    }
    async function listModels({ provider } = {}) {
        const m = readMemo(); const lk = `models:${provider || '*'}`;
        if (m && m.has(lk)) return m.get(lk).map(cloneRow);
        const rows = provider ? await db.prepare('SELECT * FROM models WHERE provider_key = ? ORDER BY model_key').all(provider) : await db.prepare('SELECT * FROM models ORDER BY provider_key, model_key').all();
        const decoded = rows.map(decodeModel);
        if (m) { m.set(lk, decoded.map(cloneRow)); for (const r of decoded) m.set(`model:${r.provider_key}\0${r.model_key}`, cloneRow(r)); }
        return decoded;
    }
    /** How many models each provider has, counted in the database rather than by reading every model row. */
    async function modelCounts() {
        const rows = await db.prepare('SELECT provider_key, COUNT(*) AS n FROM models GROUP BY provider_key ORDER BY provider_key').all();
        return (rows || []).map((r) => ({ provider_key: r.provider_key, count: Number(r.n) || 0 }));
    }
    /**
     * One page of one provider's models, ranked and cut in the database (the console's Models read,
     * server/console/models-page.js): only the page's rows are read and decoded, however many models the provider has.
     *
     * Rank, as Exchange shows it: 0 a price waits for the owner, 1 not routed, 2 live; ties in model_key order (the
     * registry's order, unique per provider), so every page of the same read is stable and no row repeats or drops.
     * "Not routed" is the model's own gates of server/exchange/offers.js routeOf (switched off, gone from the provider's
     * list, a kind not offered, no in or out price after the owner's override) or `open: false` when the provider's own
     * gates close every model. `waiting: true` counts every pending price change of each model (never a capped list);
     * false leaves the waiting rank out and `pending` null (unknown). `q` matches the name or key, ASCII case-insensitive.
     * `closedOf(model)`: whether routeOf leaves the model off the route, asked only of the rows the SQL cannot rank alike.
     * → { rows: [{ model, pending }], total (the provider's models), found (those matching q), page, pages }
     */
    async function modelPage({ provider, q = '', page = 1, perPage, open = false, kinds = [], waiting = false, closedOf = null } = {}) {
        const limit = Math.max(1, Math.floor(Number(perPage)) || 1);
        const needle = String(q || '').replace(/[A-Z]/g, (c) => c.toLowerCase());
        const like = `%${needle.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        const match = needle ? `(LOWER(COALESCE(m.display_name, '')) LIKE ? ESCAPE '\\' OR LOWER(m.model_key) LIKE ? ESCAPE '\\')` : 'TRUE';
        const matchArgs = needle ? [like, like] : [];
        const counted = await db.prepare(`SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE ${match}) AS found FROM models m WHERE m.provider_key = ?`)
            .get(...matchArgs, provider);
        const total = Number(counted && counted.total) || 0;
        const found = Number(counted && counted.found) || 0;
        const pages = Math.max(1, Math.ceil(found / limit));
        const at = Math.min(pages, Math.max(1, Math.floor(Number(page)) || 1));
        if (!found) return { rows: [], total, found, page: at, pages };
        // The metadata is JSON text, parsed once per row. A row whose text is not a JSON object has no override and no
        // missing_since (as decodeModel reads it). Text jsonb cannot hold although JSON.parse reads it (a \u0000 or a lone
        // surrogate escape, e.g. an override reason cut through an emoji) is '{}' here, never an error for the whole page.
        const parsed = `CROSS JOIN LATERAL (SELECT CASE WHEN m.metadata IS JSON OBJECT AND pg_input_is_valid(m.metadata, 'jsonb')
            THEN m.metadata::jsonb ELSE '{}'::jsonb END AS md) x`;
        const override = (field) => `(CASE WHEN jsonb_typeof(x.md -> 'owner_override' -> 'cost') = 'object' THEN x.md -> 'owner_override' -> 'cost' -> '${field}' END)`;
        const priced = (field) => `COALESCE(${override(field)}, to_jsonb(m.cost_${field}))`;
        const known = (field) => `(CASE WHEN jsonb_typeof(${priced(field)}) = 'number' THEN (${priced(field)} #>> '{}')::numeric >= 0 ELSE FALSE END)`;
        // A number JSON.parse rounds (past a double's range, or to zero) reads differently in JS than in numeric.
        const rounded = (v) => `(CASE WHEN jsonb_typeof(${v}) = 'number'
            THEN ABS((${v} #>> '{}')::numeric) >= 1e300 OR (ABS((${v} #>> '{}')::numeric) < 1e-300 AND (${v} #>> '{}')::numeric <> 0) ELSE FALSE END)`;
        const oddPrice = (field) => `(COALESCE(jsonb_typeof(${override(field)}) NOT IN ('number', 'null'), FALSE) OR ${rounded(override(field))})`;
        // The rows this SQL would not rank the way offers.routeOf does: metadata only JSON.parse reads, a price the router
        // reads with Number() (a string, a boolean, …), a numeric missing_since, a number JSON.parse rounds. closedOf (the
        // route itself) ranks them; there are none in a catalogue written through the API's own coercions.
        const odd = `((m.metadata IS JSON OBJECT AND NOT pg_input_is_valid(m.metadata, 'jsonb'))
            OR COALESCE(jsonb_typeof(x.md -> 'missing_since') = 'number', FALSE)
            OR ${oddPrice('in_per_mtok')} OR ${oddPrice('out_per_mtok')})`;
        const byRoute = { closed: [], live: [] };
        if (typeof closedOf === 'function') {
            for (const r of await db.prepare(`SELECT m.* FROM models m ${parsed} WHERE m.provider_key = ? AND ${match} AND ${odd}`).all(provider, ...matchArgs)) {
                const model = decodeModel(r);
                byRoute[closedOf(model) ? 'closed' : 'live'].push(model.model_key);
            }
        }
        const kindList = kinds.length ? kinds.map(() => '?').join(', ') : 'NULL';
        const closed = `(${open ? 'FALSE' : 'TRUE'} OR m.status <> 'active'
            OR COALESCE(x.md -> 'missing_since', 'null'::jsonb) NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb)
            OR COALESCE(NULLIF(m.type, ''), 'chat') NOT IN (${kindList})
            OR NOT ${known('in_per_mtok')} OR NOT ${known('out_per_mtok')})`;
        const routed = (keys, rank) => (keys.length ? `WHEN m.model_key IN (SELECT jsonb_array_elements_text(?::jsonb)) THEN ${rank} ` : '');
        const routedArgs = [byRoute.closed, byRoute.live].filter((keys) => keys.length).map((keys) => JSON.stringify(keys));
        const join = waiting
            ? `LEFT JOIN (SELECT model_key, COUNT(*) AS n FROM price_changes WHERE status = 'pending' AND provider_key = ? GROUP BY model_key) w ON w.model_key = m.model_key`
            : '';
        const rows = await db.prepare(`SELECT m.*, ${waiting ? 'COALESCE(w.n, 0)' : 'NULL'} AS pending_n FROM models m ${join} ${parsed}
            WHERE m.provider_key = ? AND ${match}
            ORDER BY CASE WHEN ${waiting ? 'COALESCE(w.n, 0) > 0' : 'FALSE'} THEN 0 ${routed(byRoute.closed, 1)}${routed(byRoute.live, 2)}WHEN ${closed} THEN 1 ELSE 2 END, m.model_key
            LIMIT ? OFFSET ?`).all(...(waiting ? [provider] : []), provider, ...matchArgs, ...routedArgs, ...kinds, limit, (at - 1) * limit);
        return { rows: (rows || []).map((r) => ({ model: decodeModel(r), pending: waiting ? Number(r.pending_n) || 0 : null })), total, found, page: at, pages };
    }
    async function upsertModel(input, { actor = 'system', trace = null } = {}) {
        if (!await getProvider(input.provider_key)) throw new AiError(404, 'ai.not_found', `no provider ${input.provider_key}`);
        if (!input.model_key || String(input.model_key).length > 200) throw new AiError(422, 'ai.invalid', 'model_key required');
        const prev = await getModel(input.provider_key, input.model_key);
        const type = input.type || (prev && prev.type) || 'chat';
        if (!['chat', 'vision', 'embedding', 'stt', 'image', 'video', 'speech', 'rerank'].includes(type)) throw new AiError(422, 'ai.invalid', 'model type must be chat, vision, embedding, stt, image, video, speech or rerank');
        const status = input.status || (prev && prev.status) || 'active';
        if (!['active', 'disabled'].includes(status)) throw new AiError(422, 'ai.invalid', 'model status must be active or disabled');
        // A new cost replaces the old one whole: new prices never inherit the old ones' source or verification date.
        const cost = input.cost || (prev && prev.cost) || {};
        const terms = provenance(cost);
        for (const f of ['effective_from', 'source', 'verified_at', 'free_allowance', 'reset_period']) {
            if (cost[f] != null && !(f in terms)) throw new AiError(422, 'ai.invalid', `cost.${f} is not a valid platform.rate-card@1 ${f}`);
        }
        const sup = input.supports || (prev && prev.supports) || {};
        const t = now();
        await db.prepare(`INSERT INTO models (provider_key, model_key, display_name, type, status, context_window, max_output, cost_in_per_mtok, cost_out_per_mtok, cost_cached_per_mtok,
                cost_cache_write_per_mtok, free_allowance, reset_period, effective_from, source, verified_at,
                supports_json, supports_tools, supports_streaming, supports_vision, metadata, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(provider_key, model_key) DO UPDATE SET display_name = excluded.display_name, type = excluded.type, status = excluded.status,
              context_window = excluded.context_window, max_output = excluded.max_output, cost_in_per_mtok = excluded.cost_in_per_mtok,
              cost_out_per_mtok = excluded.cost_out_per_mtok, cost_cached_per_mtok = excluded.cost_cached_per_mtok,
              cost_cache_write_per_mtok = excluded.cost_cache_write_per_mtok,
              free_allowance = excluded.free_allowance, reset_period = excluded.reset_period, effective_from = excluded.effective_from,
              source = excluded.source, verified_at = excluded.verified_at, supports_json = excluded.supports_json,
              supports_tools = excluded.supports_tools, supports_streaming = excluded.supports_streaming, supports_vision = excluded.supports_vision,
              metadata = excluded.metadata, updated_at = excluded.updated_at`)
            .run(input.provider_key, input.model_key, input.display_name || (prev && prev.display_name) || input.model_key, type, status,
                input.context_window ?? (prev && prev.context_window) ?? null, input.max_output ?? (prev && prev.max_output) ?? null,
                cost.in_per_mtok ?? null, cost.out_per_mtok ?? null, cost.cached_per_mtok ?? null, cost.cache_write_per_mtok ?? null,
                terms.free_allowance ?? 0, terms.reset_period || 'month', terms.effective_from || null, terms.source || null, terms.verified_at || null,
                sup.json === false ? 0 : 1, sup.tools ? 1 : 0, sup.streaming ? 1 : 0, sup.vision ? 1 : 0,
                JSON.stringify(input.metadata || (prev && prev.metadata) || {}), t, t);
        { const m = readMemo(); if (m) { m.delete(`model:${input.provider_key}\0${input.model_key}`); m.delete(`models:${input.provider_key}`); m.delete('models:*'); } }
        await audit(actor, prev ? 'model.update' : 'model.create', 'model', `${input.provider_key}/${input.model_key}`, { trace, metadata: { status, type,
            owner_override_reason: input.metadata && input.metadata.owner_override && input.metadata.owner_override.reason || null } });
        return await getModel(input.provider_key, input.model_key);
    }

    // ── Versioned records (routes, templates, workflows) ───
    async function nextVersion(table, key) {
        const r = await db.prepare(`SELECT MAX(version) AS v FROM ${table} WHERE key = ?`).get(key);
        return (r && r.v ? r.v : 0) + 1;
    }
    async function latestAny(table, key) {
        return await db.prepare(`SELECT * FROM ${table} WHERE key = ? ORDER BY version DESC LIMIT 1`).get(key);
    }
    async function latestActive(table, key) {
        return await db.prepare(`SELECT * FROM ${table} WHERE key = ? AND status = 'active' ORDER BY version DESC LIMIT 1`).get(key);
    }
    // Seed passes compare every code-defined route/template/workflow with its latest row: load each table's latest
    // rows once for the process (updated by this registry's own writes) instead of one SELECT per key per boot.
    const seedLatest = { routes: null, templates: null, workflows: null };
    async function seedMap(table, decode) {
        if (!seedLatest[table]) {
            const rows = await db.prepare(`SELECT r.* FROM ${table} r JOIN (SELECT key, MAX(version) v FROM ${table} GROUP BY key) m ON m.key = r.key AND m.v = r.version`).all();
            seedLatest[table] = { decode, map: new Map(rows.map((r) => [r.key, decode(r)])) };
        }
        return seedLatest[table].map;
    }
    function rememberSeed(table, row) {
        if (row && seedLatest[table] && seedLatest[table].decode) seedLatest[table].map.set(row.key, row);
    }

    // Routes
    function decodeRoute(r) {
        if (!r) return null;
        return {
            key: r.key, version: r.version, status: r.status, primary: { provider: r.primary_provider, model: r.primary_model },
            fallbacks: parseJson(r.fallbacks, []), options: parseJson(r.options, {}), max_output_tokens: r.max_output_tokens,
            response_format: r.response_format, timeout_ms: r.timeout_ms, alias_of: r.alias_of,
            capability: r.capability || null, constraints: parseJson(r.constraints, {}), pinned: parseJson(r.pinned, []),
            // BENCH-11: a route's opt-in to Bench's measured outcomes, and the board it reads (null = infer).
            learn_from_bench: Boolean(r.learn_from_bench), bench_kind: r.bench_kind || null, bench_category: r.bench_category || null,
            created_by: r.created_by, created_at: r.created_at,
        };
    }
    const routeContent = (r) => sha256({ p: r.primary, f: r.fallbacks, o: r.options, m: r.max_output_tokens, rf: r.response_format, t: r.timeout_ms, a: r.alias_of, s: r.status, c: r.capability || null, x: r.constraints || {}, pi: r.pinned || [], b: Boolean(r.learn_from_bench), bk: r.bench_kind || null, bc: r.bench_category || null });
    async function createRouteVersionUnlocked(key, input, { actor = 'system', trace = null } = {}) {
        if (!KEY_RE.test(key || '')) throw new AiError(422, 'ai.invalid', 'route key must be lowercase dotted');
        const prev = decodeRoute(await latestAny('routes', key));
        const r = {
            primary: input.primary || (prev && prev.primary),
            fallbacks: input.fallbacks !== undefined ? input.fallbacks : (prev ? prev.fallbacks : []),
            // A pool route names a capability; sending a version without one is a deliberate pin (an admin edit
            // that states primary/fallbacks), so capability is taken from the input only, never inherited.
            capability: input.capability !== undefined ? (input.capability || null) : (prev && prev.capability && input.primary === undefined ? prev.capability : null),
            constraints: input.constraints !== undefined ? input.constraints : ((input.primary === undefined && prev) ? prev.constraints : {}),
            pinned: input.pinned !== undefined ? input.pinned : ((input.primary === undefined && prev) ? prev.pinned : []),
            options: input.options !== undefined ? input.options : (prev ? prev.options : {}),
            max_output_tokens: input.max_output_tokens !== undefined ? input.max_output_tokens : (prev ? prev.max_output_tokens : null),
            response_format: input.response_format || (prev && prev.response_format) || 'text',
            timeout_ms: input.timeout_ms !== undefined ? input.timeout_ms : (prev ? prev.timeout_ms : null),
            alias_of: input.alias_of !== undefined ? input.alias_of : (prev ? prev.alias_of : null),
            // BENCH-11: off unless the route opts in; an edit that omits these keeps the previous version's choice.
            learn_from_bench: input.learn_from_bench !== undefined ? flag(input.learn_from_bench) : Boolean(prev && prev.learn_from_bench),
            bench_kind: input.bench_kind !== undefined ? (String(input.bench_kind || '').trim() || null) : (prev ? prev.bench_kind : null),
            bench_category: input.bench_category !== undefined ? (String(input.bench_category || '').trim() || null) : (prev ? prev.bench_category : null),
            status: input.status || 'active',
        };
        if (r.capability && !FEATURES.includes(r.capability)) throw new AiError(422, 'ai.invalid', `route capability must be one of ${FEATURES.join(', ')}`);
        if (r.bench_kind && !KEY_RE.test(r.bench_kind)) throw new AiError(422, 'ai.invalid', 'bench_kind must be a lowercase dotted Bench kind id (e.g. chat.reply)');
        if (r.bench_category && r.bench_category.length > 100) throw new AiError(422, 'ai.invalid', 'bench_category must be at most 100 characters');
        if (!r.alias_of && !r.capability) {
            if (!r.primary || !r.primary.provider) throw new AiError(422, 'ai.invalid', 'route needs primary.provider or a capability');
            for (const c of [r.primary, ...(r.fallbacks || [])]) {
                if (!c || !await getProvider(c.provider)) throw new AiError(422, 'ai.invalid', `route references unknown provider ${c && c.provider}`);
            }
        } else if (r.alias_of && !(seedLatest.routes && seedLatest.routes.map.get(r.alias_of)) && !await latestAny('routes', r.alias_of)) throw new AiError(422, 'ai.invalid', `alias target ${r.alias_of} does not exist`);
        for (const c of r.pinned || []) {
            if (!c || !await getProvider(c.provider)) throw new AiError(422, 'ai.invalid', `pinned candidate references unknown provider ${c && c.provider}`);
        }
        if (!Array.isArray(r.fallbacks)) throw new AiError(422, 'ai.invalid', 'fallbacks must be an array');
        if (r.constraints && typeof r.constraints !== 'object') throw new AiError(422, 'ai.invalid', 'constraints must be an object');
        if (r.constraints && r.constraints.provider_scope !== undefined && !['local', 'paid'].includes(r.constraints.provider_scope))
            throw new AiError(422, 'ai.invalid', 'constraints.provider_scope must be local or paid');
        if (!['text', 'json'].includes(r.response_format)) throw new AiError(422, 'ai.invalid', 'response_format must be text or json');
        if (!['active', 'disabled'].includes(r.status)) throw new AiError(422, 'ai.invalid', 'route status must be active or disabled');
        const version = await nextVersion('routes', key);
        const primaryProvider = r.alias_of ? ((r.primary && r.primary.provider) || 'stub')
            : (r.primary && r.primary.provider) || ((r.pinned && r.pinned[0] && r.pinned[0].provider) || 'stub');
        await db.prepare(`INSERT INTO routes (key, version, status, primary_provider, primary_model, fallbacks, options, max_output_tokens, response_format, timeout_ms, alias_of, capability, constraints, pinned, learn_from_bench, bench_kind, bench_category, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(key, version, r.status, primaryProvider, (r.primary && r.primary.model) || null,
                JSON.stringify(r.fallbacks || []), JSON.stringify(r.options || {}), r.max_output_tokens, r.response_format, r.timeout_ms, r.alias_of,
                r.capability || null, JSON.stringify(r.constraints || {}), JSON.stringify(r.pinned || []),
                r.learn_from_bench ? 1 : 0, r.bench_kind, r.bench_category, actor, now());
        await audit(actor, 'route.version', 'route', key, { trace, metadata: { version, previous: prev ? prev.version : null, status: r.status, alias_of: r.alias_of, capability: r.capability || null } });
        const created = await getRoute(key, version);
        rememberSeed('routes', created);
        return created;
    }
    async function getRoute(key, version) {
        return decodeRoute(version ? await db.prepare('SELECT * FROM routes WHERE key = ? AND version = ?').get(key, version) : await latestAny('routes', key));
    }
    /** The route a run uses: newest version, which must be active; aliases are followed (max 3 hops). */
    async function resolveRoute(key) {
        let k = key;
        for (let hop = 0; hop < 4; hop++) {
            const r = decodeRoute(await latestAny('routes', k));
            if (!r) return null;
            if (r.status !== 'active') return { ...r, disabled: true };
            if (!r.alias_of) return r;
            k = r.alias_of;
        }
        return null;
    }
    async function listRoutes({ history = false } = {}) {
        const rows = history ? await db.prepare('SELECT * FROM routes ORDER BY key, version').all()
            : await db.prepare('SELECT r.* FROM routes r JOIN (SELECT key, MAX(version) v FROM routes GROUP BY key) m ON m.key = r.key AND m.v = r.version ORDER BY r.key').all();
        return rows.map(decodeRoute);
    }

    // Templates
    function decodeTemplate(r) {
        if (!r) return null;
        return {
            key: r.key, version: r.version, name: r.name, description: r.description,
            input_schema: parseJson(r.input_schema, {}), output_schema: parseJson(r.output_schema, {}),
            system_prompt: r.system_prompt, user_prompt: r.user_prompt, default_route: r.default_route,
            owner: r.owner, visibility: r.visibility, status: r.status, metadata: parseJson(r.metadata, {}),
            created_by: r.created_by, created_at: r.created_at,
        };
    }
    const templateContent = (t) => sha256({ n: t.name, d: t.description, i: t.input_schema, o: t.output_schema, s: t.system_prompt, u: t.user_prompt, r: t.default_route, v: t.visibility, m: t.metadata });
    async function createTemplateVersionUnlocked(key, input, { actor = 'system', trace = null } = {}) {
        if (!KEY_RE.test(key || '')) throw new AiError(422, 'ai.invalid', 'template key must be lowercase dotted');
        const prev = decodeTemplate(await latestAny('templates', key));
        const t = {
            name: input.name || (prev && prev.name) || key,
            description: input.description !== undefined ? input.description : (prev ? prev.description : null),
            input_schema: input.input_schema || (prev && prev.input_schema) || { type: 'object' },
            output_schema: input.output_schema || (prev && prev.output_schema) || {},
            system_prompt: input.system_prompt !== undefined ? String(input.system_prompt) : (prev ? prev.system_prompt : ''),
            user_prompt: input.user_prompt !== undefined ? String(input.user_prompt) : (prev ? prev.user_prompt : ''),
            default_route: input.default_route !== undefined ? input.default_route : (prev ? prev.default_route : null),
            owner: input.owner || (prev && prev.owner) || 'ai',
            visibility: input.visibility || (prev && prev.visibility) || 'internal',
            status: input.status || 'active',
            metadata: input.metadata || (prev && prev.metadata) || {},
        };
        schemas.assertSchema(t.input_schema, 'input_schema');
        schemas.assertSchema(t.output_schema, 'output_schema');
        if (!LIFECYCLE.includes(t.status)) throw new AiError(422, 'ai.invalid', `template status must be one of ${LIFECYCLE.join(', ')}`);
        if (!['public', 'first-party', 'internal'].includes(t.visibility)) throw new AiError(422, 'ai.invalid', 'visibility must be public, first-party or internal');
        const version = await nextVersion('templates', key);
        await db.prepare(`INSERT INTO templates (key, version, name, description, input_schema, output_schema, system_prompt, user_prompt, default_route, owner, visibility, status, metadata, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(key, version, t.name, t.description, JSON.stringify(t.input_schema), JSON.stringify(t.output_schema), t.system_prompt, t.user_prompt,
                t.default_route, t.owner, t.visibility, t.status, JSON.stringify(t.metadata), actor, now());
        await audit(actor, 'template.version', 'template', key, { trace, metadata: { version, previous: prev ? prev.version : null, status: t.status, content_hash: templateContent(t) } });
        const created = await getTemplate(key, version);
        rememberSeed('templates', created);
        return created;
    }
    async function getTemplate(key, version) {
        return decodeTemplate(version ? await db.prepare('SELECT * FROM templates WHERE key = ? AND version = ?').get(key, version) : await latestAny('templates', key));
    }
    async function activeTemplate(key) { return decodeTemplate(await latestActive('templates', key)); }
    async function listTemplates({ history = false } = {}) {
        const rows = history ? await db.prepare('SELECT * FROM templates ORDER BY key, version').all()
            : await db.prepare('SELECT t.* FROM templates t JOIN (SELECT key, MAX(version) v FROM templates GROUP BY key) m ON m.key = t.key AND m.v = t.version ORDER BY t.key').all();
        return rows.map(decodeTemplate);
    }

    // Workflows
    function decodeWorkflow(r) {
        if (!r) return null;
        const steps = parseJson(r.steps, []);
        return {
            key: r.key, version: r.version, name: r.name, description: r.description, namespace: r.namespace,
            input_schema: parseJson(r.input_schema, {}), output_schema: sceneTagOutputSchema(r.key, steps, parseJson(r.output_schema, {})),
            steps, default_route: r.default_route, cache_mode: r.cache_mode, cache_ttl_sec: r.cache_ttl_sec,
            status: r.status, metadata: parseJson(r.metadata, {}), created_by: r.created_by, created_at: r.created_at,
        };
    }
    const workflowContent = (w) => sha256({ n: w.name, d: w.description, ns: w.namespace, i: w.input_schema, o: w.output_schema, s: w.steps, r: w.default_route, c: w.cache_mode, ttl: w.cache_ttl_sec, m: w.metadata });
    async function createWorkflowVersionUnlocked(key, input, { actor = 'system', trace = null } = {}) {
        if (!KEY_RE.test(key || '') || key.split('.').length < 2) throw new AiError(422, 'ai.invalid', 'workflow key must be <namespace>.<name>');
        const prev = decodeWorkflow(await latestAny('workflows', key));
        const w = {
            name: input.name || (prev && prev.name) || key,
            description: input.description !== undefined ? input.description : (prev ? prev.description : null),
            namespace: input.namespace || (prev && prev.namespace) || key.split('.')[0],
            input_schema: input.input_schema || (prev && prev.input_schema),
            output_schema: input.output_schema || (prev && prev.output_schema),
            steps: input.steps || (prev && prev.steps),
            default_route: input.default_route !== undefined ? input.default_route : (prev ? prev.default_route : null),
            cache_mode: input.cache_mode || (prev && prev.cache_mode) || 'private',
            cache_ttl_sec: input.cache_ttl_sec !== undefined ? input.cache_ttl_sec : (prev ? prev.cache_ttl_sec : null),
            status: input.status || 'active',
            metadata: input.metadata || (prev && prev.metadata) || {},
        };
        schemas.assertSchema(w.input_schema, 'input_schema');
        schemas.assertSchema(w.output_schema, 'output_schema');
        if (!Array.isArray(w.steps) || !w.steps.length) throw new AiError(422, 'ai.invalid', 'workflow needs at least one step');
        for (const s of w.steps) {
            if (!s || !['llm', 'passthrough', 'complete', 'messages', 'transcribe', 'embed', 'image', 'speak', 'picture', 'media_analysis', 'research', 'devblog', 'deep_dive', 'video_analyze'].includes(s.kind)) throw new AiError(422, 'ai.invalid', 'step kind must be llm, passthrough, complete, messages, transcribe, embed, image, speak, picture, media_analysis, research, deep_dive or video_analyze');
            if ((s.kind === 'llm' || (s.kind === 'media_analysis' && s.template)) && !(s.template && ((seedLatest.templates && seedLatest.templates.map.get(s.template)) || await latestAny('templates', s.template)))) throw new AiError(422, 'ai.invalid', `step references unknown template ${s.template}`);
        }
        if (!['none', 'private', 'service'].includes(w.cache_mode)) throw new AiError(422, 'ai.invalid', 'cache_mode must be none, private or service');
        if (!LIFECYCLE.includes(w.status)) throw new AiError(422, 'ai.invalid', `workflow status must be one of ${LIFECYCLE.join(', ')}`);
        const version = await nextVersion('workflows', key);
        await db.prepare(`INSERT INTO workflows (key, version, name, description, namespace, input_schema, output_schema, steps, default_route, cache_mode, cache_ttl_sec, status, metadata, created_by, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(key, version, w.name, w.description, w.namespace, JSON.stringify(w.input_schema), JSON.stringify(w.output_schema), JSON.stringify(w.steps),
                w.default_route, w.cache_mode, w.cache_ttl_sec, w.status, JSON.stringify(w.metadata), actor, now());
        await audit(actor, 'workflow.version', 'workflow', key, { trace, metadata: { version, previous: prev ? prev.version : null, status: w.status, content_hash: workflowContent(w) } });
        const created = await getWorkflow(key, version);
        rememberSeed('workflows', created);
        return created;
    }
    async function getWorkflow(key, version) {
        return decodeWorkflow(version ? await db.prepare('SELECT * FROM workflows WHERE key = ? AND version = ?').get(key, version) : await latestAny('workflows', key));
    }
    async function activeWorkflow(key) { return decodeWorkflow(await latestActive('workflows', key)); }
    async function listWorkflows({ history = false, namespace } = {}) {
        let rows = history ? await db.prepare('SELECT * FROM workflows ORDER BY key, version').all()
            : await db.prepare('SELECT w.* FROM workflows w JOIN (SELECT key, MAX(version) v FROM workflows GROUP BY key) m ON m.key = w.key AND m.v = w.version ORDER BY w.key').all();
        if (namespace) rows = rows.filter(r => r.namespace === namespace);
        return rows.map(decodeWorkflow);
    }

    // Admin writes take the same table lock as a seed write, so an edit and a seed version can never interleave.
    async function createRouteVersion(key, input, opts = {}) {
        return await db.tx(async () => { await lockTable(db, 'routes'); return await createRouteVersionUnlocked(key, input, opts); });
    }
    async function createTemplateVersion(key, input, opts = {}) {
        return await db.tx(async () => { await lockTable(db, 'templates'); return await createTemplateVersionUnlocked(key, input, opts); });
    }
    async function createWorkflowVersion(key, input, opts = {}) {
        return await db.tx(async () => { await lockTable(db, 'workflows'); return await createWorkflowVersionUnlocked(key, input, opts); });
    }

    // Guarded provider/model writes: the compare and the upsert are one transaction holding the table lock, so a
    // concurrent owner edit committed before the lock is seen and preserved (never overwritten from a stale read).
    async function upsertProviderIfMatch(input, expected, opts = {}) {
        return await db.tx(async () => {
            await lockTable(db, 'providers');
            const cur = decodeProvider(await db.prepare('SELECT * FROM providers WHERE key = ?').get(input.key));
            if (stable(cur) !== stable(expected)) return null;
            return await upsertProvider(input, opts);
        });
    }
    async function upsertModelIfMatch(input, expected, opts = {}) {
        return await db.tx(async () => {
            await lockTable(db, 'models');
            const cur = decodeModel(await db.prepare('SELECT * FROM models WHERE provider_key = ? AND model_key = ?').get(input.provider_key, input.model_key));
            if (stable(cur) !== stable(expected)) return null;
            return await upsertModel(input, opts);
        });
    }

    /** Lifecycle change on one version of a template/workflow/route (status only; audited). */
    async function setStatus(kind, key, version, status, { actor = 'system', trace = null } = {}) {
        const table = { template: 'templates', workflow: 'workflows', route: 'routes' }[kind];
        if (!table) throw new AiError(400, 'ai.invalid', 'unknown kind');
        const allowed = kind === 'route' ? ['active', 'disabled'] : LIFECYCLE;
        if (!allowed.includes(status)) throw new AiError(422, 'ai.invalid', `status must be one of ${allowed.join(', ')}`);
        const row = await db.prepare(`SELECT status FROM ${table} WHERE key = ? AND version = ?`).get(key, version);
        if (!row) throw new AiError(404, 'ai.not_found', `no ${kind} ${key} v${version}`);
        await db.prepare(`UPDATE ${table} SET status = ? WHERE key = ? AND version = ?`).run(status, key, version);
        await audit(actor, `${kind}.status`, kind, key, { trace, metadata: { version, from: row.status, to: status } });
        const cached = seedLatest[table] && seedLatest[table].map.get(key);
        if (cached && cached.version === version) seedLatest[table].map.set(key, { ...cached, status });
        return { key, version, status };
    }

    /**
     * Seeding: insert a code-defined record when it is missing, or add a new version when the code
     * changed it and nobody edited it through the admin API since (admin edits always win).
     */
    async function seedVersioned(kind, key, def) {
        const [table, create, decode, content] = {
            route: ['routes', createRouteVersion, decodeRoute, routeContent],
            template: ['templates', createTemplateVersion, decodeTemplate, templateContent],
            workflow: ['workflows', createWorkflowVersion, decodeWorkflow, workflowContent],
        }[kind];
        const map = await seedMap(table, decode);
        const cached = map.get(key) || null;
        if (cached && cached.created_by === 'seed') {
            const merged = { ...cached, ...def };
            if (content(merged) === content(cached) && (def.status || 'active') === cached.status) return cached;
        }
        // Only a write needs the lock: re-check the database's latest row under the same table lock as admin writes.
        return await db.tx(async () => {
            await lockTable(db, table);
            let latest = decode(await latestAny(table, key));
            if (!latest) {
                const made = await create(key, def, { actor: 'seed' });
                map.set(key, made);
                return made;
            }
            map.set(key, latest);
            if (latest.created_by !== 'seed') return latest;
            const merged = { ...latest, ...def };
            if (content(merged) === content(latest) && (def.status || 'active') === latest.status) return latest;
            const made = await create(key, def, { actor: 'seed' });
            map.set(key, made);
            return made;
        });
    }

    return {
        audit, listAudit,
        getProvider, listProviders, upsertProvider, publicProvider,
        getModel, listModels, modelCounts, modelPage, upsertModel,
        createRouteVersion, getRoute, resolveRoute, listRoutes,
        createTemplateVersion, getTemplate, activeTemplate, listTemplates,
        createWorkflowVersion, getWorkflow, activeWorkflow, listWorkflows,
        upsertProviderIfMatch, upsertModelIfMatch,
        setStatus, seedVersioned,
    };
}

module.exports = { createRegistry, PROVIDER_KINDS, FEATURES, LIFECYCLE, PROVIDER_ACCESS };
