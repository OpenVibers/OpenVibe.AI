'use strict';
const assert = require('node:assert/strict');
const { boot, token, ALL } = require('./helpers');
(async () => {
    const h = await boot();
    try {
        const auth = 'Bearer ' + token('live', ALL);
        const call = async (path, body, extra = {}) =>
            fetch(h.base + path, {
                method: 'POST',
                headers: {
                    authorization: auth,
                    'content-type': 'application/json',
                    ...extra,
                },
                body: JSON.stringify(body),
            });
        for (const path of ['/v1/routing/preview', '/v1/presets/import/preview']) assert.equal(
            (
                await fetch(h.base + path, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: '{}',
                })
            ).status,
            401,
        );
        const listProviders = h.registry.listProviders;
        const listModels = h.registry.listModels;
        const realFetch = global.fetch;
        const createRun = h.runs.create;
        let upstreamCalls = 0;
        let modelCalls = 0;
        global.fetch = (url, ...args) => {
            if (String(url).startsWith(h.base + '/')) return realFetch(url, ...args);
            upstreamCalls++;
            throw new Error('Preview attempted an account or provider fetch');
        };
        h.runs.create = () => { modelCalls++; throw new Error('Preview attempted inference'); };
        h.registry.listProviders = async () => [
            { key: 'public-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: {} },
            { key: 'hidden-fixture', kind: 'openai', status: 'active', metadata: { hidden: true } },
            { key: 'restricted-fixture', kind: 'openai', status: 'active', provider_access: 'RESTRICTED' },
            { key: 'byok-fixture', kind: 'openai', status: 'active', provider_access: 'CUSTOMER_BYOK' },
            // No verified access: an outside caller's run never dispatches here, so neither may its preview list it.
            { key: 'unverified-fixture', kind: 'openai', status: 'active', metadata: {} },
            // The host's own model: openvibe/private's only capacity.
            { key: 'local-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: { local: true } },
            // Resellable, but no key is configured: dispatch skips it (no_credentials).
            { key: 'nokey-fixture', kind: 'openai', status: 'active', auth_mode: 'bearer', secret_ref: 'env:OV_PREVIEW_TEST_ABSENT_KEY', provider_access: 'OWN_DEPLOYMENT', metadata: {} },
        ];
        const chat = (provider_key, model_key, extra = {}) => ({ provider_key, model_key, type: 'chat', status: 'active', supports: {}, metadata: {}, cost: {}, ...extra });
        h.registry.listModels = async () => [
            ...['public-fixture', 'hidden-fixture', 'restricted-fixture', 'byok-fixture', 'unverified-fixture'].map((p) => chat(p, p + '-model', { cost: { in_per_mtok: 1, out_per_mtok: 2 } })),
            ...[{ hidden: true }, { provider_access: 'RESTRICTED' }, { provider_access: 'CUSTOMER_BYOK' }].map((metadata, i) => chat('public-fixture', 'private-model-' + i, { metadata })),
            // A picture model: a chat run under Auto never dispatches to it.
            { provider_key: 'public-fixture', model_key: 'picture-model', type: 'image', status: 'active', metadata: {}, cost: {} },
            chat('public-fixture', 'second-model', { cost: { in_per_mtok: 0, out_per_mtok: 0 } }),
            chat('local-fixture', 'local-model', { cost: { in_per_mtok: 0, out_per_mtok: 0 } }),
            // A model sync marked gone: every run skips it (model_gone), so the preview may not advertise it.
            chat('public-fixture', 'gone-model', { metadata: { missing_since: '2026-12-01T00:00:00.000Z' } }),
            chat('nokey-fixture', 'nokey-model'),
        ];
        try {
        // An outside caller (a person's own token): what the network may resell. A first-party service sees more (below).
        const outsideCaller = { authorization: 'Bearer ' + token('dana', ALL, { sub: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPS', actorType: 'user' }) };
        const preview = await call('/v1/routing/preview', {
            model: 'openvibe/auto',
            provider: {},
        }, outsideCaller);
        assert.equal(preview.status, 200);
        const visible = await preview.json();
        assert.equal(visible.executable, false);
        const auto = [
            { provider: 'public-fixture', model: 'public-fixture-model' },
            { provider: 'public-fixture', model: 'second-model' },
            { provider: 'local-fixture', model: 'local-model' },
        ];
        assert.deepEqual(visible.candidates, auto, 'Auto: neither the gone model nor the keyless provider');
        assert.deepEqual(visible.excluded, []);
        // Auto stays a dynamic choice in the preview, and an empty list says why the run would refuse.
        assert.deepEqual(visible.requested, { dynamic: true, models: [{ dynamic: true, found: true }] });
        assert.equal(visible.empty_reason, null);
        const previewOf = async (input) => (await call('/v1/routing/preview', input, outsideCaller)).json();
        // A first-party service's run is OpenVibe's own use (engine.js selectedRoute firstParty, the pool's accessOffered):
        // it may run on a RESTRICTED offer an outside caller never gets, so its preview lists it (12-23 review: a false empty).
        const servicePreviewOf = async (input) => (await call('/v1/routing/preview', input)).json();
        const restrictedRow = { provider: 'public-fixture', model: 'private-model-1' };
        assert.deepEqual((await servicePreviewOf({ model: 'openvibe/auto', provider: {} })).candidates, [auto[0], restrictedRow, auto[1], auto[2]], 'a service: its own use includes the RESTRICTED offer');
        const servicePin = await servicePreviewOf({ model: 'public-fixture/private-model-1' });
        assert.deepEqual([servicePin.candidates, servicePin.empty_reason], [[restrictedRow], null], 'a service may pin it');
        const outsidePin = await previewOf({ model: 'public-fixture/private-model-1' });
        assert.deepEqual([outsidePin.candidates, outsidePin.empty_reason], [[], 'model_not_found'], 'an outside caller may not');
        for (const model of ['hidden-fixture/hidden-fixture-model', 'byok-fixture/byok-fixture-model', 'public-fixture/private-model-0', 'public-fixture/private-model-2'])
            assert.deepEqual((await servicePreviewOf({ model })).candidates, [], model + ': hidden and BYOK stay out for a service too');
        const bare = await previewOf({ model: 'openvibe' });
        assert.deepEqual([bare.requested.dynamic, bare.candidates], [true, auto], 'the bare alias is Auto, as at dispatch');
        const pinned = await previewOf({ model: 'public-fixture/public-fixture-model' });
        assert.deepEqual([pinned.requested, pinned.candidates, pinned.empty_reason], [{ dynamic: false, models: [{ dynamic: false, found: true }] }, [auto[0]], null], 'a pin in the provider/model form previews as it dispatches');
        for (const model of ['public-fixture/picture-model', 'unverified-fixture/unverified-fixture-model', 'nobody/none']) {
            const none = await previewOf({ model });
            assert.deepEqual([none.candidates, none.empty_reason], [[], 'model_not_found'], model);
        }
        const ignored = await previewOf({ model: 'openvibe/auto', provider: { ignore: ['public-fixture', 'local-fixture'] } });
        assert.deepEqual([ignored.candidates, ignored.empty_reason], [[], 'provider_policy']);

        // (1) The run's own parsing: an explicit models list, each model a fallback group under its own variant, in order.
        const listed = await previewOf({ models: ['public-fixture/second-model', 'public-fixture/public-fixture-model'] });
        assert.deepEqual([listed.candidates, listed.requested.dynamic], [[auto[1], auto[0]], false], 'models is the fallback order, not Auto');
        const fallback = await previewOf({ model: 'nobody/none', models: ['public-fixture/second-model'] });
        assert.deepEqual([fallback.candidates, fallback.empty_reason, fallback.requested.models], [[auto[1]], null, [{ dynamic: false, found: false }, { dynamic: false, found: true }]], 'a missing primary falls back');
        const perModel = await previewOf({ models: ['public-fixture/public-fixture-model:free', 'public-fixture/second-model'] });
        assert.deepEqual([perModel.candidates, perModel.excluded], [[auto[1]], [{ provider: 'public-fixture', model: 'public-fixture-model', reason: 'provider.max_price' }]], 'a primary its own :free refuses falls back to the next model');
        for (const models of [[], 'public-fixture/second-model', [7], Array(9).fill('openvibe/auto')]) {
            const refused = await call('/v1/routing/preview', { models });
            assert.equal(refused.status, 400, JSON.stringify(models) + ' is the run\'s 400, not a preview of Auto');
        }

        // (2) Every supported alias is dynamic; openvibe/private keeps to local capacity. A known-unavailable offer is never listed.
        const fast = await previewOf({ model: 'openvibe/fast', provider: {} });
        assert.deepEqual([fast.requested.dynamic, fast.candidates, fast.empty_reason], [true, auto, null], 'openvibe/fast is an alias, not a missing pin');
        const own = await previewOf({ model: 'openvibe/private' });
        assert.deepEqual([own.requested.dynamic, own.candidates], [true, [auto[2]]], 'openvibe/private: only the host\'s own capacity');
        for (const model of ['public-fixture/gone-model', 'nokey-fixture/nokey-model']) {
            const skipped = await previewOf({ model });
            assert.deepEqual([skipped.candidates, skipped.empty_reason, JSON.stringify(skipped).includes('nokey') || JSON.stringify(skipped).includes('gone')], [[], 'unavailable', false], model);
        }
        // A developer app's run is held to free and local capacity when it is a sandbox run or no tier budget governs it
        // (runs.js freeOnly), so its preview lists only that capacity, and a paid pin alone is the run's refusal (12-22: the
        // app's preview listed public-fixture-model, which its run answers 400 ai.model_unavailable app_provider_not_allowed).
        const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
        const appToken = (env) => token('app', ['ai.app.run'], { sub: `app:app_${PRJ.slice(4)}`, actorType: 'app', ns: [PRJ, `app.${PRJ}.*`], extra: { project_id: PRJ, env } });
        const appPreview = async (env, input) => (await call('/v1/routing/preview', input, { authorization: 'Bearer ' + appToken(env) })).json();
        for (const env of ['production', 'sandbox']) {
            const appAuto = await appPreview(env, { model: 'openvibe/auto', provider: {} });
            assert.deepEqual([appAuto.candidates, appAuto.empty_reason], [[auto[2]], null], env + ' app, tiers off: free and local capacity only');
            const appPaid = await appPreview(env, { model: 'public-fixture/public-fixture-model' });
            assert.deepEqual([appPaid.candidates, appPaid.empty_reason], [[], 'unavailable'], env + ' app: a paid pin is the run\'s refusal');
        }
        h.config.govern.enabled = true;
        try {
            assert.deepEqual((await appPreview('production', { model: 'openvibe/auto' })).candidates, auto, 'a governed production app may run on paid capacity');
            assert.deepEqual((await appPreview('sandbox', { model: 'openvibe/auto' })).candidates, [auto[2]], 'a sandbox app never does');
        } finally { h.config.govern.enabled = false; }

        // (3) Sorts read the run's stored evidence: a measured or rated offer is a candidate, the rest are excluded as at dispatch.
        const unmeasured = await previewOf({ provider: { sort: 'latency' } });
        assert.deepEqual([unmeasured.candidates, unmeasured.empty_reason], [[], 'provider_policy']);
        const metrics = require('../server/providers/metrics').createProviderMetrics({ db: h.db });
        await metrics.record({ provider: 'public-fixture', model: 'second-model', ok: true, ttftMs: 120, latencyMs: 600, outputTokens: 40 });
        for (const sort of ['latency', 'throughput']) {
            const measured = await previewOf({ provider: { sort } });
            assert.deepEqual([measured.candidates, measured.empty_reason], [[auto[1]], null], sort + ' reads provider_metrics');
            assert.deepEqual(measured.excluded.map((x) => x.reason), [`provider.${sort}_unavailable`, `provider.${sort}_unavailable`]);
        }
        await h.db.prepare(`INSERT INTO bench_evidence(kind_id,category,model,provider,rating,ci_lower,ci_upper,games,provisional,updated_at)
            VALUES('chat.reply','all','public-fixture-model','public-fixture',1400,1350,1450,20,0,?)`).run(new Date().toISOString());
        for (const sort of ['quality', 'value']) {
            const rated = await previewOf({ provider: { sort } });
            assert.deepEqual([rated.candidates, rated.empty_reason], [[auto[0]], null], sort + ' reads Bench\'s ratings');
        }
        // (4) The run's own policy, prices and skips (review of 12-22).
        h.registry.listProviders = async () => [
            // A 100 % margin: $1/M supply is billed at $2/M.
            { key: 'margin-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: { markup_percent: 100 } },
            // Uncensored capacity: a standard run always skips it (content_policy).
            { key: 'adult-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: { uncensored: true } },
        ];
        h.registry.listModels = async () => [
            chat('margin-fixture', 'slow-model', { cost: { in_per_mtok: 1, out_per_mtok: 1 } }),
            chat('margin-fixture', 'quick-model', { cost: { in_per_mtok: 1, out_per_mtok: 1 } }),
            chat('adult-fixture', 'adult-model', { cost: { in_per_mtok: 0, out_per_mtok: 0 } }),
        ];
        const slow = { provider: 'margin-fixture', model: 'slow-model' };
        const quick = { provider: 'margin-fixture', model: 'quick-model' };
        await metrics.record({ provider: 'margin-fixture', model: 'slow-model', ok: true, ttftMs: 700, latencyMs: 900, outputTokens: 40 });
        await metrics.record({ provider: 'margin-fixture', model: 'quick-model', ok: true, ttftMs: 70, latencyMs: 300, outputTokens: 40 });
        // Overlapping groups list an offer once, at its first allowed place; one excluded there but allowed later is not "excluded".
        const overlap = await previewOf({ models: ['margin-fixture/slow-model', 'openvibe/auto'] });
        assert.deepEqual(overlap.candidates, [slow, quick], 'the offer Auto shares with the primary is listed once');
        const later = await previewOf({ models: ['margin-fixture/slow-model:free', 'openvibe/auto'] });
        assert.deepEqual([later.candidates, later.excluded], [[slow, quick], []], 'allowed by a later group, so not excluded');
        // Fast is the quickest measured offer first, Auto the router's order.
        const quickest = await previewOf({ model: 'openvibe/fast', provider: {} });
        assert.deepEqual([quickest.candidates, quickest.requested.dynamic], [[quick, slow], true], 'Fast ranks 70 ms ahead of 700 ms');
        // Without a provider object Chat does not route compatibly, and with the catalog off it ignores the name: the router's order.
        assert.deepEqual((await previewOf({ model: 'openvibe/fast' })).candidates, [slow, quick], 'catalog off: Chat ignores openvibe/fast');
        assert.deepEqual((await previewOf({ model: 'openvibe/auto' })).candidates, [slow, quick]);
        // A model that is present but invalid is the run's 400, never Auto.
        for (const model of ['', 0, false]) {
            const refused = await call('/v1/routing/preview', { model, provider: {} });
            assert.equal(refused.status, 400, JSON.stringify(model) + ' is the run\'s 400, not a preview of Auto');
        }
        // An offer a standard run skips on its records is never a candidate, and alone it is the run's refusal.
        const adult = await previewOf({ model: 'adult-fixture/adult-model' });
        assert.deepEqual([adult.candidates, adult.empty_reason, adult.requested.models], [[], 'unavailable', [{ dynamic: false, found: true }]]);
        // max_price holds against the billed rate ($2/M), not the supply cost ($1/M).
        const ceiling = await previewOf({ model: 'margin-fixture/slow-model', provider: { max_price: { prompt: 1.5 } } });
        assert.deepEqual([ceiling.candidates, ceiling.empty_reason, ceiling.excluded], [[], 'provider_policy', [{ ...slow, reason: 'provider.max_price' }]], 'a $1.50/M ceiling refuses an offer billed at $2/M');
        const billed = await previewOf({ model: 'margin-fixture/slow-model', provider: { max_price: { prompt: 2, completion: 2 } } });
        assert.deepEqual(billed.candidates, [slow], 'a ceiling at the billed rate admits it');
        // (5) Review of 12-23. The owner's chat order is what the run may attempt: only its choices, in its order.
        const getRoute = h.registry.getRoute;
        const ownerOrder = (pinned) => {
            h.registry.getRoute = async (routeKey, ...rest) => (routeKey === 'provider-order.chat'
                ? { key: routeKey, version: 1, status: 'active', pinned, options: { provider_order: true } }
                : getRoute(routeKey, ...rest));
        };
        try {
            ownerOrder([quick]);
            const outside = await previewOf({ model: 'margin-fixture/slow-model' });
            assert.deepEqual([outside.candidates, outside.empty_reason, JSON.stringify(outside).includes('quick-model')], [[], 'unavailable', false], 'a pin outside the owner order is never attempted');
            assert.deepEqual((await previewOf({ model: 'openvibe/auto' })).candidates, [quick], 'Auto keeps only the owner order\'s choices');
            ownerOrder([quick, slow]);
            assert.deepEqual((await previewOf({ model: 'openvibe/auto' })).candidates, [quick, slow], 'in the owner order\'s order');
        } finally { h.registry.getRoute = getRoute; }
        assert.deepEqual((await previewOf({ model: 'openvibe/auto' })).candidates, [slow, quick], 'an order that is off changes nothing');
        // An exact primary is the endpoints' pin, checked before routing: its fallback is never reached.
        const exactMissing = { model: 'nobody/none@v1', models: ['margin-fixture/quick-model'] };
        const catalogOff = await previewOf(exactMissing);
        assert.deepEqual([catalogOff.candidates, catalogOff.empty_reason], [[], 'unavailable'], 'catalog off: an exact id is the run\'s 400');
        h.config.modelCatalog.enabled = true;
        try {
            const missing = await previewOf(exactMissing);
            assert.deepEqual([missing.candidates, missing.empty_reason, missing.requested.models], [[], 'model_not_found', [{ dynamic: false, found: false }, { dynamic: false, found: true }]], 'catalog on: a missing exact primary is the run\'s 404, not its fallback');
            assert.deepEqual((await previewOf({ model: 'nobody/none', models: ['margin-fixture/quick-model'] })).candidates, [quick], 'a missing non-exact primary still falls back');
        } finally { h.config.modelCatalog.enabled = false; }
        // An exact id the catalog builds from metadata.revision alone (artifactOf: org/model@revision, no metadata.id) is a
        // pin Chat runs (modelCatalog.select); its preview lists that artifact, and a models list naming it routes to it
        // (12-23 review: both answered model_not_found while the run succeeded).
        h.registry.listProviders = async () => [
            { key: 'pin-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: {} },
        ];
        h.registry.listModels = async () => [
            chat('pin-fixture', 'pinned-model', { metadata: { revision: 'r1' } }),
            chat('pin-fixture', 'other-model'),
        ];
        const pinnedOffer = { provider: 'pin-fixture', model: 'pinned-model' };
        h.config.modelCatalog.enabled = true;
        try {
            const exactId = 'pin-fixture/pinned-model@r1';
            const chosen = await require('../server/providers/model-catalog').select({ registry: h.registry, model: exactId, route: null });
            assert.deepEqual(chosen.offers.map((o) => ({ provider: o.provider, model: o.model })), [pinnedOffer], 'Chat runs the pin');
            const exact = await previewOf({ model: exactId });
            assert.deepEqual([exact.candidates, exact.empty_reason, exact.requested], [[pinnedOffer], null, { dynamic: false, models: [{ dynamic: false, found: true }] }], 'the preview lists the pinned artifact only');
            const exactList = await previewOf({ models: [exactId, 'pin-fixture/other-model'] });
            assert.deepEqual([exactList.candidates, exactList.empty_reason], [[pinnedOffer, { provider: 'pin-fixture', model: 'other-model' }], null], 'a models list routes to it first');
            const otherRev = await previewOf({ model: 'pin-fixture/pinned-model@r2' });
            assert.deepEqual([otherRev.candidates, otherRev.empty_reason], [[], 'model_not_found'], 'another revision is not a substitute');
        } finally { h.config.modelCatalog.enabled = false; }
        // A ceiling holds against the rate the run is metered on: a row with no input rate is metered on the flat rates.
        h.registry.listProviders = async () => [
            { key: 'paid-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: {} },
        ];
        h.registry.listModels = async () => [chat('paid-fixture', 'outonly-model', { cost: { out_per_mtok: 1 } })];
        const outonly = { provider: 'paid-fixture', model: 'outonly-model' };
        const flat = h.config.pricing.outputPerMtok;
        assert.ok(flat > 1, 'the flat output rate is above the row\'s $1/M');
        const under = await previewOf({ model: 'paid-fixture/outonly-model', provider: { max_price: { completion: 1 } } });
        assert.deepEqual([under.candidates, under.empty_reason, under.excluded], [[], 'provider_policy', [{ ...outonly, reason: 'provider.max_price' }]], 'a $1/M ceiling refuses an offer metered at the flat rate');
        assert.deepEqual((await previewOf({ model: 'paid-fixture/outonly-model', provider: { max_price: { completion: flat } } })).candidates, [outonly], 'a ceiling at the metered rate admits it');
        // (6) Review of 12-23 (server code): the body as Chat Completions takes it, before routing.
        h.registry.listProviders = async () => [
            { key: 'open-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: {} },
            // Keeps nothing and trains on nothing: the only offer a private request may use.
            { key: 'sealed-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: { data_policy: { training: false, retention: 'none' } } },
            { key: 'adult-fixture', kind: 'openai', status: 'active', auth_mode: 'none', provider_access: 'OWN_DEPLOYMENT', metadata: { uncensored: true } },
        ];
        h.registry.listModels = async () => [
            chat('open-fixture', 'open-model', { cost: { in_per_mtok: 1, out_per_mtok: 4 } }),
            chat('sealed-fixture', 'sealed-model', { cost: { in_per_mtok: 1, out_per_mtok: 1 } }),
            chat('adult-fixture', 'adult-model', { cost: { in_per_mtok: 0, out_per_mtok: 0 } }),
        ];
        const open = { provider: 'open-fixture', model: 'open-model' };
        const sealed = { provider: 'sealed-fixture', model: 'sealed-model' };
        const both = [open, sealed];
        assert.deepEqual((await previewOf({ model: 'openvibe/auto', provider: {} })).candidates, both);
        // The caller's data_policy is a rule the run enforces (503 policy.privacy_unavailable when nothing meets it).
        const privateRun = await previewOf({ model: 'openvibe/auto', provider: {}, data_policy: 'private' });
        assert.deepEqual([privateRun.candidates, privateRun.excluded], [[sealed], [{ ...open, reason: 'preset.data_policy' }]], 'data_policy private: only the offer that keeps nothing');
        const privatePin = await previewOf({ model: 'open-fixture/open-model', data_policy: 'private' });
        assert.deepEqual([privatePin.candidates, privatePin.empty_reason], [[], 'provider_policy'], 'a pin no private offer serves is the run\'s refusal');
        // An app key's saved default preset is the floor its owner set (runs.js, #1145): the request's data_policy may make
        // it stricter, never weaker, so a strict key's preview asked as community still lists only what its run may use.
        const keyPresets = require('../server/exchange/presets').createPresets({ db: h.db });
        const keyOwner = { type: 'project', id: PRJ };
        h.config.govern.enabled = true;
        try {
            await keyPresets.put({ owner: keyOwner, name: 'default', policy: { data_policy: 'private' } });
            for (const data_policy of [undefined, 'community', 'anonymized', 'private']) {
                const held = await appPreview('production', { model: 'openvibe/auto', provider: {}, data_policy });
                assert.deepEqual([held.candidates, held.excluded], [[sealed], [{ ...open, reason: 'preset.data_policy' }]], `a strict key asked as ${data_policy}: its default holds`);
            }
            await keyPresets.put({ owner: keyOwner, name: 'default', policy: { data_policy: 'community' } });
            assert.deepEqual((await appPreview('production', { model: 'openvibe/auto', provider: {} })).candidates, both, 'a community key default');
            assert.deepEqual((await appPreview('production', { model: 'openvibe/auto', provider: {}, data_policy: 'private' })).candidates, [sealed], 'a request may make the key\'s default stricter');
        } finally {
            h.config.govern.enabled = false;
            await keyPresets.remove({ owner: keyOwner, name: 'default' });
        }
        // A routing preset and a top-level max_price are the run's rules too.
        assert.deepEqual((await previewOf({ model: 'openvibe/auto', provider: {}, preset: 'private' })).candidates, [sealed], 'the built-in private preset');
        const capped = await previewOf({ model: 'openvibe/auto', provider: {}, max_price: 2 });
        assert.deepEqual([capped.candidates, capped.excluded], [[sealed], [{ ...open, reason: 'preset.over_max_price' }]], 'a top-level max_price of $2/M');
        assert.equal((await call('/v1/routing/preview', { model: '@preset/nobody-has-this' })).status, 404, 'an unknown preset is the run\'s refusal');
        // The content policy: an uncensored run uses uncensored offers only.
        assert.deepEqual((await previewOf({ model: 'openvibe/auto', provider: {}, policy: 'uncensored' })).candidates, [{ provider: 'adult-fixture', model: 'adult-model' }], 'policy uncensored');
        for (const field of [{ policy: 'bogus' }, { data_policy: 'bogus' }])
            assert.equal((await call('/v1/routing/preview', { model: 'openvibe/auto', ...field })).status, 400, JSON.stringify(field) + ' is the run\'s 400');
        // A person's own saved preset is expanded as Chat expands it; another person never sees it.
        const PERSON = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPR';
        await require('../server/exchange/compat-presets').createCompatPresets(h.db).put(PERSON, { name: 'mine', model: 'sealed-fixture/sealed-model' });
        const personCall = (sub, input) => call('/v1/routing/preview', input, { authorization: 'Bearer ' + token('dana', ALL, { sub, actorType: 'user' }) });
        const mine = await (await personCall(PERSON, { model: '@preset/mine' })).json();
        assert.deepEqual([mine.candidates, mine.empty_reason], [[sealed], null], 'a saved preset previews its model');
        assert.equal((await personCall('usr_01JAB2C3D4E5F6G7H8J9K0MNP9', { model: '@preset/mine' })).status, 404, 'another person\'s preset is not theirs');
        // A body Chat does not route compatibly: with the catalog off the name is ignored (the router's pick), with it on a
        // provider's own model name is that provider's model and an unserved one the run's 404.
        const ignoredName = await previewOf({ model: 'gpt-4o' });
        assert.deepEqual([ignoredName.candidates, ignoredName.empty_reason], [both, null], 'catalog off: Chat ignores the name');
        h.config.modelCatalog.enabled = true;
        try {
            assert.deepEqual((await previewOf({ model: 'open-model' })).candidates, [open], 'catalog on: a provider\'s own model name');
            const unserved = await previewOf({ model: 'gpt-4o' });
            assert.deepEqual([unserved.candidates, unserved.empty_reason], [[], 'model_not_found'], 'catalog on: a name nobody serves');
            assert.deepEqual((await previewOf({ model: '@preset/private' })).candidates, [sealed], 'catalog on: a preset as the model is Auto under its rules');
        } finally { h.config.modelCatalog.enabled = false; }
        const sensitive = 'submitted-private-marker';
        for (const [path, input] of [
            ['/v1/routing/preview', { model: sensitive, provider: { only: [sensitive] } }],
            ['/v1/routing/preview', { provider: { [sensitive]: sensitive } }],
            ['/v1/presets/import/preview', { name: sensitive, model: sensitive, system: sensitive, provider: { only: [sensitive] }, response_format: { [sensitive]: sensitive } }],
            ['/v1/presets/import/preview', { name: 'test', model: sensitive, [sensitive]: sensitive }],
        ]) {
            const response = await call(path, input);
            assert.ok([200, 400].includes(response.status));
            assert.equal((await response.text()).includes(sensitive), false);
        }
        assert.equal(
            (await call('/v1/routing/preview', { provider: { unknown: 'x' } }))
                .status,
            400,
        );
        const imported = await call('/v1/presets/import/preview', {
            name: 'writer',
            model: 'openvibe/auto',
        });
        assert.equal(imported.status, 200);
        assert.equal((await imported.json()).valid, true);
        assert.equal(upstreamCalls, 0, 'previews never fetch an account or provider');
        assert.equal(modelCalls, 0, 'previews never create a run');
        assert.equal((await h.db.prepare('SELECT id FROM runs').all()).length, 0);
        assert.equal((await h.db.prepare('SELECT id FROM exchange_key_usage').all()).length, 0);
        } finally {
            global.fetch = realFetch;
            h.runs.create = createRun;
            h.registry.listProviders = listProviders;
            h.registry.listModels = listModels;
        }
        const body = {
            model: 'openvibe',
            messages: [{ role: 'user', content: 'Hello' }],
        };
        const first = await call('/v1/chat/completions', body, {
            'idempotency-key': 'c2-repeat-request-001',
        });
        assert.equal(first.status, 200);
        const a = await first.json();
        const again = await call('/v1/chat/completions', body, {
            'idempotency-key': 'c2-repeat-request-001',
        });
        assert.equal(again.status, 200);
        assert.equal(again.headers.get('x-openvibe-replayed'), '1');
        assert.equal((await again.json()).id, a.id);
        const changed = await call(
            '/v1/chat/completions',
            { ...body, messages: [{ role: 'user', content: 'Different' }] },
            { 'idempotency-key': 'c2-repeat-request-001' },
        );
        assert.equal(changed.status, 409);
        const messagesBody = { model: 'openvibe', max_tokens: 20, messages: body.messages };
        const messagesFirst = await call('/v1/messages', messagesBody, { 'idempotency-key': 'messages-repeat-001' });
        assert.equal(messagesFirst.status, 200);
        const messagesResult = await messagesFirst.json();
        const messagesAgain = await call('/v1/messages', messagesBody, { 'idempotency-key': 'messages-repeat-001' });
        assert.equal(messagesAgain.status, 200);
        assert.equal(messagesAgain.headers.get('x-openvibe-replayed'), '1');
        assert.deepEqual(await messagesAgain.json(), messagesResult);
        const { createKeys } = require('../server/platform/keys');
        const keys = createKeys({ db: h.db });
        const key = await keys.create('usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', {
            name: 'replay',
            monthly_cap_usd: 1,
            allowed_models: [],
        });
        const keyHeaders = {
            authorization: 'Bearer ' + key.secret,
            'idempotency-key': 'key-repeat-request-001',
        };
        const prepare = h.db.prepare.bind(h.db);
        let holdStatements = 0;
        h.db.prepare = (sql) => {
            if (sql.includes('SET reserved = x.reserved + m.take')) holdStatements++;
            return prepare(sql);
        };
        const keyFirst = await call('/v1/chat/completions', body, keyHeaders);
        assert.equal(keyFirst.status, 200);
        const keyResult = await keyFirst.json();
        await new Promise((r) => setTimeout(r, 100));
        const before = await h.db.prepare('SELECT * FROM exchange_key_usage WHERE key_id = ?').all(key.key.id);
        assert.equal(before.length, 1);
        assert.equal(before[0].status, 'settled');
        // A replay must succeed even when no additional hold would fit.
        await h.db.prepare('UPDATE exchange_key_months SET spent = 1 WHERE key_id = ?').run(key.key.id);
        const keyAgain = await call('/v1/chat/completions', body, keyHeaders);
        assert.equal(keyAgain.status, 200);
        assert.equal(keyAgain.headers.get('x-openvibe-replayed'), '1');
        assert.deepEqual(await keyAgain.json(), keyResult);
        assert.equal(holdStatements, 1, 'a replay never takes a second hold');
        assert.deepEqual(await h.db.prepare('SELECT * FROM exchange_key_usage WHERE key_id = ?').all(key.key.id), before);
        assert.deepEqual(await h.db.prepare('SELECT spent,reserved FROM exchange_key_months WHERE key_id = ?').get(key.key.id), { spent: 1, reserved: 0 });
        const conflict = await call('/v1/chat/completions', { ...body, messages: [{ role: 'user', content: 'Changed' }] }, keyHeaders);
        assert.equal(conflict.status, 409);
        assert.equal(holdStatements, 1);

        const sameOwner = await keys.create('usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', { name: 'same owner', monthly_cap_usd: 0, allowed_models: [] });
        const sameReplay = await call('/v1/chat/completions', body, { ...keyHeaders, authorization: 'Bearer ' + sameOwner.secret });
        assert.equal(sameReplay.status, 200, 'idempotency belongs to the owner across their keys');
        assert.equal((await sameReplay.json()).id, keyResult.id);
        assert.equal(holdStatements, 1);

        // Lookup rejects an expired key before the replay shortcut or any new hold.
        await h.db.prepare('UPDATE exchange_api_keys SET expires_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', sameOwner.key.id);
        const expired = await call('/v1/chat/completions', body, { ...keyHeaders, authorization: 'Bearer ' + sameOwner.secret });
        assert.equal(expired.status, 401);
        assert.equal(holdStatements, 1);

        const other = await keys.create('usr_01JAB2C3D4E5F6G7H8J9K0MNPR', { name: 'other', monthly_cap_usd: 5, allowed_models: [] });
        const otherHeaders = { ...keyHeaders, authorization: 'Bearer ' + other.secret };
        const own = await call('/v1/chat/completions', body, otherHeaders);
        assert.equal(own.status, 200);
        assert.notEqual((await own.json()).id, keyResult.id, 'one owner cannot replay another owner\'s run');
        assert.equal(own.headers.get('x-openvibe-replayed'), null);

        const holdCount = holdStatements;
        const concurrentHeaders = { ...otherHeaders, 'idempotency-key': 'concurrent-request-001' };
        const concurrent = await Promise.all(Array.from({ length: 4 }, () => call('/v1/chat/completions', body, concurrentHeaders)));
        const answers = await Promise.all(concurrent.map(async (r) => ({ status: r.status, body: await r.json() })));
        assert.ok(answers.some((r) => r.status === 200));
        assert.ok(answers.every((r) => r.status === 200 || r.status === 409));
        assert.equal(holdStatements - holdCount, 1, 'concurrent duplicates claim one hold');
        const concurrentReplay = await call('/v1/chat/completions', body, concurrentHeaders);
        assert.equal(concurrentReplay.status, 200);
        assert.equal((await concurrentReplay.json()).id, answers.find((r) => r.status === 200).body.id);
        assert.equal(holdStatements - holdCount, 1);
        assert.equal((await h.db.prepare("SELECT id FROM runs WHERE requester_type = 'user' AND requester_id = ? AND idempotency_key = ?").all('usr_01JAB2C3D4E5F6G7H8J9K0MNPR', 'concurrent-request-001')).length, 1);
        const { claimRequest } = require('../server/platform/idempotency');
        await claimRequest(h.db, 'pending-owner', 'pending-request-001', body);
        await assert.rejects(claimRequest(h.db, 'pending-owner', 'pending-request-001', body), (e) => e.code === 'idempotency.in_progress');
        assert.equal(holdStatements - holdCount, 1, 'an interrupted admission stays closed without a second hold');
        h.db.prepare = prepare;
        console.log(
            'Authenticated preview, import validation and idempotent chat replay passed',
        );
    } finally {
        await h.stop();
    }
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
