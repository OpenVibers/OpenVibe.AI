'use strict';
/**
 * AI's resource index (ADR-048, plan item 212): OpenVibe.Services finds AI's batches while AI keeps the
 * data and its own checks. Capability ai.resource.read (Contracts 0.487.0, planned until a release turns it
 * active; Services reads only active capabilities).
 *
 *   GET /api/v1/resources         a page of common.resource-summary@1 (common.resource-list-result@1)
 *   GET /api/v1/resources/:ovrn   404 for every name: a bat_ id is not a ULID, so a batch has no OVRN
 *
 * Kind ai.batch: the id is the batch's bat_ id, the name its size ("12 prompts"), the state its status,
 * the owner the user, app or service that made it. An app's batch carries its project_id; a person's own
 * batch has none. Metadata only: never a prompt, an answer, a model or a price.
 *
 * Query: project (prj_), owner (usr_, app_, or a service id), kind, cursor, limit (1-1000, default 100).
 * An unknown kind matches nothing. The cursor is opaque: the [kind, id] of the last row, in id order.
 */
const express = require('express');
const { AiError, sendError } = require('../util');

const SERVICE = 'ai';
const KIND = 'ai.batch';
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;
const PROJECT_RE = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;
// The owner shapes identity.subject-ref@1 accepts for the three kinds of batch owner.
const OWNER_RE = { user: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/, app: /^app_[0-9A-HJKMNP-TV-Z]{26}$/, service: /^[a-z][a-z0-9-]{1,39}$/ };

const iso = (v) => (v == null ? null : new Date(v).toISOString());

/** One batch row as common.resource-summary@1: metadata only. */
function batchSummary(row) {
    const items = Number(row.items) || 0;
    const ownerOk = OWNER_RE[row.owner_type] && OWNER_RE[row.owner_type].test(String(row.owner_id || ''));
    const summary = {
        id: String(row.id),
        kind: KIND,
        service: SERVICE,
        ...(row.owner_type === 'app' && PROJECT_RE.test(String(row.project_id || '')) ? { project_id: row.project_id } : {}),
        ...(ownerOk ? { owner: { type: row.owner_type, id: String(row.owner_id) } } : {}),
        name: `${items} ${items === 1 ? 'prompt' : 'prompts'}`,
        state: String(row.status),
        created_at: iso(row.created_at),
    };
    const updated = iso(row.updated_at);
    if (updated) summary.updated_at = updated;
    return summary;
}

const encodeCursor = (id) => Buffer.from(JSON.stringify([KIND, id])).toString('base64url');
function decodeCursor(raw) {
    let v;
    try { v = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8')); } catch { return null; }
    return Array.isArray(v) && v.length === 2 && v[0] === KIND && typeof v[1] === 'string' && encodeCursor(v[1]) === raw ? v[1] : null;
}

const FILTERS = ['project', 'owner', 'kind', 'cursor', 'limit'];

/** The query's filters, or { error }. A filter given twice or as an object is refused, never dropped. */
function filtersOf(q) {
    const repeated = FILTERS.find((k) => q[k] !== undefined && typeof q[k] !== 'string');
    if (repeated) return { error: `${repeated} must be given once, as a plain value` };
    const str = (k) => (typeof q[k] === 'string' && q[k] !== '' ? q[k] : null);
    const project = str('project');
    if (project && !PROJECT_RE.test(project)) return { error: 'project must be a prj_ id' };
    const ownerId = str('owner');
    let owner = null;
    if (ownerId) {
        const type = Object.keys(OWNER_RE).find((t) => OWNER_RE[t].test(ownerId));
        if (!type) return { error: 'owner must be a usr_ or app_ id, or a service id' };
        owner = { type, id: ownerId };
    }
    let limit = DEFAULT_LIMIT;
    const rawLimit = str('limit');
    if (rawLimit) {
        if (!/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MAX_LIMIT) return { error: `limit must be an integer 1-${MAX_LIMIT}` };
        limit = Number(rawLimit);
    }
    let cursor = null;
    const rawCursor = str('cursor');
    if (rawCursor) {
        cursor = decodeCursor(rawCursor);
        if (cursor === null) return { error: 'cursor is not one this index issued' };
    }
    return { project, owner, kind: str('kind'), limit, cursor };
}

function resourcesRouter({ db, auth, log = console }) {
    const r = express.Router();
    const capGuard = auth.requireCap('ai.resource.read');
    // ai.resource.read is first-party: the index spans every account, so only a svc: service token reads it.
    // requireCap already refuses an app token; a module, an agent acting for one person or a link is refused here.
    const guard = [capGuard, (req, res, next) => {
        if (/^svc:/.test(String((req.principal && req.principal.sub) || ''))) return next();
        return sendError(res, new AiError(403, 'capability.denied', 'ai.resource.read is first-party: only a svc: service token reads the index'), req.ov, log);
    }];

    r.get('/api/v1/resources', guard, async (req, res) => {
        try {
            const f = filtersOf(req.query || {});
            if (f.error) throw new AiError(400, 'resources.bad_query', f.error);
            res.set('Cache-Control', 'private, max-age=60');
            if (f.kind && f.kind !== KIND) return res.json({ resources: [], next_cursor: null });
            const where = ['id > ?'];
            const args = [f.cursor || ''];
            if (f.project) { where.push("owner_type = 'app' AND project_id = ?"); args.push(f.project); }
            if (f.owner) { where.push('owner_type = ? AND owner_id = ?'); args.push(f.owner.type, f.owner.id); }
            args.push(f.limit + 1);
            const rows = await db.prepare(`SELECT id, owner_type, owner_id, project_id, status, items, created_at, updated_at
                FROM batches WHERE ${where.join(' AND ')} ORDER BY id LIMIT ?`).all(...args);
            const page = (rows || []).slice(0, f.limit);
            const resources = page.map(batchSummary);
            const next_cursor = (rows || []).length > f.limit ? encodeCursor(page[page.length - 1].id) : null;
            return res.json({ resources, next_cursor });
        } catch (err) { return sendError(res, err, req.ov, log); }
    });

    // No batch has an OVRN, so no name finds one.
    r.get('/api/v1/resources/:ovrn', guard, (req, res) => {
        sendError(res, new AiError(404, 'resources.unknown_resource', 'no resource of AI has that name'), req.ov, log);
    });

    return r;
}

module.exports = { resourcesRouter, batchSummary, filtersOf, encodeCursor, KIND, SERVICE };
