'use strict';
/**
 * The free model a Balance refusal names (12-28). When a person's Balance cannot pay for a run (too low, no offer with a
 * whole price, or Balance cannot be used on this server), the refusal is a 402 whose one sentence names a model that
 * our own nodes serve for everyone at price 0, so the next call works.
 *
 * Our own nodes are the OpenAI-compatible servers we run ourselves: kind openai, provider_access OWN_DEPLOYMENT and the
 * free billing profile (seed.js `local` and `local2`). The model is an active chat row of such a provider, or its default
 * model when it has no chat row. Nothing here charges, holds or gives anything: it only reads the registry.
 */

/** The run error codes where Balance could not pay: a 402 on /v1/chat/completions and /v1/messages, never a 503. */
const BALANCE_CANNOT_PAY = new Set(['billing.unavailable', 'billing.rate_unavailable']);
/** The codes whose sentence names the free model. */
const NAMES_FREE_MODEL = new Set(['billing.insufficient_funds', ...BALANCE_CANNOT_PAY]);

const ownFree = (p) => p && p.status === 'active' && p.kind === 'openai' && p.provider_access === 'OWN_DEPLOYMENT'
    && p.billing_profile === 'free' && !(p.metadata && p.metadata.synthetic)
    && Array.isArray(p.capabilities) && p.capabilities.includes('chat');

/** `<provider>/<model>` of one free chat model our own nodes serve, or null when there is none. */
async function freeChatModel(registry) {
    for (const p of (await registry.listProviders()).filter(ownFree)) {
        const rows = (await registry.listModels({ provider: p.key }))
            .filter((r) => r.status === 'active' && (r.type || 'chat') === 'chat' && !(r.metadata && r.metadata.missing_since));
        const row = rows.find((r) => r.model_key === p.default_model) || rows[0];
        const model = row ? row.model_key : p.default_model;
        if (model) return `${p.key}/${model}`;
    }
    return null;
}

/** The refusal's one sentence with the free model named, or the sentence as it was when there is none to name. */
async function withFreeModel(registry, code, detail) {
    if (!NAMES_FREE_MODEL.has(code)) return detail;
    const free = await freeChatModel(registry).catch(() => null);
    if (!free) return detail;
    return `${String(detail || 'Your Balance cannot pay for this').replace(/[\s.;:]+$/, '')}; ${free} is free for everyone, so use that model instead.`;
}

module.exports = { BALANCE_CANNOT_PAY, freeChatModel, withFreeModel };
