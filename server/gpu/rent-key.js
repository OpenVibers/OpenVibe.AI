'use strict';
/**
 * The key a rented GPU's llama-server asks for (`--api-key`).
 *
 * Every rent, a person's own endpoint or a shared catalog offer, gets its own key, made from the rent's row id and
 * the server's AI_CREDENTIALS_KEY. It is never stored, it is the same after a restart, and only AI can make it. AI
 * sends it as a Bearer token on the health check, on every request the own-endpoint proxy forwards
 * (server/gpu/endpoints.js forward) and, for a shared offer, from the router: the offer is registered with
 * auth_mode bearer and the secret reference `gpu-rent:<row id>` (server/util.js resolveSecret).
 *
 * Without AI_CREDENTIALS_KEY no key can be made: keyFor answers null and the reference resolves to '' (the router
 * then sends that offer nothing).
 */
const { createHmac } = require('node:crypto');

/** A rent's row id (provisioner.js LABEL_RE). */
const ID_RE = /^openvibe-[0-9a-f]{12}$/;
const REF_RE = /^gpu-rent:(openvibe-[0-9a-f]{12})$/;

function secretOf(env) {
    const hex = String((env && env.AI_CREDENTIALS_KEY) || '').trim();
    return /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : null;
}

/** Whether a rent's key can be made with this environment. */
function canKey(env) { return Boolean(secretOf(env)); }

/** The key of the rent `id`, or null when no key can be made. */
function keyFor(id, env) {
    const secret = secretOf(env);
    if (!secret || !id) return null;
    return createHmac('sha256', secret).update('ai.gpu-rent-key:' + String(id)).digest('base64url');
}

/** The secret reference a shared offer is registered with: a name, never the key. */
function refFor(id) {
    if (!ID_RE.test(String(id || ''))) throw new TypeError('not a GPU rent id');
    return 'gpu-rent:' + id;
}

/** The rent id a reference names, or null when it is not a rent reference. */
function idOfRef(ref) {
    const m = REF_RE.exec(String(ref || ''));
    return m ? m[1] : null;
}

const isRef = (ref) => idOfRef(ref) !== null;

/** 'gpu-rent:<id>' → that rent's key ('' when it cannot be made). */
function resolveRef(ref, env) {
    const id = idOfRef(ref);
    return id ? (keyFor(id, env) || '') : '';
}

module.exports = { canKey, keyFor, refFor, idOfRef, isRef, resolveRef };
