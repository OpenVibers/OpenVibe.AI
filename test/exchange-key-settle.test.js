'use strict';
// Settling an Exchange key's hold moves the usage row and the month together: after any statement settle runs, the
// call is either still held or settled with its hold given back, never settled with the hold still taken.
const assert = require('node:assert/strict');
const { boot } = require('./helpers');
const { createKeys } = require('../server/platform/keys');
(async () => {
    const h = await boot();
    try {
        const keys = createKeys({ db: h.db });
        const state = async (keyId, usageId) => ({
            status: (await h.db.prepare('SELECT status FROM exchange_key_usage WHERE id = ?').get(usageId)).status,
            ...(await h.db.prepare('SELECT spent, reserved FROM exchange_key_months WHERE key_id = ?').get(keyId)),
        });
        // A db that, after every statement settle runs, reads what another reader would see at that moment.
        const watching = (seen, keyId, ref) => ({ prepare(sql) {
            const statement = h.db.prepare(sql);
            const wrap = (fn) => async (...args) => {
                const out = await statement[fn](...args);
                seen.push(await state(keyId, ref().id));
                return out;
            };
            return { run: wrap('run'), get: wrap('get'), all: wrap('all') };
        } });

        for (const [label, cost, status, spent] of [['a known cost', 0.1, 'settled', 0.1], ['an unknown cost', undefined, 'unresolved', 0.5]]) {
            const made = await keys.create('alice', { name: label, monthly_cap_usd: 2, allowed_models: [] });
            const key = await keys.resolve(made.secret);
            const hold = await keys.reserve(key, 'model', false, 0.5);
            assert.equal(hold.amount, 0.5);
            const seen = [];
            const again = await createKeys({ db: watching(seen, key.id, () => hold.ref) }).resume(hold.ref);
            assert.ok(again, 'the hold is taken up again');
            seen.length = 0;
            await again.settle({ cost_usd: cost });
            assert.ok(seen.length >= 1);
            for (const s of seen)
                assert.ok(s.status === 'reserved' ? s.reserved === 0.5 && s.spent === 0 : s.reserved === 0,
                    `${label}: a reader saw the call ${s.status} with ${s.reserved} still held (${JSON.stringify(seen)})`);
            assert.deepEqual(await state(key.id, hold.ref.id), { status, spent, reserved: 0 }, label);
            // The process that took the hold settles too: the month is charged once.
            await hold.settle({ cost_usd: 0.3 });
            assert.deepEqual(await state(key.id, hold.ref.id), { status, spent, reserved: 0 }, `${label}: charged once`);
        }

        // Without max_cost_usd a call holds a tenth of its key's cap, so ten run side by side; the eleventh is told what is in its way.
        const small = await keys.resolve((await keys.create('alice', { name: 'small', monthly_cap_usd: 1, allowed_models: [] })).secret);
        const many = await Promise.all(Array.from({ length: 10 }, () => keys.reserve(small, 'model')));
        assert.ok(many.every((x) => Math.abs(x.amount - 0.1) < 1e-9), JSON.stringify(many.map((x) => x.amount)));
        await assert.rejects(keys.reserve(small, 'model'), (e) => e.code === 'exchange.key_cap_held' && /still running/.test(e.message));
        await many[0].settle({ cost_usd: 0 });
        await (await keys.reserve(small, 'model')).settle({ cost_usd: 0.1 });
        for (const x of many.slice(1)) await x.settle({ cost_usd: 0.1 });
        await assert.rejects(keys.reserve(small, 'model'), (e) => e.code === 'exchange.key_cap', 'spent is spent, whatever ten times 0.1 is');
        const { parseCostUsd } = require('../server/credits');
        for (const [cap, calls] of [[0.05, 10], [0.000001, 10]]) {
            const tiny = await keys.resolve((await keys.create('alice', { name: `cap ${cap}`, monthly_cap_usd: cap, allowed_models: [] })).secret);
            const held = await Promise.all(Array.from({ length: calls }, () => keys.reserve(tiny, 'model')));
            assert.ok(held.every((x) => Math.abs(x.amount - cap / calls) < 1e-9), `$${cap}: ${held.map((x) => x.amount)}`);
            for (const x of held) assert.ok(parseCostUsd(x.amount) > 0n, 'the run takes the hold as its max_cost_usd');
        }
        // A ceiling of a tenth of a millionth is held as that, beside another call's hold.
        const pair = await keys.resolve((await keys.create('alice', { name: 'pair', monthly_cap_usd: 0.05, allowed_models: [] })).secret);
        const first = await keys.reserve(pair, 'model'), second = await keys.reserve(pair, 'model', false, 0.0000001);
        assert.ok(first.amount === 0.005 && second.amount === 0.0000001 && parseCostUsd(second.amount) === 100n);
        await second.settle({ cost_usd: 0 });
        assert.ok(Math.abs((await state(pair.id, first.ref.id)).reserved - 0.005) < 1e-12, 'the first hold is whole');
        await first.settle({ cost_usd: 0 });
        assert.throws(() => parseCostUsd('1e-7'), /no exponent/);
        assert.deepEqual([parseCostUsd(0.0000000010001), parseCostUsd(0.0000003), parseCostUsd(0.000001)], [2n, 300n, 1000n], 'a ceiling rounds up to the next nano-dollar, a small number too');
        const seven = await keys.resolve((await keys.create('alice', { name: 'seven', monthly_cap_usd: 0.07, allowed_models: [] })).secret);
        const share = await keys.reserve(seven, 'model');
        assert.equal(parseCostUsd(share.amount), 7000000n, 'a tenth of seven cents, not a nano-dollar more');
        await share.settle({ cost_usd: 0 });
        for (const [ceiling, nano] of [[0.0000000010001, 2n], [0.0010000005, 1000001n]]) {
            const own = await keys.reserve(seven, 'model', false, ceiling);
            assert.equal(parseCostUsd(own.amount), nano, `the run gets the caller's own ceiling of $${ceiling}`);
            await own.settle({ cost_usd: 0 });
        }
        // Three nano-dollars left and two calls of 1.0001 at once: two and one, never four.
        const three = await keys.resolve((await keys.create('alice', { name: 'three', monthly_cap_usd: 0.000000003, allowed_models: [] })).secret);
        const two = await Promise.all([keys.reserve(three, 'model', false, 0.0000000010001), keys.reserve(three, 'model', false, 0.0000000010001)]);
        assert.deepEqual(two.map((x) => parseCostUsd(x.amount)).sort(), [1n, 2n]);
        await assert.rejects(keys.reserve(three, 'model', false, 0.000000001), (e) => e.code === 'exchange.key_cap_held');
        for (const x of two) await x.settle({ cost_usd: 0 });
        const crumb = await keys.resolve((await keys.create('alice', { name: 'crumb', monthly_cap_usd: 0.0000000009995, allowed_models: [] })).secret);
        await assert.rejects(keys.reserve(crumb, 'model', false, 0.000000001), (e) => e.code === 'exchange.key_cap', 'less than a nano-dollar is nothing');
        const rich = await keys.resolve((await keys.create('alice', { name: 'rich', monthly_cap_usd: 1000000.000000006, allowed_models: [] })).secret);
        const some = await keys.reserve(rich, 'model', false, 100);
        await some.settle({ cost_usd: 1000000 });
        const six = await keys.reserve(rich, 'model', false, 0.000000006);
        await assert.rejects(keys.reserve(rich, 'model', false, 0.000000004), (e) => e.code === 'exchange.key_cap_held', 'a million dollars and six nano-dollars, all of it held');
        await six.settle({ cost_usd: 0 });
        const one = await keys.resolve((await keys.create('alice', { name: 'one', monthly_cap_usd: 1, allowed_models: [] })).secret);
        const huge = await keys.reserve(one, 'model', false, Number.MAX_SAFE_INTEGER);
        assert.equal(huge.amount, 1, 'a ceiling of everything is the whole cap');
        await huge.settle({ cost_usd: 0 });
        // Half a cent left of ten thousand dollars is money.
        const big = await keys.resolve((await keys.create('alice', { name: 'big', monthly_cap_usd: 10000, allowed_models: [] })).secret);
        await (await keys.reserve(big, 'model')).settle({ cost_usd: 9999.995 });
        const rest = await keys.reserve(big, 'model');
        assert.ok(Math.abs(rest.amount - 0.005) < 1e-6, String(rest.amount));
        await rest.settle({ cost_usd: 0 });

        // A free call takes no hold: its usage row settles and the month is not touched.
        const made = await keys.create('alice', { name: 'free', monthly_cap_usd: 2, allowed_models: [] });
        const key = await keys.resolve(made.secret);
        const free = await keys.reserve(key, 'model', true);
        assert.equal(free.amount, 0);
        await free.settle({ cost_usd: 0 });
        assert.deepEqual(await state(key.id, free.ref.id), { status: 'settled', spent: 0, reserved: 0 });
        console.log('An Exchange key hold settles its usage row and its month in one step');
    } finally {
        await h.stop();
    }
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
