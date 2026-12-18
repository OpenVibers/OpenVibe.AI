'use strict';

const { createCreditReader } = require('./credit-reader');

function createBudgetAccounts({ env = process.env, fetchImpl, clock = { now: () => Date.now() }, ttlMs = 300000, reader } = {}) {
    const accounts = JSON.parse(env.AI_BUDGET_ACCOUNTS || '[]');
    if (!Array.isArray(accounts) || accounts.length > 12) throw new TypeError('invalid AI_BUDGET_ACCOUNTS');
    const ids = new Set();
    const references = new Set();
    for (const account of accounts) {
        const { provider, account_id, admin_key_ref = null, manual = null } = account || {};
        if (!['openai', 'anthropic'].includes(provider) || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(account_id || '') || ids.has(account_id)
            || (admin_key_ref && (!/^(?:env:[A-Z][A-Z0-9_]{0,63}|vault:[a-z0-9][a-z0-9._-]{0,63})$/.test(admin_key_ref)
                || references.has(admin_key_ref))) || (manual && manual.account_id !== account_id)) throw new TypeError('invalid or duplicate AI budget account');
        ids.add(account_id);
        if (admin_key_ref) references.add(admin_key_ref);
    }
    const creditReader = reader || createCreditReader({ fetchImpl, env, clock });
    let cache;
    let inFlight;
    async function list() {
        const now = clock.now();
        const day = new Date(now).toISOString().slice(0, 10);
        // Never serve an expired grant or an expired calendar snapshot from this cache.
        if (cache?.day === day && now < cache.until) return cache.rows;
        if (inFlight) return inFlight;
        inFlight = (async () => {
            const rows = [];
            for (let off = 0; off < accounts.length; off += 3) {
                rows.push(...await Promise.all(accounts.slice(off, off + 3).map(async ({ provider, account_id, admin_key_ref, manual }) => {
                    try { return await creditReader.read({ provider, account_id, admin_key_ref, manual }); }
                    catch { return { provider, account_id, balance_source: 'unknown', cost_source: 'unknown', usage_source: 'unknown', grants: null }; }
                })));
            }
            const expirations = rows.flatMap((r) => (r.grants || []).filter((g) => g.expires_at).map((g) => Date.parse(g.expires_at)));
            cache = { day, rows, until: Math.min(now + ttlMs, ...expirations) };
            return rows;
        })().finally(() => { inFlight = null; });
        return inFlight;
    }
    return { list };
}

module.exports = { createBudgetAccounts };
