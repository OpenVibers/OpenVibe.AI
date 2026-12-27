'use strict';

const { AiError, sha256 } = require('../util');

const PER_MILLION = 1000000n;
const POLICY = 'physical-attempts-v1';
const METER = 'openai-text-v1';
const finite = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const nanoRate = (v) => {
    if (v == null || v === '' || !['string', 'number'].includes(typeof v)) return null;
    const s = String(v);
    if (!/^\d{1,18}$/.test(s)) return null;
    return BigInt(s);
};
const component = (tokens, rate) => (BigInt(tokens) * rate + PER_MILLION - 1n) / PER_MILLION;
const max = (...nums) => nums.reduce((a, n) => a > n ? a : n, 0n);
const dollars = (n) => Number(n) / 1e9;
const validUsd = (v) => v != null && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) >= 0;
function rawNano(value) {
    if (!validUsd(value)) return null;
    const m = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
    if (!m) return null;
    const exponent = 9 + Number(m[3] || 0) - (m[2] || '').length;
    if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 40) return null;
    const n = BigInt(m[1] + (m[2] || ''));
    const options = 10n ** BigInt(Math.abs(exponent));
    return exponent >= 0 ? n * options : n % options === 0n ? n / options : null;
}

function refused(code, detail, status = 402) {
    return new AiError(status, code, detail);
}

function multiplier(value) {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    const m = /^(\d{1,6})(?:\.(\d{1,9}))?$/.exec(String(value));
    if (!m) return null;
    const divisor = 10n ** BigInt((m[2] || '').length);
    const factor = BigInt(m[1] + (m[2] || ''));
    return factor > 0n ? { factor, divisor } : null;
}

const scale = (value, { factor, divisor }) => value * factor % divisor === 0n ? String(value * factor / divisor) : null;

function rates(input, cached, output) {
    if ([input, cached, output].some(n => n == null)) return null;
    return { input, cached_read: cached, cache_write: 0n, output };
}

/**
 * An existing exact offer must attest which meters and tiers it can bill. This is a provider contract
 * assertion, not a guessed price: tariff numbers come only from the existing matched model row and
 * its ordinary retail card. There is no prefix, alias, inferred discount or generic default here.
 */
function tariffFor({ provider, row, model, retail = null, useRetail = false }) {
    const meter = row?.metadata?.physical_meter;
    const context = Number(row?.context_window);
    if (provider?.kind !== 'openai' || row?.provider_key !== provider.key || row?.model_key !== model ||
        meter?.protocol !== METER || meter.request_fee !== false || !Array.isArray(meter.tiers) ||
        !meter.tiers.includes('standard') || new Set(meter.tiers).size !== meter.tiers.length ||
        !finite(context) || context === 0) return null;
    const cost = row.cost || {};
    const supply = rates(rawNano(cost.in_per_mtok), rawNano(cost.cached_per_mtok), rawNano(cost.out_per_mtok));
    // The adapter cannot bill cache writes on this first qualified protocol. A row specifying that
    // extra meter is not evidence that it is safe to ignore; a nonzero extra rate refuses the offer.
    if (!supply || (cost.cache_write_per_mtok != null && rawNano(cost.cache_write_per_mtok) !== 0n)) return null;
    const charged = useRetail ? rates(nanoRate(retail?.input_nano_usd_per_m), nanoRate(retail?.cached_read_nano_usd_per_m), nanoRate(retail?.output_nano_usd_per_m)) : supply;
    if (!charged || (useRetail && (nanoRate(retail?.per_request_nano_usd) !== 0n || (retail?.cache_write_nano_usd_per_m != null && nanoRate(retail.cache_write_nano_usd_per_m) !== 0n)))) return null;
    const tiers = {};
    for (const name of meter.tiers) {
        if (!['standard', 'flex', 'priority'].includes(name)) return null;
        const mul = name === 'standard' ? { factor: 1n, divisor: 1n } : multiplier(provider.metadata?.tier_rates?.[name]);
        if (!mul) return null;
        const snapshot = (p) => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, scale(v, mul)]));
        const priced = { supply: snapshot(supply), charged: snapshot(charged) };
        if (Object.values(priced).some(values => Object.values(values).includes(null))) return null;
        tiers[name] = priced;
    }
    const facts = { provider: provider.key, model, context, tiers };
    const version = `${POLICY}:${sha256(facts).slice(0, 24)}`;
    return { ...facts, version };
}

function wireLimits(body, tariff) {
    const output = body.max_completion_tokens ?? body.max_tokens;
    const tier = body.service_tier === 'auto' ? 'standard' : canonicalTier(body.service_tier ?? 'standard');
    if (!finite(output) || output === 0 || !tier || !tariff.tiers[tier] || body.model !== tariff.model ||
        body.stream || body.provider || (body.n != null && body.n !== 1) ||
        !Array.isArray(body.messages) || body.messages.some(m => !m || typeof m !== 'object' ||
            (m.content != null && typeof m.content !== 'string' &&
                (!Array.isArray(m.content) || m.content.some(part => part?.type !== 'text' || typeof part.text !== 'string')))) ||
        (body.tools != null && (!Array.isArray(body.tools) || body.tools.some(t => t?.type !== 'function')))) return null;
    // The full verified context is conservative even when a provider's tokenizer, template or tools
    // add input not visible at our request boundary. Use the physical output limit including reasoning.
    const input = tariff.context;
    let bound = 0n;
    for (const { supply, charged } of Object.values(tariff.tiers)) {
        for (const price of [supply, charged]) {
            const a = BigInt(price.input), b = BigInt(price.cached_read);
            const rounding = input > 1 && a !== 0n && b !== 0n && (a % PER_MILLION !== 0n || b % PER_MILLION !== 0n) ? 1n : 0n;
            bound = max(bound, component(input, max(a, b)) + component(output, BigInt(price.output)) + rounding);
        }
    }
    return { input, output, tier, bound };
}

function canonicalTier(s) {
    if (s === 'default' || s === 'standard') return 'standard';
    return s === 'flex' || s === 'priority' ? s : null;
}

function usageOf(answer) {
    const u = answer?.usage;
    if (!u || !finite(u.prompt_tokens) || !finite(u.completion_tokens)) return null;
    if ([u.prompt_tokens_details?.cached_tokens, u.completion_tokens_details?.reasoning_tokens,
        u.prompt_cache_hit_tokens, u.prompt_cache_miss_tokens].some(n => n != null && !finite(n))) return null;
    if ((u.prompt_tokens_details?.audio_tokens ?? 0) !== 0 || (u.completion_tokens_details?.audio_tokens ?? 0) !== 0 ||
        (u.cache_creation_input_tokens ?? 0) !== 0) return null;
    const cached = u.prompt_tokens_details?.cached_tokens;
    if (u.prompt_cache_hit_tokens !== undefined || u.prompt_cache_miss_tokens !== undefined) {
        if (!finite(u.prompt_cache_hit_tokens) || !finite(u.prompt_cache_miss_tokens) ||
            u.prompt_cache_hit_tokens + u.prompt_cache_miss_tokens !== u.prompt_tokens ||
            (cached != null && cached !== u.prompt_cache_hit_tokens)) return null;
    }
    const reasoning = u.completion_tokens_details?.reasoning_tokens ?? 0;
    if (cached > u.prompt_tokens || reasoning > u.completion_tokens ||
        (u.total_tokens != null && u.total_tokens !== u.prompt_tokens + u.completion_tokens)) return null;
    return { input: u.prompt_tokens, cached: cached ?? u.prompt_cache_hit_tokens ?? 0, output: u.completion_tokens, reasoning };
}

function costsOf(tariff, payload, usage) {
    const names = Object.keys(tariff.tiers);
    const tier = payload?.service_tier == null && names.length === 1 ? names[0] : canonicalTier(payload?.service_tier);
    if (!tier || !tariff.tiers[tier] || payload?.model !== tariff.model) return null;
    const spend = (price) => component(usage.input - usage.cached, BigInt(price.input)) +
        component(usage.cached, BigInt(price.cached_read)) + component(usage.output, BigInt(price.output));
    return { tier, supply: spend(tariff.tiers[tier].supply), actual: spend(tariff.tiers[tier].charged) };
}

function makePhysicalBudget({ db, runId, capNano, fund = null, recordConsentSpend = null, logRequest = null, clock = Date }) {
    const cap = BigInt(capNano);
    const now = () => new Date(clock.now()).toISOString();

    async function reserve(tariff, limits) {
        return db.tx(async () => {
            const run = await db.prepare('SELECT status FROM runs WHERE id = ? FOR UPDATE').get(runId);
            if (run?.status !== 'running') throw refused('run.cancelled', 'the run is no longer running', 409);
            const row = await db.prepare(`SELECT COALESCE(MAX(seq),0) AS last,
                COALESCE(SUM(CASE WHEN state = 'settled' THEN GREATEST(actual_nano,supply_nano)
                    WHEN state = 'released' THEN 0 ELSE reserved_nano END),0) AS liabilities
                FROM ai_physical_attempts WHERE run_id = ?`).get(runId);
            if (BigInt(row.liabilities) + limits.bound > cap) throw refused('billing.physical_cap', 'this physical attempt does not fit the remaining request cap');
            const seq = Number(row.last) + 1;
            await db.prepare(`INSERT INTO ai_physical_attempts (run_id,seq,provider_key,model_key,tariff,requested_tier,state,reserved_nano,created_at)
                VALUES (?,?,?,?,?,?,'reserved',?,?)`).run(runId, seq, tariff.provider, tariff.model, JSON.stringify(tariff), limits.tier, String(limits.bound), now());
            return { seq, tariff, limits, startedAt: now() };
        });
    }

    const setState = async (ticket, state, from) => (await db.prepare(`UPDATE ai_physical_attempts SET state = ?,finished_at = ?
        WHERE run_id = ? AND seq = ? AND state = ?`).run(state, now(), runId, ticket.seq, from)).changes;

    return {
        forOffer({ loadTariff, base, onDispatch }) {
            let sent = false;
            return {
                get sent() { return sent; },
                async before(body, { signal }) {
                    signal?.throwIfAborted();
                    const { tariff, needsFunding } = await loadTariff();
                    const limits = wireLimits(body, tariff);
                    if (!limits) throw refused('billing.physical_rate_unavailable', 'the prepared request has no complete bounded tariff');
                    signal?.throwIfAborted();
                    const ticket = await reserve(tariff, limits);
                    try {
                        if (needsFunding && limits.bound > 0n) {
                            if (!fund) throw refused('billing.payer_required', 'this route requires a payer before dispatch');
                            ticket.funding = await fund({ ...ticket, id: `${runId}:physical:${ticket.seq}` });
                            if (!ticket.funding) throw refused('billing.payer_required', 'this route requires a payer before dispatch');
                            await db.prepare('UPDATE ai_physical_attempts SET billing_hold_id = ? WHERE run_id = ? AND seq = ?')
                                .run(ticket.funding.holdId, runId, ticket.seq);
                        }
                        signal?.throwIfAborted();
                        await db.tx(async () => {
                            const run = await db.prepare("UPDATE runs SET attempts = attempts + 1 WHERE id = ? AND status = 'running'").run(runId);
                            if (!run.changes) throw refused('run.cancelled', 'the run is no longer running', 409);
                            if (!(await db.prepare(`UPDATE ai_physical_attempts SET state='dispatched'
                                WHERE run_id = ? AND seq = ? AND state='reserved'`).run(runId, ticket.seq)).changes)
                                throw refused('billing.physical_unavailable', 'could not record the dispatch', 503);
                        });
                        sent = true;
                        if (onDispatch) onDispatch();
                        return ticket;
                    } catch (err) {
                        if (ticket.funding) await ticket.funding.release().catch(() => {});
                        await setState(ticket, 'released', 'reserved');
                        throw err;
                    }
                },
                async after(ticket, { response, payload, error }) {
                    const { tariff } = ticket;
                    const usage = usageOf(payload);
                    const cost = usage && costsOf(tariff, payload, usage);
                    const status = response?.status || null;
                    if (!cost) {
                        await db.prepare(`UPDATE ai_physical_attempts SET state = 'unknown',status_code = ?,finished_at = ?
                            WHERE run_id = ? AND seq = ? AND state = 'dispatched'`).run(status, now(), runId, ticket.seq);
                        if (logRequest) await logRequest({ ...base, status: 'error', error: error?.code || 'billing.charge_unknown' });
                        // No trustworthy usage means no release, even if the request did not return an answer.
                        // This amount stays unavailable for future attempts until reconciled.
                        if (response?.ok) throw refused('billing.charge_unknown', 'the provider did not confirm the attempt charge', 503);
                        return;
                    }
                    const delivery = await db.tx(async () => {
                        const changed = await db.prepare(`UPDATE ai_physical_attempts SET state = 'settled',actual_tier = ?,actual_nano = ?,
                            supply_nano = ?,usage = ?,status_code = ?,finished_at = ? WHERE run_id = ? AND seq = ? AND state = 'dispatched'`)
                            .run(cost.tier, String(cost.actual), String(cost.supply), JSON.stringify(usage), status, now(), runId, ticket.seq);
                        if (!changed.changes) throw refused('billing.physical_unavailable', 'could not settle this physical attempt', 503);
                        // Keep the receipt counters durable with the charge even if cancellation or a
                        // restart wins before the worker can finish the run.
                        await db.prepare(`UPDATE runs SET tokens_in = tokens_in + ?, tokens_out = tokens_out + ?,
                            cost_usd = cost_usd + ? WHERE id = ?`).run(usage.input, usage.output, dollars(cost.actual), runId);
                        if (recordConsentSpend) await recordConsentSpend(cost.actual);
                        if (!ticket.funding) return null;
                        const retail = { version: tariff.version, nano_usd_per_m: tariff.tiers[cost.tier].charged, per_request_nano_usd: '0' };
                        return ticket.funding.queuePhysical({ usage, supplyCostNano: cost.supply, retail,
                            attempts: [{ deployment_id: `${tariff.provider}:${tariff.model}`, started_at: ticket.startedAt,
                                ended_at: now(), error_code: response?.ok ? null : `http_${status || 0}` }] });
                    });
                    if (logRequest) await logRequest({ ...base, status: response?.ok ? 'ok' : 'error',
                        tokens_in: usage.input, tokens_out: usage.output, tokens_cached: usage.cached, cost_usd: dollars(cost.actual),
                        ...(response?.ok ? {} : { error: `http_${status || 0}` }) });
                    if (delivery) {
                        try { await delivery(); }
                        catch { throw refused('billing.physical_settlement_pending', 'usage was recorded but Balance did not confirm settlement', 503); }
                    }
                    if (max(cost.actual, cost.supply) > ticket.limits.bound || usage.input > ticket.limits.input || usage.output > ticket.limits.output)
                        throw refused('billing.physical_meter_overrun', 'the provider exceeded its confirmed tariff envelope', 503);
                },
            };
        },
        async summary() {
            const rows = await db.prepare(`SELECT state, reserved_nano, actual_nano, supply_nano, usage
                FROM ai_physical_attempts WHERE run_id = ? ORDER BY seq`).all(runId);
            const out = { policy: POLICY, cap, spent: 0n, accounted: 0n, held: 0n, attempts: 0, unknown: 0, usage: { input: 0, output: 0, reasoning: 0, cached: 0, cache_write: 0 } };
            for (const row of rows) {
                if (row.state === 'released') continue;
                if (row.state !== 'reserved') out.attempts += 1;
                if (row.state === 'settled') {
                    out.spent += BigInt(row.actual_nano);
                    out.accounted += max(BigInt(row.actual_nano), BigInt(row.supply_nano));
                    const u = typeof row.usage === 'string' ? JSON.parse(row.usage) : row.usage;
                    for (const k of ['input', 'output', 'cached', 'reasoning']) out.usage[k] += u[k] ?? 0;
                } else {
                    out.held += BigInt(row.reserved_nano);
                    out.unknown += 1;
                }
            }
            const { usage, spent, accounted, held, ...view } = out;
            return { cost: dollars(spent), usage, disclosure: { ...view, cap: String(cap), spent_nano_usd: String(spent), held_nano_usd: String(held), liability_nano_usd: String(accounted + held) } };
        },
    };
}

module.exports = { POLICY, METER, tariffFor, wireLimits, usageOf, costsOf, makePhysicalBudget };
