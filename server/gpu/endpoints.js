'use strict';
/**
 * Your own endpoint (the Exchange remake, product line 6 / build order 7).
 *
 * A person picks one of the GPU provisioner's models or brings their own Hugging Face weights (and an
 * optional LoRA), and gets a private OpenAI-compatible endpoint on a rented GPU. The rent is the
 * existing gpu_instances row: the same cheapest-fit search, the same owner monthly cap, the same
 * marketplace and the same scale-to-zero sweep (server/gpu/provisioner.js). What this module adds:
 *
 *   - the endpoint row (migration 0039) and its owner;
 *   - a Billing hold before the marketplace is called, of the worst case the rent may cost, and a
 *     settle of the exact seconds when it stops. Billing is the only ledger: no money is written here;
 *   - privacy: a private rent is never registered as an offer, so the router and the catalogue never
 *     see it. Its owner reaches it through AI's proxy, and only with their own Network token;
 *   - the public status the Exchange page reads, with the plain reason the feature is off.
 *
 * The feature is off while ANY of these is true, and every one of them is an owner setting:
 *
 *   1. no GPU marketplace key (ai.gpus vast.key / runpod.key),
 *   2. no monthly GPU cap (ai.gpus monthly_cap),
 *   3. Balance billing is not on (AI_CREDITS + Billing), because an endpoint must be paid for.
 *   4. no AI_CREDENTIALS_KEY, because each rent's llama-server asks for a key of its own that only AI holds
 *      (server/gpu/provisioner.js rentKey), and AI sends it on every request it forwards.
 *
 * Nothing here reaches a GPU provider in a test: the marketplace calls go through the provisioner's
 * injected fetch (the recorded answers in test/fixtures/gpu), and Billing through the Credits manager's.
 */
const { ids } = require('openvibe-contracts');
const { AiError, sha256 } = require('../util');
const money = require('./money');
const catalog = require('./catalog');

const ACTIVE = ['requested', 'starting', 'running', 'stopping'];
const LIVE = ['starting', 'running', 'stopping'];
const MAX_ACTIVE = 2;
const MAX_IDLE_MINUTES = 120;
const MAX_RUNTIME_MINUTES = 120;
// own_endpoints.charged_nano is a PostgreSQL bigint.
const BIGINT_MAX = 9223372036854775807n;
// a claimed start untouched this long, and run by no pass of this process, was cut off (a restart)
const STALE_START_MS = 10 * 60_000;
const WEIGHTS_REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const WEIGHTS_FILE = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,180}\.gguf$/;
const BILLING_OFF = 'Pay-as-you-go is not on yet, so an endpoint cannot be paid for. The owner must turn it on first.';
const QUOTE_ONLY = 'GPU rentals are set to quotes only: you can compare prices, but nothing is rented.';

/** The owner's monthly GPU cap as nano-USD text, or null when none is set (no cap: nothing is rented). */
function capText(cap) {
    if (cap == null) return null;
    try {
        const n = BigInt(cap);
        return n > 0n ? n.toString() : null;
    } catch { return null; }
}

function plainGpuReason(reason) {
    if (/GPU provider key|Vast\.ai or RunPod API key/.test(String(reason || ''))) return 'The owner has not added a GPU provider key (Vast.ai or RunPod) yet, so no endpoint can start.';
    if (reason === 'no monthly cap') return 'The owner has not set a monthly GPU cap yet, so no endpoint can start.';
    return 'The GPU provider is not set up yet (a GPU provider key and a monthly cap are needed), so no endpoint can start.';
}

/** A short, plain sentence for why a rent stopped. The status line is a sentence, never a code. */
function reasonText(reason) {
    const r = String(reason || '');
    if (r === 'idle') return 'Stopped after it sat idle; it scales to zero when nobody uses it.';
    if (r === 'the owner stopped it') return 'Stopped.';
    if (r === 'the reservation ran out') return 'Stopped: the time it was paid for ran out.';
    if (r === 'the endpoint stopped answering' || r === 'the endpoint never answered') return 'Stopped because the GPU stopped answering.';
    if (/^the instance /.test(r)) return 'Stopped because the GPU instance ' + r.slice('the instance '.length) + '.';
    return 'Stopped.';
}

function clamp(value, min, max, fallback) {
    if (value == null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(n)));
}

/**
 * The module. `credits` is AI's Credits facade (server/index.js): `credits.enabled` is the live
 * AI_CREDITS flag and `credits.manager` the client to Billing's hold/settle API.
 */
function createOwnEndpoints({ db, gpus, credits, priceBook = null, config = null, clock = { now: () => Date.now() }, fetchImpl = globalThis.fetch, log = console, models = catalog.list() } = {}) {
    const now = () => clock.now();
    const at = (ms) => new Date(ms).toISOString();
    const byKey = new Map((models || []).map((m) => [m.key, m]));
    // the endpoints this process is starting right now (the marketplace has not answered yet)
    const inFlight = new Set();

    function manager() {
        return credits && credits.enabled && credits.manager ? credits.manager : null;
    }

    function gpuConfig() {
        return gpus && typeof gpus.config === 'function' ? gpus.config() : { enabled: false, reason: 'no Vast.ai or RunPod API key', idle_minutes: 10, max_runtime_minutes: 720, vast_key: '', runpod_key: '' };
    }

    // Billing's price book is the authority on margins (12-08): no person can be charged a GPU margin above its ai.gpu
    // row, so the status never shows one. Calls that arrive together share one read.
    let bookRead = null;
    function bookMargin() {
        // No Billing set up: bound() answers null without asking anyone, so nothing was checked and the status says so.
        if (!priceBook || typeof priceBook.bound !== 'function' || !priceBook.configured) return Promise.resolve({ top: null, checked: false });
        if (!bookRead) {
            bookRead = Promise.resolve()
                .then(() => priceBook.bound('ai.gpu'))
                .then((top) => ({ top, checked: true }), (err) => {
                    log.warn && log.warn(`[own-endpoints] the GPU margin shown could not be checked against Billing's price book: ${err && err.message}`);
                    return { top: null, checked: false };
                })
                .finally(() => { bookRead = null; });
        }
        return bookRead;
    }

    /** The public status the Exchange page reads: on, or off with a plain sentence, and the GPU margin shown. */
    async function status() {
        const book = await bookMargin();
        // The setting is read after the book, so a change made while Billing answered is the one shown.
        const st = baseStatus();
        let markup = Math.max(0, Math.min(100, Math.trunc(Number(gpuConfig().markup_percent) || 0)));
        const top = book.top == null ? NaN : Number(book.top);
        if (Number.isFinite(top) && top >= 0 && top < markup) markup = Math.max(0, Math.trunc(top));
        // markup_checked false: no Billing is set up, or its price list could not be read, so the margin is the setting,
        // not checked.
        return { ...st, markup_percent: markup, markup_checked: book.checked };
    }

    /** On, or off with a plain sentence (no margin: only status() shows one, checked against the book). */
    function baseStatus() {
        const cfg = gpuConfig();
        const billing = Boolean(manager());
        const reasons = [];
        if (!cfg.enabled) reasons.push(plainGpuReason(cfg.reason));
        if (!billing) reasons.push(BILLING_OFF);
        // The quote-only switch the provisioner obeys (ai.gpus dry_run): said in words, not left as an empty reason.
        if (cfg.dry_run) reasons.push(QUOTE_ONLY);
        const keyed = !gpus || typeof gpus.canKeyRents !== 'function' || gpus.canKeyRents();
        if (!keyed) reasons.push(gpus.NO_RENT_KEY);
        const marketplace = cfg.vast_key ? 'vast' : (cfg.runpod_key ? 'runpod' : null);
        return {
            enabled: Boolean(cfg.enabled && billing && !cfg.dry_run && keyed),
            strategy: cfg.strategy || 'cheapest',
            dry_run: Boolean(cfg.dry_run),
            // The GPU policy in force, for the Exchange page: quotes only or renting, and the monthly cap.
            quote_only: Boolean(cfg.dry_run),
            monthly_cap_nano: capText(cfg.cap_nano),
            reason: reasons.join(' '),
            reasons,
            marketplace,
            billing,
            models: (models || []).map((m) => ({
                key: m.key, display_name: m.display_name, context_window: m.context_window,
                vram_mb: m.requirements && m.requirements.vram_mb,
                gpu_names: (m.requirements && m.requirements.gpu_names) || [],
            })),
            idle_minutes: cfg.idle_minutes,
            max_idle_minutes: MAX_IDLE_MINUTES,
            max_runtime_minutes: Math.min(cfg.max_runtime_minutes || MAX_RUNTIME_MINUTES, MAX_RUNTIME_MINUTES),
            public_base: publicBase(),
        };
    }

    function publicBase() {
        const base = String((config && config.baseUrl) || '').replace(/\/+$/, '');
        return (base || 'https://ai.openvibe.services') + '/api/v1/own-endpoints';
    }

    async function rowById(id) {
        return (await db.prepare('SELECT * FROM own_endpoints WHERE id = ?').get(String(id))) || null;
    }

    async function ownedRow(subject, id) {
        const row = await rowById(id);
        if (!row || row.subject !== String(subject)) throw new AiError(404, 'own_endpoint.not_found', 'no such endpoint');
        return row;
    }

    async function liveFor(id, statuses = LIVE) {
        return (await db.prepare(`SELECT * FROM gpu_instances WHERE own_endpoint_id = ? AND status IN (${statuses.map(() => '?').join(', ')}) ORDER BY created_at DESC LIMIT 1`)
            .get(String(id), ...statuses)) || null;
    }

    /** What the Exchange page and its owner see. */
    function describe(row, instance = null) {
        if (!row) return null;
        return {
            id: row.id,
            status: row.status,
            source: row.source,
            strategy: row.strategy || 'cheapest',
            display_name: row.display_name,
            catalog_key: row.catalog_key,
            weights: row.source === 'weights' ? { repo: row.weights_repo, file: row.weights_file, lora_repo: row.lora_repo, lora_file: row.lora_file } : null,
            idle_minutes: Number(row.idle_minutes),
            max_runtime_minutes: Number(row.max_runtime_minutes),
            marketplace: row.marketplace,
            price_per_hour: row.price_per_hour,
            hourly_nano: row.hourly_nano == null ? null : String(row.hourly_nano),
            reserved_nano: String(row.reserved_nano == null ? '0' : row.reserved_nano),
            charged_nano: String(row.charged_nano == null ? '0' : row.charged_nano),
            markup_percent: Number(row.markup_percent || 0),
            // Open prices (the owner, 12-08: "transparent and straight forward"): what the GPU itself costs an hour,
            // beside hourly_nano (what the person pays) and the margin between them.
            gpu_hourly_nano: instance && instance.hourly_nano != null ? String(instance.hourly_nano) : null,
            url: row.url || (publicBase() + '/' + row.id + '/v1'),
            model: row.id,
            instance: instance ? {
                status: instance.status, gpu_name: instance.gpu_name, region: instance.region,
                cold_start_ms: instance.cold_start_ms == null ? null : String(instance.cold_start_ms),
                started_at: instance.started_at, ready_at: instance.ready_at,
                last_used_at: instance.last_used_at,
            } : null,
            month: row.month,
            error: row.error,
            reason: row.error || null,
            created_at: row.created_at,
            ready_at: row.ready_at,
            stopped_at: row.stopped_at,
        };
    }

    async function describeWithInstance(row) {
        return describe(row, row.instance_id ? await db.prepare('SELECT * FROM gpu_instances WHERE id = ?').get(row.instance_id) : null);
    }

    async function list(subject) {
        const rows = await db.prepare('SELECT * FROM own_endpoints WHERE subject = ? ORDER BY created_at DESC').all(String(subject));
        const out = [];
        for (const row of rows || []) out.push(await describeWithInstance(row));
        return out;
    }

    async function get(subject, id) {
        return describeWithInstance(await ownedRow(subject, id));
    }

    /** The spec the provisioner serves for this endpoint. A private rent is never registered. */
    function specFor(row) {
        if (!row) return null;
        const cfg = gpuConfig();
        const marketplace = cfg.vast_key ? 'vast' : (cfg.runpod_key ? 'runpod' : 'vast');
        const key = 'own-' + row.id;
        if (row.source === 'catalog') {
            const base = byKey.get(row.catalog_key) || catalog.find(row.catalog_key);
            if (!base) return null;
            return {
                ...base,
                key,
                provider_key: key,
                model_key: key,
                marketplace,
                display_name: 'Your ' + (base.display_name || base.key),
            };
        }
        const weightsUrl = 'https://huggingface.co/' + row.weights_repo + '/resolve/main/' + encodeURIComponent(row.weights_file).replace(/%2F/g, '/');
        const loraUrl = row.lora_repo ? 'https://huggingface.co/' + row.lora_repo + '/resolve/main/' + encodeURIComponent(row.lora_file).replace(/%2F/g, '/') : null;
        const ctx = Number(row.context_window) || 8192;
        const command = 'mkdir -p /models'
            + ' && curl -fL --retry 3 -o /models/' + row.weights_file + ' ' + weightsUrl
            + (loraUrl ? ' && curl -fL --retry 3 -o /models/' + row.lora_file + ' ' + loraUrl : '')
            + ' && exec /app/llama-server --model /models/' + row.weights_file
            + ' --host 0.0.0.0 --port 8000 --alias ' + key
            + ' --ctx-size ' + ctx + ' --n-gpu-layers 999'
            + (loraUrl ? ' --lora /models/' + row.lora_file : '');
        return {
            key,
            provider_key: key,
            model_key: key,
            marketplace,
            display_name: row.display_name || 'Your model',
            context_window: ctx,
            throughput_tokens_per_hour: 180000,
            requirements: { vram_mb: 22000, disk_gb: 60, gpu_names: ['RTX 3090', 'RTX 4090'], num_gpus: 1, min_reliability: 0.98 },
            runtime: { kind: 'llama.cpp', image: 'ghcr.io/ggml-org/llama.cpp:server-cuda', port: 8000, weights: { repo: row.weights_repo, file: row.weights_file }, command },
        };
    }

    /** Validate what a person asked for and write the request row. The reconciler starts it. */
    async function create({ subject, body = {} }) {
        const st = baseStatus();
        if (!st.enabled) throw new AiError(409, 'own_endpoint.off', st.reason || 'Your own endpoint is off.');
        const cfg = gpuConfig();
        const strategy = body.strategy || cfg.strategy || 'cheapest';
        if (!['automatic', 'cheapest', 'fastest'].includes(strategy)) throw new AiError(422, 'input.invalid', 'marketplace rentals support automatic, cheapest or fastest; private and own require a Link machine');
        const active = await db.prepare(`SELECT COUNT(*) AS n FROM own_endpoints WHERE subject = ? AND status IN (${ACTIVE.map(() => '?').join(', ')})`)
            .get(String(subject), ...ACTIVE);
        if (Number(active && active.n) >= MAX_ACTIVE) throw new AiError(409, 'own_endpoint.limit', 'You already have ' + MAX_ACTIVE + ' endpoints running or starting. Stop one first.');

        const wantsCatalog = body.model != null && body.model !== '';
        const wantsWeights = body.weights && typeof body.weights === 'object';
        if (wantsCatalog === wantsWeights) throw new AiError(422, 'input.invalid', 'name one model, or one set of weights');
        let source, spec = null, display = '', weights = null;
        if (wantsCatalog) {
            spec = byKey.get(String(body.model)) || catalog.find(String(body.model));
            if (!spec) throw new AiError(422, 'input.invalid', 'no GPU model is called ' + String(body.model).slice(0, 80));
            source = 'catalog';
            display = spec.display_name;
        } else {
            const repo = String(body.weights.repo || '').trim();
            const file = String(body.weights.file || '').trim();
            const loraRepo = body.weights.lora_repo == null ? '' : String(body.weights.lora_repo).trim();
            const loraFile = body.weights.lora_file == null ? '' : String(body.weights.lora_file).trim();
            if (!WEIGHTS_REPO.test(repo)) throw new AiError(422, 'input.invalid', 'weights.repo must be a Hugging Face repository, like "user/model-GGUF"');
            if (!WEIGHTS_FILE.test(file)) throw new AiError(422, 'input.invalid', 'weights.file must be a .gguf file name from that repository');
            if (Boolean(loraRepo) !== Boolean(loraFile)) throw new AiError(422, 'input.invalid', 'name both the LoRA repository and its .gguf file, or neither');
            if (loraRepo && !WEIGHTS_REPO.test(loraRepo)) throw new AiError(422, 'input.invalid', 'weights.lora_repo must be a Hugging Face repository');
            if (loraFile && !WEIGHTS_FILE.test(loraFile)) throw new AiError(422, 'input.invalid', 'weights.lora_file must be a .gguf file name');
            source = 'weights';
            display = String(body.display_name || repo.split('/').pop() || 'Your model').slice(0, 120);
            weights = { repo, file, loraRepo, loraFile };
        }
        const idleMinutes = clamp(body.idle_minutes, 1, MAX_IDLE_MINUTES, cfg.idle_minutes || 10);
        const maxRuntime = Math.min(cfg.max_runtime_minutes || MAX_RUNTIME_MINUTES, MAX_RUNTIME_MINUTES);
        const t = now();
        const id = 'oep_' + ids.ulid();
        await db.prepare(`INSERT INTO own_endpoints (id, subject, status, source, catalog_key, display_name, weights_repo, weights_file,
                lora_repo, lora_file, context_window, idle_minutes, max_runtime_minutes, month, created_at, updated_at, strategy)
            VALUES (?, ?, 'requested', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
            id, String(subject), source, spec ? spec.key : null, display,
            weights ? weights.repo : null, weights ? weights.file : null, weights ? weights.loraRepo || null : null, weights ? weights.loraFile || null : null,
            spec ? spec.context_window : 8192, idleMinutes, maxRuntime, at(t).slice(0, 7), at(t), at(t), strategy);
        return describe(await rowById(id));
    }

    /** The Billing hold of a start: the worst case the rent may cost, taken before the marketplace. */
    async function takeHold(row, { hourly, reserved, maxMinutes, marketplace, offerPrice }) {
        const mgr = manager();
        if (!mgr) throw new AiError(409, 'own_endpoint.billing_off', BILLING_OFF);
        // The person pays the GPU's cost plus the owner's margin (ai.gpus markup_percent): the hold covers that
        // worst case, and the row keeps the percent so a later change of the setting never re-prices this rent.
        // The owner's monthly cap stays on what the GPUs cost (the provisioner checks it on the cost itself).
        let markup = Math.max(0, Math.min(100, Math.trunc(Number(gpuConfig().markup_percent) || 0)));
        // A person whose GPU margin is locked lower (Billing's price book: the prices in force when they joined are the
        // most they pay) gets the lower one.
        let locked = null;
        if (markup > 0 && typeof mgr.lockedMargin === 'function') {
            locked = await mgr.lockedMargin({ type: 'user', id: row.subject }, 'ai.gpu').catch(() => null);
            if (locked != null && locked < markup) markup = Math.max(0, Math.trunc(locked));
        }
        // The book's ai.gpu margin (the one in force, or the last one read when Billing's list fails now) is the top for
        // everyone, the same one status() shows, so no rent is charged above the margin on the page. No book row: the
        // setting. No book ever read and no locked margin either: nothing is held and nothing rented, since no one
        // confirmed the margin.
        if (markup > 0 && priceBook && typeof priceBook.bound === 'function') {
            let top = null;
            try {
                top = await priceBook.bound('ai.gpu');
            } catch (err) {
                log.warn && log.warn(`[own-endpoints] ${row.id}: the GPU margin could not be checked against Billing's price book: ${err && err.message}`);
                if (locked == null) throw new AiError(503, 'billing.unavailable', 'Your prices could not be read from Billing, so nothing was held and no GPU was rented. Try again in a minute.');
            }
            const n = top == null ? NaN : Number(top);
            if (Number.isFinite(n) && n >= 0 && n < markup) {
                log.warn && log.warn(`[own-endpoints] ${row.id}: the GPU margin ${markup} % is above the price book's ${n} %; the hold uses ${Math.trunc(n)} %`);
                markup = Math.max(0, Math.trunc(n));
            }
        }
        const costHourly = hourly;
        hourly = money.withMarkup(hourly, markup);
        reserved = money.withMarkup(reserved, markup);
        if (markup > 0) offerPrice = money.usdText(hourly).slice(1);
        const key = 'gpu-hold:' + row.id;
        const fingerprint = sha256([row.id, row.subject, String(costHourly), String(reserved), String(maxMinutes), marketplace, String(markup)].join(':'));
        const hold = await mgr.hold({
            idempotency_key: key,
            subject: { type: 'user', id: row.subject },
            max_nano_usd: String(reserved),
            rate_version: 'gpu-second@1',
            request_fingerprint: fingerprint,
            service: 'ai',
        }, 'own-' + row.id);
        const holdId = hold && (hold.hold_id || hold.id);
        if (!holdId) throw new AiError(503, 'billing.unavailable', 'Billing did not answer with a hold');
        await db.prepare(`UPDATE own_endpoints SET billing_hold_id = ?, marketplace = ?, price_per_hour = ?, hourly_nano = ?,
                reserved_nano = ?, max_runtime_minutes = ?, markup_percent = ?, updated_at = ? WHERE id = ?`)
            .run(String(holdId), marketplace, String(offerPrice || ''), String(hourly), String(reserved), Number(maxMinutes), markup, at(now()), row.id);
        return holdId;
    }

    /**
     * Start a requested endpoint: the provisioner searches, checks the cap, takes the hold, rents.
     *
     * The row is claimed ('requested' -> 'starting') before anything else, so a second pass never starts it
     * twice and a stop that lands while the marketplace is called turns it into 'stopping', never 'stopped'.
     * Every later write is conditional on the row still being 'starting': a rent that comes back for an
     * endpoint stopped meanwhile is given back at once, and its hold settles for the seconds it ran.
     */
    async function start(row) {
        const claimed = await db.prepare("UPDATE own_endpoints SET status = 'starting', updated_at = ? WHERE id = ? AND status = 'requested'")
            .run(at(now()), row.id);
        if (!changed(claimed)) return { ok: false, skipped: true, reason: 'it is no longer waiting to start' };
        inFlight.add(row.id);
        try {
            return await launch(row);
        } finally {
            inFlight.delete(row.id);
        }
    }

    async function launch(row) {
        const cfg = gpuConfig();
        if (!cfg.enabled) {
            await refuse(row.id, plainGpuReason(cfg.reason));
            return { ok: false, reason: cfg.reason };
        }
        if (!manager()) {
            await refuse(row.id, BILLING_OFF);
            return { ok: false, reason: BILLING_OFF };
        }
        const spec = specFor(row);
        if (!spec) {
            await refuse(row.id, 'The model this endpoint asked for is no longer available.');
            return { ok: false, reason: 'no such model' };
        }
        const res = await gpus.launchSpec(spec, {
            actor: 'user:' + row.subject,
            ownEndpointId: row.id,
            strategy: row.strategy || undefined,
            idleMinutes: row.idle_minutes,
            maxRuntimeMinutes: row.max_runtime_minutes,
            beforeCreate: async ({ offer, hourly, reserved, maxMinutes, marketplace }) => {
                // stopped while the offer was searched: no hold and no rent
                const cur = await rowById(row.id);
                if (!cur || cur.status !== 'starting') throw new AiError(409, 'own_endpoint.stopped', 'Stopped before it started.');
                await takeHold(row, { hourly, reserved, maxMinutes, marketplace, offerPrice: String(offer.price_per_hour || '') });
            },
        });
        if (!res.ok) {
            const refused = await db.prepare("UPDATE own_endpoints SET status = 'refused', error = ?, updated_at = ? WHERE id = ? AND status = 'starting'")
                .run(String(res.reason || 'it could not start').slice(0, 400), at(now()), row.id);
            if (!changed(refused)) await markStopped(row.id);
            // the fresh row: the hold, if one was taken, is only on it
            await releaseHold(await rowById(row.id), 'the endpoint did not start');
            return res;
        }
        const inst = res.instance;
        // ready() can link this rent before launchSpec returns. Keep its start time and never revive a stop.
        const linked = await db.prepare(`UPDATE own_endpoints SET instance_id = ?, error = NULL, started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE id = ? AND (status = 'starting' OR (status = 'running' AND instance_id = ?))`)
            .run(String(inst.id), at(now()), at(now()), row.id, String(inst.id));
        if (changed(linked)) return res;
        // Stopped while it was rented: keep the instance on the row (so its seconds settle), then give it back.
        await db.prepare('UPDATE own_endpoints SET instance_id = ?, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ? AND instance_id IS NULL')
            .run(String(inst.id), at(now()), at(now()), row.id);
        await finishStop(await rowById(row.id));
        return { ok: false, stopped: true, reason: 'it was stopped while it started' };
    }

    function changed(res) {
        return Number(res && res.changes) > 0;
    }

    async function markStopped(id) {
        await db.prepare("UPDATE own_endpoints SET status = 'stopped', stopped_at = ?, updated_at = ? WHERE id = ? AND status = 'stopping'").run(at(now()), at(now()), id);
    }

    /** A 'stopping' row: give its rent back; once nothing of it runs, it is stopped and its hold settles. */
    async function finishStop(row) {
        if (!row) return false;
        const inst = await liveFor(row.id);
        // A rent whose owner deleted their account has no subject any more (server/account-data.js): AI stops it.
        if (inst) await gpus.destroyEndpoint(row.id, 'the owner stopped it', { actor: row.subject ? 'user:' + row.subject : 'service:ai' }).catch(() => null);
        if (await liveFor(row.id)) return Boolean(inst);
        // A rent given back with no rent on the row (a start cut off by a restart, then a restart between the
        // provisioner's destroy and its afterDestroy): it is linked first, so its seconds settle instead of a release.
        if (!row.instance_id) await linkLatestRent(row.id, 'stopping');
        await markStopped(row.id);
        await settle(await rowById(row.id)).catch(() => null);
        return Boolean(inst);
    }

    async function refuse(id, reason) {
        await db.prepare("UPDATE own_endpoints SET status = 'refused', error = ?, updated_at = ? WHERE id = ? AND status IN ('requested', 'starting')").run(String(reason).slice(0, 400), at(now()), id);
    }

    async function releaseHold(row, reason) {
        if (!row || !row.billing_hold_id || row.billing_settled_at) return;
        const mgr = manager();
        if (!mgr) return;
        try {
            await mgr.release(row.billing_hold_id, 'own-' + row.id);
            await db.prepare('UPDATE own_endpoints SET billing_settled_at = ?, updated_at = ? WHERE id = ?').run(at(now()), at(now()), row.id);
        } catch (err) {
            log.warn && log.warn('[own-endpoint] releasing the hold of ' + row.id + ' failed: ' + String(err && err.message));
        }
    }

    /**
     * Settle the exact seconds of a finished rent against the person's Balance. Billing's charge is
     * ceil(units x rate / 1e6) + per_request; the seconds go in as milliseconds and the per-request
     * remainder carries the last nano, so the charge equals what the GPU ledger says it cost.
     */
    async function settle(row) {
        if (!row || row.billing_settled_at) return null;
        const inst = row.instance_id ? await db.prepare('SELECT * FROM gpu_instances WHERE id = ?').get(row.instance_id) : null;
        const spent = BigInt((inst && inst.spent_nano) || 0);
        const mgr = manager();
        if (!mgr || !row.billing_hold_id) {
            await db.prepare('UPDATE own_endpoints SET billing_settled_at = ?, updated_at = ? WHERE id = ?').run(at(now()), at(now()), row.id);
            return null;
        }
        if (spent <= 0n) {
            await releaseHold(row, 'it never ran');
            return null;
        }
        // What the person pays: the GPU ledger's cost plus the margin kept on the row when the hold was taken.
        const charged = money.withMarkup(spent, row.markup_percent);
        const startMs = Date.parse((inst && inst.started_at) || row.started_at || at(now()));
        const endMs = Date.parse((inst && inst.destroyed_at) || at(now()));
        const ms = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, endMs - startMs)) : 0;
        let rate = 0n;
        let perRequest = charged;
        if (ms > 0) {
            rate = (charged * 1000000n) / BigInt(ms);
            const part = (BigInt(ms) * rate + 999999n) / 1000000n;
            perRequest = charged > part ? charged - part : 0n;
        }
        const body = {
            idempotency_key: 'gpu-settle:' + row.id,
            usage: { input_tokens: ms, cached_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0 },
            retail: {
                version: 'gpu-second@1',
                nano_usd_per_m: { input: rate.toString(), cached_read: '0', cache_write: '0', output: '0' },
                per_request_nano_usd: perRequest.toString(),
            },
            supply_cost_nano_usd: spent.toString(),
            byok: false,
            attempts: [],
        };
        // The rent keeps the charge Billing answers (billing.credit-hold-settle-result@1 charge_nano_usd): Billing may
        // charge less than AI asked (a lower price-book margin, a capped hold), and the rent must show what was paid.
        // A settle queued for a retry has no answer yet, so the rent records no charge until the queue delivers it
        // (settledLater below): the retry may be refused (409/422, a row kept for review), and then Billing charged
        // nothing.
        let paid = charged;
        let queued = false;
        try {
            const result = await mgr.settle(row.billing_hold_id, body, 'own-' + row.id);
            const answered = billedCharge(result);
            if (answered != null) {
                if (answered !== charged) {
                    log.info && log.info('[own-endpoint] Billing charged ' + answered + ' for ' + row.id + ' where AI asked ' + charged);
                }
                paid = answered;
            }
        } catch (err) {
            if (typeof mgr.enqueueSettle === 'function') {
                await mgr.enqueueSettle({ holdId: row.billing_hold_id, requestId: 'own-' + row.id, body, error: err });
                queued = true;
            } else {
                throw err;
            }
        }
        if (queued) {
            // Settled as far as this rent goes (the queue owns the retry); a delivery that already landed keeps its charge.
            await db.prepare('UPDATE own_endpoints SET billing_settled_at = COALESCE(billing_settled_at, ?), updated_at = ? WHERE id = ?')
                .run(at(now()), at(now()), row.id);
            return null;
        }
        await db.prepare('UPDATE own_endpoints SET billing_settled_at = ?, charged_nano = ?, updated_at = ? WHERE id = ?')
            .run(at(now()), paid.toString(), at(now()), row.id);
        return paid.toString();
    }

    /**
     * The durable settle queue (server/credit-settlements.js) delivered a settle this module could not: record the
     * charge Billing answered, on the rent whose key and hold it was. Any other queued settle is not ours.
     */
    async function settledLater(queued, answer) {
        const key = String((queued && queued.id) || '');
        if (!key.startsWith('gpu-settle:')) return false;
        const id = key.slice('gpu-settle:'.length);
        const holdId = String(queued.hold_id || '');
        let paid = billedCharge(answer);
        if (paid == null) {
            // Billing took the settle (a 2xx) but its charge cannot be read or stored: the rent keeps AI's own figure,
            // as settle() does for the same answer, never no charge at all.
            const row = await rowById(id);
            if (!row || String(row.billing_hold_id || '') !== holdId) return false;
            const inst = row.instance_id ? await db.prepare('SELECT spent_nano FROM gpu_instances WHERE id = ?').get(row.instance_id) : null;
            paid = money.withMarkup(BigInt((inst && inst.spent_nano) || 0), row.markup_percent);
        }
        const done = await db.prepare(`UPDATE own_endpoints SET charged_nano = ?, billing_settled_at = COALESCE(billing_settled_at, ?), updated_at = ?
                WHERE id = ? AND billing_hold_id = ? RETURNING id`)
            .get(paid.toString(), at(now()), at(now()), id, holdId);
        return Boolean(done);
    }

    /**
     * A settled rent's charge follows what its queued settle came to. Recording Billing's answer after the queue
     * delivered it may fail (the queue never undoes a delivery), and a rent the previous release queued was given
     * AI's own figure before Billing answered. So a delivered settle (sent) gives the rent Billing's receipt (AI's
     * own figure when the receipt cannot be read, as settle() keeps), and a refused one (review: Billing settled
     * nothing under this key) leaves it at no charge. A pass only touches a rent still out of line, so it converges.
     */
    async function alignCharges() {
        const rows = await db.prepare(`SELECT q.id, q.hold_id, q.status, q.receipt_charge_nano FROM own_endpoints o
                JOIN credit_settle_queue q ON q.id = ('gpu-settle:' || o.id) COLLATE "default" AND q.hold_id = o.billing_hold_id COLLATE "default"
                WHERE o.billing_settled_at IS NOT NULL AND (
                    (q.status = 'review' AND o.charged_nano <> 0)
                    OR (q.status = 'sent' AND CASE WHEN q.receipt_charge_nano IS NOT NULL AND q.receipt_charge_nano <= ${BIGINT_MAX.toString()}
                        THEN o.charged_nano <> q.receipt_charge_nano ELSE o.charged_nano = 0 END))`).all();
        let aligned = 0;
        for (const q of rows || []) {
            const id = String(q.id).slice('gpu-settle:'.length);
            if (q.status === 'review') {
                const res = await db.prepare(`UPDATE own_endpoints SET charged_nano = 0, updated_at = ? WHERE id = ? AND billing_hold_id = ? AND billing_settled_at IS NOT NULL
                        AND EXISTS (SELECT 1 FROM credit_settle_queue WHERE id = ? AND hold_id = ? AND status = 'review')`)
                    .run(at(now()), id, String(q.hold_id), String(q.id), String(q.hold_id));
                if (changed(res)) aligned += 1;
            } else if (await settledLater(q, { charge_nano_usd: q.receipt_charge_nano == null ? null : String(q.receipt_charge_nano) })) {
                aligned += 1;
            }
        }
        return aligned;
    }

    /**
     * Billing's settled charge in nano-USD, or null when the answer carries no valid one. It must fit the row's bigint
     * column: a larger figure would make the write fail after Billing settled, the rent would never be marked settled,
     * and every tick would send the settle again.
     */
    function billedCharge(result) {
        const raw = result && result.charge_nano_usd;
        if (typeof raw !== 'string' || !/^[0-9]{1,19}$/.test(raw)) return null;
        const n = BigInt(raw);
        return n <= BIGINT_MAX ? n : null;
    }

    /**
     * The provisioner calls this when a rent becomes ready: the public URL is the AI proxy. A start cut off by a
     * restart left its row claimed with no rent linked, and the provisioner may see that rent ready before
     * recoverStart's wait is over: the rent is linked here, so the owner reaches it and its seconds settle. A row
     * linked to another rent is not this rent's to turn on.
     */
    async function ready(instanceRow, _endpoint) {
        if (!instanceRow || !instanceRow.own_endpoint_id) return;
        const url = publicBase() + '/' + instanceRow.own_endpoint_id + '/v1';
        const rent = String(instanceRow.id || '');
        await db.prepare(`UPDATE own_endpoints SET status = 'running', instance_id = COALESCE(instance_id, ?), started_at = COALESCE(started_at, ?),
                endpoint = ?, url = ?, ready_at = ?, error = NULL, updated_at = ? WHERE id = ? AND status IN ('starting','requested') AND (instance_id IS NULL OR instance_id = ?)`)
            .run(rent, instanceRow.started_at || at(now()), String(_endpoint || ''), url, at(now()), at(now()), instanceRow.own_endpoint_id, rent);
    }

    /** The provisioner calls this when a private rent is given back (idle, stop, death, time). */
    async function afterDestroy(instanceRow, reason) {
        if (!instanceRow || !instanceRow.own_endpoint_id) return;
        let row = await rowById(instanceRow.own_endpoint_id);
        if (!row) return;
        if (!row.instance_id && instanceRow.id) {
            // never linked (a start cut off by a restart, then stopped or dead): the seconds this rent ran are settled
            await db.prepare('UPDATE own_endpoints SET instance_id = ?, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ? AND instance_id IS NULL')
                .run(String(instanceRow.id), instanceRow.started_at || at(now()), at(now()), row.id);
            row = await rowById(row.id);
        }
        const fresh = await db.prepare('SELECT * FROM gpu_instances WHERE id = ?').get(instanceRow.id);
        const failed = /answer|died|state|never|dead|error|refused/i.test(String(reason || ''));
        await db.prepare('UPDATE own_endpoints SET status = ?, stopped_at = ?, error = ?, updated_at = ? WHERE id = ?')
            .run(failed ? 'error' : 'stopped', at(now()), reasonText(reason), at(now()), row.id);
        await settle(row).catch((err) => log.warn && log.warn('[own-endpoint] the settle of ' + row.id + ' failed: ' + String(err && err.message)));
        return fresh;
    }

    /** Stop an endpoint: the reconciler gives the rent back, then the hold settles. */
    async function stop(subject, id) {
        const row = await ownedRow(subject, id);
        if (!ACTIVE.includes(row.status)) return describeWithInstance(row);
        if (row.status === 'requested' && !row.instance_id) {
            // never started (the reconciler has not claimed it): nothing to give back, and any hold goes with it
            const res = await db.prepare("UPDATE own_endpoints SET status = 'stopped', stopped_at = ?, error = NULL, updated_at = ? WHERE id = ? AND status = 'requested' AND instance_id IS NULL")
                .run(at(now()), at(now()), row.id);
            if (changed(res)) {
                await releaseHold(await rowById(row.id), 'it never started');
                return describeWithInstance(await rowById(row.id));
            }
        }
        // starting or running: the reconciler (or the start still in flight) gives the rent back and settles
        await db.prepare("UPDATE own_endpoints SET status = 'stopping', updated_at = ? WHERE id = ? AND status IN ('requested', 'starting', 'running')").run(at(now()), row.id);
        return describeWithInstance(await rowById(row.id));
    }

    /**
     * A claimed start that no pass of this process is running (it stopped mid-start): after a while the
     * rent it made, if any, is linked so it runs or settles as usual; with none, it is refused and its
     * hold released.
     */
    async function recoverStart(row) {
        const since = new Date(row.updated_at).getTime();
        if (Number.isFinite(since) && now() - since < STALE_START_MS) return;
        if (await linkLatestRent(row.id, 'starting')) return;
        await refuse(row.id, 'It did not start; nothing was rented.');
        await releaseHold(await rowById(row.id), 'it never started');
    }

    /** Link the endpoint's latest rent to a row in `status` that has none. False when it has no rent at all. */
    async function linkLatestRent(id, status) {
        const inst = await db.prepare('SELECT id, started_at FROM gpu_instances WHERE own_endpoint_id = ? ORDER BY created_at DESC LIMIT 1').get(id);
        if (!inst) return false;
        await db.prepare('UPDATE own_endpoints SET instance_id = ?, started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ? AND status = ? AND instance_id IS NULL')
            .run(String(inst.id), status === 'starting' ? at(now()) : (inst.started_at || at(now())), at(now()), id, status);
        return true;
    }

    /** One pass: start the requested, stop the stopping, and settle a rent whose death the provisioner saw. */
    async function tick() {
        const rows = await db.prepare('SELECT * FROM own_endpoints ORDER BY created_at').all();
        let started = 0;
        let stopped = 0;
        let settled = 0;
        for (const row of rows || []) {
            if (row.status === 'requested') {
                const res = await start(row).catch(async (err) => {
                    await refuse(row.id, String((err && err.message) || err));
                    return { ok: false, reason: String((err && err.message) || err) };
                });
                if (res && res.ok) started += 1;
                continue;
            }
            // a start still in flight finishes its own stop when the marketplace answers
            if (inFlight.has(row.id)) continue;
            if (row.status === 'stopping') {
                if (await finishStop(row)) stopped += 1;
                continue;
            }
            if (row.status === 'starting' && !row.instance_id) {
                await recoverStart(row);
                continue;
            }
            if (row.status === 'running' && !row.instance_id) {
                // turned on without its rent by the release before this one (a start cut off by a restart whose rent
                // turned ready first): every request 409'd until the idle stop. Its rent is linked, so the owner reaches it.
                await linkLatestRent(row.id, 'running');
                continue;
            }
            if (row.instance_id && !row.billing_settled_at) {
                const inst = await db.prepare('SELECT * FROM gpu_instances WHERE id = ?').get(row.instance_id);
                if (inst && (inst.status === 'destroyed' || inst.status === 'dead' || inst.status === 'refused')) {
                    await afterDestroy(inst, inst.error || 'the rent ended').catch(() => null);
                    settled += 1;
                }
            }
        }
        const aligned = await alignCharges().catch((err) => {
            log.warn && log.warn('[own-endpoint] lining the charges up with the settle queue failed: ' + String(err && err.message));
            return 0;
        });
        return { started, stopped, settled, aligned };
    }

    /**
     * Forward one request from an endpoint's owner to the rented GPU. The caller's token, headers and
     * cookies never reach the instance: it gets the body and the rent's own key, nothing else. Marking the use is what
     * keeps the scale-to-zero timer honest.
     */
    async function forward({ subject, id, method, path, body, signal = null }) {
        const row = await ownedRow(subject, id);
        if (row.status !== 'running') throw new AiError(409, 'own_endpoint.not_running', row.error || 'This endpoint is not running.');
        if (!['GET', 'POST'].includes(String(method).toUpperCase())) throw new AiError(405, 'own_endpoint.method', 'only GET and POST reach an endpoint');
        if (!/^\/v1\/[A-Za-z0-9/_.-]+$/.test(String(path || '')) || String(path).includes('..')) throw new AiError(422, 'own_endpoint.path', 'that is not an OpenAI-compatible path');
        const inst = await db.prepare('SELECT * FROM gpu_instances WHERE id = ?').get(row.instance_id);
        if (!inst || inst.status !== 'running' || !inst.endpoint) throw new AiError(409, 'own_endpoint.not_running', 'The GPU is not answering yet.');
        await gpus.noteUse(inst.provider_key);
        const url = String(inst.endpoint).replace(/\/+$/, '') + path;
        const headers = { Accept: 'application/json' };
        const key = typeof gpus.rentKey === 'function' ? gpus.rentKey(inst) : null;
        if (key) headers.Authorization = 'Bearer ' + key;
        let payload;
        if (body !== undefined && String(method).toUpperCase() !== 'GET') {
            headers['Content-Type'] = 'application/json';
            payload = typeof body === 'string' ? body : JSON.stringify(body);
        }
        let res;
        try {
            res = await fetchImpl(url, { method: String(method).toUpperCase(), headers, ...(payload !== undefined ? { body: payload } : {}), signal: signal || AbortSignal.timeout(300_000) });
        } catch (err) {
            throw new AiError(502, 'own_endpoint.unreachable', 'The GPU did not answer: ' + String((err && err.message) || err).slice(0, 200));
        }
        return { status: res.status, contentType: res.headers.get('content-type') || 'application/json', body: res.body };
    }

    return { status, baseStatus, create, list, get, stop, tick, specFor, ready, afterDestroy, forward, describe, settle, settledLater, preview: (key, options) => gpus.preview(key, options) };
}

module.exports = { createOwnEndpoints, MAX_ACTIVE, MAX_IDLE_MINUTES, MAX_RUNTIME_MINUTES, BILLING_OFF, plainGpuReason, reasonText };
