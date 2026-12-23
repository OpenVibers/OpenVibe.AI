'use strict';
const express = require('express');
const { CAPS } = require('../auth');
const { request, selectGroups, eligibleOffers, DYNAMIC } = require('../exchange/compat-routing');
const { sendError } = require('../util');
const modelCatalog = require('../providers/model-catalog');
const { EXACT_ID } = modelCatalog;
const { createProviderOrder, orderedSubset } = require('../providers/order');
const key = (c) => c.provider + '\u0000' + c.model;
const NOTICE = 'Catalogue-only preview for an outside caller; live availability, account gates and budgets are checked at execution. Requested models are tried in order, each under its own variant, and an offer two of them share once, at its first place. Auto and the other openvibe aliases stay dynamic: the router picks among the candidates per run (Fast leads with the quickest measured offer, Economy with the cheapest), and only the run receipt names the model that answered. Prices are the billed rates. Sorts are judged on the same stored measurements and ratings a run reads; an offer without them is excluded, as at dispatch.';
/** The preview's answer. Never the submitted model ids themselves: a preview echoes nothing the caller sent. */
function answerOf({ entries, found, empty_reason, candidates, excluded }) {
    return {
        executable: false,
        notice: NOTICE,
        requested: {
            dynamic: DYNAMIC.includes(entries[0].model),
            models: entries.map((e, i) => ({ dynamic: DYNAMIC.includes(e.model), found: Boolean(found[i]) })),
        },
        empty_reason,
        candidates,
        excluded,
    };
}
function routingPreview({ auth, registry, pool, config = {}, log }) {
    const r = express.Router();
    /** The empty_reason of the endpoints' refusal of `model` before routing, or null when they admit it. */
    async function admission(body) {
        if (typeof body.model !== 'string' || !EXACT_ID.test(body.model.trim())) return null;
        if (!(config.modelCatalog && config.modelCatalog.enabled)) return 'unavailable';
        try {
            await modelCatalog.select({ registry, model: body.model.trim(), route: null });
            return null;
        } catch (err) {
            if (err && err.code === 'ai.model_not_found') return 'model_not_found';
            if (err && err.code === 'ai.model_unavailable') return 'unavailable';
            throw err;
        }
    }
    r.post(
        '/v1/routing/preview',
        auth.appOrCap(CAPS.appRun, CAPS.runCreate),
        async (req, res) => {
            try {
                // The run's own admission (openai.js, messages.js): model and models, one to eight, each with its variant;
                // a malformed or empty list is the run's 400, never a preview of Auto (12-22).
                const { entries, policy } = request(req.body || {});
                if (entries.some((e) => e.variant === 'online'))
                    return res
                        .status(400)
                        .json({
                            error: {
                                code: 'input.invalid',
                                message:
                                    'Grounding is not part of a routing preview',
                            },
                        });
                const providers = new Map(
                    (await registry.listProviders()).map((p) => [p.key, p]),
                );
                const rows = await registry.listModels();
                // Each requested model is a fallback group, as the engine builds it (selectedRoute): the same offers an
                // outside caller's chat run may dispatch to (eligibleOffers), never the stub.
                const offers = [];
                const found = entries.map(() => false);
                for (const [group, entry] of entries.entries())
                    for (const o of eligibleOffers({ rows, providers, model: entry.model }))
                        if (providers.get(o.provider).kind !== 'stub') {
                            found[group] = true;
                            offers.push({ ...o, group, variant: entry.variant, requested: entry.model });
                        }
                // The endpoints' own admission of `model` (openai.js, messages.js) runs before any routing: an exact id
                // is a pin, refused with the catalog off (400 ai.model_unavailable) and, with it on, checked against the
                // catalog first (404 ai.model_not_found, 400 ai.model_unavailable), so a fallback in `models` is never
                // reached (12-23: a missing exact primary previewed its fallback while Chat and Messages answered 404).
                const refused = await admission(req.body || {});
                if (refused) {
                    if (refused === 'model_not_found') found[0] = false;
                    return res.set('Cache-Control', 'no-store').json(answerOf({ entries, found, empty_reason: refused, candidates: [], excluded: [] }));
                }
                // What the run skips on the records alone (an uncensored offer under the standard policy, a model a sync
                // marked gone, a provider with no key; the pool's compatRecordSkip, for this caller): the run never tries
                // it, so neither does its preview. Which one and why stays private.
                // A developer app's run is held to free and local capacity when it is a sandbox run or no tier budget
                // governs it (runs.js freeOnly: AI_GOVERN_TIERS off); its preview applies the same app gate (12-22: an
                // app's preview listed a paid offer its run refuses, 400 ai.model_unavailable app_provider_not_allowed).
                const appRun = Boolean(req.principal && req.principal.kind === 'app');
                const freeOnly = appRun && (req.principal.env === 'sandbox' || !(config.govern && config.govern.enabled));
                const caller = { appRun, freeOnly, contentPolicy: 'standard' };
                const dispatchable = offers.filter(
                    (o) => !pool.compatRecordSkip(providers.get(o.provider), o.row, caller),
                );
                const list = [...new Map(dispatchable.map((o) => [key(o), o])).values()];
                // Judged on the evidence a run of ai.complete (route default.chat) reads: measurements and Bench ratings.
                const route = await registry.resolveRoute('default.chat');
                const facts = await pool.compatFacts({ route, operation: 'complete', sort: policy.sort });
                const answer = await selectGroups(list, dispatchable, policy, (c) =>
                    facts(c, { row: c.row, record: providers.get(c.provider) }),
                );
                // The owner's provider order for chat (server/providers/order.js), when it is on, is what the run may
                // attempt: dispatch keeps only its choices, in its order (orderedSubset), after the provider policy
                // (12-23: with the order [B] the preview listed a pinned A the run can never try). Which offers the
                // order removed stays private, as with the record skips.
                const ownerOrder = await createProviderOrder({ registry }).read('complete');
                const allowed = ownerOrder && ownerOrder.enabled === true
                    ? orderedSubset(answer.allowed, ownerOrder.choices)
                    : answer.allowed;
                // No prompt, credential, balance hold or upstream request is needed for this diagnostic.
                // Why nothing could run: no eligible model is the run's 404 ai.model_not_found; offers the run would all
                // skip are its 400 ai.model_unavailable, and offers the owner's order leaves out its 503
                // provider.unavailable (both `unavailable`); a provider policy that leaves none is its 503
                // ai.routing_unavailable.
                return res.set('Cache-Control', 'no-store').json(answerOf({
                    entries, found,
                    empty_reason: allowed.length
                        ? null
                        : !offers.length
                          ? 'model_not_found'
                          : !dispatchable.length || answer.allowed.length
                            ? 'unavailable'
                            : 'provider_policy',
                    candidates: allowed.map((c) => ({ provider: c.provider, model: c.model })),
                    excluded: answer.excluded,
                }));
            } catch (err) {
                return sendError(res, err, req.ov, log);
            }
        },
    );
    r.post(
        '/v1/presets/import/preview',
        auth.appOrCap(CAPS.appRun, CAPS.runCreate),
        (req, res) => {
            try {
                return res
                    .set('Cache-Control', 'no-store')
                    .json(
                        require('../exchange/import-preset').importPreset(
                            req.body,
                        ),
                    );
            } catch (err) {
                return sendError(res, err, req.ov, log);
            }
        },
    );
    return r;
}
module.exports = { routingPreview };
