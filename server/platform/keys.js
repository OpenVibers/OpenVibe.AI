'use strict';
const { randomBytes, randomUUID, createHash } = require('node:crypto');
const { AiError } = require('../util');
const { parseCostUsd } = require('../credits');
const hash = (s) => createHash('sha256').update(s).digest('hex');
// A call with no max_cost_usd holds this much of its key's cap until it settles: a tenth of the cap, a dollar at most. It was a dollar for every
// key until 12-28, so a key with a $1 cap could make one call at a time and one with $5 five, and the next was told its cap was spent.
const DEFAULT_HOLD_USD = 1;
// In whole nano-dollars: a tenth of $0.07 is 0.007000000000000001 in JavaScript. A ceiling the caller names is taken as it is.
const defaultHold = (cap) => Math.min(DEFAULT_HOLD_USD, Math.max(1, Math.floor((Number(cap) || 0) * 1e8 + 1e-3)) / 1e9);
// Sums of dollars and cents leave crumbs (ten times 0.1 is 0.9999999999999999): less than this is neither left nor held.
const CRUMB_USD = 5e-10;
// The whole nano-dollars left of a cap. The columns are doubles, and each way of reading them alone is wrong somewhere: as decimals, 15 digits of a million
// dollars end above the nano-dollar; as doubles, ten times 0.1 leaves a crumb. The smaller answer is right in every case.
const LEFT_NANO = `LEAST(FLOOR((monthly.cap::numeric - spent::numeric - reserved::numeric) * 1000000000)::double precision, FLOOR((monthly.cap - spent - reserved) * 1e9 + 0.001))`;
function createKeys({ db, clock = { now: () => Date.now() } }) {
    const iso = () => new Date(clock.now()).toISOString();
    const publicKey = (r) => ({
        id: r.id,
        name: r.name,
        prefix: r.prefix,
        monthly_cap_usd: Number(r.monthly_cap_usd),
        allowed_models: JSON.parse(r.allowed_models),
        created_at: r.created_at,
        revoked_at: r.revoked_at,
        expires_at: r.expires_at || null,
    });
    async function list(owner) {
        return (
            await db
                .prepare(
                    'SELECT * FROM exchange_api_keys WHERE owner = ? ORDER BY created_at DESC',
                )
                .all(owner)
        ).map(publicKey);
    }
    async function create(owner, b) {
        if (
            typeof b.name !== 'string' ||
            !b.name.trim() ||
            b.name.length > 80 ||
            !Number.isFinite(b.monthly_cap_usd) ||
            b.monthly_cap_usd < 0 ||
            !Array.isArray(b.allowed_models) ||
            b.allowed_models.length > 100 ||
            b.allowed_models.some(
                (m) => typeof m !== 'string' || !m || m.length > 200,
            )
        )
            throw new AiError(
                422,
                'ai.invalid',
                'A name, nonnegative monthly cap and allowed model list are required',
            );
        const expires = b.expires_at == null ? null : Date.parse(b.expires_at);
        if (expires !== null && (!Number.isFinite(expires) || expires <= clock.now())) throw new AiError(422, 'ai.invalid', 'expires_at must be a future timestamp');
        const secret = 'ovx_' + randomBytes(32).toString('base64url');
        const id = 'xkey_' + randomUUID();
        await db
            .prepare(
                'INSERT INTO exchange_api_keys(id,owner,name,digest,prefix,monthly_cap_usd,allowed_models,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?)',
            )
            .run(
                id,
                owner,
                b.name.trim(),
                hash(secret),
                secret.slice(0, 10),
                b.monthly_cap_usd,
                JSON.stringify(b.allowed_models),
                iso(),
                expires === null ? null : new Date(expires).toISOString(),
            );
        return { key: (await list(owner)).find((k) => k.id === id), secret };
    }
    async function revoke(owner, id) {
        const r = await db
            .prepare(
                'UPDATE exchange_api_keys SET revoked_at = ? WHERE owner = ? AND id = ? RETURNING id',
            )
            .get(iso(), owner, id);
        if (!r) throw new AiError(404, 'ai.not_found', 'No such key');
        return { id, revoked: true };
    }
    async function resolve(secret) {
        if (!/^ovx_[A-Za-z0-9_-]{43}$/.test(secret)) return null;
        return db
            .prepare(
                'SELECT * FROM exchange_api_keys WHERE digest = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
            )
            .get(hash(secret), iso());
    }
    /**
     * A hold for one call against the key's monthly cap: the call's own ceiling (`limit`, its max_cost_usd) or
     * defaultHold() of its cap, never more than what is left this month. Holds add up, so calls run side by side while their
     * holds fit under the cap; settle() charges what the call cost (the hold when the cost is unknown, e.g. the client
     * hung up) and gives the rest of the hold back. Free search calls take no hold; paid search holds its ceiling. Search skips the model list.
     */
    async function reserve(key, model, free = false, limit = null, search = false) {
        // Re-read the credential: a previously resolved key may have expired or been revoked.
        if (!(await active(key.id))) throw new AiError(401, 'token.invalid', 'Invalid, expired or revoked Exchange key');
        const allowed = JSON.parse(key.allowed_models);
        if (!free && !search && allowed.length && !allowed.includes(model))
            throw new AiError(403, 'exchange.model_denied', 'This model is not allowed by this key');
        const month = iso().slice(0, 7),
            day = iso().slice(0, 10),
            id = randomUUID();
        await db
            .prepare('INSERT INTO exchange_key_months(key_id,month) VALUES(?,?) ON CONFLICT DO NOTHING')
            .run(key.id, month);
        let amount = 0;
        if (!free) {
            const want = Number.isFinite(limit) && limit > 0 ? Number(parseCostUsd(Math.min(limit, DEFAULT_HOLD_USD * 100))) / 1e9 : defaultHold(key.monthly_cap_usd);
            // A hold is a whole number of nano-dollars, the caller's ceiling rounded as the run rounds it and what is left of the cap rounded
            // down: what a call may charge is what was held for it, never a nano-dollar more.
            // One statement, so two calls never both take the last of the cap: the row is locked, and the second
            // reads what the first left.
            const row = await db
                .prepare(
                    `WITH m AS (
                        SELECT key_id, month, LEAST(?::double precision, ${LEFT_NANO} / 1e9) AS take
                        FROM exchange_key_months, (SELECT ?::double precision AS cap) monthly
                        WHERE key_id = ? AND month = ? AND ${LEFT_NANO} >= 1
                        FOR UPDATE OF exchange_key_months
                    )
                    UPDATE exchange_key_months x SET reserved = x.reserved + m.take FROM m
                    WHERE x.key_id = m.key_id AND x.month = m.month
                      AND EXISTS (SELECT 1 FROM exchange_api_keys k WHERE k.id = x.key_id AND k.revoked_at IS NULL
                        AND (k.expires_at IS NULL OR k.expires_at::timestamptz > GREATEST(?::timestamptz, clock_timestamp())))
                    RETURNING m.take AS take`,
                )
                .get(want, key.monthly_cap_usd, key.id, month, iso());
            if (!row) {
                // Spent, or only held by calls that still run: two different things to do about it.
                const now = await db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ? AND month = ?').get(key.id, month);
                if (now && Number(now.reserved) > CRUMB_USD)
                    throw new AiError(429, 'exchange.key_cap_held', "Calls that are still running hold the rest of this key's monthly cap. Try again when one has finished, or send a smaller max_cost_usd");
                throw new AiError(429, 'exchange.key_cap', "This key's monthly cap is spent");
            }
            amount = Number(row.take);
        }
        await db
            .prepare('INSERT INTO exchange_key_usage(id,key_id,day,model,cost_usd,status) VALUES(?,?,?,?,?,?)')
            .run(id, key.id, day, model, amount, 'reserved');
        return held({ id, keyId: key.id, month, amount, free });
    }
    /** Whether the key may still be charged: not revoked, not expired. */
    async function active(keyId) {
        return !!(await db.prepare(
            'SELECT id FROM exchange_api_keys WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
        ).get(String(keyId), iso()));
    }
    // A hold settles once: only the call that moves its usage row off 'reserved' charges the month, so a hold taken
    // up again after a restart (resume) and the process that took it never both settle it. The usage row and the
    // month move in one statement: a reader never sees the call settled with its hold still held, and a crash
    // between the two can no longer leave the hold taken for the rest of the month.
    function held({ id, keyId, month, amount, free }) {
        let settled = false;
        return {
            amount,
            ref: { id, key_id: keyId, free: !!free },   // enough to take the hold up again after a restart
            // cutOff: the hold is given back at no charge because the call was cut off (its process stopped, as far as
            // anyone can tell) before it said what it cost. Its usage row says 'cut_off', not 'settled', so the process
            // that ran it, should it turn out to be alive with an answer that came before that cut-off, can still charge
            // that answer on it, once (cutOffCharge).
            async settle({ cost_usd, tokens_in = 0, tokens_out = 0, cutOff = false } = {}) {
                if (settled) return;
                settled = true;
                const known = cutOff || (Number.isFinite(cost_usd) && cost_usd >= 0);
                const cost = cutOff ? 0 : known ? cost_usd : amount;
                await db
                    .prepare(
                        `WITH moved AS (
                            UPDATE exchange_key_usage SET cost_usd = ?, tokens_in = ?, tokens_out = ?, status = ?
                            WHERE id = ? AND status = 'reserved' RETURNING id
                        )
                        UPDATE exchange_key_months SET spent = spent + ?::double precision,
                            reserved = GREATEST(0, reserved - ?::double precision)
                        WHERE key_id = ? AND month = ? AND NOT ?::boolean AND EXISTS (SELECT 1 FROM moved)`,
                    )
                    .run(cost, tokens_in, tokens_out, cutOff ? 'cut_off' : known ? 'settled' : 'unresolved', id, cost, amount, keyId, month, !!free);
            },
        };
    }
    /** A hold from its ref (after a restart), or null when it is no longer held (settled already, or gone). */
    async function resume(ref) {
        if (!ref || typeof ref.id !== 'string' || typeof ref.key_id !== 'string') return null;
        const row = await db.prepare("SELECT key_id, day, cost_usd FROM exchange_key_usage WHERE id = ? AND key_id = ? AND status = 'reserved'").get(ref.id, ref.key_id);
        if (!row) return null;
        return held({ id: ref.id, keyId: row.key_id, month: String(row.day).slice(0, 7), amount: Number(row.cost_usd) || 0, free: !!ref.free });
    }
    /** What a call cut off at no charge (settle({ cutOff: true })) cost after all, charged on its usage row by id: once
     *  (only the call that moves the row off 'cut_off' charges the month), never past what is left of the key's monthly
     *  cap (its hold went back with the cut-off), and never on a free hold. The caller decides that the answer came before
     *  the cut-off. Returns what was charged, or null when there is nothing to charge (not cut off, charged already, gone). */
    async function cutOffCharge(ref, { cost_usd } = {}) {
        if (!ref || typeof ref.id !== 'string' || typeof ref.key_id !== 'string' || ref.free) return null;
        if (!(Number.isFinite(cost_usd) && cost_usd > 0)) return null;
        const row = await db
            .prepare(
                `WITH t AS (
                    SELECT u.id, m.key_id, m.month,
                        LEAST(?::double precision, GREATEST(0::double precision, k.monthly_cap_usd - m.spent - m.reserved)) AS take
                    FROM exchange_key_usage u
                    JOIN exchange_api_keys k ON k.id = u.key_id
                    JOIN exchange_key_months m ON m.key_id = u.key_id AND m.month = substr(u.day, 1, 7)
                    WHERE u.id = ? AND u.key_id = ? AND u.status = 'cut_off'
                    FOR UPDATE OF m
                ), moved AS (
                    UPDATE exchange_key_usage x SET cost_usd = t.take, status = 'settled' FROM t
                    WHERE x.id = t.id AND x.status = 'cut_off' RETURNING t.take, t.key_id, t.month
                )
                UPDATE exchange_key_months y SET spent = y.spent + moved.take FROM moved
                WHERE y.key_id = moved.key_id AND y.month = moved.month RETURNING moved.take AS take`,
            )
            .get(cost_usd, ref.id, ref.key_id);
        return row ? Number(row.take) : null;
    }
    async function usage(owner) {
        return {
            rows: await db
                .prepare(
                    'SELECT u.day,u.key_id,u.model,u.status,COUNT(*)::int AS requests,SUM(u.tokens_in)::bigint AS tokens_in,SUM(u.tokens_out)::bigint AS tokens_out,SUM(u.cost_usd)::double precision AS cost_usd FROM exchange_key_usage u JOIN exchange_api_keys k ON k.id=u.key_id WHERE k.owner=? GROUP BY u.day,u.key_id,u.model,u.status ORDER BY u.day DESC LIMIT 1000',
                )
                .all(owner),
        };
    }
    return { list, create, revoke, resolve, reserve, resume, cutOffCharge, active, usage };
}
module.exports = { createKeys };
