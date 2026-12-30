'use strict';
/**
 * Images, adjustable (12-13, the owner: "make the image model options and configuration completely and vastly adjustable
 * via the admin panel … budget … paid models over free preference for some … depends on the importance … not more than
 * like $1 per day for now … interconnect everything with openvibe.exchange"). One read for Exchange's console Images page
 * and the API, and the two writes that are not task defaults:
 *
 *   overview()   the images-wide budget with today's and this month's spend, every image task with its policy (the
 *                owner's or the built-in), its model order and what it spent today, every image model with its price per
 *                picture and whether it is on, and the last pictures made (task, model, cost, status).
 *   setModel()   turn one image model on or off and set its price per picture (audited; the price is what a picture is
 *                counted at against the budgets, and what a person paying pays before the margin).
 *
 * The budget itself is owner-config's kind cap (setKindCap kind 'image'); a task's policy is its owner default
 * (PUT /api/v1/admin/task-defaults: prefer, size, max_cost_usd = most per picture, budget_usd_per_day).
 */
const { AiError } = require('../util');

const PRICE_MAX = 10;   // dollars a picture: a typo guard, not a policy

function createImagesAdmin({ db, registry, ownerConfig, choices = null, clock = { now: () => Date.now() } }) {
    async function models() {
        const [rows, providers] = await Promise.all([registry.listModels(), registry.listProviders()]);
        const byKey = new Map(providers.map((p) => [p.key, p]));
        return rows.filter((m) => m.type === 'image').map((m) => {
            const p = byKey.get(m.provider_key) || null;
            const price = Number(m.metadata && m.metadata.price_per_image_usd);
            return {
                id: `${m.provider_key}/${m.model_key}`, provider: m.provider_key, model: m.model_key, name: m.display_name || m.model_key,
                provider_name: p ? (p.display_name || p.key) : m.provider_key,
                on: m.status === 'active' && Boolean(p && p.status === 'active'), status: m.status, provider_status: p ? p.status : 'missing',
                price_per_picture_usd: Number.isFinite(price) && price >= 0 ? price : null,
                free: Number.isFinite(price) && price === 0,
                price_source: (m.metadata && (m.metadata.price_source || m.metadata.pricing_source)) || m.source || null,
                note: (m.metadata && m.metadata.note) || null,
            };
        }).sort((a, b) => (b.on - a.on) || ((a.price_per_picture_usd ?? 99) - (b.price_per_picture_usd ?? 99)) || a.id.localeCompare(b.id));
    }

    async function tasks() {
        if (!choices) return [];
        const all = (await choices.tasks()).filter((t) => t.kind === 'image');
        const defaults = await choices.defaults();
        const out = [];
        for (const t of all) {
            const resolved = await choices.resolve(t.name).catch(() => null);
            const spent = await ownerConfig.imageSpend({ task: t.name });
            const owner = defaults[t.name] || null;
            out.push({
                name: t.name, sentence: t.sentence || null, workflow: t.workflow || null,
                model: resolved ? resolved.image_model || resolved.choice : null,
                fallbacks: resolved ? resolved.fallbacks : [],
                prefer: resolved ? resolved.prefer : 'free', size: resolved ? resolved.size : null,
                max_usd_per_picture: resolved ? resolved.max_cost_usd : null,
                budget_usd_per_day: resolved ? resolved.budget_usd_per_day : null,
                policy_from: resolved ? resolved.policy_from : 'built-in',
                saved: owner,
                ...spent,
            });
        }
        return out;
    }

    async function recent(limit = 25) {
        const rows = await db.prepare(`SELECT q.created_at, q.provider_key, q.model_key, q.status, q.cost_usd, q.latency_ms, r.task_key, r.source_service,
                CASE WHEN COALESCE(r.options::jsonb ->> 'person_pays', '') = 'true' THEN 'person' ELSE 'openvibe' END AS paid_by
            FROM requests q JOIN runs r ON r.id = q.run_id WHERE q.operation = 'image' ORDER BY q.created_at DESC LIMIT ?`).all(limit).catch(() => []);
        return rows.map((x) => ({ at: x.created_at, task: x.task_key || null, service: x.source_service || null, provider: x.provider_key, model: x.model_key,
            status: x.status, cost_usd: Number(x.cost_usd || 0), latency_ms: x.latency_ms == null ? null : Number(x.latency_ms), paid_by: x.paid_by }));
    }

    async function overview() {
        const budget = await ownerConfig.imageBudget();
        const [taskList, modelList, last] = await Promise.all([tasks(), models(), recent()]);
        return {
            budget: { ...budget, resets: 'midnight UTC', counts: "OpenVibe's own pictures; a person paying with their own Vibes is not counted" },
            tasks: taskList, models: modelList, recent: last,
            prefer: [
                { value: 'free', label: 'Free first', says: 'the cheapest model first: free ones, then paid ones only if those fail' },
                { value: 'quality', label: 'Best first', says: 'the dearest model the per-picture limit allows first, then cheaper ones' },
                { value: 'order', label: 'My order', says: 'exactly the model and fallbacks you listed' },
            ],
            at: new Date(clock.now()).toISOString(),
        };
    }

    async function setModel(input, { actor = 'system', trace = null } = {}) {
        const b = input || {};
        const providerKey = String(b.provider || b.provider_key || '').trim();
        const modelKey = String(b.model || b.model_key || '').trim();
        const row = providerKey && modelKey ? await registry.getModel(providerKey, modelKey) : null;
        if (!row || row.type !== 'image') throw new AiError(404, 'ai.not_found', `no image model ${providerKey}/${modelKey}`);
        const patch = {};
        if (b.on !== undefined) patch.status = b.on === true || b.on === 'true' || b.on === 1 || b.on === '1' ? 'active' : 'disabled';
        let price;
        if (b.price_per_picture_usd !== undefined && b.price_per_picture_usd !== '' && b.price_per_picture_usd !== null) {
            price = Number(b.price_per_picture_usd);
            if (!Number.isFinite(price) || price < 0 || price > PRICE_MAX) throw new AiError(422, 'ai.invalid', `a price per picture is $0–$${PRICE_MAX}`);
        }
        if (patch.status === 'active') {
            const known = price !== undefined ? price : Number(row.metadata && row.metadata.price_per_image_usd);
            if (!Number.isFinite(known)) throw new AiError(422, 'image.price_required', 'give the model a price per picture before turning it on: the budgets count pictures at that price');
        }
        const metadata = { ...(row.metadata || {}), ...(price !== undefined ? { price_per_image_usd: price, price_set_by: actor, price_set_at: new Date(clock.now()).toISOString() } : {}) };
        await registry.upsertModel({ ...row, provider_key: providerKey, model_key: modelKey, ...patch, metadata }, { actor, trace });
        // A model turned on is offered only by a provider that says it makes pictures (12-13: Gemini's record listed chat
        // and vision only, so its image models were never placed).
        if (patch.status === 'active') {
            const provider = await registry.getProvider(providerKey);
            const caps = provider && Array.isArray(provider.capabilities) ? provider.capabilities : [];
            if (provider && caps.length && !caps.includes('image')) {
                await registry.upsertProvider({ ...provider, capabilities: [...caps, 'image'] }, { actor, trace });
            }
        }
        await registry.audit(actor, 'image.model', 'model', `${providerKey}/${modelKey}`, { trace, metadata: { ...(patch.status ? { status: patch.status } : {}), ...(price !== undefined ? { price_per_image_usd: price } : {}) } });
        return (await models()).find((m) => m.id === `${providerKey}/${modelKey}`) || null;
    }

    return { overview, models, tasks, recent, setModel };
}

module.exports = { createImagesAdmin };
