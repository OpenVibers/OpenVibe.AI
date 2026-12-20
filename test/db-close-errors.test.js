'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { closeOwnedTestDatabase, suite } = require('./helpers');

const t = suite('db-close-errors');

for (const kind of ['shared', 'owned']) {
    t.test(`a real ${kind} PGlite boot exits nonzero when its native close rejects once`, () => {
        const result = spawnSync(process.execPath, ['-e', `
            const { boot, suite } = require('./test/helpers');
            const child = suite('db-close-child');
            child.test('boot and stop', async () => {
                const first = await boot();
                // Keep the first lease busy so the second boot owns a separate native DB.
                const checked = ${JSON.stringify(kind)} === 'owned' ? await boot() : first;
                const db = checked.db;
                const original = db.close;
                let closes = 0;
                db.close = async function () {
                    console.log('native close attempt ' + ++closes);
                    await original.call(this);
                    throw new Error('injected native close rejection: ${kind}');
                };
                try { await checked.stop(); } finally { if (checked !== first) await first.stop(); }
            });
            child.run();
        `], {
            cwd: path.join(__dirname, '..'),
            env: { ...process.env, AI_TEST_STORE: 'pglite' },
            encoding: 'utf8',
            timeout: 90_000,
        });
        if (result.error) throw result.error;
        const output = result.stdout + result.stderr;
        assert.equal(result.status, 1, output);
        assert.match(output, new RegExp(`injected native close rejection: ${kind}`));
        assert.deepEqual(output.match(/native close attempt \d+/g), ['native close attempt 1'], output);
    });
}

t.test('native and fixture cleanup failures are both retained and native close runs once', async () => {
    const nativeError = new Error('native pool close failed');
    const leaseError = new Error('fixture lease release failed');
    let nativeCalls = 0;
    let disposalCalls = 0;
    const nativeClose = async () => { nativeCalls++; throw nativeError; };
    const db = { close: nativeClose };
    const testdb = { db, async close() {
        // This is the pinned SDK's disposal shape: ignore its accessor's native rejection,
        // then give schema/lease disposal its separate chance.
        await db.close().catch(() => {});
        disposalCalls++;
        throw leaseError;
    } };
    await assert.rejects(closeOwnedTestDatabase(testdb), (err) => {
        assert.ok(err instanceof AggregateError);
        assert.deepEqual(err.errors, [nativeError, leaseError]);
        return true;
    });
    assert.equal(nativeCalls, 1);
    assert.equal(disposalCalls, 1);
    assert.equal(db.close, nativeClose);
});

t.run();
