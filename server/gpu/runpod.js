'use strict';
/**
 * RunPod: the marketplace for bigger cards (the H100 that fits a large model).
 *
 * The calls are the ones the RunPod v2 API documents:
 *   GET    /v2/gpu-types            the catalogue of cards and their prices
 *   POST   /v2/pods                 rent a pod
 *   GET    /v2/pods/{id}            the pod
 *   DELETE /v2/pods/{id}            give the pod back
 *
 * The API key goes in the Authorization header and nowhere else.
 */
const { apiJson } = require('./http');

const BASE_URL = 'https://api.runpod.io';

/** A RunPod adapter: searchOffers, createInstance, showInstance, destroyInstance. */
function runpodAdapter({ fetchImpl = globalThis.fetch, key = null, baseUrl = BASE_URL } = {}) {
    const auth = { key };

    /** The endpoint of a running pod: its proxy URL, or the documented proxy address. */
    function endpointOf(pod, port) {
        const ports = (pod && pod.ports) || {};
        const p = ports[port] || ports[String(port)];
        if (p) {
            if (p.proxyUrl) return String(p.proxyUrl);
            if (p.publicPort && pod.ip) return 'https://' + pod.ip + ':' + p.publicPort;
        }
        if (pod && pod.id && port) return 'https://' + pod.id + '-' + port + '.proxy.runpod.io';
        return '';
    }

    /** The card's price: the secure price when there is one, else the community price. */
    function priceOf(gpu) {
        const price = (gpu && gpu.price) || {};
        const secure = Number(price.secure);

        if (Number.isFinite(secure) && secure > 0) return String(secure);
        return '0';
    }

    return {
        id: 'runpod',
        label: 'RunPod',
        baseUrl,

        async searchOffers(req) {
            const out = await apiJson(fetchImpl, baseUrl + '/v2/catalog/gpus?include=AVAILABILITY&product=POD', { ...auth, label: 'RunPod' });
            const gpus = (out && out.gpus) || [];
            const wanted = (req.gpuNames || []).map((n) => String(n).toLowerCase());
            const offers = [];
            for (const gpu of gpus) {
                const name = String(gpu.name || '');
                const lower = name.toLowerCase();
                if (wanted.length && !wanted.some((w) => lower.includes(w.toLowerCase()))) continue;
                if (Number(gpu.memory) * 1024 < Number(req.vramMb)) continue;
                if (Number(gpu.maxCount && gpu.maxCount.secure || 0) < Number(req.numGpus || 1)) continue;
                const price = String(Number(priceOf(gpu)) * Number(req.numGpus || 1));
                if (Number(price) > Number(req.maxPricePerHour)) continue;
                for (const dc of (gpu.dataCenters || [])) {
                    if (!dc.availability || dc.availability === 'NONE') continue;
                    const region = String(dc.countryCode || dc.region || String(dc.id).split('-')[0]);
                    if (req.region && region.toUpperCase() !== String(req.region).toUpperCase()) continue;
                    offers.push({
                        id: String(gpu.id) + ':' + String(dc.id),
                        marketplace: 'runpod',
                        gpu_type_id: String(gpu.id),
                        data_center_id: String(dc.id),
                        gpu_name: name,
                        gpu_ram_mb: Number(gpu.memory) * 1024 || 0,
                        num_gpus: Number(req.numGpus || 1),
                        disk_gb: Number(req.diskGb || 0),
                        price_per_hour: price,
                        reliability: 1,
                        region,
                    });
                }
            }
            return offers;
        },

        /**
         * The pods of this account that carry our name. Runpod lists them at GET /v2/pods; the sweep
         * reads them to find the ones no live row owns.
         */
        async listInstances() {
            const body = await apiJson(fetchImpl, baseUrl + '/v2/pods', { ...auth, label: 'RunPod' });
            const list = Array.isArray(body) ? body : (body && (body.pods || body.items || body.data)) || [];
            return list.map((pod) => ({
                id: String(pod.id == null ? '' : pod.id),
                label: String(pod.name || ''),
                state: String(pod.status || 'unknown').toLowerCase(),
                price_per_hour: pod.costPerHour == null ? '' : String(pod.costPerHour),
            }));
        },

        async createInstance(offer, spec, opts = {}) {
            const r = spec.runtime;
            const body = {
                // the name carries our row id: the sweep finds the pod again and gives it back
                // when no live row of ours owns it.
                name: String(opts.label || ('openvibe-' + spec.key)),
                image: r.image,
                gpu: { id: offer.gpu_type_id, count: spec.requirements.num_gpus },
                disk: spec.requirements.disk_gb,
                cloud: 'SECURE',
                args: opts.command || '',
                ports: [String(r.port || 8000) + '/http'],
                env: { MODEL_FILE: (r.weights && r.weights.file) || '', MODEL_URL: opts.weights_url || '', MODEL_ALIAS: spec.model_key },
                start: true,
            };
            // RunPod's v2 create-pod takes dataCenterIds, an array (12-10, docs.runpod.io create-a-pod): the singular
            // dataCenterId was not a field, so a pod could start in another data center than the one its price came
            // from. No mounts are sent: no volume disk or network volume, nothing billed after the pod is deleted.
            if (offer.data_center_id) body.dataCenterIds = [String(offer.data_center_id)];
            const out = await apiJson(fetchImpl, baseUrl + '/v2/pods', { method: 'POST', body, ...auth, label: 'RunPod' });
            const remoteId = String((out && out.id) || '');
            if (!remoteId) {
                const err = new Error('RunPod answered without a pod id');
                err.status = 502;
                throw err;
            }
            return { remote_id: remoteId, endpoint: '', state: String((out && out.status) || 'PROVISIONING').toLowerCase() };
        },

        async showInstance(remoteId) {
            const out = await apiJson(fetchImpl, baseUrl + '/v2/pods/' + encodeURIComponent(remoteId), { ...auth, label: 'RunPod', allowMissing: true });
            if (out && out.missing) return { remote_id: remoteId, state: 'deleted', deleted: true, endpoint: '' };
            const status = String((out && out.status) || 'unknown').toLowerCase();
            return {
                remote_id: remoteId,
                state: status,
                endpoint: endpointOf(out, 8000),
                raw: out,
            };
        },

        async destroyInstance(remoteId) {
            const out = await apiJson(fetchImpl, baseUrl + '/v2/pods/' + encodeURIComponent(remoteId), { method: 'DELETE', ...auth, label: 'RunPod', allowMissing: true });
            return out == null || out.success !== false;
        },
    };
}

module.exports = { runpodAdapter, BASE_URL };
