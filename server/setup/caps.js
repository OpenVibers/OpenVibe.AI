'use strict';
/**
 * The monthly cap per task kind, set on the Setup page (/admin/ai/setup → ai.task-kind-cap@1).
 *
 * A cap is 0 (no cap) or a USD amount. Before a run starts, what this month's completed runs on
 * the same task kind have cost is read and compared with the cap; at or above it the run is refused
 * with 429 cap.reached and a Retry-After to the first day of next month (UTC). The spend is the
 * runs' own cost_usd, so a cached run (cost 0) never uses the cap and a failed run that still cost
 * the provider is counted. Nothing here changes a provider or a price.
 *
 * The kind is the route's own job, one table: the same routes the Setup page walks. The spend is the
 * whole kind's, every route of that kind and every alias of one, so a Vision cap holds default.json and
 * background.vision together.
 *
 * The month's spend is read from run_route_month_spend (migration 0134): one total per recorded route and month that
 * the database keeps in step with every write to runs, in the same transaction. So a check reads a few small rows,
 * however many runs the month already has, and counts exactly what a sum over the month's runs would.
 *
 * The Decisions step is also Google's Decisions API, which answers with no run (server/api/decisions.js): what it cost
 * is kept in the same table under DECISIONS_API_KEY (migration 0135), and the Decisions cap counts it and is checked
 * right before each call to it.
 */
const { AiError } = require('../util');

const KIND_BY_ROUTE = Object.freeze({
    'default.chat': 'chat', 'default.json': 'vision', 'default.image': 'image', 'live.stt': 'stt',
    'default.speech': 'speech', 'default.embedding': 'embedding', 'space.build': 'code', 'decide.fallback': 'decide',
});
// Routes that are aliases of a step's route (food.vision → default.json, chat.member → default.chat).
// The direct map wins; the alias map is for a run whose recorded route is the alias itself.
const KIND_BY_ALIAS = Object.freeze({
    'food.vision': 'vision', 'pics.vision': 'vision', 'cover.vision': 'vision', 'space.ask': 'chat', 'chat.member': 'chat',
    'default.messages': 'chat', 'background.vision': 'vision',
});

// Spend of a kind made with no run, kept in run_route_month_spend under a key no route can have (route keys hold no '/').
const DECISIONS_API_KEY = 'gemini/gemini-decision-1';
const NO_RUN_KEYS = Object.freeze({ decide: Object.freeze([DECISIONS_API_KEY]) });

function kindOfRoute(routeKey) {
    return KIND_BY_ROUTE[routeKey] || KIND_BY_ALIAS[routeKey] || null;
}

/** Every route key of a task kind: the keys both tables give that kind. */
function routesOfKind(kind) {
    return [...Object.keys(KIND_BY_ROUTE), ...Object.keys(KIND_BY_ALIAS)].filter((k) => kindOfRoute(k) === kind);
}

/**
 * The runs-ledger condition for a task kind's spend: a run recorded under one of the kind's routes, or under
 * a route whose alias_of (any version) is one of them. Returns the SQL and its arguments.
 */
function kindRunsWhere(kind) {
    const keys = routesOfKind(kind);
    const marks = keys.map(() => '?').join(', ');
    return { sql: `(route_key IN (${marks}) OR route_key IN (SELECT key FROM routes WHERE alias_of IN (${marks})))`, args: [...keys, ...keys] };
}

/**
 * The run statuses check() counts, the one list the coverage read takes too: kindSpend and spendByRouteKey read
 * run_route_month_spend, whose trigger (migration 0134) adds a run's cost only while its status is one of these.
 */
const COUNTED_STATUSES = Object.freeze(['succeeded', 'cached']);

function firstOfNextMonth(nowMs) {
    const d = new Date(nowMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** The first instant of this month (UTC), as the ISO string the runs ledger is compared with. */
function monthStart(now) {
    const start = new Date(now);
    start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
    return start.toISOString();
}

/** This month (UTC) as the run_route_month_spend key: the first seven characters of an ISO created_at, YYYY-MM. */
function monthOf(now) {
    return monthStart(now).slice(0, 7);
}

/**
 * What check() counts for a task kind this month: runs recorded under any route of the kind, or under a key that ever
 * was a direct alias of one (every route version), succeeded or cached. The one query check() and the coverage read
 * (server/budget/cap-coverage.js) both use, so the amount shown is the amount refused by, unrounded. A kind with no
 * route counts nothing. The Decisions kind also counts Google's Decisions API, which makes no run (NO_RUN_KEYS). A failed
 * read throws; it is never 0.
 */
async function kindSpend({ db, kind, now = Date.now() }) {
    if (!routesOfKind(kind).length) return 0;
    const where = kindRunsWhere(kind);
    const extra = NO_RUN_KEYS[kind] || [];
    const also = extra.length ? ` OR route_key IN (${extra.map(() => '?').join(', ')})` : '';
    const spent = await db.prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS cost FROM run_route_month_spend
        WHERE month = ? AND (${where.sql}${also})`).get(monthOf(now), ...where.args, ...extra);
    return Number(spent && spent.cost) || 0;
}

/**
 * Refuse a run when its task kind has spent its monthly cap. `routeKey` is the route the run will
 * use (after aliases), `db` the AI database, `now` the clock.
 */
async function check({ db, routeKey, now = Date.now() }) {
    const kind = kindOfRoute(routeKey);
    if (!kind) return { kind: null, capped: false };
    // A failed read of the cap throws: it is never read as "no cap".
    const row = await db.prepare('SELECT monthly_cap_usd FROM task_kind_caps WHERE task_kind = ?').get(kind);
    const cap = row ? Number(row.monthly_cap_usd) : 0;
    if (!(cap > 0)) return { kind, capped: false };
    const cost = await kindSpend({ db, kind, now });
    if (cost >= cap) {
        const retry = Math.max(60, Math.ceil((firstOfNextMonth(now) - now) / 1000));
        throw new AiError(429, 'cap.reached', `the ${kind} monthly cap of $${cap} is used ($${cost.toFixed(2)} this month); it resets on the first of next month`, { retry_after_seconds: retry });
    }
    return { kind, capped: false, cap, cost };
}

/**
 * This month's cost per recorded route key, over check()'s month and statuses, to name spend no count reads. A
 * failed read throws; it is never an empty month.
 */
async function spendByRouteKey({ db, now = Date.now() }) {
    const rows = await db.prepare('SELECT route_key, cost_usd AS cost FROM run_route_month_spend WHERE month = ?').all(monthOf(now));
    return rows.map((r) => ({ route_key: r.route_key, cost_usd: Number(r.cost) || 0 }));
}

/**
 * This month's provider calls on each run's request log, summed per call route, with the run's recorded route,
 * workflow and status, and whether the run was created this month. check() counts a run's whole cost under the run's
 * recorded route, only when the run succeeded or was cached and only in the month the run was created, so a call on a
 * capped route inside a run recorded under no route (a deep dive), under another kind's route (a later step), a run
 * that failed or a run created before this month is not counted by this month's cap. The month of a call is the
 * request's own created_at, never its run's: a call made this month inside last month's run is this month's spend.
 * The coverage read names that spend from this. Calls logged with no run are not here. A failed read throws; it is
 * never an empty month.
 */
async function attemptSpend({ db, now = Date.now() }) {
    const start = monthStart(now);
    const rows = await db.prepare(`SELECT q.route_key AS route_key, r.route_key AS run_route_key, r.workflow_key AS workflow_key, r.status AS run_status,
            CASE WHEN r.created_at >= ? THEN 1 ELSE 0 END AS run_this_month, COALESCE(SUM(q.cost_usd), 0) AS cost
        FROM runs r JOIN requests q ON q.run_id = r.id
        WHERE q.created_at >= ? AND q.route_key IS NOT NULL AND q.cost_usd > 0
        GROUP BY q.route_key, r.route_key, r.workflow_key, r.status, 5`).all(start, start);
    return rows.map((r) => ({ route_key: r.route_key, run_route_key: r.run_route_key || null, workflow_key: r.workflow_key || null,
        run_status: r.run_status, run_this_month: Number(r.run_this_month) === 1, cost_usd: Number(r.cost) || 0 }));
}

/** Every (key, alias_of) pair any route version ever had: check()'s alias subquery reads all versions, not the latest. */
async function aliasPairs({ db }) {
    const rows = await db.prepare('SELECT DISTINCT key, alias_of FROM routes WHERE alias_of IS NOT NULL').all();
    return rows.map((r) => ({ key: r.key, alias_of: r.alias_of }));
}

module.exports = { DECISIONS_API_KEY, NO_RUN_KEYS, check, kindSpend, spendByRouteKey, attemptSpend, COUNTED_STATUSES, aliasPairs, monthStart, monthOf, kindOfRoute, routesOfKind, kindRunsWhere, KIND_BY_ROUTE, KIND_BY_ALIAS, firstOfNextMonth };
