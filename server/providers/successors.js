'use strict';
/**
 * Newer models switch themselves on (12-05, the owner: "use newest Google models … the auto model detection system
 * … needs massive improvements"). The catalogue sync lists every model a provider offers and lands the new ones
 * switched off; on 12-05 Gemini 3.6, 3.7 and 3.8 Flash sat off for weeks while 2.5 Flash, which Google no longer
 * serves to new accounts, stayed on.
 *
 * After a sync, a listed model that is off becomes a candidate when it is a newer version of a model of the same
 * family and type that is on (gemini-3.8-flash after gemini-2.5-flash; gpt-5.2-mini after gpt-5-mini), or one of the
 * provider's -latest aliases. Each candidate gets one tiny request with our key; one that answers is switched on and
 * marked verified (metadata.verified), and the model it succeeds is marked superseded (it stays on: routes and prices
 * that name it keep working). A candidate that does not answer is left off and not asked again for a week.
 *
 *   familyOf(id)               → { family, version: [numbers] } or null for snapshots, previews, tunes and media
 *   candidates(models)         → [{ model, successorOf }] newest first
 *   probeSuccessors({ registry, pool, provider, now, log, limit }) → { enabled: [...], failed: [...] }
 */

// Names that are not a family's general release: dated snapshots, previews and experiments, fine-tunes, live/audio
// and the other media variants (their own types or their own families).
const NOT_A_RELEASE = /(preview|exp(erimental)?|\d{4}-\d{2}-\d{2}|\d{8}|-\d{4}$|:|ft-|tune|live|audio|tts|transcribe|image|realtime|search|guard|vision-preview|batch|free$)/i;

function familyOf(id) {
    const name = String(id || '').replace(/^models\//, '').split('/').pop().toLowerCase();
    if (!name || NOT_A_RELEASE.test(name)) return null;
    const nums = [];
    // A size ("8b", "70b", "1.5b", "405m") belongs to the family name, never to the version: 70b is not 8b's successor.
    const sized = name.replace(/(\d+(?:\.\d+)?)([bm])\b/g, (_m, n, u) => 'size' + n.replace(/\d/g, (d) => 'abcdefghij'[d]).replace('.', 'p') + u);
    const family = sized.replace(/\d+(?:[.-]\d+)*/g, (m) => {
        // "5-5" in claude-sonnet-5-5 is a version, as is "3.8".
        for (const n of m.split(/[.-]/)) nums.push(Number(n));
        return '#';
    });
    if (!nums.length) return null;
    return { family, version: nums };
}

function newer(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const x = a[i] || 0; const y = b[i] || 0;
        if (x !== y) return x > y;
    }
    return false;
}

const WEEK_MS = 7 * 24 * 3600 * 1000;

function candidates(models, { now = Date.now() } = {}) {
    const on = models.filter((m) => m.status === 'active' && ['chat', 'vision'].includes(m.type));
    const byFamily = new Map();
    for (const m of on) {
        const f = familyOf(m.model_key);
        if (!f) continue;
        const list = byFamily.get(f.family) || [];
        list.push({ m, f });
        byFamily.set(f.family, list);
    }
    const out = [];
    for (const m of models) {
        if (m.status === 'active' || !['chat', 'vision'].includes(m.type)) continue;
        const md = m.metadata || {};
        if (md.listed === false || md.retired || md.routing_excluded || md.uncensored) continue;
        if (md.successor_probe && md.successor_probe.failed_at && now - Date.parse(md.successor_probe.failed_at) < WEEK_MS) continue;
        if (/-latest$/.test(m.model_key)) { out.push({ model: m, successorOf: null, version: [Infinity] }); continue; }
        const f = familyOf(m.model_key);
        if (!f) continue;
        const elders = (byFamily.get(f.family) || []).filter((x) => newer(f.version, x.f.version));
        if (!elders.length) continue;
        elders.sort((a, b) => (newer(a.f.version, b.f.version) ? -1 : 1));
        out.push({ model: m, successorOf: elders[0].m.model_key, version: f.version });
    }
    return out.sort((a, b) => (newer(a.version, b.version) ? -1 : newer(b.version, a.version) ? 1 : 0));
}

async function probeSuccessors({ registry, pool, provider, now = () => Date.now(), log = console, limit = 4 }) {
    const result = { enabled: [], failed: [] };
    if (!pool || typeof pool.adapter !== 'function') return result;
    const models = await registry.listModels({ provider: provider.key });
    const list = candidates(models, { now: now() }).slice(0, limit);
    if (!list.length) return result;
    let adapter;
    try { adapter = await pool.adapter(provider.key); } catch { return result; }
    if (!adapter || typeof adapter.chat !== 'function') return result;
    const at = () => new Date(now()).toISOString();
    for (const { model, successorOf } of list) {
        let text = '';
        try {
            const r = await adapter.chat({ model: model.model_key, messages: [{ role: 'user', content: 'Reply with the single word OK.' }], maxTokens: 16, timeoutMs: 30000 });
            text = String((r && r.text) || '').trim();
        } catch (err) {
            await registry.upsertModel({ provider_key: provider.key, model_key: model.model_key,
                metadata: { ...(model.metadata || {}), successor_probe: { failed_at: at(), error: String(err && err.message || err).slice(0, 200) } } }, { actor: 'system:successor-probe' });
            result.failed.push(model.model_key);
            continue;
        }
        if (!text) {
            await registry.upsertModel({ provider_key: provider.key, model_key: model.model_key,
                metadata: { ...(model.metadata || {}), successor_probe: { failed_at: at(), error: 'empty answer' } } }, { actor: 'system:successor-probe' });
            result.failed.push(model.model_key);
            continue;
        }
        await registry.upsertModel({ provider_key: provider.key, model_key: model.model_key, status: 'active',
            metadata: { ...(model.metadata || {}), verified: { at: at(), via: 'successor-probe', ...(successorOf ? { successor_of: successorOf } : {}) }, successor_probe: null } }, { actor: 'system:successor-probe' });
        if (successorOf) {
            const elder = models.find((x) => x.model_key === successorOf);
            if (elder) await registry.upsertModel({ provider_key: provider.key, model_key: successorOf,
                metadata: { ...(elder.metadata || {}), superseded_by: model.model_key } }, { actor: 'system:successor-probe' });
        }
        log.info && log.info(`[ai] ${provider.key}/${model.model_key} switched on: it answered, and it is newer than ${successorOf || 'the family'}`);
        result.enabled.push(model.model_key);
    }
    return result;
}

module.exports = { familyOf, candidates, probeSuccessors, newer };
