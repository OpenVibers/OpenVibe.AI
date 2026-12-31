'use strict';
/** Small helpers shared by every module: hashing, stable JSON, row decoding, errors. */
const crypto = require('crypto');
const svc = require('openvibe-sdk/service');
const { redact } = require('./redact');

/** JSON with sorted object keys, so equal inputs always hash equal. */
function stableStringify(value) {
    if (value === undefined) return 'null';
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

function sha256(value) {
    const s = typeof value === 'string' ? value : stableStringify(value);
    return crypto.createHash('sha256').update(s).digest('hex');
}

function parseJson(text, fallback = null) {
    if (text == null || text === '') return fallback;
    try { return JSON.parse(text); } catch { return fallback; }
}

const iso = (ms = Date.now()) => new Date(ms).toISOString();

/** An error that the API layer turns into a problem+json response: (status, code, detail?, extra?). */
const AiError = svc.createServiceError('AiError');

const PROBLEMS = { name: 'api', internalCode: 'ai.internal', internalDetail: 'internal error' };

/**
 * Any error -> problem+json (openvibe-sdk/service sendError). Only an AiError answers with its own status,
 * code and extra (extra.errors is the problem's errors list; extra.retry_after_seconds sets Retry-After, for a
 * 429 refusal and for a 503 ai.resting alike). Anything else is logged and answers 500 ai.internal: it is passed
 * on as its stack alone, so a provider error's upstream HTTP status never becomes AI's answer.
 */
/**
 * A request refused before its run has a receipt (server/runs.js withRefusalReceipt): every route that answers the
 * refusal names it in X-OpenVibe-Receipt-Id, whatever the shape of its error body.
 */
function nameRefusalReceipt(res, err) {
    const id = err && err.extra && err.extra.receipt_id;
    if (id && res && !res.headersSent) res.setHeader('X-OpenVibe-Receipt-Id', String(id));
}

function sendError(res, err, ctx, log = console) {
    const req = { ov: ctx };
    nameRefusalReceipt(res, err);
    // A key in a query string must never reach a log or an answer: the one redaction for the whole service.
    if (!(err instanceof AiError)) return svc.sendError(res, req, { stack: redact((err && err.stack) || String(err)) }, log, PROBLEMS);
    if (err.detail) err.detail = redact(err.detail);
    if (err.extra && err.extra.retry_after_seconds && !res.headersSent) res.setHeader('Retry-After', String(err.extra.retry_after_seconds));
    return svc.sendError(res, req, err, log, PROBLEMS);
}

/**
 * A secret by reference, never logged: 'env:NAME' → the value of process.env.NAME; 'vault:<provider key>' → the key an
 * owner stored for that provider from the console (server/vault.js, encrypted at rest); 'gpu-rent:<row id>' → the key
 * of a GPU AI rented (server/gpu/rent-key.js, made from AI_CREDENTIALS_KEY, never stored).
 */
function resolveSecret(ref, env = process.env) {
    if (!ref) return '';
    const rentKeys = require('./gpu/rent-key');
    if (rentKeys.isRef(ref)) return rentKeys.resolveRef(ref, env);
    const v = /^vault:([a-z0-9][a-z0-9._-]{0,63})$/.exec(String(ref));
    if (v) return require('./vault').get(v[1]);
    const m = /^env:([A-Z][A-Z0-9_]{0,63})$/.exec(String(ref));
    if (!m) return '';
    return env[m[1]] ? String(env[m[1]]) : '';
}

/**
 * A provider's key: the owner's key in the provider-key store when one is set (the admin panel's Setup tab or the
 * console), else what its secret_ref names (env:NAME, the server's settings file, stays the fallback).
 */
function providerSecret(p, env = process.env) {
    if (!p) return '';
    // A rented GPU asks for its own key only: a stored key for the same provider name is never sent to it.
    if (require('./gpu/rent-key').isRef(p.secret_ref)) return resolveSecret(p.secret_ref, env);
    const own = p.key ? require('./vault').get(p.key) : '';
    return own || resolveSecret(p.secret_ref, env);
}

function secretRefValid(ref) {
    return ref == null || ref === '' || require('./gpu/rent-key').isRef(ref) || /^env:[A-Z][A-Z0-9_]{0,63}$/.test(String(ref)) || /^vault:[a-z0-9][a-z0-9._-]{0,63}$/.test(String(ref));
}

/** Loose JSON repair, ported from Live's llm.parseJsonLoose (models emit slightly broken JSON). */
function parseJsonLoose(text) {
    if (!text) return null;
    try { return JSON.parse(text); } catch { /* */ }
    const m = String(text).match(/\{[\s\S]*\}/);
    if (!m) return null;
    const raw = m[0];
    try { return JSON.parse(raw); } catch { /* repair */ }
    try {
        let t = raw.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/,\s*([}\]])/g, '$1');
        const osq = (t.match(/\[/g) || []).length, csq = (t.match(/\]/g) || []).length;
        if (osq > csq) { t = t.replace(/\}\s*$/, ''); t += ']'.repeat(osq - csq); }
        const ocb = (t.match(/\{/g) || []).length, ccb = (t.match(/\}/g) || []).length;
        if (ocb > ccb) t += '}'.repeat(ocb - ccb);
        return JSON.parse(t);
    } catch { return null; }
}

module.exports = { stableStringify, sha256, parseJson, iso, AiError, sendError, nameRefusalReceipt, resolveSecret, providerSecret, secretRefValid, parseJsonLoose };
