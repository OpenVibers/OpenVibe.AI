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

/**
 * An Exchange key may use these with no Balance and no hold on its monthly cap (12-28): one call at a time per key, behind
 * our own sites' calls on the node's one queue (server/providers/index.js localTurn), and a 429 with this Retry-After when
 * the node stays busy with a site's call for longer than FREE_WAIT_MS.
 */
const FREE_WAIT_MS = 4000;
const FREE_RETRY_AFTER_S = 15;
const FREE_BUSY = 'exchange.free_busy';

/** The free chat model a key asked for, as { provider, model, id }, or null when it is not one (an alias never is). */
async function freeChatOffer(registry, asked) {
    const name = String(asked == null ? '' : asked).trim();
    const slash = name.indexOf('/');
    if (slash <= 0) return null;
    const p = await registry.getProvider(name.slice(0, slash)).catch(() => null);
    if (!ownFree(p)) return null;
    const model = name.slice(slash + 1);
    const row = await registry.getModel(p.key, model).catch(() => null);
    // The provider's own model with no row of its own, or an active chat row that is not gone.
    const ok = row ? row.status === 'active' && (row.type || 'chat') === 'chat' && !(row.metadata && row.metadata.missing_since) : model === p.default_model;
    return ok ? { provider: p.key, model, id: `${p.key}/${model}` } : null;
}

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

module.exports = { BALANCE_CANNOT_PAY, FREE_WAIT_MS, FREE_RETRY_AFTER_S, FREE_BUSY, ownFree, freeChatOffer, freeChatModel, withFreeModel };
