'use strict';
/**
 * §2.1.8 bounded free allowance (T6 step 2). Each platform.rate-card@1's free_allowance/reset_period
 * (server/providers/rate-cards.js) is provider capacity a subject uses free before its spend is priced. The
 * counter is per subject + provider + metric + reset period (free_allowance_usage, migrations/0006). account()
 * claims from it inside its own transaction; the free tokens are reported as free_allowance_used on the run's
 * platform.usage-sample@1 and their list price is left out of its cost_estimate.
 *
 * Pricing only, never admission: reserve() and the request counters are untouched and no call is refused here.
 * A claim is atomic: the period's row is created if missing, then locked (SELECT … FOR UPDATE) before the free
 * share is computed, so concurrent claims for one subject, provider, metric and period never exceed the card's
 * free_allowance in total.
 *
 * With AI_GOVERN_TIERS on, `store` (server/govern.js freeStore) holds the counter in Valkey instead, claimed in one
 * atomic step; free_allowance_usage then keeps the store's total (never lower), which is the store's floor when
 * a key was lost and what the console reads. The numbers are the same either way.
 *
 *   const free = createFreeAllowance(db, { cardsFor: pool.rateCardsFor });
 *   const { tokens, usd, byKind } = await free.claim(subject, provider, model, { in, cached, out });   // inside db.tx
 *
 * `byKind[kind]` is { tokens, usd, cost }: that kind's free tokens, their list price, and the list price of its
 * whole quantity — account() turns each into one reading with its own free_allowance_used and cost_estimate.
 */
const rates = require('./providers/rate-cards');

const KINDS = ['in', 'cached', 'out'];
const NEVER = 8.64e15;   // the last instant a Date can hold: the end of a 'none' period with no effective_until

/** Who an allowance belongs to: the attribution, else the actor, else the requester; null → nothing is free. */
function subjectOf(ctx = {}) {
    if (ctx.attributionKey) return String(ctx.attributionKey);
    if (ctx.actorKey) return String(ctx.actorKey);
    return ctx.requesterType && ctx.requesterId ? `${ctx.requesterType}:${ctx.requesterId}` : null;
}

/**
 * The card's allowance period holding `now`: periodOf's UTC day or month. 'none' never resets, so it is one
 * period for the card's terms, from effective_from (unknown: the epoch) to effective_until (else never), not
 * periodOf's rolling usage lookback, whose start moves every day.
 */
function periodFor(card, now) {
    const p = rates.periodOf(card.reset_period, now, card.effective_from);
    if (card.reset_period !== 'none') return p;
    const from = Date.parse(card.effective_from);
    const until = card.effective_until ? Date.parse(card.effective_until) : NaN;
    return { start: Number.isFinite(from) ? from : 0, end: Number.isFinite(until) ? until : NEVER };
}

function createFreeAllowance(db, { cardsFor, clock = { now: () => Date.now() }, store = null, bonusFor = null }) {
    const open = db.prepare(`INSERT INTO free_allowance_usage (subject, provider, metric, period_start, period_end, free_used, updated_at)
        VALUES (?, ?, ?, ?, ?, 0, ?) ON CONFLICT (subject, provider, metric, period_start) DO NOTHING`);
    const lock = db.prepare('SELECT free_used FROM free_allowance_usage WHERE subject = ? AND provider = ? AND metric = ? AND period_start = ? FOR UPDATE');
    const take = db.prepare('UPDATE free_allowance_usage SET free_used = free_used + ?, updated_at = ? WHERE subject = ? AND provider = ? AND metric = ? AND period_start = ?');
    const floor = db.prepare('SELECT free_used FROM free_allowance_usage WHERE subject = ? AND provider = ? AND metric = ? AND period_start = ?');
    const mirror = db.prepare(`INSERT INTO free_allowance_usage (subject, provider, metric, period_start, period_end, free_used, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (subject, provider, metric, period_start)
        DO UPDATE SET free_used = GREATEST(free_allowance_usage.free_used, excluded.free_used), updated_at = excluded.updated_at`);

    /** The free share of q on the store: one atomic claim, then its total is kept in free_allowance_usage. */
    async function claimOnStore(subject, provider, c, p, q, cap, at, now) {
        const row = await floor.get(subject, provider, c.metric, p.start);
        const r = await store.claim(`${subject}|${provider}|${c.metric}|${p.start}`, q, cap, row ? Number(row.free_used) : 0, p.end >= NEVER ? 0 : p.end + 86400000, now);
        if (r.used != null) await mirror.run(subject, provider, c.metric, p.start, p.end, r.used, at);
        return r.free;
    }

    /**
     * Claim this attempt's free tokens: usage { in (excluding cached), cached, out } on `provider`/`model`.
     * Returns { tokens, usd, byKind }: the free tokens and their list price in total, and, per kind
     * (`in` | `cached` | `out`), { tokens, usd, cost } — the free tokens, their list price, and the list
     * price of the whole requested quantity. account() writes one platform.usage-sample@1 per kind from
     * this, so each reading's free_allowance_used and cost_estimate are its own (server/usage-samples.js).
     * A provider with no cards (never billed) claims nothing: byKind is all zeros. A card with
     * free_allowance 0 claims nothing but still reports its list cost (the reading is fully priced).
     */
    async function claim(subject, provider, model, usage = {}, now = clock.now()) {
        const byKind = Object.fromEntries(KINDS.map((kind) => [kind, { tokens: 0, usd: 0, cost: 0 }]));
        const out = { tokens: 0, usd: 0, byKind };
        if (!subject || !provider) return out;
        const cards = await cardsFor(provider, model || null);
        if (!cards) return out;
        const at = new Date(now).toISOString();
        await db.tx(async () => {
            for (const kind of KINDS) {   // one fixed order, so two claims lock rows in the same order
                const c = cards[kind];
                // A volunteer's kudos buy a bigger output allowance; the bonus is one per claim, never a cash value.
                const bonus = kind === 'out' && bonusFor ? Math.max(0, Math.floor(Number(await bonusFor(subject)) || 0)) : 0;
                const cap = Math.floor(Number(c && c.free_allowance) || 0) + bonus;
                const q = Math.max(0, Math.floor(Number(usage[kind]) || 0));
                const k = byKind[kind];
                if (c) k.cost = (q / c.unit_size) * c.unit_price_usd;   // the whole quantity's list price, free or not
                if (cap <= 0 || q <= 0) continue;
                const p = periodFor(c, now);
                if (store) {
                    k.tokens = await claimOnStore(subject, provider, c, p, q, cap, at, now);
                } else {
                    await open.run(subject, provider, c.metric, p.start, p.end, at);
                    const row = await lock.get(subject, provider, c.metric, p.start);
                    const free = Math.min(q, Math.max(0, cap - Number(row.free_used)));
                    if (free) { await take.run(free, at, subject, provider, c.metric, p.start); k.tokens = free; }
                }
                k.usd = (k.tokens / c.unit_size) * c.unit_price_usd;
                out.tokens += k.tokens;
                out.usd += k.usd;
            }
        });
        return out;
    }

    /**
     * Free used and remaining in the current periods, for the staff console (never a public page: rows are per
     * subject). Rows: { subject, provider, metric, period_start, period_end, free_used, free_allowance, bonus,
     * remaining, resets }, read on the card's terms as they stand, the way claim() would count the next tokens:
     * - for each provider and metric, the rows of the card's current period, found by the period_start claim()
     *   locks, never by the stored period_end: a row written under earlier terms keeps its old period_end, and when
     *   the reset period changes on a calendar boundary (day to month on the 15th, say) claim() still counts the
     *   row of the 1st whose stored period_end has passed. A row from earlier terms that claim() no longer counts is
     *   left out, and it is left out before the limit, so stale rows never crowd out current ones;
     * - free_allowance is the effective cap: the card's allowance plus the kudos bonus on output (as claim()), with
     *   the bonus apart in `bonus`; period_end is the current terms' end;
     * - unknown is said, never guessed: with no card for the metric, the rows whose stored period holds `now` are
     *   shown with free_allowance, bonus and remaining null and resets 'unknown'; when the bonus cannot be read,
     *   bonus, free_allowance and remaining are null.
     * resets is day, month or never (a 'none' card: a one-time allowance whose period_end is not a date).
     * Bounded: at most `limit` rows, and at most PAIRS provider/metric pairs are looked at.
     */
    const PAIRS = 1000;
    async function current({ now = clock.now(), limit = 200 } = {}) {
        const max = Math.max(0, Math.min(1000, Math.floor(Number(limit)) || 0));
        const pairs = await db.prepare(`SELECT DISTINCT provider, metric FROM free_allowance_usage WHERE period_start <= ?
            ORDER BY provider, metric LIMIT ?`).all(now, PAIRS);
        const inPeriod = db.prepare(`SELECT subject, provider, metric, period_start, period_end, free_used FROM free_allowance_usage
            WHERE provider = ? AND metric = ? AND period_start = ? ORDER BY subject LIMIT ?`);
        const inWindow = db.prepare(`SELECT subject, provider, metric, period_start, period_end, free_used FROM free_allowance_usage
            WHERE provider = ? AND metric = ? AND period_start <= ? AND period_end > ? ORDER BY subject, period_start LIMIT ?`);
        const byKind = { 'input-tokens': 'in', 'cached-input-tokens': 'cached', 'output-tokens': 'out' };
        const out = [];
        for (const { provider, metric } of pairs) {
            if (out.length >= max) break;
            const i = metric.indexOf(':');
            const kind = byKind[i < 0 ? metric : metric.slice(0, i)];
            let cards = null;
            try { cards = await cardsFor(provider, i < 0 ? null : metric.slice(i + 1)); } catch { cards = null; }
            const c = cards && kind ? cards[kind] : null;
            const p = c ? periodFor(c, now) : null;
            const rows = c ? await inPeriod.all(provider, metric, p.start, max - out.length) : await inWindow.all(provider, metric, now, now, max - out.length);
            for (const r of rows) {
                const row = { ...r, period_start: Number(r.period_start), period_end: Number(r.period_end), free_used: Number(r.free_used) };
                if (!c) { out.push({ ...row, free_allowance: null, bonus: null, remaining: null, resets: 'unknown' }); continue; }
                let bonus = 0;
                if (kind === 'out' && bonusFor) {
                    try { bonus = Math.max(0, Math.floor(Number(await bonusFor(r.subject)) || 0)); } catch { bonus = null; }
                }
                const cap = bonus == null ? null : Math.floor(Number(c.free_allowance) || 0) + bonus;
                out.push({ ...row, period_end: p.end, free_allowance: cap, bonus, remaining: cap == null ? null : Math.max(0, cap - row.free_used),
                    resets: c.reset_period === 'none' ? 'never' : c.reset_period === 'day' ? 'day' : 'month' });
            }
        }
        return out;
    }

    return { claim, current };
}

module.exports = { createFreeAllowance, subjectOf, periodFor };
