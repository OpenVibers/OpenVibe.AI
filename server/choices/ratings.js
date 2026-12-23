'use strict';
// Public Report evidence. Unknown stays unknown; a failed read never invents a ranking.
// The ratings are optional, so they never hold the model sheet up (11-18: Report's leaderboard took longer than the
// 3 s timeout from AI and was never kept, so every sheet waited the full 3 s). A read is kept two minutes, a failed one
// too; past that the last rows answer at once while one read runs behind them; even the very first read is waited for
// 300 ms at most, and a sheet without ratings is shown without them.
const FIRST_WAIT_MS = 300;
const BENCH_MAX_AGE_MS = 15 * 60_000;
function createRatings({
    fetchImpl = globalThis.fetch, clock = { now: () => Date.now() }, firstWaitMs = FIRST_WAIT_MS,
    url = 'https://openvibe.report/api/v1/ai/leaderboard?limit=1000', select = (body) => body.rows, ttl = 120000, maxAge = Infinity,
} = {}) {
    let rows = [], lastAttempt = null, lastSuccess = null, pending = null;
    const current = () => lastSuccess !== null && clock.now() - lastSuccess < maxAge ? rows : [];
    const refresh = () => {
        if (!pending) {
            pending = (async () => {
                try {
                    const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
                    if (res.ok) {
                        const next = select(await res.json());
                        if (Array.isArray(next)) {
                            rows = next;
                            lastSuccess = clock.now();
                        }
                    }
                } catch { /* measurements are optional */ }
                lastAttempt = clock.now();
                return current();
            })().finally(() => { pending = null; });
        }
        return pending;
    };
    return async () => {
        if (lastAttempt !== null && clock.now() - lastAttempt < ttl) return current();
        const p = refresh();
        if (lastAttempt !== null) return current();
        let timer;
        const soon = new Promise((resolve) => { timer = setTimeout(() => resolve(current()), firstWaitMs); });
        try { return await Promise.race([p, soon]); } finally { clearTimeout(timer); }
    };
}
// Exchange uses the same arena boards and minimum game count. The row category must match the request;
// a global rating or an empty category cannot substitute for measurement of the requested work.
const ARENA_CATEGORIES = { writing: 'writing', coding: 'code', chat: 'chat', reasoning: 'reasoning', translating: 'translation' };

function createCategoryModel({ catalog, registry, fetchImpl, clock, benchUrl = 'https://bench.openvibe.services' }) {
    const { managedAccessAllowed, MANAGED_ACCESS } = require('../providers/model-catalog');
    const { memo } = require('../api/exchange');
    const managedModels = memo(async () => {
        const [{ models }, providers] = await Promise.all([catalog.models({ kind: 'chat' }), registry.listProviders()]);
        const allowed = new Set(providers.filter((p) => p.status === 'active' && managedAccessAllowed(p)).map((p) => p.key));
        return new Set(models.filter((m) => !m.uncensored && m.offers.some((o) => allowed.has(o.provider) && (o.access === undefined || MANAGED_ACCESS.includes(o.access)))).map((m) => m.canonical));
    }, 60000, clock);
    const boards = new Map(Object.entries(ARENA_CATEGORIES).map(([category, arena]) => [
        category, createRatings({
            fetchImpl, clock, ttl: 60_000, maxAge: BENCH_MAX_AGE_MS,
            url: `${benchUrl}/api/v1/boards/chat.arena?category=${arena}`,
            select: ({ board }) => Array.isArray(board?.rows) ? board.rows.slice(0, 1000)
                .filter((row) => row?.category === arena && row.games >= 20 && Number.isFinite(row.elo) && typeof row.subject === 'string')
                .sort((a, b) => b.elo - a.elo || a.subject.localeCompare(b.subject)) : null,
        }),
    ]));
    return async (category) => {
        const rows = await boards.get(category)?.();
        if (!rows?.length) return null;
        try {
            const managed = await managedModels();
            const row = rows.find((entry) => managed?.has(entry.subject));
            return row ? { model: row.subject, elo: row.elo, games: row.games } : null;
        } catch {
            return null;
        }
    };
}

module.exports = { createRatings, createCategoryModel };
