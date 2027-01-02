'use strict';
/**
 * "You start it, your Vibes pay" (the owner, 2026-12-11, AI inside our own products; ~/Claude/Notes/plan-vibes-ai-pay-1211.md):
 * a person lets ONE first-party service spend their Vibes on AI, at most a cap a run. Off is no row. Only the person writes
 * it (server/me.js, /api/v1/me/spend, their own token); runs.js reads it for a run a service starts for them:
 *
 *   - after their free allowance is spent (the run would have been refused with ai.allowance_spent), or
 *   - when the service asks for a paid run (`pay: 'person'`, e.g. Codes' review on a paid model),
 *
 * the run is theirs to pay: a Billing hold against their own Balance (server/credits.js), never above the cap. It is never
 * charged while Credits is off for them (AI_CREDITS, or the owner's testers), so turning the switch is the owner's.
 *
 * 100 Vibes = $1 (Vibes v2, Billing #442): the cap is kept in nano-USD, given and shown in Vibes.
 *
 * 12-13: a yes may also carry a daily cap (day_cap_vibes; null = none): what the service has paid for them since the start of
 * the UTC day, every task counted, never goes past it.
 */
const { AiError } = require('./util');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SERVICE_RE = /^[a-z][a-z0-9-]{1,39}$/;
const NANO_PER_VIBE = 10000000n;          // $0.01
const DEFAULT_CAP_VIBES = 100;            // $1 a run (the plan's default)
const MAX_CAP_VIBES = 10000;              // $100 a run at most
const MAX_DAY_CAP_VIBES = 100000;         // $1,000 a day at most
const CACHE_MS = 30000;

/** The first-party services a person may let spend for them: the ones that start AI runs for a person. */
const SERVICES = Object.freeze({
    codes: 'OpenVibe.Codes', actor: 'OpenVibe.Actor', chat: 'OpenVibe.Chat', space: 'OpenVibe.Space', live: 'OpenVibe.Live',
    design: 'OpenVibe.Design', blog: 'OpenVibe.Blog', tools: 'OpenVibe.Tools', computer: 'OpenVibe.Computer',
});

function capVibesOf(value) {
    if (value == null) return DEFAULT_CAP_VIBES;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > MAX_CAP_VIBES) throw new AiError(422, 'input.invalid', `task_cap_vibes must be a whole number from 1 to ${MAX_CAP_VIBES}`);
    return n;
}

/** A daily cap: null, 0 or '' = none (null); else a whole number of Vibes from 1 to MAX_DAY_CAP_VIBES. */
function dayCapVibesOf(value) {
    if (value == null || value === '' || value === 0 || value === '0') return null;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > MAX_DAY_CAP_VIBES) throw new AiError(422, 'input.invalid', `day_cap_vibes must be a whole number from 1 to ${MAX_DAY_CAP_VIBES}, or 0 for none`);
    return n;
}

function createSpendConsents({ db, clock = { now: () => Date.now() } }) {
    const cache = new Map();   // `${subject}\u0001${service}` → { at, row }
    const key = (s, v) => `${s}\u0001${v}`;
    const shape = (r) => ({
        service: r.service, name: SERVICES[r.service] || r.service,
        task_cap_vibes: Number(BigInt(String(r.task_cap_nano)) / NANO_PER_VIBE),
        task_cap_usd: Number(BigInt(String(r.task_cap_nano))) / 1e9,
        day_cap_vibes: r.day_cap_nano == null ? null : Number(BigInt(String(r.day_cap_nano)) / NANO_PER_VIBE),
        since: new Date(r.created_at).toISOString(), updated_at: new Date(r.updated_at).toISOString(),
    });

    /** The person's yes for this service, or null. Cached 30 s; a write clears it at once. */
    async function get(subject, service) {
        if (!SUBJECT_RE.test(String(subject || '')) || !SERVICE_RE.test(String(service || ''))) return null;
        const k = key(subject, service);
        const hit = cache.get(k);
        if (hit && clock.now() - hit.at < CACHE_MS) return hit.row;
        const row = await db.prepare('SELECT subject, service, task_cap_nano, day_cap_nano, created_at, updated_at FROM spend_consents WHERE subject = ? AND service = ?').get(subject, service);
        const out = row ? { ...shape(row), task_cap_nano: BigInt(String(row.task_cap_nano)), day_cap_nano: row.day_cap_nano == null ? null : BigInt(String(row.day_cap_nano)) } : null;
        cache.set(k, { at: clock.now(), row: out });
        if (cache.size > 5000) cache.delete(cache.keys().next().value);
        return out;
    }

    /**
     * Whether the person's yes for this service is there now, read from the table, never the cache. A run admitted on the
     * yes that waited in the queue asks this right before it starts: a yes taken back while it waited stops it uncharged.
     * A failed read throws, so it fails the run, never lets it spend.
     */
    async function allows(subject, service) {
        if (!SUBJECT_RE.test(String(subject || '')) || !SERVICE_RE.test(String(service || ''))) return false;
        const row = await db.prepare('SELECT 1 AS ok FROM spend_consents WHERE subject = ? AND service = ?').get(subject, service);
        return Boolean(row);
    }

    async function list(subject) {
        if (!SUBJECT_RE.test(String(subject || ''))) return [];
        const rows = await db.prepare('SELECT subject, service, task_cap_nano, day_cap_nano, created_at, updated_at FROM spend_consents WHERE subject = ? ORDER BY service').all(subject);
        return rows.map(shape);
    }

    async function put(subject, service, { task_cap_vibes: capVibes, day_cap_vibes: dayVibes } = {}) {
        if (!SUBJECT_RE.test(String(subject || ''))) throw new AiError(403, 'capability.denied', 'only a person may say yes for themselves');
        if (!Object.hasOwn(SERVICES, service)) throw new AiError(404, 'spend.unknown_service', `no OpenVibe service called ${String(service).slice(0, 40)} starts AI runs for people`);
        const cap = BigInt(capVibesOf(capVibes)) * NANO_PER_VIBE;
        // The daily cap: given (a number, or 0/null for none) replaces it; left out keeps what the yes had.
        const dayGiven = dayVibes !== undefined;
        const dayN = dayGiven ? dayCapVibesOf(dayVibes) : null;
        const day = dayN == null ? null : String(BigInt(dayN) * NANO_PER_VIBE);
        const now = new Date(clock.now()).toISOString();
        await db.prepare(`INSERT INTO spend_consents (subject, service, task_cap_nano, day_cap_nano, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (subject, service) DO UPDATE SET task_cap_nano = excluded.task_cap_nano, updated_at = excluded.updated_at${dayGiven ? ', day_cap_nano = excluded.day_cap_nano' : ''}`).run(subject, service, String(cap), day, now, now);
        cache.delete(key(subject, service));
        const row = await db.prepare('SELECT subject, service, task_cap_nano, day_cap_nano, created_at, updated_at FROM spend_consents WHERE subject = ? AND service = ?').get(subject, service);
        return shape(row);
    }

    async function remove(subject, service) {
        if (!SUBJECT_RE.test(String(subject || ''))) throw new AiError(403, 'capability.denied', 'only a person may say no for themselves');
        await db.prepare('DELETE FROM spend_consents WHERE subject = ? AND service = ?').run(subject, String(service || ''));
        cache.delete(key(subject, service));
        return { service, on: false };
    }

    /**
     * The cap is per task, not per call (12-11): a Codes task is many calls on one run token. What the person's yes has
     * paid on one token so far, in nano-USD (the charge, counted from the run's cost and the margin, rounded up).
     */
    const MARGIN = 1.05;   // the charge is the cost and a small margin (AI +3 %); counted a little high, never low
    // 12-24: a run admitted on the yes holds its whole limit (spend_task_holds) until its end replaces the hold with what
    // it spent, so runs started together share what is left of a cap instead of each being given all of it. A run that
    // was stopped keeps holding until its own end settles it; a hold whose run ended more than ten minutes ago without
    // settling it (a crash), or whose run is gone, holds nothing. The hold and its run are stored in one commit.
    const HOLD_GRACE_MS = 10 * 60 * 1000;
    const LIVE = "EXISTS (SELECT 1 FROM runs r WHERE r.id = h.run_id AND (r.status IN ('queued', 'running') OR r.finished_at >= ?))";
    const graceStart = () => new Date(clock.now() - HOLD_GRACE_MS).toISOString();
    /** The task a run token is an attempt of (its registered budget's task_ref), or null. */
    async function taskRefOf(jti) {
        try { const r = await db.prepare('SELECT task_ref FROM run_budgets WHERE jti = ?').get(String(jti)); return (r && r.task_ref) || null; } catch { return null; }
    }
    /**
     * What a person's yes has paid on this task: every attempt of the same task (12-12: Codes names it with each attempt's
     * budget), else this run token alone.
     */
    async function taskSpent(jti, subject = null) {
        if (!jti) return 0n;
        const ref = await taskRefOf(jti);
        if (ref && SUBJECT_RE.test(String(subject || ''))) {
            const row = await db.prepare(`SELECT (SELECT COALESCE(SUM(spent_nano), 0) FROM spend_task_spend WHERE task_ref = ? AND subject = ?)
                + (SELECT COALESCE(SUM(hold_nano), 0) FROM spend_task_holds h WHERE task_ref = ? AND subject = ? AND ${LIVE}) AS n`).get(ref, String(subject), ref, String(subject), graceStart());
            return row ? BigInt(String(row.n)) : 0n;
        }
        const row = await db.prepare(`SELECT COALESCE((SELECT spent_nano FROM spend_task_spend WHERE jti = ?), 0)
            + (SELECT COALESCE(SUM(hold_nano), 0) FROM spend_task_holds h WHERE jti = ? AND ${LIVE}) AS n`).get(String(jti), String(jti), graceStart());
        return row ? BigInt(String(row.n)) : 0n;
    }
    async function addTaskSpend(jti, subject, service, costUsd) {
        const cost = Number(costUsd);
        if (!jti || !SUBJECT_RE.test(String(subject || '')) || !(cost > 0)) return;
        await addTaskSpendNano(jti, subject, service, BigInt(Math.ceil(cost * MARGIN * 1e9)));
    }

    async function addTaskSpendNano(jti, subject, service, nano) {
        if (nano <= 0n) return;
        const now = new Date(clock.now()).toISOString();
        const ref = await taskRefOf(jti);
        await db.prepare(`INSERT INTO spend_task_spend (jti, subject, service, spent_nano, updated_at, task_ref) VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT (jti) DO UPDATE SET spent_nano = spend_task_spend.spent_nano + excluded.spent_nano, updated_at = excluded.updated_at`)
            .run(String(jti), subject, String(service || ''), String(nano), now, ref);
        // A token lives two hours: rows older than two days are done with.
        // Inside a run's commit this is a savepoint, so a cleanup that fails never undoes the run's end.
        if (Math.random() < 0.02) {
            await db.tx(async () => {
                await db.prepare("DELETE FROM spend_task_spend WHERE updated_at < now() - interval '2 days'").run();
                await db.prepare(`DELETE FROM spend_task_holds h WHERE NOT ${LIVE}`).run(graceStart());
            }).catch(() => {});
        }
    }

    /**
     * What a person's yes to this service has paid since the start of today (UTC), every task counted (12-13). A task row
     * updated today counts whole, so the sum errs high, never low.
     */
    async function daySpent(subject, service) {
        if (!SUBJECT_RE.test(String(subject || '')) || !SERVICE_RE.test(String(service || ''))) return 0n;
        const start = new Date(clock.now());
        start.setUTCHours(0, 0, 0, 0);
        const row = await db.prepare(`SELECT (SELECT COALESCE(SUM(spent_nano), 0) FROM spend_task_spend WHERE subject = ? AND service = ? AND updated_at >= ?)
            + (SELECT COALESCE(SUM(hold_nano), 0) FROM spend_task_holds h WHERE subject = ? AND service = ? AND ${LIVE}) AS n`).get(subject, service, start.toISOString(), subject, service, graceStart());
        return row ? BigInt(String(row.n)) : 0n;
    }

    const taskCapError = (consent) => new AiError(402, 'ai.task_cap_reached', `This task has spent the ${Number(consent.task_cap_nano / NANO_PER_VIBE)} Vibes they allow a task. They can raise it at openvibe.exchange/privacy/spending.`, { cap_vibes: Number(consent.task_cap_nano / NANO_PER_VIBE) });
    const dayCapError = (consent) => new AiError(402, 'ai.day_cap_reached', `They have spent the ${Number(consent.day_cap_nano / NANO_PER_VIBE)} Vibes they allow this service a day. They can raise it at openvibe.exchange/privacy/spending.`, { cap_vibes: Number(consent.day_cap_nano / NANO_PER_VIBE) });

    /**
     * Admit a run the yes pays (12-24). Called inside the transaction that stores the run: the task and the person's yes
     * for the service are locked, the yes and what is spent and held are read again, and the run holds its limit: at most
     * what is left, at most what it asked (wantNano). Returns the limit; nothing left, or no yes, is a 402. Any failed read
     * fails the run.
     */
    async function admit({ runId, jti, subject, service, wantNano = null }) {
        if (!runId || !jti || !SUBJECT_RE.test(String(subject || '')) || !SERVICE_RE.test(String(service || ''))) throw new AiError(500, 'run.internal', 'a paid run needs its task and person');
        const ref = await taskRefOf(jti);
        // One lock order everywhere: the task, then the person's yes for this service (their day). The yes is read
        // again under its lock, so a yes taken back or lowered a moment ago binds this run, whatever was cached.
        await db.prepare("SELECT pg_advisory_xact_lock(hashtext('ai.spend-task'), hashtext(?))").get(ref ? `${ref}\u0001${subject}` : String(jti));
        const row = await db.prepare('SELECT task_cap_nano, day_cap_nano FROM spend_consents WHERE subject = ? AND service = ? FOR UPDATE').get(subject, service);
        if (!row) throw new AiError(402, 'ai.spend_not_allowed', 'They no longer let this service spend their Vibes. They can say yes again at openvibe.exchange/privacy/spending.');
        const consent = { task_cap_nano: BigInt(String(row.task_cap_nano)), day_cap_nano: row.day_cap_nano == null ? null : BigInt(String(row.day_cap_nano)) };
        let left = consent.task_cap_nano - await taskSpent(jti, subject);
        if (left <= 0n) throw taskCapError(consent);
        if (consent.day_cap_nano != null) {
            const dayLeft = consent.day_cap_nano - await daySpent(subject, service);
            if (dayLeft <= 0n) throw dayCapError(consent);
            if (dayLeft < left) left = dayLeft;
        }
        const limit = wantNano != null && wantNano < left ? wantNano : left;
        await db.prepare('INSERT INTO spend_task_holds (run_id, jti, task_ref, subject, service, hold_nano, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(String(runId), String(jti), ref, subject, String(service || ''), String(limit), new Date(clock.now()).toISOString());
        return limit;
    }

    /**
     * The run ended: its hold becomes what it really spent (nothing, for a run that spent nothing; for a run that broke,
     * runs.js passes what Billing charged when that is more than its logged cost). Once only: a run whose hold is already
     * settled adds nothing again, unless `held: false` (a run stored before holds existed, counted once by its caller).
     */
    async function settle(runId, jti, subject, service, costUsd, { held = true } = {}) {
        const gone = await db.prepare('DELETE FROM spend_task_holds WHERE run_id = ? RETURNING run_id').all(String(runId));
        if (gone.length || !held) await addTaskSpend(jti, subject, service, costUsd);
    }

    /**
     * A run ended where its context is not at hand (Stop before it ran, a restart that failed it): its hold, if it still
     * has one, becomes what it spent, on the task, person and service the hold itself names. Once only, like settle.
     */
    async function settleHeld(runId, costUsd) {
        const gone = await db.prepare('DELETE FROM spend_task_holds WHERE run_id = ? RETURNING jti, subject, service').all(String(runId));
        if (gone.length) await addTaskSpend(gone[0].jti, gone[0].subject, gone[0].service, costUsd);
        return gone.length > 0;
    }

    /**
     * One settled attempt of a capped physical run (server/budget/physical-attempts.js) the yes pays: its exact charge
     * moves from the run's hold onto the task and day totals, in the attempt's own commit. What is counted stays the
     * same while the run goes on, and the run's end then gives back only what is left of the hold (settle with 0).
     */
    async function spendFromHold(runId, jti, subject, service, nano) {
        if (nano <= 0n) return;
        await db.prepare('UPDATE spend_task_holds SET hold_nano = GREATEST(hold_nano - ?, 0) WHERE run_id = ?').run(String(nano), String(runId));
        await addTaskSpendNano(jti, subject, service, nano);
    }

    return { get, allows, list, put, remove, taskSpent, addTaskSpend, addTaskSpendNano, spendFromHold, daySpent, admit, settle, settleHeld, taskCapError, dayCapError };
}

module.exports = { createSpendConsents, SERVICES, NANO_PER_VIBE, DEFAULT_CAP_VIBES, MAX_CAP_VIBES, MAX_DAY_CAP_VIBES };
