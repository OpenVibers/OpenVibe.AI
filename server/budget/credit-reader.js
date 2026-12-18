'use strict';


const HOSTS = Object.freeze({
    anthropic: 'https://api.anthropic.com',
    openai: 'https://api.openai.com',
});
const USD = 1000000;
const PAGE_MAX = 100;

function units(n, scale = USD) {
    if ((typeof n !== 'string' && typeof n !== 'number') || !/^-?\d+(?:\.\d+)?$/.test(String(n))) {
        throw new TypeError('invalid provider amount');
    }
    const out = Math.round(Number(n) * scale);
    if (!Number.isSafeInteger(out)) throw new TypeError('invalid provider amount');
    return out;
}

function monthStart(now) {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
}

function manualSnapshot(raw, account, now = Date.now()) {
    if (!raw) return null;
    if (!account || raw.account_id !== account || !Number.isFinite(Date.parse(raw.observed_at))
        || Date.parse(raw.observed_at) > now || !Array.isArray(raw.grants)) throw new TypeError('invalid credit snapshot');
    const keys = new Set();
    const grants = raw.grants.map(({ grant_id, kind, remaining_usd, expires_at }) => {
        if (typeof grant_id !== 'string' || !grant_id || keys.has(grant_id)
            || !['plan', 'promo', 'gift', 'purchased'].includes(kind)) throw new TypeError('invalid credit grant');
        keys.add(grant_id);
        const remaining_micros = units(remaining_usd);
        const end = expires_at == null ? null : Date.parse(expires_at);
        if (remaining_micros < 0 || (end !== null && !Number.isFinite(end))
            || (end === null && kind !== 'purchased')) throw new TypeError('invalid credit grant balance or expiry');
        return { grant_id, kind, remaining_micros, expires_at: end === null ? null : new Date(end).toISOString() };
    }).filter((g) => !g.expires_at || Date.parse(g.expires_at) > now)
        .sort((a, b) => (a.expires_at || '9999').localeCompare(b.expires_at || '9999') || a.grant_id.localeCompare(b.grant_id));
    const month = new Date(monthStart(now)).toISOString();
    const cost_micros = raw.month_start === month && raw.month_cost_usd != null ? units(raw.month_cost_usd) : null;
    const total_tokens = raw.month_start === month && raw.month_total_tokens != null ? units(raw.month_total_tokens, 1) : null;
    if ((cost_micros != null && cost_micros < 0) || (total_tokens != null && total_tokens < 0)) throw new TypeError('invalid manual usage');
    return { observed_at: new Date(Date.parse(raw.observed_at)).toISOString(), grants, cost_micros, total_tokens };
}

function createCreditReader({ fetchImpl = globalThis.fetch, env = process.env, clock = { now: () => Date.now() }, secret = (ref) => require('../util').resolveSecret(ref, env) } = {}) {
    async function report(provider, key, path, params, map, signal) {
        const url = new URL(path, HOSTS[provider]);
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
        const headers = provider === 'openai' ? { Authorization: `Bearer ${key}` } : {
            'x-api-key': key, 'anthropic-version': '2023-06-01',
            'anthropic-beta': 'analytics-usage-cost-2026-08-24',
        };
        let total = 0;
        const cursors = new Set();
        for (let page = 0; page < PAGE_MAX; page++) {
            const res = await fetchImpl(url, { headers, redirect: 'error', signal });
            if (!res.ok) throw new Error('provider report unavailable');
            const body = await res.json();
            if (!Array.isArray(body?.data) || typeof body.has_more !== 'boolean') throw new Error('invalid provider report');
            for (const row of body.data) {
                total += map(row);
                if (!Number.isSafeInteger(total)) throw new Error('invalid provider total');
            }
            if (!body.has_more) return total;
            const next = body.next_page;
            if (!next || typeof next !== 'string' || cursors.has(next)) throw new Error('invalid provider pagination');
            cursors.add(next);
            url.searchParams.set('page', next);
        }
        throw new Error('incomplete provider report');
    }
    async function read({ provider, account_id, admin_key_ref, manual = null }) {
        if (!Object.hasOwn(HOSTS, provider) || typeof account_id !== 'string' || !account_id) throw new TypeError('an account and provider are required');
        const now = clock.now();
        const start = monthStart(now);
        const snapshot = manualSnapshot(manual, account_id, now);
        const key = secret(admin_key_ref);
        const signal = AbortSignal.timeout(8000);
        const readValue = async (fn, fallback) => {
            if (key && start < now) {
                try { return { value: await fn(), source: 'admin_api' }; }
                catch { /* An incomplete provider report is never recorded as zero. */ }
            }
            return { value: fallback ?? null, source: fallback == null ? 'unknown' : 'manual' };
        };
        const oai = provider === 'openai';
        const params = oai ? { start_time: Math.floor(start / 1000), end_time: Math.ceil(now / 1000), bucket_width: '1d' }
            : { starting_at: new Date(start).toISOString(), ending_at: new Date(now).toISOString() };
        function openaiSum(bucket, fn) {
            if (!Array.isArray(bucket?.results)) throw new Error('invalid provider bucket');
            return bucket.results.reduce((sum, row) => sum + fn(row), 0);
        }
        function amount(currency, raw, scale) {
            if (String(currency).toUpperCase() !== 'USD') throw new Error('not USD');
            return units(raw, scale);
        }
        function tokens(value) {
            if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid token count');
            return value;
        }
        const [cost, usage] = await Promise.all([
            readValue(() => report(provider, key, oai ? '/v1/organization/costs' : '/v1/organizations/analytics/cost', params,
                (row) => oai ? openaiSum(row, (x) => amount(x.amount?.currency, x.amount?.value, USD)) : amount(row.cost?.currency, row.cost?.amount, USD / 100), signal), snapshot?.cost_micros),
            readValue(() => report(provider, key, oai ? '/v1/organization/usage/completions' : '/v1/organizations/analytics/usage', params,
                (row) => oai ? openaiSum(row, (x) => tokens(x.input_tokens) + tokens(x.output_tokens)) : tokens(row.usage?.total_tokens), signal), snapshot?.total_tokens),
        ]);
        // Cost/usage reports do not attest a balance. Never turn a configured grant or
        // cost report alone into money the dispatcher can spend.
        return { account_id, provider, month_start: new Date(start).toISOString(), checked_at: new Date(now).toISOString(),
            cost_micros: cost.value, cost_source: cost.source, total_tokens: usage.value, usage_source: usage.source,
            usage_scope: oai ? 'completions' : 'organization', balance_source: snapshot ? 'manual' : 'unknown',
            balance_observed_at: snapshot?.observed_at ?? null, grants: snapshot ? snapshot.grants : null };
    }
    return { read };
}

module.exports = { createCreditReader, manualSnapshot, monthStart };
