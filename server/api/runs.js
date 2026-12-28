'use strict';
/**
 * Run API.
 *
 *   POST /api/v1/runs                       create (ai.run.create); ?wait=ms waits for the result; ?stream=1 answers
 *                                           server-sent events instead: `delta` { text } as an OpenAI-format upstream
 *                                           writes the answer (each tool-calling turn's text too), then `run` { run }
 *                                           when it ends or the wait is over (`error` { code, message } if it breaks)
 *   GET  /api/v1/runs                       the caller's runs (ai.run.read)
 *   GET  /api/v1/runs/:id                   one run (+ citations, request log metadata)
 *   run.usage.usage_sample_ids: the run's Billing readings (one per attempt per token metric), null when none
 *   run.explain.usage_readings (on every run response): each reading's idempotency key, state (queued/sent/failed, or unknown when the outbox row is gone) and delivery (held/sending/retrying/sent/refused/unknown), last error, free_allowance_used
 *   POST /api/v1/runs/:id/cancel            (ai.run.create, owner)
 *   POST /api/v1/runs/:id/retry             (ai.run.create, owner) -> a new run with retry_of
 *   POST /api/v1/runs/:id/advice            (ai.run.create, owner) -> one advisor call for a run that
 *                                           asked for advisor: true; at most its max_uses, at most 100 words
 *   GET  /api/v1/runs/:id/citations         (ai.run.read)
 *   POST /api/v1/runs/:id/citations         attach sources/citations to a finished run (ai.run.create, owner)
 *   POST /api/v1/{chat,generate,summarize,classify,extract,enrich,embed}
 *                                           direct operations: a run of workflow ai.<op>, waited for
 *                                           generate also takes route: {provider, model}, one offer from
 *                                           GET /api/v1/routes?operation=generate (first-party services only)
 *
 * Developer apps (ADR-014, ai.app.run): POST /api/v1/{chat,generate,summarize,classify,extract,embed}
 * and GET /api/v1/runs/:id also take an app token; the run is the app's project's (see auth.appOrCap,
 * server/apps.js). Every other route here is first-party only.
 *
 * Responses: 201 when a new run finished (or was served from cache) within the wait, 202 while it
 * is still queued/running (poll GET /runs/:id), 200 for an idempotent replay. Errors are
 * problem+json; a quota refusal or a full run queue (queue.full) is 429 with Retry-After.
 */
const express = require('express');
const { AiError, sendError } = require('../util');
const { CAPS, namespaceAllowed, appOrCap } = require('../auth');
const { verifiedMediaViewer } = require('../runs');
const { appMayRun, appAttribution, DIRECT_OPS } = require('../apps');
const { SHADOW_WORKFLOW } = require('../budget/shadow-lineage');

function runsRouter({ choices = null, runs, registry, auth, config, log = console }) {
    const r = express.Router();
    const create = auth.personOrCap(CAPS.runCreate);
    const read = auth.personOrCap(CAPS.runRead, CAPS.runCreate, CAPS.usageRead);
    // The routes a developer app may use: the six direct operations and GET /runs/:id.
    const createApp = auth.appOrCap(CAPS.appRun, CAPS.runCreate);
    const readApp = auth.appOrCap(CAPS.appRun, CAPS.runRead, CAPS.runCreate, CAPS.usageRead);
    const has = (req) => (id) => auth.principalHas(req, id);
    // This internal marker comes only from an authenticated, non-streaming HTTP run/retry path.
    function shadowIngress(req) {
        const p = req.principal;
        return p?.sub === 'svc:live' && p.claims?.actor_type === 'service' && p.subject?.type === 'service'
            && p.subject.id === 'live' && p.onBehalfOf == null && p.claims.on_behalf_of == null
            && auth.principalHas(req, CAPS.runCreate) && namespaceAllowed(p, SHADOW_WORKFLOW);
    }

    /**
     * The service that owns a product workflow may run that workflow even when its Network grant names a narrower
     * namespace: Exchange has held ai.run.create on `ai.complete` since 0.235.0, and design.deep_dive is the deep
     * dive its own /deep-dive page starts (the workflow's metadata.owner is exchange), as is research.deep_dive, the
     * general deep dive its search starts. publishing.review_cited is the AI editor every publication runs over its own
     * AI-written text (12-15): the Blog's desks, the Wiki's pages and News. These allowances are by key and by service
     * id, not a wildcard; every other workflow keeps the namespace rule.
     */
    const WORKFLOW_OWNERS = Object.freeze({ 'design.deep_dive': ['exchange'], 'research.deep_dive': ['exchange'], 'publishing.review_cited': ['blog', 'wiki', 'news'] });
    function checkNamespace(req, workflowKey) {
        if (req.principal.kind === 'app') {
            if (!appMayRun(req.principal, workflowKey)) throw new AiError(403, 'capability.namespace_denied', `an app may only run its own app.${req.principal.projectKey}.* namespace, not ${workflowKey}`);
            return;
        }
        const owners = WORKFLOW_OWNERS[workflowKey];
        if (owners && req.principal.subject && req.principal.subject.type === 'service' && owners.includes(req.principal.subject.id)) return;
        // content.devblog is the Blog writer's public workflow name; it uses the existing blog grant.
        const permissionKey = workflowKey === 'content.devblog' ? 'blog.devblog.write' : workflowKey;
        if (!namespaceAllowed(req.principal, permissionKey)) throw new AiError(403, 'capability.namespace_denied', `this token may not run ${workflowKey}`);
    }

    /**
     * An app's run is its project's: the attribution is the project, and an on_behalf_of SubjectRef is
     * refused. A person's own provider key is refused here (the direct operations read it off the raw
     * body) and by the pool for every app run (server/providers), so ai.app.run never uses a BYO key.
     */
    function appBody(principal, body, raw) {
        if (raw && raw.credential != null) throw new AiError(403, 'capability.denied', "an app run never uses a person's own provider key");
        if (body.on_behalf_of != null) throw new AiError(403, 'capability.denied', 'an app run is attributed to its project, never to a person');
        return { ...body, attribution: appAttribution(principal) };
    }

    async function createAndRespond(req, res, body, waitMs) {
        if (req.principal.kind === 'app') body = appBody(req.principal, body, req.body);
        if (body.task && !body.workflow) { const task = await choices?.task(String(body.task)); if (!task) throw new AiError(404, 'task.not_found', 'unknown task'); body = { ...body, workflow: task.workflow }; }
        checkNamespace(req, String(body.workflow || ''));
        const idem = body.idempotency_key || req.ov.idempotencyKey || undefined;
        // BA1: the caller's wait goes with the run, so a background run answers inside it (a Flex tier that is
        // too slow for the wait gives way to the standard tier in time; most callers do not poll after a 202).
        const created = await runs.create({ ...body, idempotency_key: idem }, req.principal, { trace: req.ov.traceId, requestId: req.ov.requestId, abuse: req.abuse, callerWaitMs: waitMs,
            shadowIngress: body.workflow === SHADOW_WORKFLOW && shadowIngress(req) });
        const run = await runs.explained(await runs.wait(created, waitMs));
        const status = !created.created ? 200 : (runs.TERMINAL.has(run.status) ? 201 : 202);
        if (status === 202) res.setHeader('Location', `/api/v1/runs/${run.id}`);
        // The run's numbered sources with it: a product that files the output (a wiki draft) needs their URLs and
        // licences to attach the citations its sentences used, without a second call.
        return res.status(status).json({ run, citations: await runs.citations(run.id), replayed: !created.created || undefined });
    }

    /**
     * ?stream=1: the run is made first (a refused one answers its usual status and problem), then the event stream opens
     * and the answer's text goes out as it is written. A replay or a cached run has no deltas: its `run` comes at once.
     */
    async function createAndStream(req, res, body, waitMs) {
        if (req.principal.kind === 'app') body = appBody(req.principal, body, req.body);
        if (body.task && !body.workflow) { const task = await choices?.task(String(body.task)); if (!task) throw new AiError(404, 'task.not_found', 'unknown task'); body = { ...body, workflow: task.workflow }; }
        checkNamespace(req, String(body.workflow || ''));
        const idem = body.idempotency_key || req.ov.idempotencyKey || undefined;
        let opened = false;
        const early = [];
        const alive = () => !res.writableEnded && !res.destroyed;
        const send = (event, data) => { if (alive()) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
        const onDelta = (d) => {
            const text = d && d.delta && typeof d.delta.content === 'string' ? d.delta.content : '';
            if (!text) return;
            if (opened) send('delta', { text }); else early.push(text);
        };
        const created = await runs.create({ ...body, idempotency_key: idem }, req.principal, { trace: req.ov.traceId, requestId: req.ov.requestId, onDelta, abuse: req.abuse });
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Accel-Buffering', 'no');
        res.setHeader('X-OpenVibe-Run-Id', created.run.id);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        opened = true;
        if (early.length) send('delta', { text: early.splice(0).join('') });
        try {
            const run = await runs.explained(await runs.wait(created, waitMs));
            send('run', { run, replayed: !created.created || undefined });
        } catch (err) {
            send('error', { code: (err && err.code) || 'internal', message: String((err && err.message) || 'error').slice(0, 500) });
        }
        if (alive()) res.end();
    }

    r.post('/api/v1/runs', create, async (req, res) => {
        try {
            const wait = Math.max(0, Math.min(Number(req.query.wait) || 0, config.runs.maxWaitMs));
            if (req.query.stream === '1') return await createAndStream(req, res, req.body || {}, wait || config.runs.maxWaitMs);
            await createAndRespond(req, res, req.body || {}, wait);
        } catch (err) {
            // A request refused before its run has a receipt (server/runs.js): receipt_id in the problem, and in the header.
            if (!res.headersSent && err && err.extra && err.extra.receipt_id) res.setHeader('X-OpenVibe-Receipt-Id', err.extra.receipt_id);
            if (!res.headersSent) sendError(res, err, req.ov, log); else if (!res.writableEnded) res.end();
        }
    });

    r.get('/api/v1/runs', read, async (req, res) => {
        const all = req.query.all === '1' && auth.principalHas(req, CAPS.usageRead);
        // Shared app reads are authorized for the CURRENT verified reader, never a stored original viewer.
        const viewer = verifiedMediaViewer(req.principal) ?? null;
        res.json({ runs: await runs.list(req.principal, { status: req.query.status, workflow: req.query.workflow, target: req.query.target, limit: req.query.limit, before: req.query.before, all, viewer }) });
    });

    async function owned(req) {
        const run = await runs.get(req.params.id, { viewer: verifiedMediaViewer(req.principal) ?? null });
        if (!run) throw new AiError(404, 'run.not_found', 'no such run');
        const s = req.principal.subject;
        const mine = run.requester.type === s.type && run.requester.id === s.id;
        if (!mine && !auth.principalHas(req, CAPS.usageRead)) throw new AiError(404, 'run.not_found', 'no such run');
        return run;
    }

    r.get('/api/v1/runs/:id', readApp, async (req, res) => {
        try {
            const run = await runs.explained(await owned(req));
            res.json({ run, citations: await runs.citations(run.id), requests: await runs.requestsFor(run.id) });
        } catch (err) { sendError(res, err, req.ov, log); }
    });

    r.post('/api/v1/runs/:id/cancel', create, async (req, res) => {
        try { res.json({ run: await runs.cancel(req.params.id, req.principal, { trace: req.ov.traceId, principalHas: has(req) }) }); } catch (err) { sendError(res, err, req.ov, log); }
    });

    r.post('/api/v1/runs/:id/retry', create, async (req, res) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const created = await runs.retry(req.params.id, req.principal, { trace: req.ov.traceId, requestId: req.ov.requestId,
                principalHas: has(req), shadowIngress: req.query.stream !== '1' && shadowIngress(req),
                authorizeWorkflow: (workflowKey) => checkNamespace(req, workflowKey),
                ...(Object.prototype.hasOwnProperty.call(body, 'input') ? { input: body.input } : {}) });
            const wait = Math.max(0, Math.min(Number(req.query.wait) || 0, config.runs.maxWaitMs));
            const run = await runs.explained(await runs.wait(created, wait));
            res.status(runs.TERMINAL.has(run.status) ? 201 : 202).json({ run });
        } catch (err) { sendError(res, err, req.ov, log); }
    });

    // AL3: one advisor call for a run that asked for it. The executor sends its transcript; a stronger model
    // answers with at most 100 words, every use is on the run's receipt with its cost, and the run's own cap
    // (at most 3) is enforced here. The advice is guidance the executor feeds back into its own loop.
    r.post('/api/v1/runs/:id/advice', createApp, async (req, res) => {
        try {
            res.status(201).json(await runs.advise(req.params.id, req.body || {}, req.principal, { trace: req.ov.traceId, principalHas: has(req) }));
        } catch (err) { sendError(res, err, req.ov, log); }
    });

    r.get('/api/v1/runs/:id/citations', read, async (req, res) => {
        try { const run = await owned(req); res.json({ citations: await runs.citations(run.id) }); } catch (err) { sendError(res, err, req.ov, log); }
    });

    r.post('/api/v1/runs/:id/citations', create, async (req, res) => {
        try {
            const run = await owned(req);
            const s = req.principal.subject;
            if (run.requester.type !== s.type || run.requester.id !== s.id) throw new AiError(403, 'capability.denied', 'only the requester may attach citations');
            const list = Array.isArray(req.body && req.body.citations) ? req.body.citations : null;
            if (!list || !list.length || list.length > 50) throw new AiError(422, 'input.invalid', 'citations: 1-50 items');
            for (const c of list) {
                if (!c || typeof c.source_type !== 'string' || !/^[a-z][a-z0-9_.-]{1,63}$/.test(c.source_type)) throw new AiError(422, 'input.invalid', 'every citation needs a source_type');
                for (const k of ['url', 'title', 'author', 'snippet', 'source_id']) if (c[k] != null && String(c[k]).length > 4000) throw new AiError(422, 'input.invalid', `${k} too long`);
            }
            await runs.addCitations(run.id, list.map(c => ({ ...c, ordinal: null, provenance: { ...(c.provenance || {}), attached: true } })), req.principal.sub);
            await registry.audit(req.principal.sub, 'run.citations.attach', 'run', run.id, { trace: req.ov.traceId, metadata: { count: list.length } });
            res.status(201).json({ citations: await runs.citations(run.id) });
        } catch (err) { sendError(res, err, req.ov, log); }
    });

    // Direct operations — each is a run of workflow ai.<op>, waited for (default: the max wait).
    // The ai.app.run names (chat, generate, summarize, classify, extract, embed, image) take an app token;
    // enrich is first-party only, like every other run route.
    for (const op of ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'embed', 'image']) {
        r.post(`/api/v1/${op}`, DIRECT_OPS.includes(`ai.${op}`) ? createApp : create, async (req, res) => {
            try {
                const body = req.body || {};
                const { idempotency_key: idem, target, attribution, on_behalf_of: obo, options, route, effort, agent_role, ladder_id, rung, kind, ...input } = body;
                const wait = req.query.wait != null ? Math.max(0, Math.min(Number(req.query.wait) || 0, config.runs.maxWaitMs)) : config.runs.maxWaitMs;
                await createAndRespond(req, res, { workflow: `ai.${op}`, input, idempotency_key: idem, target, attribution, on_behalf_of: obo, options, route, effort, agent_role, ladder_id, rung, kind }, wait);
            } catch (err) { sendError(res, err, req.ov, log); }
        });
    }

    // MegaSource research (workflow research.gather): first-party services and developer apps alike; an app's run leaves
    // DeepSeek's paid web search out and reads only the free sources.
    r.post('/api/v1/research', createApp, async (req, res) => {
        try {
            const body = req.body || {};
            const { idempotency_key: idem, target, attribution, on_behalf_of: obo, options, ...input } = body;
            const wait = req.query.wait != null ? Math.max(0, Math.min(Number(req.query.wait) || 0, config.runs.maxWaitMs)) : config.runs.maxWaitMs;
            await createAndRespond(req, res, { workflow: 'research.gather', input, idempotency_key: idem, target, attribution, on_behalf_of: obo, options }, wait);
        } catch (err) { sendError(res, err, req.ov, log); }
    });

    return r;
}

module.exports = { runsRouter };
