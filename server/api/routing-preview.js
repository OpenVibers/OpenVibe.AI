'use strict';
const express = require('express');
const { CAPS } = require('../auth');
const { policyFor, select, eligibleOffers, DYNAMIC } = require('../exchange/compat-routing');
const { sendError } = require('../util');
function routingPreview({ auth, registry, log }) {
    const r = express.Router();
    r.post(
        '/v1/routing/preview',
        auth.appOrCap(CAPS.appRun, CAPS.runCreate),
        async (req, res) => {
            try {
                const { model, variant, policy } = policyFor(req.body || {});
                if (variant === 'online')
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
                // The same offers an outside caller's chat run may dispatch to (eligibleOffers), never the stub.
                const candidates = eligibleOffers({
                    rows: await registry.listModels(),
                    providers,
                    model,
                }).filter((c) => providers.get(c.provider).kind !== 'stub');
                const answer = await select(candidates, policy, async (c) => {
                    const p = providers.get(c.provider),
                        m = c.row;
                    const privacy = p.metadata?.data_policy || {};
                    return {
                        priceIn: m.cost?.in_per_mtok,
                        priceOut: m.cost?.out_per_mtok,
                        training: privacy.training,
                        retention: privacy.retention,
                    };
                });
                // No prompt, credential, balance hold or upstream request is needed for this diagnostic.
                return res
                    .set('Cache-Control', 'no-store')
                    .json({
                        executable: false,
                        notice: 'Catalogue-only preview for an outside caller; live availability, account gates and budgets are checked at execution. Auto stays Auto: the router picks among the candidates per run, and only the run receipt names the model that answered. Quality and speed are excluded when no measured evidence is supplied.',
                        // Never the submitted model id itself: a preview echoes nothing the caller sent.
                        requested: { dynamic: DYNAMIC.includes(model) },
                        // Why nothing could run: no eligible model is what the run itself answers as 404 ai.model_not_found.
                        empty_reason: answer.allowed.length
                            ? null
                            : candidates.length
                              ? 'provider_policy'
                              : 'model_not_found',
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
