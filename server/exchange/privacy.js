'use strict';
/**
 * The privacy label of an answer: private, anonymized or community (the plan of 2026-11-06: "a privacy
 * label on every answer (Private, Anonymized, Community), as Venice labels models but per request").
 *
 * The label is read off the offer that answered, never guessed:
 *
 *   private      the offer keeps nothing (no retention) and trains on nothing, and it is not a stranger's
 *                machine. A person's own machine is private, and so is an offer on the host's own hardware
 *                (metadata.local): the prompt never leaves the deployment OpenVibe runs.
 *   community    the offer runs on a community machine: that machine sees the prompt (as on AI Horde).
 *   anonymized   everything else: an external provider that may keep what it is sent.
 *
 * A provider that never declared a policy is labelled anonymized and its label says so (known: false):
 * the label is never better than the facts.
 *
 * The policy is declared on the provider record: metadata.data_policy =
 *   { retention: 'none' | 'limited' | 'standard', training: false, region: 'eu', trust: 'first-party' | 'community' }
 *
 * A gateway (OpenRouter) is different: it passes the prompt on to providers it picks, and to the next one when the
 * first fails, so its own declared policy says nothing about theirs (provider-privacy-1209.md:33). It is private only
 * when the routing that goes with every call (metadata.routing, which no offer can turn off: providers/openai.js)
 * holds every one of them to zero retention and no data collection: { zdr: true, data_collection: 'deny' }. Only the
 * OpenAI-format adapter sends that routing (kind 'openai'); a gateway record of another kind (anthropic, responses,
 * http) sends none of it, so its routing holds nothing. A person's own gateway key, by the provider's name or by the
 * endpoint they stored (credential.gateway), goes without the record's routing, so an answer on it is never private by
 * the house record.
 */

const LABELS = ['private', 'anonymized', 'community'];
/** A label satisfies a requirement when it is at least as strong as the one asked for. */
const RANK = { private: 0, anonymized: 1, community: 2 };

const labelRank = (label) => (RANK[label] === undefined ? RANK.anonymized : RANK[label]);
/** Does an answer with this label satisfy a requirement? ('community' asks for anything.) */
const satisfies = (label, required) => labelRank(label) <= labelRank(required);

/** The one provider kind whose adapter sends the record's metadata.routing with every call (providers/openai.js). */
const ROUTED_KIND = 'openai';

/** Does this record pass prompts on to other providers: OpenRouter by key, kind or host, or metadata.gateway? */
function isGateway(record) {
    if (!record) return false;
    if (record.metadata && record.metadata.gateway === true) return true;
    if (record.key === 'openrouter' || record.kind === 'openrouter') return true;
    let host = '';
    try { host = new URL(String(record.base_url || '')).hostname.toLowerCase(); } catch { host = ''; }
    // A fully qualified name ends in a dot (openrouter.ai.): the same host, and the same gateway.
    host = host.replace(/\.+$/, '');
    return host === 'openrouter.ai' || host.endsWith('.openrouter.ai');
}

/**
 * Is this a gateway whose every upstream and fallback is not proven to keep nothing and collect nothing? True for a
 * gateway without { zdr: true, data_collection: 'deny' } in the record's own routing, and for any answer on a
 * person's own key (credential), which is sent without that routing (providers/index.js executeWithCredential).
 */
function gatewayUnproven(record, { credential = null } = {}) {
    // The person's own key at a gateway endpoint (a stored base_url on another provider's name): the house record's
    // policy is not what answered, and none of its routing went with the call.
    if (credential && credential.provider !== 'link' && (credential.gateway === true || isGateway({ kind: credential.provider, base_url: credential.base_url }))) return true;
    if (!isGateway(record)) return false;
    if (credential) return true;
    // Only the OpenAI-format adapter puts the record's routing on the call (providers/openai.js routed()).
    if (record.kind !== ROUTED_KIND) return true;
    const r = record.metadata && record.metadata.routing;
    const held = Boolean(r && typeof r === 'object' && !Array.isArray(r) && r.zdr === true && r.data_collection === 'deny');
    return !held;
}

/** The policy a provider record declares, or null when it declares none. */
function dataPolicyOf(record) {
    const meta = (record && record.metadata) || {};
    const p = meta.data_policy;
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
    const retention = ['none', 'limited', 'standard'].includes(String(p.retention)) ? String(p.retention) : null;
    const training = typeof p.training === 'boolean' ? p.training : null;
    const region = typeof p.region === 'string' && p.region.trim() ? p.region.trim().toLowerCase() : null;
    const trust = ['first-party', 'community'].includes(String(p.trust)) ? String(p.trust) : null;
    if (!retention && training === null && !region && !trust) return null;
    return { retention, training, region, trust };
}

/**
 * The policy the router may rely on: the declared one, except that a gateway whose routing does not hold every
 * upstream to it has no proven retention or training (its region and trust stay as declared).
 */
function provenPolicyOf(record, opts) {
    const policy = dataPolicyOf(record);
    if (!policy || !gatewayUnproven(record, opts)) return policy;
    return { ...policy, retention: null, training: null };
}

/**
 * The label of one answered request.
 *
 *   record      the provider record that answered (its metadata declares the policy)
 *   credential  the person's own key's descriptor, when the answer came from their key or their machine
 */
function labelFor({ record = null, credential = null } = {}) {
    // A person's own machine (a Link credential): the prompt never left their hardware.
    if (credential && credential.provider === 'link') {
        return { label: 'private', retention: 'none', training: false, region: null, trust: 'own_machine', known: true, source: 'your own machine' };
    }
    // The host's own deployment (the local models OpenVibe runs itself): nothing leaves the machine it manages. A
    // gateway passes the prompt on whatever its record says, so it is never this; the gateway rule below decides it.
    if (record && record.metadata && record.metadata.local === true && !isGateway(record)) {
        return { label: 'private', retention: 'none', training: false, region: null, trust: 'own_deployment', known: true, source: 'OpenVibe\'s own deployment on its own hardware' };
    }
    const policy = dataPolicyOf(record);
    if (!policy) {
        return { label: 'anonymized', retention: null, training: null, region: null, trust: null, known: false, source: 'the provider declares no data policy' };
    }
    const trust = policy.trust || (record && record.metadata && record.metadata.local ? 'community' : 'first-party');
    if (trust === 'community') {
        return { label: 'community', retention: policy.retention, training: policy.training, region: policy.region, trust, known: true, source: 'a community machine sees the prompt' };
    }
    if (policy.retention === 'none' && policy.training === false && gatewayUnproven(record, { credential })) {
        return { label: 'anonymized', retention: null, training: null, region: policy.region, trust, known: false, source: 'a gateway whose routing does not hold every provider it may pass the prompt to at zero retention and no data collection' };
    }
    if (policy.retention === 'none' && policy.training === false) {
        return { label: 'private', retention: 'none', training: false, region: policy.region, trust, known: true, source: 'the offer keeps nothing and trains on nothing' };
    }
    return { label: 'anonymized', retention: policy.retention, training: policy.training, region: policy.region, trust, known: true, source: 'the offer may keep what it is sent' };
}

/**
 * The label of an answer on a person's own key (credential: { provider, base_url }), read from the house record of
 * its provider's name (record) as the receipt reads it (server/runs.js privacyLabelFor), with the fact that the key's
 * endpoint is a gateway. The router reads it before the call, so a request for private data is never sent to a key
 * whose answer would be labelled below it.
 */
function ownKeyLabel(record, credential) {
    const cred = credential || {};
    const provider = cred.provider || null;
    return labelFor({ record, credential: { provider, gateway: provider !== 'link' && isGateway({ kind: provider, base_url: cred.base_url }) } });
}

/** The label as it is written on a receipt and in x_openvibe: the class, and the facts behind it. */
function view(privacy) {
    if (!privacy) return null;
    return {
        label: privacy.label,
        retention: privacy.retention == null ? null : privacy.retention,
        training: privacy.training == null ? null : privacy.training,
        region: privacy.region == null ? null : privacy.region,
        trust: privacy.trust == null ? null : privacy.trust,
        known: Boolean(privacy.known),
    };
}

module.exports = { LABELS, labelRank, satisfies, dataPolicyOf, provenPolicyOf, isGateway, gatewayUnproven, labelFor, ownKeyLabel, view };
