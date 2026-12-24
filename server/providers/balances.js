'use strict';
/**
 * What is left on each provider account, read live (plan §AB.21; the owner, 11-14: "the gift credits on all the providers
 * need to be detectable"). Only providers that publish a balance read are asked, with the owner's own key for them:
 *
 *   deepseek    GET https://api.deepseek.com/user/balance           total, of it granted (gift) and topped up
 *   openrouter  GET https://openrouter.ai/api/v1/credits            credits bought minus credits used
 *   kimi        GET https://api.moonshot.ai/v1/users/me/balance     available, of it vouchers (gift) and cash
 *
 * A provider without a key, or whose read fails, says so in words and never shows a zero it did not read. Answers are
 * kept ten minutes per provider; the key never leaves this module (it is sent only to the provider's own address).
 *
 * Every other linked account (an active provider here with a key) is listed too, so the owner sees all of them in one
 * place (plan 42): where he recorded credits for it, OpenVibe's own estimate (credits recorded less spend measured by the
 * provider's admin read or by OpenVibe's metering, server/providers/credit-grants.js); otherwise "no balance read". Each
 * row says its basis, so an estimate never passes for a read and an unknown never passes for a zero:
 *
 *   basis 'verified'   state 'read'                  the provider's own answer, with its total (DeepSeek, Moonshot)
 *   basis 'estimated'  state 'read'                  the provider's credits less its usage (OpenRouter)
 *   basis 'estimated'  state 'estimated'             OpenVibe's measure; the words say so (note)
 *   basis 'unread'     any other state               no number at all (balance, gift and paid are null)
 *
 * A read whose total is missing (null, '' or absent) is 'unavailable', never a verified $0; a real 0 stays a read. An
 * estimate made before the account's key was linked again, counting credits recorded before that link (the former
 * account's), for a key whose link time nothing records (the vault could not say, or an env: key this process never saw
 * change), older than two credit checks, or with recorded credits expired since it was made is 'stale' (no number). A
 * read counts only for the key still linked when its answer comes: kept for that key alone, and an answer that comes
 * after a relink is dropped, so a relink never shows the former account's balance. Only current linked accounts are
 * listed: active, with a key, each key once; among a key's provider rows the best current evidence is shown (a current
 * estimate before a stale one, the newest first).
 * A look-up that fails says so ('unavailable', no number): a failed provider look-up is not "not set up", and a failed
 * listing of the other accounts is one row saying they could not be listed, never an empty list.
 *
 * Read-only: nothing here tops up, buys or changes a setting.
 *
 *   GET /api/v1/admin/console/provider-balances   ai.config.manage   { providers: [{ provider, name, currency, balance,
 *                                                                      gift, paid, state, basis, note, checked_at }] }
 */
const crypto = require('crypto');
const { providerSecret } = require('../util');

const KEEP_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 8000;
// An estimate is remade by the credit check every hour (AI_BALANCE_PROBE_INTERVAL_MS): one older than two checks is stale.
const ESTIMATE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
/** A number the provider (or the estimate) actually gave: a finite number or a numeric string. null, '', true or a missing
 *  field is unknown, never 0 (Number(null) and Number('') are 0). */
const val = (v) => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string' && /^\s*-?(\d+(\.\d*)?|\.\d+)\s*$/.test(v)) return Number(v);
    return null;
};
const round = (n) => (n == null ? null : Math.round(n * 100) / 100);
const num = (v) => round(val(v));
/** Which key is in use, so a read is never kept across a relink. Held in this process only; never returned or logged. */
const fingerprint = (secret) => crypto.createHash('sha256').update(String(secret)).digest('hex');
/** A provider row that is a linked account: turned on and holding an account (auth 'none' has none). */
const eligible = (p) => Boolean(p) && (p.status || 'active') === 'active' && p.auth_mode !== 'none';
/** The vault entry that supplies a provider's key (util.providerSecret's order), or null when the key is not the vault's. */
function vaultName(p) {
    const vault = require('../vault');
    if (p.key && vault.get(p.key)) return p.key;
    const m = /^vault:([a-z0-9][a-z0-9._-]{0,63})$/.exec(String(p.secret_ref || ''));
    return m && vault.get(m[1]) ? m[1] : null;
}

const READERS = {
    deepseek: {
        name: 'DeepSeek', basis: 'verified', url: 'https://api.deepseek.com/user/balance',
        read(j) {
            const infos = Array.isArray(j && j.balance_infos) ? j.balance_infos : [];
            const b = infos.find((x) => x && x.currency === 'USD') || infos[0];
            if (!b || val(b.total_balance) == null) return null;
            return { currency: String(b.currency || 'USD').toUpperCase(), balance: num(b.total_balance), gift: num(b.granted_balance), paid: num(b.topped_up_balance),
                note: j.is_available === false ? 'Not enough balance to make calls' : null };
        },
    },
    openrouter: {
        name: 'OpenRouter', basis: 'estimated', url: 'https://openrouter.ai/api/v1/credits',
        read(j) {
            const d = j && j.data;
            const total = val(d && d.total_credits), used = val(d && d.total_usage);
            if (total == null || used == null) return null;
            return { currency: 'USD', balance: round(total - used), gift: null, paid: round(total), note: null };
        },
    },
    kimi: {
        name: 'Moonshot (Kimi)', basis: 'verified', url: 'https://api.moonshot.ai/v1/users/me/balance',
        read(j) {
            const d = j && j.data;
            if (!d || val(d.available_balance) == null) return null;
            return { currency: 'USD', balance: num(d.available_balance), gift: num(d.voucher_balance), paid: num(d.cash_balance), note: null };
        },
    },
};

const usd = (n) => '$' + (Math.round(n * 100) / 100).toFixed(2);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * One recorded-credit estimate (creditGrants.values()) as a row: a measure, never a read. It carries a number only while
 * it is current: made after the account's key was linked, from credits recorded after that link, within two credit
 * checks, and with no recorded credit expired since it was made; otherwise it is 'stale', with words and no number. An
 * estimate without both amounts has no number.
 */
function estimateRow(provider, name, e, { now, linkedAt = 0, maxAgeMs = ESTIMATE_MAX_AGE_MS }) {
    const atMs = val(e.at);
    const at = atMs == null ? null : new Date(atMs).toISOString();
    const none = { provider, name, currency: 'USD', balance: null, gift: null, paid: null, basis: 'unread', checked_at: at };
    const gift = val(e.promotional), paid = val(e.purchased);
    if (gift == null || paid == null) return { ...none, state: 'unavailable', note: 'No estimate yet from your recorded credits' };
    if (atMs == null) return { ...none, state: 'stale', note: 'The estimate is out of date' };
    if (linkedAt == null) return { ...none, state: 'stale', note: 'Could not check when this key was linked: no estimate shown' };
    if (atMs < linkedAt) return { ...none, state: 'stale', note: 'Linked again since the last estimate: no estimate yet for this key' };
    // Credits are recorded per provider, not per key: after a relink, credits recorded before it are the former account's.
    const recorded = typeof e.recorded_at === 'string' ? Date.parse(e.recorded_at) : NaN;
    if (linkedAt > 0 && !(recorded >= linkedAt)) return { ...none, state: 'stale', note: 'Linked again since these credits were recorded: record this account\'s credits for an estimate' };
    const expired = [...(Array.isArray(e.grants) ? e.grants : []), ...(Array.isArray(e.plans) ? e.plans : [])]
        .some((g) => { const x = g && g.expires_at ? Date.parse(g.expires_at) : NaN; return Number.isFinite(x) && x > atMs && x <= now; });
    if (expired) return { ...none, state: 'stale', note: `The estimate is out of date: recorded credits expired since it was made (${day(atMs)})` };
    if (now - atMs > maxAgeMs) return { ...none, state: 'stale', note: `The estimate is out of date (last made ${day(atMs)})` };
    const g = round(Math.max(0, gift)), p = round(Math.max(0, paid));
    const from = e.source === 'Admin API' ? 'the provider\'s spend report' : 'OpenVibe\'s metering';
    return { provider, name, currency: 'USD', balance: round(g + p), gift: g, paid: p, state: 'estimated', basis: 'estimated',
        note: `About ${usd(g + p)} left (estimated from your recorded credits and ${from})`, checked_at: at };
}

function createProviderBalances({ registry, creditGrants = null, vault = null, estimateMaxAgeMs = ESTIMATE_MAX_AGE_MS, fetchImpl = globalThis.fetch, clock = { now: Date.now }, env = process.env, log = console } = {}) {
    const kept = new Map();    // provider → { at, fp, row }: a read is kept only for the key it was made with
    const links = new Map();   // provider → { fp, since }: when this process first saw the key now in use
    async function readOne(key) {
        const reader = READERS[key];
        const at = new Date(clock.now()).toISOString();
        const base = { provider: key, name: reader.name, currency: 'USD', balance: null, gift: null, paid: null, state: 'unread', basis: 'unread', checked_at: at };
        // A look-up that failed is not "not set up": it says so, shows no number and keeps nothing.
        const current = async () => {
            let p;
            try { p = await registry.getProvider(key); } catch { return { failed: true, p: null, secret: '' }; }
            return { failed: false, p, secret: eligible(p) ? providerSecret(p, env) : '' };
        };
        const unchecked = { ...base, state: 'unavailable', basis: 'unread', note: 'Could not check this account here' };
        const { failed, p, secret } = await current();
        if (failed) return unchecked;
        // Unlinked or turned off: whatever was read with the former key is gone, so linking again never shows the former
        // balance, and a turned-off account's key is not sent.
        if (!p) { kept.delete(key); return { ...base, state: 'not_set_up', basis: 'unread', note: 'Not set up here' }; }
        if (!eligible(p)) { kept.delete(key); return { ...base, state: 'disabled', basis: 'unread', note: 'Turned off here' }; }
        if (!secret) { kept.delete(key); return { ...base, state: 'no_key', basis: 'unread', note: 'No key yet: add it in Setup' }; }
        const fp = fingerprint(secret);
        const hit = kept.get(key);
        if (hit && hit.fp === fp && clock.now() - hit.at < KEEP_MS) return hit.row;
        let row;
        try {
            const r = await fetchImpl(reader.url, { headers: { Authorization: `Bearer ${secret}`, Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
            if (r.status === 401 || r.status === 403) row = { ...base, state: 'key_refused', note: 'The provider refused the key' };
            else if (!r.ok) row = { ...base, state: 'unavailable', note: `The provider answered ${r.status}` };
            else {
                const got = reader.read(await r.json());
                row = got ? { ...base, ...got, state: 'read', note: got.note } : { ...base, state: 'unavailable', note: 'The provider sent no balance' };
            }
        } catch (err) {
            log.warn && log.warn(`[balances] ${key}: ${String(err && err.message || err).slice(0, 80)}`);
            row = { ...base, state: 'unavailable', note: 'The provider did not answer' };
        }
        // The answer belongs to the key it was asked with: if another key was linked (or the key removed) while it was
        // on its way, it is the former account's, so it is neither shown nor kept.
        const after = await current();
        if (after.failed) return unchecked;
        if (!after.secret || fingerprint(after.secret) !== fp) {
            return { ...base, state: 'stale', basis: 'unread', note: 'Linked again while it was read: no read yet for this key' };
        }
        // The reader's own basis (OpenRouter's credits less usage is an estimate), and only with a total; otherwise unread.
        row.basis = row.state === 'read' && row.balance != null ? (reader.basis || 'verified') : 'unread';
        kept.set(key, { at: clock.now(), fp, row });
        return row;
    }
    /** When the key now in use was linked: the vault's own record for a key kept there, or when this process saw it change. */
    function track(p, fp) {
        const seen = links.get(p.key);
        if (!seen || seen.fp !== fp) links.set(p.key, { fp, since: seen ? clock.now() : 0 });
    }
    /**
     * null when nothing can say when the key now in use was linked, and then nothing binds an estimate: the vault could not
     * answer, or the key is not the vault's (an env: key) and this process never saw it change. An env key is the same for
     * the whole life of a process, but the key the process before it had, which the credits may have been recorded for, is
     * known nowhere.
     */
    function linkedAt(p, since) {
        const seen = links.has(p.key) ? links.get(p.key).since : 0;
        const from = vaultName(p);
        if (!from) return seen > 0 ? seen : null;
        if (since === null) return null;
        const set = since.get(from) ? Date.parse(since.get(from)) : NaN;
        return Number.isFinite(set) ? Math.max(seen, set) : null;
    }
    /**
     * The linked accounts with no balance read, one row an account: an active provider with a key, not one whose key a
     * read provider already covers, and two provider rows on one key once. An estimate is shown only for such an account,
     * so credits recorded for a disabled, unkeyed or removed provider never appear. Of the account's provider rows the one
     * with the best current evidence speaks for it: a current estimate before a stale one, the newest of each first.
     */
    async function others() {
        // A failed listing is not "no other accounts": it throws, and list() says the rest could not be listed.
        const providers = registry.listProviders ? await registry.listProviders() : [];
        const estimates = new Map((creditGrants && creditGrants.values ? creditGrants.values() : []).filter((v) => v && v.provider).map((v) => [v.provider, v]));
        const keyed = () => providers.filter((p) => p && !READERS[p.key] && eligible(p)).map((p) => [p, providerSecret(p, env)]).filter(([, s]) => s);
        // The keys in use before the link times are asked for: one linked while the vault answers is then seen as a
        // relink (track), never bound to the link time of the key the answer was about.
        for (const [p, s] of keyed()) track(p, fingerprint(s));
        // A failed look-up is not "never linked again": the vault's accounts then show no estimate (linkedAt null).
        const since = vault && vault.linkedSince ? await vault.linkedSince().catch((err) => {
            log.warn && log.warn(`[balances] key link times: ${String(err && err.message || err).slice(0, 80)}`);
            return null;
        }) : new Map();
        const now = clock.now();
        const covered = new Set();   // key fingerprints already listed: the read providers' first
        for (const key of Object.keys(READERS)) {
            const p = providers.find((x) => x && x.key === key);
            const s = eligible(p) ? providerSecret(p, env) : '';
            if (s) covered.add(fingerprint(s));
        }
        const accounts = new Map();  // key fingerprint → the account's provider rows, in the registry's order
        for (const [p, s] of keyed()) {
            const fp = fingerprint(s);
            track(p, fp);
            if (covered.has(fp)) continue;
            if (!accounts.has(fp)) accounts.set(fp, []);
            accounts.get(fp).push(p);
        }
        const at = new Date(now).toISOString();
        const rows = [];
        const rank = (r) => [r.basis === 'estimated' ? 1 : 0, r.checked_at ? Date.parse(r.checked_at) : -Infinity];
        const better = (a, b) => { const x = rank(a), y = rank(b); return x[0] !== y[0] ? x[0] > y[0] : x[1] > y[1]; };
        for (const members of accounts.values()) {
            let best = null;
            for (const m of members) {
                const e = estimates.get(m.key);
                if (!e) continue;
                const r = estimateRow(m.key, String(m.display_name || m.key), e, { now, linkedAt: linkedAt(m, since), maxAgeMs: estimateMaxAgeMs });
                if (!best || better(r, best)) best = r;
            }
            const p = members[0];
            rows.push(best || { provider: p.key, name: String(p.display_name || p.key), currency: 'USD', balance: null, gift: null, paid: null,
                state: 'unsupported', basis: 'unread', note: 'No balance read from this provider', checked_at: at });
        }
        return rows;
    }
    async function list() {
        const read = await Promise.all(Object.keys(READERS).map(readOne));
        let rest;
        try { rest = await others(); } catch (err) {
            log.warn && log.warn(`[balances] others: ${String(err && err.message || err).slice(0, 80)}`);
            rest = [{ provider: null, name: 'Your other accounts', currency: 'USD', balance: null, gift: null, paid: null, state: 'unavailable', basis: 'unread',
                note: 'Could not be listed right now', checked_at: new Date(clock.now()).toISOString() }];
        }
        return [...read, ...rest];
    }
    return { list, readers: Object.keys(READERS) };
}

module.exports = { createProviderBalances, READERS, KEEP_MS, ESTIMATE_MAX_AGE_MS };
