// ov-test: own-process
'use strict';
// Regression coverage for the pooled test worker's per-file process event/finalizer semantics:
// beforeExit listeners registered by a finished file never run for another file, sync/promise/timer/I/O
// beforeExit failures stay with their owning file, and exit finalizers preserve natural, explicit and
// nested exit status (including a failing finalizer).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function runFixtures(name, files, args = []) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-worker-pool-'));
    try {
        const testDir = path.join(root, 'test');
        fs.mkdirSync(testDir);
        fs.copyFileSync(path.join(__dirname, 'run.js'), path.join(testDir, 'run.js'));
        fs.copyFileSync(path.join(__dirname, 'run-worker.js'), path.join(testDir, 'run-worker.js'));
        fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(root, 'node_modules'), 'dir');
        for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(testDir, file), content);
        const r = spawnSync(process.execPath, [path.join(testDir, 'run.js'), ...args], {
            cwd: root,
            env: { ...process.env, NODE_ENV: 'test', OV_TEST_PARALLEL: '1', AI_TEST_WORKERS: '', AI_TEST_REVERSE: '', OV_TEST_ALLOW_EMPTY: '' },
            encoding: 'utf8',
            timeout: 60_000,
        });
        assert.equal(r.error, undefined, `${name}: runner failed to start: ${r.error}`);
        return { status: r.status, output: `${r.stdout || ''}${r.stderr || ''}` };
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

// (1) A beforeExit listener registered by a file that exits explicitly must not survive into the next file.
{
    const r = runFixtures('persistent beforeExit', {
        'a-persist.test.js': `'use strict';\nprocess.on('beforeExit', () => { throw new Error('A_PERSIST_FAIL'); });\nprocess.exit(0);\n`,
        'b-healthy.test.js': `'use strict';\nconsole.log('B_HEALTHY');\n`,
    });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /✓ a-persist\.test\.js/);
    assert.match(r.output, /✓ b-healthy\.test\.js/);
    assert.match(r.output, /2\/2 test files passed/);
    assert.ok(!r.output.includes('A_PERSIST_FAIL'), r.output);
}

// (2) Sync, promise, timer and file-I/O beforeExit failures belong to their file, never the next one.
{
    const r = runFixtures('async beforeExit ownership', {
        'a-sync.test.js': `'use strict';\nprocess.once('beforeExit', () => { throw new Error('BE_SYNC_FAIL'); });\n`,
        'b-promise.test.js': `'use strict';\nprocess.once('beforeExit', async () => { await Promise.resolve(); throw new Error('BE_PROMISE_FAIL'); });\n`,
        'c-timer.test.js': `'use strict';\nprocess.once('beforeExit', async () => { await new Promise((resolve) => setTimeout(resolve, 10)); throw new Error('BE_TIMER_FAIL'); });\n`,
        'd-io.test.js': `'use strict';\nconst fs = require('node:fs');\nprocess.once('beforeExit', async () => { await fs.promises.readFile(__filename); throw new Error('BE_IO_FAIL'); });\n`,
        'e-healthy.test.js': `'use strict';\nconsole.log('HEALTHY_AFTER_BEFORE_EXIT');\n`,
    });
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /✗ a-sync\.test\.js/);
    assert.match(r.output, /✗ b-promise\.test\.js/);
    assert.match(r.output, /✗ c-timer\.test\.js/);
    assert.match(r.output, /✗ d-io\.test\.js/);
    assert.match(r.output, /✓ e-healthy\.test\.js/);
    for (const message of ['BE_SYNC_FAIL', 'BE_PROMISE_FAIL', 'BE_TIMER_FAIL', 'BE_IO_FAIL']) assert.ok(r.output.includes(message), r.output);
    assert.match(r.output, /1\/5 test files passed/);
}

// (3) Finalizers: natural, explicit and nested exit status, including a failing finalizer.
{
    const r = runFixtures('exit finalizer status', {
        'a-natural-set.test.js': `'use strict';\nprocess.on('exit', () => { process.exitCode = 7; });\n`,
        'b-explicit-set.test.js': `'use strict';\nprocess.on('exit', () => { process.exitCode = 7; });\nprocess.exit(0);\n`,
        'c-nested.test.js': `'use strict';\nprocess.on('exit', () => { process.exit(5); });\nprocess.exit(0);\n`,
        'd-natural-throw.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('FINAL_THROW'); });\n`,
        'e-explicit-throw.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('FINAL_EXPLICIT_THROW'); });\nprocess.exit(3);\n`,
        'f-explicit-zero-throw.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('FINAL_ZERO_THROW'); });\nprocess.exit(0);\n`,
    });
    assert.equal(r.status, 1, r.output);
    assert.match(r.output, /a-natural-set\.test\.js \(exit 7\)/);
    assert.match(r.output, /b-explicit-set\.test\.js \(exit 7\)/);
    assert.match(r.output, /c-nested\.test\.js \(exit 5\)/);
    assert.match(r.output, /d-natural-throw\.test\.js \(exit 1\)/);
    assert.match(r.output, /e-explicit-throw\.test\.js \(exit 3\)/);
    assert.match(r.output, /✓ f-explicit-zero-throw\.test\.js/);
    assert.match(r.output, /1\/6 test files passed/);
}

console.log('worker-pool: beforeExit ownership, async/timer/I/O failures and exit-finalizer status pass');
