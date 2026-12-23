'use strict';
const express = require('express');
const { CAPS } = require('../auth');
const { request, selectGroups, eligibleOffers, DYNAMIC } = require('../exchange/compat-routing');
const { sendError } = require('../util');
const key = (c) => c.provider + '\u0000' + c.model;
function routingPreview({ auth, registry, pool, config = {}, log }) {
    const r = express.Router();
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
                // No prompt, credential, balance hold or upstream request is needed for this diagnostic.
                return res
                    .set('Cache-Control', 'no-store')
                    .json({
                        executable: false,
                        notice: 'Catalogue-only preview for an outside caller; live availability, account gates and budgets are checked at execution. Requested models are tried in order, each under its own variant, and an offer two of them share once, at its first place. Auto and the other openvibe aliases stay dynamic: the router picks among the candidates per run (Fast leads with the quickest measured offer, Economy with the cheapest), and only the run receipt names the model that answered. Prices are the billed rates. Sorts are judged on the same stored measurements and ratings a run reads; an offer without them is excluded, as at dispatch.',
                        // Never the submitted model ids themselves: a preview echoes nothing the caller sent.
                        requested: {
                            dynamic: DYNAMIC.includes(entries[0].model),
                            models: entries.map((e, i) => ({
                                dynamic: DYNAMIC.includes(e.model),
                                found: found[i],
                            })),
                        },
                        // Why nothing could run: no eligible model is the run's 404 ai.model_not_found; offers the run
                        // would all skip are its 400 ai.model_unavailable; a provider policy that leaves none is its 503
                        // ai.routing_unavailable.
                        empty_reason: answer.allowed.length
                            ? null
                            : !offers.length
                              ? 'model_not_found'
                              : !dispatchable.length
                                ? 'unavailable'
                                : 'provider_policy',
                        candidates: answer.allowed.map((c) => ({
                            provider: c.provider,
                            model: c.model,
                        })),
                        excluded: answer.excluded,
                    });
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
