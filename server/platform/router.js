'use strict';
const express = require('express');
const { CAPS } = require('../auth');
const { AiError, sendError } = require('../util');
const { isPrivateClipRequest } = require('../api/local-clip');
const { createKeys } = require('./keys');
const { claimRequest } = require('./idempotency');
const { createSearch, CHARGE } = require('../search');
const { LATE, LATE_WAIT_MS } = require('../search/late-read');
const { usdOf } = require('../search/rate-cards');
const { createAssetEvents } = require('../search/events');
const { freeChatOffer, FREE_BUSY, FREE_RETRY_AFTER_S } = require('../providers/free-chat');
// /v1/messages answers only from providers that speak Anthropic's format (api/messages.js), so not from these yet.
// /v1/responses and /v1/completions are rewritten into chat completions after the key was read: the same limits hold there.
const FREE_PATHS = new Set(['/v1/chat/completions', '/v1/responses', '/v1/completions']);
function platform({ db, auth, clock, log, searchFetch, credentials, registry, env = process.env, publicBase, valkey = null, llm = null, webhooks = null, findProfiles = null }) {
    const keys = createKeys({ db, clock });
    const presets = require('../exchange/compat-presets').createCompatPresets(db);
    const search = createSearch({
        ...(searchFetch ? { fetchImpl: searchFetch } : {}),
        now: () => clock.now(), credentials, registry, env,
        events: createAssetEvents({ db, clock }),
        ...(publicBase ? { publicBase } : {}),
        // The breaker and the search caches are shared between the processes of the service (server/search/).
        ...(valkey ? { valkey } : {}),
        // The versioned rate cards live in the database (plan §W.2 step 3).
        db,
        // Search v2's model steps (query rewrites, follow-ups, sourced answers): the deep dive's JSON model client.
        llm, log,
        // Find's profiles beyond the built-in ones (find-profiles.js profileSet): none unless the app is given some.
        ...(findProfiles ? { findProfiles } : {}),
    });
    // Search monitors (12-04, Exa's Monitors; server/search/monitors.js): searches on a schedule as their owner, billed to
    // the Exchange key that made them (or on free engines only), new results to the owner's webhooks.
    // Find feeds (plan new 91; server/search/find-feeds.js) are off until reviewed: AI_FIND_FEEDS=1 mounts their routes, lets
    // an Exchange key reach them, and lets a feed run (on its schedule or by hand). Off, a feed made earlier stays put.
    const findFeeds = /^(1|true|on)$/i.test(String(env.AI_FIND_FEEDS || ''));
    const monitors = require('../search/monitors').createMonitors({ db, search, keys, webhooks, now: () => clock.now(), log, CHARGE, feeds: findFeeds });
    // Search batches (12-04, Exa's Batch API; server/search/batches.js): many requests, answered later.
    const batches = require('../search/batches').createBatches({ db, search, keys, now: () => clock.now(), log, CHARGE });
    // Search lists (12-04, Exa's Websets; server/search/lists.js): a list found, each item checked against criteria.
    const lists = require('../search/lists').createLists({ db, search, llm, keys, now: () => clock.now(), log, CHARGE });
    // Research runs (12-04, Exa's Agent; server/search/research.js): instructions in, a cited report or a filled schema out.
    const research = require('../search/research').createResearch({ db, search, llm, keys, now: () => clock.now(), log, CHARGE });
    // Exa-compatible search (12-04, "Even implement [Exa]"; server/search/exa-compat.js): Exa's SDKs with our base URL.
    const exa = require('../search/exa-compat');
    const exaCompat = exa.createExaCompat({ db, search, keys, CHARGE, now: () => clock.now(), log });
    /**
     * What a search answer (or error) is charged: kept as the answer itself, since its charge is read when the key's hold
     * settles, after any paid work it gave up on has ended (search/late-read.js LATE).
     */
    const noteCharge = (res, x) => { if (x && x[CHARGE] != null) { res.locals.searchCharge = x[CHARGE]; res.locals.searchFrom = x; } };
    const r = express.Router();
    const wrap = (fn) => async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store');
            const out = await fn(req, res);
            if (out !== undefined) res.json(out);
        } catch (e) {
            noteCharge(res, e);
            sendError(res, e, req.ov, log);
        }
    };
    const person = auth.personOrCap(CAPS.runCreate);
    // Exchange's dashboard (Keys, key usage, Presets) calls these as the signed-in person with their site session.
    const exchangePerson = auth.personOrCap(CAPS.runCreate, { exchangeSession: true });
    const owner = (req) => {
        if (req.principal?.kind !== 'user')
            throw new AiError(
                403,
                'ai.denied',
                'A person must manage their own keys',
            );
        return req.principal.subject.id;
    };
    r.get(
        '/api/v1/exchange/keys',
        exchangePerson,
        wrap((req) => keys.list(owner(req)).then((keys) => ({ keys }))),
    );
    r.post(
        '/api/v1/exchange/keys',
        exchangePerson,
        wrap((req, res) => {
            res.status(201);
            return keys.create(owner(req), req.body || {});
        }),
    );
    r.delete(
        '/api/v1/exchange/keys/:id',
        exchangePerson,
        wrap((req) => keys.revoke(owner(req), req.params.id)),
    );
    r.get(
        '/api/v1/exchange/key-usage',
        exchangePerson,
        wrap((req) => keys.usage(owner(req))),
    );
    r.get('/api/v1/exchange/presets', exchangePerson, wrap(async req => ({ data: await presets.list(owner(req)) })));
    r.post('/api/v1/exchange/presets', exchangePerson, wrap(req => presets.put(owner(req), req.body)));
    r.post('/v1/presets/import', person, wrap(req => presets.put(owner(req), req.body)));
    r.delete('/api/v1/exchange/presets/:name', exchangePerson, wrap(req => presets.remove(owner(req), req.params.name)));
    const searchContext = req => ({
        subject: req.principal?.kind === 'user' ? req.principal.subject.id : null,
        // Whose kept pages and answers these are: a person's, an app project's or a service's own, never one another's.
        account: ownerOf(req),
        plan: req.searchPlan, budget: req.searchBudget,
        // Who asked, for the resale gate on the search's model steps (the answer, the rewrites): OpenVibe's own service,
        // a person on Exchange's own search page (their forwarded site session), or an outside caller. An Exchange key's
        // search arrives with its plan already made, without this, and stays an outside caller.
        // A service also says which one (svc:live -> live): the shared local model's budget is per service (plan new 243,
        // server/budget/local-share.js), so its search steps count as that service, not `other`. People and apps never
        // carry an id here.
        caller: { requesterType: req.principal?.subject?.type || null, siteSession: req.principal?.siteSession === true,
            ...(req.principal?.subject?.type === 'service' && req.principal.subject.id ? { requesterId: String(req.principal.subject.id) } : {}) },
    });
    // Searches that can be stopped (search v2): id -> { stop, owner }. One process serves the API, so the stop call
    // finds the search here. Only whoever started a search may stop it.
    const running = new Map();
    const ownerOf = (req) => req.principal?.subject?.id || req.principal?.sub || null;
    const crypto = require('crypto');
    /**
     * Runs a search that stops when the caller hangs up (or POST /v1/search/stop names it), and tells the key's hold
     * when its real charge is known: a client that hung up is charged what ran, never the whole hold.
     */
    function stoppable(req, res, kind, extra = {}) {
        const ac = new AbortController();
        let finished = false;
        res.on('close', () => { if (!finished && !res.writableFinished) ac.abort('cancelled'); });
        const body = req.body || {};
        const id = kind === 'web' && require('../search/multi').isMulti(body) ? (body.search_id || `srch_${crypto.randomBytes(9).toString('base64url')}`) : null;
        if (id) {
            if (running.has(id)) throw new AiError(409, 'search.id_in_use', 'A search with this search_id is still running');
            running.set(id, { stop: () => ac.abort('stopped'), owner: ownerOf(req) });
        }
        const p = search.search(kind, id && !body.search_id ? { ...body, search_id: id } : body, { ...searchContext(req), ...extra, signal: ac.signal });
        res.locals.searchSettled = p.then(
            (out) => { noteCharge(res, out); },
            (e) => { noteCharge(res, e); },
        ).finally(() => { finished = true; if (id) running.delete(id); });
        return { id, p };
    }
    /** A find that stops when its caller hangs up, charged at what ran (as stoppable). */
    function stoppableFind(req, res) {
        const ac = new AbortController();
        let finished = false;
        res.on('close', () => { if (!finished && !res.writableFinished) ac.abort('cancelled'); });
        const p = search.find(req.body || {}, { ...searchContext(req), signal: ac.signal });
        res.locals.searchSettled = p.then(
            (out) => { noteCharge(res, out); },
            (e) => { noteCharge(res, e); },
        ).finally(() => { finished = true; });
        return p;
    }
    r.get('/api/v1/exchange/search/engines', wrap(async () =>
        ({ engines: await search.engines() })),
    );
    // Public, like the engines: what each depth does and what its last 200 searches really cost and took.
    r.get('/api/v1/exchange/search/depths', wrap(async (req, res) => {
        res.set('Cache-Control', 'public, max-age=60');
        return search.depths();
    }));
    // Exchange's search page searches as the signed-in person with their site session, forwarded from its server.
    const allow = auth.appOrCap(CAPS.appRun, CAPS.runCreate, { exchangeSession: true });
    // The icon reference search takes one more first-party service capability: exchange.search.icons,
    // held by OpenVibe.Design. It opens only this route and never web, image or fetch search.
    const allowIcons = auth.appOrCap(CAPS.appRun, CAPS.runCreate, CAPS.exchangeSearchIcons, { exchangeSession: true });
    const searchWindows = new Map();
    const searchLimit = (req, res, next) => {
        const id = req.principal?.subject?.id || req.principal?.sub;
        const now = clock.now();
        for (const [key, value] of searchWindows)
            if (value.until <= now) searchWindows.delete(key);
        const entry = searchWindows.get(id) || { until: now + 60000, count: 0 };
        if (entry.count >= 60) {
            res.locals.searchCharge = 0;
            return res
                .status(429)
                .json({ error: 'Search limit reached; try again in a minute' });
        }
        entry.count++;
        searchWindows.set(id, entry);
        next();
    };
    // A service calling with exchange.search.icons alone (Design) gets its own minute bucket and its own
    // limit, separate from people and from services that hold ai.run.create.
    const iconService = (req) =>
        Array.isArray(req.principal?.cap) &&
        req.principal.cap.includes(CAPS.exchangeSearchIcons) &&
        !req.principal.cap.includes(CAPS.appRun) &&
        !req.principal.cap.includes(CAPS.runCreate);
    const iconWindows = new Map();
    const iconRpm = Math.max(1, Number(env.AI_EXCHANGE_ICONS_RPM) || 60);
    const iconLimit = (req, res, next) => {
        if (!iconService(req)) return searchLimit(req, res, next);
        const id = req.principal?.sub || 'unknown';
        const now = clock.now();
        for (const [key, value] of iconWindows)
            if (value.until <= now) iconWindows.delete(key);
        const entry = iconWindows.get(id) || { until: now + 60000, count: 0 };
        if (entry.count >= iconRpm) {
            res.locals.searchCharge = 0;
            return res
                .status(429)
                .json({ error: 'Icon search limit reached; try again in a minute' });
        }
        entry.count++;
        iconWindows.set(id, entry);
        next();
    };
    // stream: true (search v2): Server-Sent Events, sources first. The request is checked before the stream opens, so a
    // bad one is still a plain 422; after that, a failure is an `error` event. The charge settles the key's hold as
    // the JSON answer's does.
    const { inputOf: checkMulti } = require('../search/multi');
    async function streamSearch(req, res) {
        try { checkMulti(req.body); } catch (e) { return sendError(res, e, req.ov, log); }
        res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        let open = true;
        // The response's close (a client that hung up), never the request's: the body was read before this ran. The
        // search stops with it (stoppable) and the hold settles at what ran.
        res.on('close', () => { open = false; });
        const send = (event, data) => { if (open && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
        try {
            const { id, p } = stoppable(req, res, 'web', { onEvent: send });
            // First: the id POST /v1/search/stop takes, so a reader that found what it needed can end the search.
            send('started', { id });
            const out = await p;
            noteCharge(res, out);
            send('done', out);
        } catch (e) {
            noteCharge(res, e);
            send('error', { status: e.status || 500, code: e.code || 'ai.error', detail: e instanceof AiError ? String(e.message).slice(0, 300) : 'The search failed' });
        }
        res.end();
    }
    for (const kind of ['web', 'images'])
        r.post(
            '/v1/search' + (kind === 'web' ? '' : '/' + kind),
            allow,
            searchLimit,
            (req, res, next) => (kind === 'web' && req.body && req.body.stream === true ? streamSearch(req, res).catch(next) : next()),
            wrap(async (req, res) => stoppable(req, res, kind).p),
        );
    // Ends a running search early (search v2): it answers its own caller with what it found so far, charged only what
    // ran. The same caller only; an unknown or finished id is 404.
    r.post(
        '/v1/search/stop',
        allow,
        wrap(async (req) => {
            const id = req.body && req.body.id;
            const s = typeof id === 'string' ? running.get(id) : null;
            if (!s || !s.owner || s.owner !== ownerOf(req)) throw new AiError(404, 'search.not_running', 'No search of yours with this id is running');
            s.stop();
            return { id, stopped: true };
        }),
    );
    r.post(
        '/v1/search/reverse-image',
        allow,
        searchLimit,
        wrap(async (req) => search.search('reverse_image', req.body || {}, searchContext(req))),
    );
    // Unsplash's required download event, once per person and photo (the claim is the idempotency key).
    r.post(
        '/v1/search/images/unsplash/download',
        allow,
        searchLimit,
        wrap(async (req) => search.trackDownload(req.body || {}, { subject: req.principal?.kind === 'user' ? req.principal.subject.id : null })),
    );
    // Pixabay's terms forbid permanent hotlinking: a short-lived cache proxy, not its CDN, is what results use.
    r.get(
        '/v1/search/images/pixabay/:id',
        wrap(async (req, res) => {
            const image = await search.pixabayImage(req.params.id);
            res.set('Cache-Control', 'private, max-age=3600');
            res.set('Content-Type', image.type);
            res.send(image.body);
        }),
    );
    r.post(
        '/v1/search/icons',
        allowIcons,
        iconLimit,
        wrap(async (req) => search.search('icons', req.body || {}, searchContext(req))),
    );
    r.post(
        '/v1/fetch',
        allow,
        searchLimit,
        wrap((req) => search.read(req.body || {}, searchContext(req))),
    );
    // Search monitors: an Exchange key's monitor is billed to that key; a person's own runs on free engines only.
    const monitorOwner = (req) => {
        const subject = req.principal && req.principal.kind === 'user' ? req.principal.subject.id : null;
        if (!subject) throw new AiError(403, 'search.monitor_owner', 'Monitors, batches and lists belong to a person: use an Exchange key or sign in');
        return subject;
    };
    r.post('/v1/search/monitors', allow, wrap((req, res) => monitors.create(monitorOwner(req), req.body || {}, { keyId: req.exchangePrincipal ? req.exchangePrincipal.exchangeKeyId : null }).then((m) => { res.status(201); return m; })));
    r.get('/v1/search/monitors', allow, wrap((req) => monitors.list(monitorOwner(req))));
    r.get('/v1/search/monitors/:id', allow, wrap((req) => monitors.get(monitorOwner(req), req.params.id)));
    r.patch('/v1/search/monitors/:id', allow, wrap((req) => monitors.update(monitorOwner(req), req.params.id, req.body || {})));
    r.delete('/v1/search/monitors/:id', allow, wrap((req) => monitors.remove(monitorOwner(req), req.params.id)));
    r.post('/v1/search/monitors/:id/run', allow, searchLimit, wrap((req) => monitors.runNow(monitorOwner(req), req.params.id)));
    r.get('/v1/search/monitors/:id/runs', allow, wrap((req) => monitors.runs(monitorOwner(req), req.params.id, { limit: req.query.limit })));
    // Find feeds (plan new 91; server/search/find-feeds.js): a monitor that keeps one record per thing and new, changed and
    // ending events. Off until reviewed: only AI_FIND_FEEDS=1 mounts these routes.
    if (findFeeds) {
        const feeds = require('../search/find-feeds').createFindFeeds({ db, monitors });
        r.post('/v1/find/feeds', allow, wrap((req, res) => feeds.create(monitorOwner(req), req.body || {}, { keyId: req.exchangePrincipal ? req.exchangePrincipal.exchangeKeyId : null }).then((f) => { res.status(201); return f; })));
        r.get('/v1/find/feeds', allow, wrap((req) => feeds.list(monitorOwner(req))));
        r.get('/v1/find/feeds/:id', allow, wrap((req) => feeds.get(monitorOwner(req), req.params.id)));
        r.patch('/v1/find/feeds/:id', allow, wrap((req) => feeds.update(monitorOwner(req), req.params.id, req.body || {})));
        r.delete('/v1/find/feeds/:id', allow, wrap((req) => feeds.remove(monitorOwner(req), req.params.id)));
        r.post('/v1/find/feeds/:id/run', allow, searchLimit, wrap((req) => feeds.runNow(monitorOwner(req), req.params.id)));
        r.get('/v1/find/feeds/:id/things', allow, wrap((req) => feeds.things(monitorOwner(req), req.params.id, { limit: req.query.limit })));
        r.get('/v1/find/feeds/:id/things/:thing', allow, wrap((req) => feeds.thing(monitorOwner(req), req.params.id, req.params.thing)));
        r.get('/v1/find/feeds/:id/events', allow, wrap((req) => feeds.events(monitorOwner(req), req.params.id, { type: req.query.type || null, since: req.query.since || null, limit: req.query.limit })));
    }
    // Search batches: an Exchange key's batch is billed to that key item by item; a person's runs on free engines only.
    r.post('/v1/search/batches', allow, searchLimit, wrap((req, res) => batches.create(monitorOwner(req), req.body || {}, { keyId: req.exchangePrincipal ? req.exchangePrincipal.exchangeKeyId : null }).then((b) => { res.status(201); return b; })));
    r.get('/v1/search/batches', allow, wrap((req) => batches.list(monitorOwner(req))));
    r.get('/v1/search/batches/:id', allow, wrap((req) => batches.get(monitorOwner(req), req.params.id)));
    r.get('/v1/search/batches/:id/results', allow, async (req, res) => {
        try {
            const text = await batches.results(monitorOwner(req), req.params.id);
            res.set('Cache-Control', 'no-store').type('application/x-ndjson').send(text);
        } catch (err) { sendError(res, err, req.ov, log); }
    });
    r.post('/v1/search/batches/:id/cancel', allow, wrap((req) => batches.cancel(monitorOwner(req), req.params.id)));
    // Search lists: an Exchange key's list holds its max_cost_usd on the key while it builds; a person's searches free engines.
    r.post('/v1/search/lists', allow, searchLimit, wrap((req, res) => lists.create(monitorOwner(req), req.body || {}, { keyId: req.exchangePrincipal ? req.exchangePrincipal.exchangeKeyId : null }).then((l) => { res.status(201); return l; })));
    r.get('/v1/search/lists', allow, wrap((req) => lists.list(monitorOwner(req))));
    r.get('/v1/search/lists/:id', allow, wrap((req) => lists.get(monitorOwner(req), req.params.id, { rejected: req.query.rejected === '1' || req.query.rejected === 'true' })));
    r.get('/v1/search/lists/:id/items.csv', allow, async (req, res) => {
        try {
            const text = await lists.csv(monitorOwner(req), req.params.id);
            res.set('Cache-Control', 'no-store').set('Content-Disposition', `attachment; filename="${req.params.id}.csv"`).type('text/csv').send(text);
        } catch (err) { sendError(res, err, req.ov, log); }
    });
    r.post('/v1/search/lists/:id/cancel', allow, wrap((req) => lists.cancel(monitorOwner(req), req.params.id)));
    r.delete('/v1/search/lists/:id', allow, wrap((req) => lists.remove(monitorOwner(req), req.params.id)));
    // Exa's API, answered by ours: /exa/search, /exa/findSimilar, /exa/contents, /exa/answer. Errors as Exa answers them.
    for (const [path, call] of [['/exa/search', 'search'], ['/exa/findSimilar', 'findSimilar'], ['/exa/contents', 'contents'], ['/exa/answer', 'answer']]) {
        r.post(path, allow, searchLimit, async (req, res) => {
            try {
                const who = { owner: monitorOwner(req), keyId: req.exchangePrincipal ? req.exchangePrincipal.exchangeKeyId : null };
                res.set('Cache-Control', 'no-store').json(await exaCompat[call](req.body || {}, who));
            } catch (err) { exa.exaError(res, err); }
        });
    }
    // Research runs: an Exchange key's run holds its max_cost_usd on the key while it runs; a person's searches free engines.
    r.post('/v1/search/research', allow, searchLimit, wrap((req, res) => research.create(monitorOwner(req), req.body || {}, { keyId: req.exchangePrincipal ? req.exchangePrincipal.exchangeKeyId : null }).then((x) => { res.status(201); return x; })));
    r.get('/v1/search/research', allow, wrap((req) => research.list(monitorOwner(req))));
    r.get('/v1/search/research/:id', allow, wrap((req) => research.get(monitorOwner(req), req.params.id)));
    r.post('/v1/search/research/:id/cancel', allow, wrap((req) => research.cancel(monitorOwner(req), req.params.id)));
    // The run's events as Server-Sent Events: what happened so far, then each new one, then the run itself; ten minutes
    // at most (the run goes on; GET …/:id reads it).
    r.get('/v1/search/research/:id/events', allow, async (req, res) => {
        let owner, first;
        try { owner = monitorOwner(req); first = await research.eventsSince(owner, req.params.id, 0); } catch (err) { return sendError(res, err, req.ov, log); }
        res.status(200).set({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        let open = true;
        req.on('close', () => { open = false; });
        const send = (name, data) => { if (open && !res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); };
        let cur = first;
        const until = clock.now() + 600000;
        for (;;) {
            for (const e of cur.events) send(e.type, e);
            if (cur.ended || !open || clock.now() > until) break;
            await new Promise((ok) => setTimeout(ok, 1000));
            try { cur = await research.eventsSince(owner, req.params.id, cur.next); } catch { break; }
        }
        if (open && cur.ended) send('run', research.view(cur.run));
        res.end();
    });
    // Many pages read at once (12-04, Exa's Contents API; server/search/contents.js).
    r.post(
        '/v1/contents',
        allow,
        searchLimit,
        wrap((req) => search.contents(req.body || {}, searchContext(req))),
    );
    // What a link, a photo or a few words are about, with facts and the pages that say so (12-21; server/search/find.js).
    r.post('/v1/find', allow, searchLimit, wrap((req, res) => stoppableFind(req, res)));
    r.get('/v1/find/profiles', allow, wrap(() => search.findProfiles()));
    // The keys with a call to a free model running right now (one at a time per key).
    const freeCalls = new Set();
    // Exchange keys only enter inference and the search surface. They never authorize management routes.
    async function keyMiddleware(req, res, next) {
        // Exa's SDKs send their key as x-api-key: on /exa/* an Exchange key there counts as a Bearer token.
        const exaCall = req.method === 'POST' && ['/exa/search', '/exa/findSimilar', '/exa/contents', '/exa/answer'].includes(req.path);
        if (exaCall && !req.headers.authorization && /^ovx_/.test(String(req.headers['x-api-key'] || ''))) req.headers.authorization = `Bearer ${req.headers['x-api-key']}`;
        // Anthropic's SDKs send theirs as x-api-key to /v1/messages; it counts the same.
        if (req.path === '/v1/messages' && !req.headers.authorization && /^ovx_/.test(String(req.headers['x-api-key'] || ''))) req.headers.authorization = `Bearer ${req.headers['x-api-key']}`;
        const token = String(req.headers.authorization || '').replace(
            /^Bearer /,
            '',
        );
        if (!token.startsWith('ovx_')) return next();
        let claim = null;
        try {
            const isSearch =
                req.method === 'POST' &&
                [
                    '/v1/search',
                    '/v1/search/images',
                    '/v1/search/icons',
                    '/v1/search/reverse-image',
                    '/v1/search/images/unsplash/download',
                    '/v1/search/stop',
                    '/v1/fetch',
                    '/v1/contents',
                    '/v1/find',
                ].includes(req.path);
            // Moderation, rerank and transcription pick their own model (the moderation.classify prompt's, ai.embed's, the
            // live.stt route's): a caller's model name does not route them, so no preset or routing field applies.
            const ownModel = req.method === 'POST' && ['/v1/moderations', '/v1/rerank', '/v1/audio/transcriptions'].includes(req.path);
            const inference = ownModel ||
                (req.method === 'POST' && ['/v1/chat/completions', '/v1/messages', '/v1/completions', '/v1/embeddings', '/v1/images/generations', '/v1/responses'].includes(req.path));
            const models = req.method === 'GET' && ['/v1/models', '/v1/generation', '/v1/find/profiles'].includes(req.path);
            // A key manages its owner's search monitors (each run is billed to the key that made the monitor).
            const monitorCall = /^\/v1\/search\/monitors(\/mon_[0-9A-HJKMNP-TV-Z]{26}(\/(run|runs))?)?$/.test(req.path)
                || /^\/v1\/search\/batches(\/sbat_[0-9A-HJKMNP-TV-Z]{26}(\/(results|cancel))?)?$/.test(req.path)
                || /^\/v1\/search\/lists(\/slst_[0-9A-HJKMNP-TV-Z]{26}(\/(items\.csv|cancel))?)?$/.test(req.path)
                || /^\/v1\/search\/research(\/sres_[0-9A-HJKMNP-TV-Z]{26}(\/(events|cancel))?)?$/.test(req.path)
                // A Find feed is a monitor: the key that made it pays each run. Only while AI_FIND_FEEDS=1 mounts the routes.
                || (findFeeds && /^\/v1\/find\/feeds(\/mon_[0-9A-HJKMNP-TV-Z]{26}(\/(run|things|events)|\/things\/fthg_[0-9A-HJKMNP-TV-Z]{26})?)?$/.test(req.path));
            if (monitorCall || exaCall) {
                const key = await keys.resolve(token);
                if (!key) throw new AiError(401, 'token.invalid', 'Invalid, expired or revoked Exchange key');
                req.exchangePrincipal = { kind: 'user', sub: key.owner, subject: { type: 'user', id: key.owner }, ns: ['ai.*'], claims: {}, exchangeKeyId: key.id };
                return next();
            }
            if (!isSearch && !inference && !models)
                throw new AiError(
                    403,
                    'exchange.key_scope',
                    'This key only authorizes model and search calls',
                );
            const key = await keys.resolve(token);
            if (!key)
                throw new AiError(
                    401,
                    'token.invalid',
                    'Invalid, expired or revoked Exchange key',
                );
            // A transcription's form is read by its route, so its body here is empty: the hold's ceiling still rides on it.
            if (ownModel && (!req.body || typeof req.body !== 'object')) req.body = {};
            if (inference && !ownModel) req.body = await presets.expand(key.owner, req.body || {}, req.path === '/v1/messages' ? 'messages' : req.path === '/v1/responses' ? 'responses' : 'openai');
            if (inference && isPrivateClipRequest(req.body))
                throw new AiError(403, 'clip.private_model', 'Private CLIP requires the direct Vision service route');
            if (inference && !ownModel) require('../exchange/compat-routing').request(req.body || {});
            const allowed = JSON.parse(key.allowed_models);
            if (ownModel && allowed.length)
                throw new AiError(403, 'exchange.model_denied', 'This key may only use the models it lists, and this call picks its own model: use a key without a model list');
            if (inference && !ownModel && allowed.length && [req.body?.model || req.body?.models?.[0] || 'openvibe/auto', ...(req.body?.models || [])].some(model => !allowed.includes(require('../exchange/compat-routing').modelName(model).model)))
                throw new AiError(403, 'exchange.model_denied', 'This model is not allowed by this key');
            // 12-28: a chat model our own nodes serve for everyone at price 0 (providers/free-chat.js) answers a key with no
            // Balance and no hold on its monthly cap, one call at a time per key. The key's model list above still decides.
            const freeChat = inference && FREE_PATHS.has(req.path) && !(Array.isArray(req.body?.models) && req.body.models.length)
                ? await freeChatOffer(registry, req.body?.model) : null;
            if (freeChat) {
                if (freeCalls.has(key.id)) throw new AiError(429, FREE_BUSY, 'This key already has a call to a free model running; one at a time, so try again when it has finished', { retry_after_seconds: FREE_RETRY_AFTER_S });
                freeCalls.add(key.id);
                res.once('close', () => freeCalls.delete(key.id));
            }
            if (inference && req.get('idempotency-key'))
                claim = await claimRequest(db, key.owner, req.get('idempotency-key'), req.path === '/v1/chat/completions' ? req.body : { path: req.path, body: req.body });
            // The Unsplash download event is an allowed search-key action but has no engine plan or ceiling.
            const planned = isSearch && req.path !== '/v1/search/images/unsplash/download' && req.path !== '/v1/search/stop';
            if (planned) {
                const kind = req.path === '/v1/fetch' ? 'fetch'
                    : req.path === '/v1/contents' ? 'contents'
                    : req.path === '/v1/find' ? 'find'
                    : req.path === '/v1/search/reverse-image' ? 'reverse_image'
                    : req.path.split('/')[3] || 'web';
                req.searchPlan = await search.prepare(kind, req.body || {}, { subject: key.owner });
            }
            const searchCeiling = req.searchPlan?.ceiling || 0;
            const hold = models || claim?.replay ? null : await keys.reserve(
                key, isSearch ? 'search:' + req.path : ownModel ? req.path.slice(4) : require('../exchange/compat-routing').modelName(req.body?.model || req.body?.models?.[0] || 'openvibe/auto').model,
                isSearch ? (planned ? searchCeiling === 0 : true) : Boolean(freeChat),
                planned ? searchCeiling : isSearch ? 0 : Number.isFinite(req.body?.max_cost_usd) ? req.body.max_cost_usd : null,
                isSearch,
            );
            if (planned) {
                req.searchBudget = hold.amount;
                // The reserve each engine holds is its rate card's ceiling, in exact nano-USD.
                const minimum = Math.min(...req.searchPlan.candidates.map(c => c.own ? 0 : usdOf(c.ceilingNano)));
                if (hold.amount + 1e-12 < minimum) {
                    await hold.settle({ cost_usd: 0 });
                    throw new AiError(429, 'exchange.key_cap', 'The remaining key cap cannot cover this search');
                }
            }
            if (inference && !(claim?.replay && claim.maxCost === null)) {
                req.body.max_cost_usd = claim?.replay ? claim.maxCost : Math.min(
                    hold.amount,
                    Number.isFinite(req.body.max_cost_usd)
                        ? req.body.max_cost_usd
                        : hold.amount,
                );
                if (claim && !claim.replay) {
                    try { await claim.admitted(req.body.max_cost_usd); }
                    catch (err) { await hold.settle({ cost_usd: 0 }); throw err; }
                }
            }
            req.exchangePrincipal = {
                kind: 'user',
                sub: key.owner,
                subject: { type: 'user', id: key.owner },
                ns: ['ai.*'],
                claims: {},
                exchangeKeyId: key.id,
                // The key's model list: a refusal names only the free models it may call (providers/free-chat.js).
                ...(inference ? { exchangeModels: allowed } : {}),
                // A replay holds nothing, so its runs must already exist: runs.create refuses to make one (server/runs.js).
                ...(inference && claim?.replay ? { replayOnly: true } : {}),
                // The run waits behind our own sites' calls on the node and says busy with a 429 (providers/index.js).
                ...(freeChat ? { exchangeFree: freeChat.id } : {}),
            };
            if (hold) {
                let completed = false;
                let result = null,
                    tail = '';
                const json = res.json.bind(res);
                res.json = (v) => {
                    result = v;
                    return json(v);
                };
                const write = res.write.bind(res);
                res.write = (chunk, ...args) => {
                    tail = (tail + String(chunk)).slice(-65536);
                    return write(chunk, ...args);
                };
                // 'close' without 'finish' is a client that hung up: the hold still settles (at the hold, when
                // the cost is unknown), or the key would keep it until the month ends.
                const done = () => {
                    if (completed) return;
                    // A search still running when its client hung up: settle when it has stopped, at what ran.
                    if (isSearch && result?.[CHARGE] == null && res.locals.searchCharge == null && res.locals.searchSettled && !res.locals.searchSettleWaited) {
                        res.locals.searchSettleWaited = true;
                        // At most a minute: a search that never ends still gives its hold back (at the hold).
                        Promise.race([res.locals.searchSettled, new Promise((r) => setTimeout(r, 60000).unref())]).then(done, done);
                        return;
                    }
                    // Paid work the search gave up on that still runs: settle once it has ended, at what it did cost (at
                    // most a minute; then at the ceilings still booked for it, never less).
                    const late = isSearch ? ((result && result[LATE]) || (res.locals.searchFrom && res.locals.searchFrom[LATE])) : null;
                    if (late && !res.locals.searchLateWaited) {
                        res.locals.searchLateWaited = true;
                        res.locals.searchLateWaiting = true;   // the 'close' after 'finish' waits too
                        let timer = null;
                        const then = () => { clearTimeout(timer); res.locals.searchLateWaiting = false; done(); };
                        Promise.race([late, new Promise((r) => { timer = setTimeout(r, LATE_WAIT_MS); if (timer.unref) timer.unref(); })]).then(then, then);
                        return;
                    }
                    if (res.locals.searchLateWaiting) return;
                    completed = true;
                    if (!result && tail)
                        for (const line of tail
                            .split('\n')
                            .filter((l) => l.startsWith('data: '))) {
                            try {
                                const v = JSON.parse(line.slice(6));
                                if (v.usage)
                                    result = { ...result, usage: v.usage };
                                if (v.x_openvibe) result = { ...result, ...v };
                                // A /v1/responses stream ends with response.completed, its usage and x_openvibe inside.
                                if (v.type === 'response.completed' && v.response) result = { ...result, usage: v.response.usage || result?.usage, ...(v.response.x_openvibe ? { x_openvibe: v.response.x_openvibe } : {}) };
                            } catch {}
                        }
                    const usage = result?.usage || {};
                    const cost =
                        isSearch ? result?.[CHARGE] ?? (res.locals.searchFrom ? res.locals.searchFrom[CHARGE] : res.locals.searchCharge)
                            : res.getHeader('x-openvibe-replayed') === '1' && res.statusCode < 400
                                ? 0 : result?.x_openvibe?.cost_usd ?? res.locals.inferenceCharge ?? (!res.locals.inferenceAdmitted && res.writableFinished && res.statusCode < 500 && res.statusCode >= 400 ? 0 : undefined);
                    // Search uses only its own charge, never inference metadata.
                    // An early disconnect can precede run insertion. Keep its claim
                    // until a response finishes so a retry cannot take another hold.
                    hold.settle({
                        cost_usd: cost,
                        tokens_in: usage.prompt_tokens || usage.input_tokens || 0,
                        tokens_out: usage.completion_tokens || usage.output_tokens || 0,
                    }).then(() => res.writableFinished ? claim?.abandon?.() : undefined).catch(() =>
                        log.error('Exchange usage settlement failed'),
                    );
                };
                res.once('finish', done);
                res.once('close', done);
            }
            next();
        } catch (e) {
            if (claim && !claim.replay) await claim.abandon().catch(() => log.error('Exchange request cleanup failed'));
            sendError(res, e, req.ov, log);
        }
    }
    return { router: r, keyMiddleware, monitors, batches, lists, research, search };
}
module.exports = { platform };
