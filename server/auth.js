'use strict';
/**
 * Authentication: callers present OpenVibe.Network service tokens (RS256 client-credentials JWTs,
 * audience openvibe.ai), verified with openvibe-contracts serviceAuth.verifyServiceToken (the claim
 * schema, sandbox refusal, issuer and audience). Only the KEY comes from the SDK: one JWKS client per
 * URL (openvibe-sdk/auth jwksClient) gives fresh keys, the last good keys through an outage,
 * exponential backoff, and a rotation honoured on an unknown kid. OV_NETWORK_PUBLIC_KEY still pins a
 * PEM, which skips the fetch entirely.
 *
 * Capability ids are decided by openvibe-contracts: an id the pinned release does not know is refused,
 * never silently allowed (ai.app.run, developer apps, is registered since openvibe-contracts 0.109.0).
 *
 * Namespaces fail closed: a service token may only run workflows inside the namespaces its `ns`
 * claim holds (the same matching as contracts' namespaceAllowed: 'live.*' allows 'live.translate').
 * A token without one runs nothing. Every caller's Network grant names its namespaces; the fallback
 * for ns-less service tokens (AI_NS_FALLBACK) and the open-rule lever (AI_NS_REQUIRED=false), shims
 * C-22 and C-23, were retired on 2026-09-28 once no token without `ns` was left.
 *
 * Developer apps (ADR-014): an app token (sub app:app_<ULID>, project_id, env sandbox|production)
 * is refused on every first-party route whatever ids it was granted, and judged only on ai.app.run
 * on the routes that take it (appOrCap below). Only there is a sandbox app token accepted; the
 * routes that do not take one refuse env=sandbox with token.sandbox_refused, as before.
 */
const { serviceAuth, capabilities, http } = require('openvibe-contracts');
const { jwksClient, jwksStatus, verifyUserToken } = require('openvibe-sdk/auth');
const apps = require('./apps');

const CAPS = Object.freeze({
    runCreate: 'ai.run.create',
    runRead: 'ai.run.read',
    workflowManage: 'ai.workflow.manage',
    providerManage: 'ai.provider.manage',
    usageRead: 'ai.usage.read',
    // A product reports the AI calls it made without AI (Contracts 0.421.0, ai.call-report@1): AI prices,
    // dedupes and publishes each as ai.call.recorded@1, so one meter covers every AI call on the network.
    usageReport: 'ai.usage.report',
    credentialManage: 'ai.credential.manage',
    quotaAttributionManage: 'ai.quota.attribution.manage',
    appRun: 'ai.app.run',
    // AI Exchange D8: the public capability a developer app calls the inference routes with (Contracts 0.284.0).
    actionsRead: 'ai.actions.read',
    // D11: Network's admin proxy, acting for the owner, manages ai.exchange and ai.provider_keys (Contracts 0.288.0).
    configManage: 'ai.config.manage',
    // The Exchange platform API's icon reference search, held by OpenVibe.Design alone (Contracts 0.407.0).
    exchangeSearchIcons: 'exchange.search.icons',
});

// A person's own Network token (audience openvibe.ai): the same checks server/me.js applies, so a person may run
// and pay for themselves on the model routes. A service, app, module or node token is never a person.
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const NON_PERSON = /^(svc|app|mod|node|agent):/;
const PRINCIPAL_TYPES = ['service', 'app', 'mod', 'node', 'agent'];
// A person runs the model API only: their token may not reach a product's own workflow namespace.
const PERSON_NS = ['ai.*'];

/**
 * The Network signing keys, through the SDK's process-wide JWKS client (one per URL). A pinned
 * OV_NETWORK_PUBLIC_KEY PEM skips the fetch entirely; /api/ready reports either as ready.
 */
function createNetworkKeys({ config }) {
    const pinned = config.networkPublicKey || null;
    return {
        pinned: Boolean(pinned),
        /** Every JWKS client's state (url, ready, keys, fetchedAt, stale, failures, lastError, nextTryAt). */
        status: () => (pinned ? [{ url: null, ready: true, keys: 1, pinned: true }] : jwksStatus()),
    };
}

/** Exact id or `family.*` grant (the rule openvibe-contracts applies to the capabilities it knows). */
function hasCap(claims, id) {
    const granted = claims && Array.isArray(claims.cap) ? claims.cap : [];
    return granted.some(g => g === id || (g.endsWith('.*') && id.startsWith(g.slice(0, -1))));
}

function allows(claims, id) {
    // Media's dedicated caption-read grant lives in the media.captions namespace and is accepted only by the
    // Media captions read contract (audio-lines captions route verifies the exact claims itself); it must never
    // satisfy an ordinary capability reader such as the seller dashboard or run readers.
    if (claims && Array.isArray(claims.ns) && claims.ns.includes('media.captions')) {
        return { allowed: false, code: 'capability.denied', reason: 'the media.captions grant is accepted only by the Media captions read contract' };
    }
    if (!hasCap(claims, id)) return { allowed: false, code: 'capability.denied', reason: `${id} not granted` };
    if (!capabilities.get(id)) return { allowed: false, code: 'capability.denied', reason: `${id} is not a capability this release knows` };
    const c = capabilities.check(claims, id);
    return c;
}

/** The namespaces a principal may run: its `ns` claim, nothing else. */
function effectiveNamespaces(principal) {
    return principal && Array.isArray(principal.ns) ? principal.ns.filter(n => typeof n === 'string' && n) : [];
}

function namespaceAllowed(principal, workflowKey) {
    return capabilities.namespaceAllowed(effectiveNamespaces(principal), workflowKey);
}

function bearer(req) {
    const h = String(req.headers.authorization || '');
    return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

/** Is this token an app principal? (actor_type app and the app:app_<ULID> subject are both required.) */
function isAppClaims(claims) {
    return Boolean(claims) && claims.actor_type === 'app' && /^app:app_/.test(String(claims.sub));
}

/** svc:live -> { type: 'service', id: 'live' }; app:/mod: principals keep their type. */
function principalSubject(sub) {
    const m = /^(svc|app|mod):(.+)$/.exec(String(sub || ''));
    if (!m) return null;
    return { type: m[1] === 'svc' ? 'service' : m[1], id: m[2] };
}

function createAuth({ config, log = console }) {
    function allowsLocal(claims, id) { return allows(claims, id); }

    /**
     * Why a token was refused, in the log (11-28: ten outside callers were answered 401 on /api/v1/allowed-keys and
     * /v1/chat/completions and nothing said why). The error code and what the token claims, unverified: issuer,
     * audience, the kind of subject, expiry. Never the token, never a person's id; once a minute per code and route.
     */
    const refusals = new Map();
    function noteRefusal(req, code, token) {
        const route = String(req.path || '').replace(/usr_[0-9A-HJKMNP-TV-Z]{26}/g, 'usr_…').split('/').slice(0, 5).join('/');
        const key = `${code}|${req.method} ${route}`;
        const at = Date.now();
        if ((refusals.get(key) || 0) > at - 60_000) return;
        if (refusals.size > 500) refusals.clear();
        refusals.set(key, at);
        let said = 'not a JWT';
        try {
            const p = JSON.parse(Buffer.from(String(token).split('.')[1] || '', 'base64url').toString('utf8'));
            const sub = String(p.sub || '');
            said = `iss=${String(p.iss || '-').slice(0, 60)} aud=${[].concat(p.aud || []).join(',').slice(0, 80) || '-'} sub=${/^usr_/.test(sub) ? 'a person' : (sub.slice(0, 40) || '-')}`
                + ` exp=${Number.isFinite(Number(p.exp)) ? new Date(Number(p.exp) * 1000).toISOString() : '-'}`;
        } catch { /* not a JWT: an API key or garbage */ }
        log.warn(`[auth] refused ${req.method} ${route}: ${code} (${said})`);
    }

    /** The kid a token's header names (null when absent or undecodable). */
    function headerKid(token) {
        try { return JSON.parse(Buffer.from(String(token).split('.')[0], 'base64url').toString('utf8')).kid || null; } catch { return null; }
    }

    /**
     * A Network service/app token: the key from the SDK's JWKS client (or the pinned PEM), every rule
     * from openvibe-contracts' verifyServiceToken (identity.service-token-claims@1). env: sandbox is
     * refused unless the caller opted in (only the routes that take ai.app.run do).
     */
    async function verify(token, { acceptSandbox = false } = {}) {
        const check = (publicKey) => serviceAuth.verifyServiceToken(token, { publicKey, issuer: config.issuer, audience: config.audience, acceptSandbox });
        if (config.networkPublicKey) return check(config.networkPublicKey);
        let keys;
        try { keys = await jwksClient(config.networkJwksUrl, { log }).keysForKid(headerKid(token)); } catch (err) {
            // token.no_key (503): no keys loaded yet, so nothing can be verified; retryable, as before. The
            // SDK's message names the internal JWKS URL and the fetch error: logged by the client, never answered.
            return { ok: false, code: 'token.unavailable', reason: 'signing key not loaded yet' };
        }
        const kid = headerKid(token);
        const byKid = kid ? keys.filter((k) => k.kid === kid) : [];
        let last = { ok: false, code: 'token.unavailable', reason: 'no signing key' };
        for (const k of byKid.length ? byKid : keys) {
            last = check(k.key);
            if (last.ok || last.code !== 'token.bad_signature') return last;
        }
        return last;
    }

    /**
     * Express guard for first-party service routes. `anyOf` lists capability ids; one granted is
     * enough. An app token is refused whatever ids it was granted (only appOrCap takes one).
     * Sets req.principal = { sub, subject: {type,id}, cap, ns, jti }.
     */
    function requireCap(...anyOf) {
        return async function capGuard(req, res, next) {
            const ctx = req.ov;
            try {
                const token = bearer(req);
                if (!token) return http.sendProblem(res, 401, 'token.missing', { detail: 'a service token (audience openvibe.ai) is required', ctx });
                const r = await verify(token);
                if (!r.ok) {
                    if (r.code !== 'token.unavailable') noteRefusal(req, r.code, token);
                    return http.sendProblem(res, r.code === 'token.unavailable' ? 503 : 401, r.code, { detail: r.reason, ctx });
                }
                if (isAppClaims(r.claims)) return http.sendProblem(res, 403, 'capability.denied', { detail: 'app tokens are not accepted on this route', ctx });
                let decision = null;
                for (const id of anyOf) {
                    decision = allowsLocal(r.claims, id);
                    if (decision.allowed) break;
                }
                if (!decision.allowed) return http.sendProblem(res, 403, decision.code, { detail: anyOf.length > 1 ? `one of ${anyOf.join(', ')} is required` : decision.reason, ctx });
                const subject = principalSubject(r.claims.sub);
                // A run token names the person the service acts for (Codes C3). Runs read it as the payer and the
                // free allowance's owner; without it a service run would have no account of its own.
                const onBehalfOf = typeof r.claims.on_behalf_of === 'string' ? r.claims.on_behalf_of : null;
                req.principal = { sub: r.claims.sub, subject, onBehalfOf, cap: r.claims.cap, ns: r.claims.ns || [], jti: r.claims.jti, claims: r.claims };
                return next();
            } catch (err) {
                log.error(`[auth] ${req.method} ${req.path}: ${(err && err.stack) || err}`);
                if (!res.headersSent) http.sendProblem(res, 500, 'internal.error', { detail: 'internal error', ctx });
            }
        };
    }

    /**
     * The person behind a user token, or null. A person runs the model API for themselves and pays with their own
     * allowance or Balance; their token must name audience openvibe.ai and must not act for anyone else. Service,
     * app, module, node and delegation tokens are never a person.
     */
    /**
     * Did this request come from Exchange's own server, forwarding the signed-in person's site session? The rule
     * server/me.js applies to Exchange's writes: Exchange's Origin, and no cross-site fetch. Only the routes that opt in
     * (appOrCap's { exchangeSession }: the search routes Exchange's search page calls) take such a token.
     */
    function fromExchange(req) {
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin' && site !== 'none') return false;
        try { return Boolean(config.exchangeUrl) && new URL(String(req.headers.origin || '')).origin === new URL(config.exchangeUrl).origin; } catch { return false; }
    }

    async function personFor(token, { siteSession = false } = {}) {
        let claims;
        try {
            claims = await verifyUserToken(token, {
                ...(config.networkPublicKey ? { publicKey: config.networkPublicKey } : { jwks: config.networkJwksUrl }),
                issuer: config.issuer, audience: siteSession ? [config.audience, 'openvibe.network'] : config.audience, now: Date.now(), log,
            });
        } catch { return null; }
        if (!claims || NON_PERSON.test(String(claims.sub || '')) || PRINCIPAL_TYPES.includes(claims.actor_type)) return null;
        if (claims.on_behalf_of != null) return null;
        const id = SUBJECT_RE.test(String(claims.subject_id || '')) ? claims.subject_id : (SUBJECT_RE.test(String(claims.sub || '')) ? claims.sub : null);
        if (!id) return null;
        // The person's session forwarded by Exchange's server (fromExchange): the person is on Exchange's own pages (its
        // search), which is OpenVibe's product, not API access. The resale gate reads it (12-08). Marked whatever the token's
        // audiences: a Network session names AI's audience as well as its own, so the 12-08 audience test never marked one
        // (12-09: with the catalog on, signed-in searches on Exchange lost their answers).
        return { kind: 'user', sub: claims.sub, subject: { type: 'user', id }, ns: [...PERSON_NS], cap: claims.cap, claims, ...(siteSession ? { siteSession: true } : {}) };
    }

    /**
     * A guard for the routes a developer app may use (ADR-014; ai.app.run). A first-party service
     * token is judged on anyOf exactly as requireCap; an app token (actor_type app) is judged only on
     * appCap, and becomes req.principal whose SUBJECT IS ITS PROJECT, so every run, quota, attribution
     * and free allowance of the app is the project's. A sandbox app token is accepted here and
     * nowhere else. Sets req.principal.kind = 'app' with appId, projectId, projectKey, env and the
     * app's namespaces. A person's own token is accepted too (kind 'user', namespace ai.*): they run
     * for themselves, and only their own allowance or Balance can pay.
     */
    function appOrCap(appCap, ...anyOf) {
        // A trailing { exchangeSession: true }: the person's site session (audience openvibe.network) is taken too when
        // Exchange's server forwards it (fromExchange). Exchange's search page searched as the person with that token
        // and every search answered 401 token.wrong_audience until 2026-11-15.
        const opts = anyOf.length && typeof anyOf[anyOf.length - 1] === 'object' ? anyOf.pop() : {};
        const appCaps = Array.isArray(appCap) ? appCap : [appCap];
        const serviceGuard = requireCap(...anyOf);
        return async function appOrCapGuard(req, res, next) {
            const ctx = req.ov;
            const token = bearer(req);
            if (!token) return serviceGuard(req, res, next);   // token.missing, with requireCap's wording
            try {
                const r = await verify(token, { acceptSandbox: true });
                if (!r.ok) {
                    const person = await personFor(token, { siteSession: opts.exchangeSession === true && fromExchange(req) });
                    if (person) { req.principal = person; return next(); }
                    return await serviceGuard(req, res, next);
                }
                if (!isAppClaims(r.claims)) return await serviceGuard(req, res, next);
                const app = apps.appPrincipal(r.claims);
                if (app.error) { noteRefusal(req, 'token.invalid_claims', token); return http.sendProblem(res, 401, 'token.invalid_claims', { detail: app.error, ctx }); }
                let decision = null;
                for (const id of appCaps) {
                    decision = allowsLocal(r.claims, id);
                    if (decision.allowed) break;
                }
                if (!decision.allowed) return http.sendProblem(res, 403, decision.code, { detail: appCaps.length > 1 ? `one of ${appCaps.join(', ')} is required` : decision.reason, ctx });
                req.principal = {
                    kind: 'app', sub: r.claims.sub, subject: { type: 'project', id: app.projectId },
                    appId: app.appId, projectId: app.projectId, projectKey: app.projectKey, env: app.env, onBehalfOf: app.onBehalfOf,
                    cap: r.claims.cap, ns: apps.namespacesOf(app.projectKey), jti: r.claims.jti, claims: r.claims,
                };
                return next();
            } catch (err) {
                log.error(`[auth] ${req.method} ${req.path}: ${(err && err.stack) || err}`);
                if (!res.headersSent) http.sendProblem(res, 500, 'internal.error', { detail: 'internal error', ctx });
            }
        };
    }

    /**
     * A service token on anyOf as requireCap, or a person's own token (who runs for themselves only). A trailing
     * { exchangeSession: true } also takes the person's site session when Exchange's server forwards it (fromExchange),
     * as appOrCap does: Exchange's Keys and Presets pages answered 502 (401 token.wrong_audience here) until 2026-12-07.
     */
    function personOrCap(...anyOf) {
        const opts = anyOf.length && typeof anyOf[anyOf.length - 1] === 'object' ? anyOf.pop() : {};
        const serviceGuard = requireCap(...anyOf);
        return async function personOrCapGuard(req, res, next) {
            const ctx = req.ov;
            const token = bearer(req);
            if (!token) return serviceGuard(req, res, next);
            try {
                const r = await verify(token);
                if (r.ok) return await serviceGuard(req, res, next);
                const person = await personFor(token, { siteSession: opts.exchangeSession === true && fromExchange(req) });
                if (person) { req.principal = person; return next(); }
                return await serviceGuard(req, res, next);
            } catch (err) {
                log.error(`[auth] ${req.method} ${req.path}: ${(err && err.stack) || err}`);
                if (!res.headersSent) http.sendProblem(res, 500, 'internal.error', { detail: 'internal error', ctx });
            }
        };
    }

    /** Does the authenticated principal also hold `id`? (for owner-or-admin checks) */
    function principalHas(req, id) { return Boolean(req.principal && allows(req.principal.claims, id).allowed); }

    return { verify, requireCap, appOrCap, personOrCap, principalHas };
}

module.exports = { CAPS, createNetworkKeys, createAuth, hasCap, allows, isAppClaims, namespaceAllowed, effectiveNamespaces, principalSubject, bearer };
