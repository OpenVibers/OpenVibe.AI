'use strict';
// Plan credits (12-13, the owner: "we do have the free API credits that are included with our Codex and Claude plans … keep
// track of how many of those we've used each month, and also how much are free, and also preference those when we can …
// make the most use of those … intelligently choose"). Two chat providers behind fake hosts: `shared` (cheap) and `pricey`.
//   - a provider's monthly credit: its cycle, what it spent this cycle and today, what is left and today's pace;
//   - the router puts a provider with credit (and under today's pace) first, even when it ranked it second;
//   - past today's pace (or once the credit is gone) the router's own order stands;
//   - what a credit covers is not counted toward the money limits (the global day cap); usage_daily still records it;
//   - the console's credits section and its write.
const assert = require('assert');
const { boot, seamServer, request, suite, token, ALL, trimProviders } = require('./helpers');

const t = suite('plan-credits');
const ops = token('network', ALL);
let h;
let cheap;
let pricey;
let route;
// The service clock is mutable so the 30-second credit-read cache can expire by advancing it,
// not by waiting it out (the pace test below).
let nowMs = Date.now();
const answer = (text) => ({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
const today = () => new Date().toISOString().slice(0, 10);
const spend = async (provider, usd) => h.db.prepare(`INSERT INTO usage_daily (day, requester, attribution, workflow_key, provider_key, model_key, requests, tokens_in, tokens_out, tokens_cached, cost_usd)
    VALUES (?, 'service:test', '', 'ai.complete', ?, 'pricey-chat', 1, 0, 0, 0, ?)`).run(today(), provider, usd);

t.test('boot with a cheap and a pricey chat provider, the cheap one first', async () => {
    cheap = await seamServer(() => answer('cheap'));
    pricey = await seamServer(() => answer('pricey'));
    h = await boot({ clock: { now: () => nowMs }, env: { AI_MODEL: 'cheap-chat', AI_BASE_URL: `${cheap.url}/v1`, AI_STUB_FALLBACK: 'false', AI_PROVIDER_RETRIES: '0' } });
    await trimProviders(h, ['shared', 'local', 'stub']);
    await h.registry.upsertProvider({ key: 'pricey', display_name: 'Pricey', kind: 'openai', status: 'active', base_url: `${pricey.url}/v1`, auth_mode: 'none', capabilities: ['chat'], default_model: 'pricey-chat' });
    await h.registry.upsertModel({ provider_key: 'shared', model_key: 'cheap-chat', type: 'chat', status: 'active', cost: { in_per_mtok: 0.1, out_per_mtok: 0.1 } });
    await h.registry.upsertModel({ provider_key: 'pricey', model_key: 'pricey-chat', type: 'chat', status: 'active', cost: { in_per_mtok: 5, out_per_mtok: 25 } });
    route = await h.registry.createRouteVersion('test.credits', { primary: { provider: 'shared', model: 'cheap-chat' }, fallbacks: [{ provider: 'pricey', model: 'pricey-chat' }], timeout_ms: 3000 }, { actor: 'test' });
    const out = await h.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20, timeoutMs: 3000 }, { routeKey: route.key, routeVersion: route.version });
    assert.strictEqual(out.provider, 'shared', 'without a credit the route\'s own order');
});

t.test('a monthly credit: cycle, spent, left and today\'s pace', async () => {
    const day = new Date().getUTCDate();
    const w = await request(h.base, 'POST', '/api/v1/admin/console/credits', { tok: ops, body: { provider_key: 'pricey', monthly_usd: 30, resets_day: day, label: 'Claude Max 20x monthly API credits', source_url: 'https://claude.com/changelog/monthly-api-credits-max-team' } });
    assert.strictEqual(w.status, 200, w.text.slice(0, 300));
    const st = w.body.credit;
    assert.strictEqual(st.monthly_usd, 30);
    assert.strictEqual(st.cycle_start.slice(0, 10), today(), 'the cycle began today (the grant\'s day)');
    assert.ok(st.days_left >= 28 && st.days_left <= 31, `a month to the next grant: ${st.days_left}`);
    assert.ok(Math.abs(st.pace_today_usd - 30 / st.days_left) < 1e-9, `today's pace is the credit spread to the next grant: ${st.pace_today_usd}`);
    assert.strictEqual(st.within_pace, true);
    const bad = await request(h.base, 'POST', '/api/v1/admin/console/credits', { tok: ops, body: { provider_key: 'pricey', monthly_usd: 30, resets_day: 40 } });
    assert.strictEqual(bad.status, 422, 'a day of the month is 1-31');
});

t.test('a credit\'s provider the route left out is offered first anyway (its default model, text work)', async () => {
    const only = await h.registry.createRouteVersion('test.credits-only', { primary: { provider: 'shared', model: 'cheap-chat' }, fallbacks: [], timeout_ms: 3000 }, { actor: 'test' });
    const out = await h.pool.execute(only, 'chat', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20, timeoutMs: 3000 }, { routeKey: only.key, routeVersion: only.version });
    assert.strictEqual(out.provider, 'pricey', `the credit's provider answered, though the route named only shared: ${out.provider}`);
    assert.strictEqual(pricey.last.model, 'pricey-chat', 'asked with its default model');
});

t.test('the router puts the provider with credit first; past today\'s pace its own order stands', async () => {
    const run = () => h.pool.execute(route, 'chat', { messages: [{ role: 'user', content: 'hi' }], maxTokens: 20, timeoutMs: 3000 }, { routeKey: route.key, routeVersion: route.version });
    let out = await run();
    assert.strictEqual(out.provider, 'pricey', 'the credit\'s provider answers first');
    assert.ok(out.explain && out.explain.credits && out.explain.credits.some((c) => c.provider === 'pricey' && c.preferred), JSON.stringify(out.explain && out.explain.credits));
    await spend('pricey', 2);   // past today's pace (30 spread over a month is about $1 a day)
    nowMs += 31000;   // past the 30-second credit-read cache (owner-config creditState), without waiting it out
    out = await run();
    assert.strictEqual(out.provider, 'shared', 'past today\'s pace the router\'s own order');
});

t.test('what a credit covers is not counted toward the money limits; usage_daily still records it', async () => {
    const ctx = { requesterType: 'service', requesterId: 'test', workflowKey: 'ai.complete' };
    await h.quotas.upsert({ scope_type: 'global', window: 'day', max_cost_usd: 100 }, { actor: 'test' });   // the owner's day cap, as in production
    const counted = async () => Number((await h.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage_counters WHERE scope_type = 'global' AND \"window\" = 'day'").get()).c || 0);
    const before = await counted();
    let reserved = await h.quotas.reserve(ctx);
    await h.quotas.account(ctx, reserved, { provider: 'pricey', model: 'pricey-chat', cost: 0.5, attempts: [{ provider_key: 'pricey', model_key: 'pricey-chat', status: 'ok', cost_usd: 0.5, tokens_in: 1, tokens_out: 1 }] });
    assert.ok(Math.abs((await counted()) - before) < 1e-9, 'the credit paid: the day cap counted nothing');
    const daily = Number((await h.db.prepare("SELECT COALESCE(SUM(cost_usd), 0) AS c FROM usage_daily WHERE provider_key = 'pricey'").get()).c);
    assert.ok(daily >= 2.5 - 1e-9, `usage_daily keeps the credit's own spend: ${daily}`);
    reserved = await h.quotas.reserve(ctx);
    await h.quotas.account(ctx, reserved, { provider: 'shared', model: 'cheap-chat', cost: 0.25, attempts: [{ provider_key: 'shared', model_key: 'cheap-chat', status: 'ok', cost_usd: 0.25, tokens_in: 1, tokens_out: 1 }] });
    const after = await counted();
    assert.ok(Math.abs(after - before - 0.25) < 1e-9, `a provider with no credit counts as before: ${before} -> ${after}, reserved ${JSON.stringify(reserved).slice(0, 300)}`);
});

t.test('the console\'s credits section', async () => {
    const r = await request(h.base, 'GET', '/api/v1/admin/console/credits', { tok: ops });
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    const c = r.body.credits.find((x) => x.provider === 'pricey');
    assert.ok(c && c.label === 'Claude Max 20x monthly API credits' && c.spent_usd >= 2.5 && c.left_usd <= 27.5, JSON.stringify(c));
    assert.ok(r.body.providers.some((p) => p.key === 'pricey'));
});

t.test('stop', async () => { await h.stop(); await cheap.close(); await pricey.close(); });

t.run();
