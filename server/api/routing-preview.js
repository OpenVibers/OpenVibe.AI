'use strict';
const express = require('express');
const { CAPS } = require('../auth');
const { request, selectGroups, eligibleOffers, takesCompatRouting, DYNAMIC } = require('../exchange/compat-routing');
const { resolveRequest, normalizePolicy, withCallerDataPolicy, DEFAULT_PRESET } = require('../exchange/presets');
const { applyConstraints } = require('../exchange/constraints');
const { createCompatPresets } = require('../exchange/compat-presets');
const tier = require('../policy/tier');
const { AiError, sendError } = require('../util');
const modelCatalog = require('../providers/model-catalog');
const { EXACT_ID } = modelCatalog;
const { createProviderOrder, orderedSubset } = require('../providers/order');
const key = (c) => c.provider + '\u0000' + c.model;
const NOTICE = 'Catalogue-only preview for the caller (an OpenVibe service sees the offers its own use may run on, everyone else what the network resells), of the request as Chat Completions takes it; live availability, account gates, budgets and what the messages themselves need (tools, images, context length) are checked at execution. Requested models are tried in order, each under its own variant, and an offer two of them share once, at its first place. Auto and the other openvibe aliases stay dynamic: the router picks among the candidates per run (Fast leads with the quickest measured offer, Economy with the cheapest), and only the run receipt names the model that answered. Prices are the billed rates. Sorts are judged on the same stored measurements and ratings a run reads; an offer without them is excluded, as at dispatch.';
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
function routingPreview({ auth, registry, pool, config = {}, presets = null, db = null, log }) {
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
                let b = req.body && typeof req.body === 'object' ? req.body : {};
                // What Chat Completions (openai.js) does with the body before routing, in its order (12-23: a person's saved
                // preset previewed model_not_found while their run answered, and a data_policy, a routing preset or a
                // policy the run enforces was ignored, so the preview listed offers the run refuses).
                // A person's own saved preset is expanded into the request first.
                if (db && req.principal && req.principal.kind === 'user')
                    b = await createCompatPresets(db).expand(req.principal.subject.id, b, 'openai');
                // The routing preset (model "@preset/<name>", preset, a top-level max_price, an app key's default preset);
                // an unknown one is the run's refusal.
                const preset = await resolveRequest({ presets, principal: req.principal, body: b });
                // The content policy the run is held to (runs.js): the caller's, else the preset's adult switch.
                const askedPolicy = tier.parsePolicy(b.policy != null ? b.policy : preset && preset.policy && preset.policy.adult ? 'uncensored' : null);
                // A refused field is Chat Completions' 400 (openai.js gatewaySafe: OpenAI's 400, not 422).
                if (askedPolicy.error) throw new AiError(400, askedPolicy.error, askedPolicy.detail);
                // The preset's rules and the caller's own data_policy, as runs.js keeps them for the router.
                let presetPolicy;
                try {
                    // An app key's saved default is the floor its owner set, as at the run (runs.js, #1145).
                    const keyDefault = Boolean(preset && req.principal && req.principal.kind === 'app' && preset.name === DEFAULT_PRESET);
                    presetPolicy = withCallerDataPolicy(preset ? normalizePolicy(preset.policy || {}) : null, b.data_policy, { keyDefault });
                } catch (err) {
                    throw err && err.status === 422 ? new AiError(400, err.code, err.detail || err.message) : err;
                }
                const catalogOn = Boolean(config.modelCatalog && config.modelCatalog.enabled);
                const rawModel = b.model == null ? '' : String(b.model).trim();
                const presetModel = rawModel.toLowerCase().startsWith('@preset/');
                if (catalogOn && b.model != null && typeof b.model !== 'string') throw new AiError(400, 'input.invalid', 'model must be a string');
                if (catalogOn && b.model != null && !presetModel && (!rawModel || rawModel.length > 256))
                    throw new AiError(400, 'input.invalid', 'model must name an exact id or a dynamic alias');
                // The run's own admission (openai.js, messages.js): model and models, one to eight, each with its variant;
                // a malformed or empty list is the run's 400, never a preview of Auto (12-22). A body the endpoints do not
                // route compatibly runs on the catalog's route: with the catalog off its model is ignored (openvibe/private
                // keeps to local capacity), with it on no model or a preset is Auto and a provider's own model name is taken
                // as that provider's model (modelCatalog.select).
                let entries, policy;
                const compat = takesCompatRouting(b);
                if (compat) ({ entries, policy } = request(b));
                else {
                    const model = !catalogOn
                        ? (modelCatalog.isPrivateAlias(b.model) ? 'openvibe/private' : 'openvibe/auto')
                        : (b.model == null || presetModel ? 'openvibe/auto' : rawModel);
                    ({ entries, policy } = request({ model }));
                }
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
                // A first-party service's run is OpenVibe's own use, not resale: dispatch admits it to offers an outside
                // caller never gets (engine.js selectedRoute firstParty; the pool's accessOffered), so its preview does
                // too (12-23: a service's preview listed none of them, a false empty). Every other caller is outside.
                const firstParty = Boolean(req.principal && !req.principal.kind && req.principal.subject && req.principal.subject.type === 'service');
                const offers = [];
                const found = entries.map(() => false);
                for (const [group, entry] of entries.entries())
                    for (const o of eligibleOffers({ rows, providers, model: entry.model, named: catalogOn && !compat, firstParty }))
                        if (providers.get(o.provider).kind !== 'stub') {
                            found[group] = true;
                            offers.push({ ...o, group, variant: entry.variant, requested: entry.model });
                        }
                // The endpoints' own admission of `model` (openai.js, messages.js) runs before any routing: an exact id
                // is a pin, refused with the catalog off (400 ai.model_unavailable) and, with it on, checked against the
                // catalog first (404 ai.model_not_found, 400 ai.model_unavailable), so a fallback in `models` is never
                // reached (12-23: a missing exact primary previewed its fallback while Chat and Messages answered 404).
                const refused = await admission(b);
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
                const caller = { appRun, freeOnly, contentPolicy: askedPolicy.policy, ...(firstParty ? { requesterType: 'service' } : {}) };
                const dispatchable = offers.filter(
                    (o) => !pool.compatRecordSkip(providers.get(o.provider), o.row, caller),
                );
                let list = [...new Map(dispatchable.map((o) => [key(o), o])).values()];
                // The routing preset's rules and data policy (the pool's applyConstraints, before the provider policy), on
                // the facts a run judges them on. An offer a rule removes is excluded by the rule's name, never its values.
                const presetExcluded = [];
                if (presetPolicy && Object.keys(presetPolicy).length) {
                    const kept = await applyConstraints({ list, policy: presetPolicy,
                        facts: (c) => pool.constraintFacts(c, { row: c.row, record: providers.get(c.provider) }) });
                    list = kept.order;
                    for (const x of kept.excluded) presetExcluded.push({ provider: x.provider, model: x.model, reason: 'preset.' + String(x.reason).split(' ')[0] });
                }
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
                // ai.routing_unavailable, and a routing preset or data policy that leaves none its 400 max_price refusal or
                // 503 privacy refusal (all `provider_policy`).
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
                    excluded: [...presetExcluded, ...answer.excluded],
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
