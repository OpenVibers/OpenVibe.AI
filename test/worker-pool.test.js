// ov-test: own-process
'use strict';
// Regression coverage for the pooled test worker's per-file process event/finalizer semantics:
// beforeExit listeners registered by a finished file never run for another file, sync/promise/timer/I/O
// beforeExit failures stay with their owning file, and exit finalizers preserve natural, explicit and
// nested exit status (including a failing finalizer). Blocks (4) to (9) run every fixture in stock Node
// too and require the pool to report the same status for each file; (10) proves two eligible files share
// one worker process and that the second boot starts from a clean baseline.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// `boot` also gives the fixtures the real test helpers (boot() on the shared PGlite baseline). They are
// copied, not linked: the worker recognises test/helpers.js by its resolved path beside run-worker.js.
// A fixture can leave JSON in process.env.OV_POOL_PROBE_DIR; it comes back as `probes`.
function runFixtures(name, files, args = [], { stock = false, boot = false } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-worker-pool-'));
    try {
        const testDir = path.join(root, 'test');
        const probeDir = path.join(root, 'probe');
        fs.mkdirSync(testDir);
        fs.mkdirSync(probeDir);
        fs.copyFileSync(path.join(__dirname, 'run.js'), path.join(testDir, 'run.js'));
        fs.copyFileSync(path.join(__dirname, 'run-worker.js'), path.join(testDir, 'run-worker.js'));
        fs.symlinkSync(path.join(__dirname, '..', 'node_modules'), path.join(root, 'node_modules'), 'dir');
        if (boot) {
            for (const file of ['helpers.js', 'db.js']) fs.copyFileSync(path.join(__dirname, file), path.join(testDir, file));
            fs.symlinkSync(path.join(__dirname, 'fixtures'), path.join(testDir, 'fixtures'), 'dir');
            for (const dir of ['server', 'migrations']) fs.symlinkSync(path.join(__dirname, '..', dir), path.join(root, dir), 'dir');
            fs.symlinkSync(path.join(__dirname, '..', 'package.json'), path.join(root, 'package.json'));
        }
        for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(testDir, file), content);
        // Each fixture in its own stock Node process: the status the pool must report for it.
        const expected = {};
        if (stock) {
            for (const file of Object.keys(files)) {
                const own = spawnSync(process.execPath, [path.join(testDir, file)], { cwd: root, env: { ...process.env, NODE_ENV: 'test' }, encoding: 'utf8', timeout: 60_000 });
                assert.equal(own.error, undefined, `${name}: ${file} failed to start in stock Node: ${own.error}`);
                expected[file] = own.status;
            }
        }
        const r = spawnSync(process.execPath, [path.join(testDir, 'run.js'), ...args], {
            cwd: root,
            env: { ...process.env, NODE_ENV: 'test', OV_TEST_PARALLEL: '1', AI_TEST_WORKERS: '', AI_TEST_REVERSE: '', OV_TEST_ALLOW_EMPTY: '', OV_POOL_PROBE_DIR: probeDir },
            encoding: 'utf8',
            timeout: 60_000,
        });
        assert.equal(r.error, undefined, `${name}: runner failed to start: ${r.error}`);
        const probes = {};
        for (const file of fs.readdirSync(probeDir)) probes[file.replace(/\.json$/, '')] = JSON.parse(fs.readFileSync(path.join(probeDir, file), 'utf8'));
        return { status: r.status, output: `${r.stdout || ''}${r.stderr || ''}`, expected, probes };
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

// The pool's status for each file must be what the same file gives in stock Node.
function assertMatchesNode(name, files, extra = {}) {
    const r = runFixtures(name, files, [], { stock: true });
    for (const [file, status] of Object.entries(r.expected)) {
        if (file in extra) assert.equal(status, extra[file], `${name}: stock Node gave ${file} exit ${status}, the fixture expects ${extra[file]}`);
        const esc = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (status === 0) assert.match(r.output, new RegExp(`✓ ${esc}`), `${name}: ${file} passes in stock Node\n${r.output}`);
        else assert.match(r.output, new RegExp(`── ${esc} \\(exit ${status}\\) ──`), `${name}: ${file} exits ${status} in stock Node\n${r.output}`);
    }
    const failing = Object.values(r.expected).filter((s) => s !== 0).length;
    assert.equal(r.status, failing ? 1 : 0, r.output);
    return r;
}

// (4) Work a beforeExit listener starts (sync, nextTick, promise, immediate, timer, I/O) keeps the loop
// alive, so Node emits beforeExit again once it is done, and a failure there fails the file, however
// fast that work finishes and whether the listener was appended or prepended. Work that keeps nothing
// alive (sync, a tick, a promise) ends the file after one beforeExit, so a second-drain throw never runs.
{
    const works = {
        sync: 'void 0;',
        tick: 'process.nextTick(() => {});',
        promise: 'Promise.resolve().then(() => {});',
        immediate: 'setImmediate(() => {});',
        timer: 'setTimeout(() => {}, 0);',
        io: "require('node:fs').stat(__filename, () => {});",
        'promise-immediate': 'Promise.resolve().then(() => setImmediate(() => {}));',
        'tick-timer': 'process.nextTick(() => setTimeout(() => {}, 0));',
        'promise-io': "require('node:fs').promises.stat(__filename).then(() => {});",
    };
    const failures = {
        sync: "throw new Error('SECOND_DRAIN_SYNC');",
        promise: "Promise.reject(new Error('SECOND_DRAIN_PROMISE'));",
        timer: "setTimeout(() => { throw new Error('SECOND_DRAIN_TIMER'); }, 0);",
        immediate: "setImmediate(() => { throw new Error('SECOND_DRAIN_IMMEDIATE'); });",
        io: "require('node:fs').stat(__filename, () => { throw new Error('SECOND_DRAIN_IO'); });",
        exit: 'process.exit(4);',
    };
    const failureNames = Object.keys(failures);
    const files = {};
    let i = 0;
    for (const order of ['on', 'prependListener']) {
        for (const [work, code] of Object.entries(works)) {
            const failure = failureNames[i++ % failureNames.length];
            const name = `${order === 'on' ? 'append' : 'prepend'}-${work}-then-${failure}.test.js`;
            files[name] = `'use strict';\nlet drains = 0;\nprocess.${order}('beforeExit', () => {\n    drains += 1;\n    if (drains === 1) { ${code} return; }\n    if (drains === 2) { ${failures[failure]} }\n});\n`;
        }
    }
    const loopAlive = ['immediate', 'timer', 'io', 'promise-immediate', 'tick-timer', 'promise-io'];
    const expected = {};
    for (const name of Object.keys(files)) {
        const work = Object.keys(works).find((w) => name.includes(`-${w}-then-`));
        const failure = name.slice(name.indexOf('-then-') + 6, -'.test.js'.length);
        expected[name] = loopAlive.includes(work) ? (failure === 'exit' ? 4 : 1) : 0;
    }
    files['zz-healthy.test.js'] = `'use strict';\nconsole.log('HEALTHY_AFTER_DRAINS');\n`;
    expected['zz-healthy.test.js'] = 0;
    assertMatchesNode('beforeExit drains', files, expected);
}

// (5) What A's exit listeners queue (timers, immediates, ticks, promise jobs, I/O callbacks) never runs in
// A's own process: here it must neither fail A nor reach B (exit status, exitCode, output, worker life).
{
    const r = assertMatchesNode('exit listener work stays with its file', {
        'a1-exit-queues-timer.test.js': `'use strict';\nprocess.on('exit', () => { setTimeout(() => { process.exitCode = 6; process.exit(4); }, 1); setInterval(() => { throw new Error('A1_INTERVAL'); }, 1); });\n`,
        'a2-waits.test.js': `'use strict';\nsetTimeout(() => console.log('A2_DONE'), 40);\n`,
        'b1-exit-queues-io.test.js': `'use strict';\nconst fs = require('node:fs');\nprocess.on('exit', () => {\n    fs.stat(__filename, () => { process.exitCode = 5; console.log('stale: skipped (from b1)'); throw new Error('B1_STALE_IO'); });\n    fs.promises.stat(__filename).then(() => { process.exitCode = 7; throw new Error('B1_STALE_PROMISE_IO'); });\n});\nprocess.exit(0);\n`,
        'b2-waits.test.js': `'use strict';\nsetTimeout(() => console.log('B2_DONE'), 40);\n`,
        'c1-exit-queues-ticks.test.js': `'use strict';\nprocess.on('exit', () => {\n    setImmediate(() => { throw new Error('C1_IMMEDIATE'); });\n    process.nextTick(() => { process.exitCode = 3; process.exit(3); });\n    Promise.resolve().then(() => setTimeout(() => { console.log('stale: skipped (from c1)'); process.exit(4); }, 1));\n});\n`,
        'c2-waits.test.js': `'use strict';\nsetTimeout(() => console.log('C2_DONE'), 40);\n`,
        'c3-explicit-exit-queues-microtasks.test.js': `'use strict';\nprocess.on('exit', () => {\n    queueMicrotask(() => { throw new Error('C3_MICROTASK'); });\n    Promise.reject(new Error('C3_REJECT'));\n    Promise.resolve().then(() => { process.exitCode = 5; process.exit(5); });\n    process.nextTick(() => process.exit(3));\n});\nprocess.exit(0);\n`,
        'c4-healthy.test.js': `'use strict';\nconsole.log('C4_HEALTHY');\n`,
        'd1-exit-queues-server.test.js': `'use strict';\nprocess.on('exit', () => { require('node:net').createServer().listen(0, () => process.exit(9)); });\nprocess.exit(0);\n`,
        'd2-healthy.test.js': `'use strict';\nconsole.log('D2_HEALTHY');\n`,
    });
    assert.match(r.output, /10\/10 test files passed/);
    assert.ok(!/skipped/.test(r.output), r.output);
}

// (6) Exit status after exit listeners, as in Node: natural, explicit and nested exit, several listeners,
// a throwing listener stops the later ones (they can no longer change the status either way), and after a
// throw the status is process.exitCode when one was set, else 1. On a natural exit the microtasks the
// listeners left still run (ticks do not), and a throw, rejection or process.exit there decides the status.
assertMatchesNode('exit status as in Node', {
    'n01-natural-throw-then-zero.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('T'); });\nprocess.on('exit', () => { process.exitCode = 0; });\n`,
    'n02-natural-throw-then-exit0.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('T'); });\nprocess.on('exit', () => { process.exit(0); });\n`,
    'n03-natural-zero-set-then-throw.test.js': `'use strict';\nprocess.exitCode = 0;\nprocess.on('exit', () => { throw new Error('T'); });\n`,
    'n04-natural-set4-then-throw.test.js': `'use strict';\nprocess.on('exit', () => { process.exitCode = 4; });\nprocess.on('exit', () => { throw new Error('T'); });\n`,
    'n05-natural-arg.test.js': `'use strict';\nprocess.exitCode = 3;\nprocess.on('exit', (code) => { process.exitCode = 10 + code; });\n`,
    'n06-natural-nested-exit0.test.js': `'use strict';\nprocess.exitCode = 3;\nprocess.on('exit', () => { process.exit(0); });\nprocess.on('exit', () => { process.exitCode = 8; });\n`,
    'n07-natural-two-set.test.js': `'use strict';\nprocess.on('exit', () => { process.exitCode = 2; });\nprocess.on('exit', () => { process.exitCode = 0; });\n`,
    'x01-explicit3-throw-then-zero.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('T'); });\nprocess.on('exit', () => { process.exitCode = 0; });\nprocess.exit(3);\n`,
    'x02-explicit0-throw-then-nine.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('T'); });\nprocess.on('exit', () => { process.exitCode = 9; });\nprocess.exit(0);\n`,
    'x03-explicit0-throw-then-exit7.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('T'); });\nprocess.on('exit', () => { process.exit(7); });\nprocess.exit(0);\n`,
    'x04-explicit-noarg-throw.test.js': `'use strict';\nprocess.on('exit', () => { throw new Error('T'); });\nprocess.exit();\n`,
    'x05-explicit-arg-nested-noarg.test.js': `'use strict';\nprocess.on('exit', () => { process.exitCode = 6; });\nprocess.on('exit', (code) => { if (code === 2) process.exit(); });\nprocess.exit(2);\n`,
    'x06-explicit-nested-then-throw.test.js': `'use strict';\nprocess.on('exit', () => { process.exit(5); });\nprocess.on('exit', () => { throw new Error('T'); });\nprocess.exit(0);\n`,
    'x07-explicit-arg.test.js': `'use strict';\nprocess.on('exit', (code) => { process.exitCode = 10 + code; });\nprocess.exit(2);\n`,
    'm01-natural-microtask-sets-code.test.js': `'use strict';\nprocess.on('exit', () => { Promise.resolve().then(() => { process.exitCode = 6; }); });\nprocess.on('exit', () => { process.exitCode = 7; });\n`,
    'm02-natural-reject.test.js': `'use strict';\nprocess.on('exit', () => { Promise.reject(new Error('M02')); });\n`,
    'm03-natural-reject-zero-set.test.js': `'use strict';\nprocess.exitCode = 0;\nprocess.on('exit', () => { Promise.reject(new Error('M03')); });\n`,
    'm04-natural-microtask-throw-then-nine.test.js': `'use strict';\nprocess.on('exit', () => { queueMicrotask(() => { throw new Error('M04'); }); queueMicrotask(() => { process.exitCode = 9; }); });\n`,
    'm05-natural-microtask-exit3-then-nine.test.js': `'use strict';\nprocess.on('exit', () => { Promise.resolve().then(() => process.exit(3)); Promise.resolve().then(() => { process.exitCode = 9; }); });\n`,
    'm06-natural-tick-ignored.test.js': `'use strict';\nprocess.on('exit', () => { process.nextTick(() => process.exit(3)); process.nextTick(() => { throw new Error('M06'); }); });\n`,
    'm07-natural-microtask-exit-noarg.test.js': `'use strict';\nprocess.exitCode = 4;\nprocess.on('exit', () => { Promise.resolve().then(() => process.exit()); });\n`,
    'm08-natural-reject-handled-later.test.js': `'use strict';\nprocess.on('exit', () => { const p = Promise.reject(new Error('M08')); Promise.resolve().then(() => p.catch(() => {})); });\n`,
    'e01-uncaught-then-zero.test.js': `'use strict';\nprocess.on('exit', () => { process.exitCode = 0; });\nsetImmediate(() => { throw new Error('E01'); });\n`,
    'e02-uncaught-arg.test.js': `'use strict';\nprocess.on('exit', (code) => { if (code !== 1) process.exitCode = 20; });\nthrow new Error('E02');\n`,
}, {
    'n01-natural-throw-then-zero.test.js': 1,
    'n02-natural-throw-then-exit0.test.js': 1,
    'n03-natural-zero-set-then-throw.test.js': 0,
    'n04-natural-set4-then-throw.test.js': 4,
    'x01-explicit3-throw-then-zero.test.js': 3,
    'x02-explicit0-throw-then-nine.test.js': 0,
    'x03-explicit0-throw-then-exit7.test.js': 0,
    'x04-explicit-noarg-throw.test.js': 1,
    'm01-natural-microtask-sets-code.test.js': 6,
    'm02-natural-reject.test.js': 1,
    'm03-natural-reject-zero-set.test.js': 0,
    'm04-natural-microtask-throw-then-nine.test.js': 1,
    'm05-natural-microtask-exit3-then-nine.test.js': 3,
    'm06-natural-tick-ignored.test.js': 0,
    'm07-natural-microtask-exit-noarg.test.js': 4,
    'm08-natural-reject-handled-later.test.js': 0,
});

// (7) The first process.exit ends the file with the status it had then, as in Node, where nothing after it
// runs. Here the unwind reaches the file's own catch and finally blocks: the suites' `(async () => { await
// t.run(); })().catch((err) => { console.error(err); process.exit(1); })` after t.run()'s process.exit(0)
// failed config.test.js and six more on aa11393. A later process.exit, process.exitCode, throw or line of
// output there must change neither the status nor the report.
{
    const r = assertMatchesNode('the first process.exit decides', {
        'p01-async-exit0-catch-exit1.test.js': `'use strict';\n(async () => { await null; console.log('P01_RAN'); process.exit(0); })().catch((err) => { console.error(err); process.exit(1); });\n`,
        'p02-async-exit0-catch-exitcode1.test.js': `'use strict';\n(async () => { await null; process.exit(0); })().catch((err) => { console.error(err); process.exitCode = 1; });\n`,
        'p03-sync-exit0-caught-exit2.test.js': `'use strict';\ntry { process.exit(0); } catch { process.exit(2); }\n`,
        'p04-finally-exit1.test.js': `'use strict';\n(async () => { try { await null; process.exit(0); } finally { process.exit(1); } })();\n`,
        'p05-catch-throws.test.js': `'use strict';\n(async () => { await null; process.exit(0); })().catch(() => { throw new Error('P05_AFTER_EXIT'); });\n`,
        'p06-catch-timer-sets-code.test.js': `'use strict';\n(async () => { await null; process.exit(0); })().catch(() => { setTimeout(() => { process.exitCode = 1; }, 0); });\n`,
        'p07-exit3-catch-exit0.test.js': `'use strict';\n(async () => { await null; process.exit(3); })().catch((err) => { console.error('P07_AFTER_EXIT', err); process.exit(0); });\n`,
        'p08-exit-listener-sees-first.test.js': `'use strict';\nprocess.on('exit', (code) => { if (code !== 0) process.exitCode = 8; });\n(async () => { await null; process.exit(0); })().catch(() => process.exit(1));\n`,
        'p09-exitcode-then-exit-noarg.test.js': `'use strict';\nprocess.exitCode = 5;\n(async () => { await null; process.exit(); })().catch(() => { process.exitCode = 0; process.exit(0); });\n`,
        'p10-healthy.test.js': `'use strict';\nconsole.log('P10_HEALTHY');\n`,
    }, {
        'p01-async-exit0-catch-exit1.test.js': 0,
        'p02-async-exit0-catch-exitcode1.test.js': 0,
        'p03-sync-exit0-caught-exit2.test.js': 0,
        'p04-finally-exit1.test.js': 0,
        'p05-catch-throws.test.js': 0,
        'p06-catch-timer-sets-code.test.js': 0,
        'p07-exit3-catch-exit0.test.js': 3,
        'p08-exit-listener-sees-first.test.js': 0,
        'p09-exitcode-then-exit-noarg.test.js': 5,
        'p10-healthy.test.js': 0,
    });
    assert.match(r.output, /8\/10 test files passed/);
    for (const after of ['ExitSignal', 'P05_AFTER_EXIT', 'P07_AFTER_EXIT']) assert.ok(!r.output.includes(after), `${after} is output from after process.exit\n${r.output}`);
}

// (8) A listener that an exit listener's queued work (a promise job, an I/O callback) or an ended file's own
// late callback registers on process never runs in that file's own process: Node has already emitted
// 'exit'. On 93e28e21 it stayed registered after A's listener cleanup and B's finalizer ran it (exit 9).
{
    const late = "process.on('exit', () => { process.exitCode = 9; }); process.prependListener('exit', () => { process.exitCode = 9; }); process.once('beforeExit', () => { throw new Error('LATE_BEFORE_EXIT'); });";
    const files = {
        'l1-explicit-listener-promise-registers.test.js': `'use strict';\nprocess.on('exit', () => { Promise.resolve().then(() => { ${late} }); });\nprocess.exit(0);\n`,
        'l2-healthy.test.js': `'use strict';\nconsole.log('L2_HEALTHY');\n`,
        'l3-natural-listener-promise-registers.test.js': `'use strict';\nprocess.on('exit', () => { Promise.resolve().then(() => { ${late} }); });\n`,
        'l4-healthy.test.js': `'use strict';\nconsole.log('L4_HEALTHY');\n`,
        'l5-explicit-listener-io-registers.test.js': `'use strict';\nprocess.on('exit', () => { require('node:fs').stat(__filename, () => { ${late} }); });\nprocess.exit(0);\n`,
        'l6-waits.test.js': `'use strict';\nsetTimeout(() => console.log('L6_DONE'), 40);\n`,
        'l7-ended-file-io-registers.test.js': `'use strict';\nrequire('node:fs').promises.stat(__filename).then(() => { ${late} });\nprocess.exit(0);\n`,
        'l8-waits.test.js': `'use strict';\nsetTimeout(() => console.log('L8_DONE'), 40);\n`,
    };
    const r = assertMatchesNode('late listener registration stays with its file', files, Object.fromEntries(Object.keys(files).map((file) => [file, 0])));
    assert.match(r.output, /8\/8 test files passed/);
    assert.ok(!r.output.includes('LATE_BEFORE_EXIT'), r.output);
}

// (9) A caught process.exit still ends the file at once, as in Node, even when a referenced timer, server
// or async continuation would keep the loop alive (so beforeExit never comes). On 93e28e21 the catch
// swallowed the worker's exit signal and the file ran into the parent's timeout.
{
    const started = Date.now();
    const r = assertMatchesNode('a caught process.exit still ends the file', {
        'q1-caught-exit0-interval.test.js': `'use strict';\nsetInterval(() => {}, 1000);\ntry { process.exit(0); } catch {}\n`,
        'q2-async-caught-exit3-interval.test.js': `'use strict';\nsetInterval(() => {}, 1000);\n(async () => { await null; try { process.exit(3); } catch {} })();\n`,
        'q3-caught-exit0-server.test.js': `'use strict';\nrequire('node:net').createServer().listen(0, () => { try { process.exit(0); } catch {} console.log('Q3_AFTER_EXIT'); });\n`,
        'q4-healthy.test.js': `'use strict';\nconsole.log('Q4_HEALTHY');\n`,
    }, {
        'q1-caught-exit0-interval.test.js': 0,
        'q2-async-caught-exit3-interval.test.js': 3,
        'q3-caught-exit0-server.test.js': 0,
        'q4-healthy.test.js': 0,
    });
    assert.match(r.output, /3\/4 test files passed/);
    assert.ok(!r.output.includes('timed out'), r.output);
    assert.ok(!r.output.includes('Q3_AFTER_EXIT'), r.output);
    assert.ok(Date.now() - started < 50_000, `caught exits took ${Date.now() - started}ms`);
}

// (10) Two eligible files really share one worker process and the shared PGlite baseline: the second boot
// runs in the same PID as the first and sees none of the first file's rows. The one-process-per-file
// runner on main gives every file a fresh PID, so this fails there.
{
    // Written line by line (not one string of \n escapes) so suites-run.test.js sees `const t = suite(` and
    // `t.run(` here as in any real file: the escaped form hid both and failed it ("builds a suite and never runs it").
    const probe = (name, body) => [
        "'use strict';",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const { boot, suite } = require('./helpers');",
        `const t = suite('${name}');`,
        `t.test('${name}', async () => {`,
        '    const h = await boot();',
        '    try {',
        "        const count = async (where = '') => Number((await h.db.prepare(`SELECT count(*)::int AS n FROM audit_log ${where}`).get()).n);",
        `        ${body}`,
        '    } finally { await h.stop(); }',
        '});',
        't.run();',
        '',
    ].join('\n');
    const r = runFixtures('pooled workers reuse their process and reset the baseline', {
        'r1-boot-writes.test.js': probe('r1', "const before = await count();\n        await h.db.prepare(\"INSERT INTO audit_log (at, actor, action) VALUES ('2026-12-27', 'system', 'pool.probe')\").run();\n        const after = await count();\n        fs.writeFileSync(path.join(process.env.OV_POOL_PROBE_DIR, 'r1.json'), JSON.stringify({ pid: process.pid, before, after }));"),
        'r2-boot-reads.test.js': probe('r2', "const total = await count();\n        const probes = await count(\"WHERE action = 'pool.probe'\");\n        fs.writeFileSync(path.join(process.env.OV_POOL_PROBE_DIR, 'r2.json'), JSON.stringify({ pid: process.pid, total, probes }));"),
    }, [], { boot: true });
    assert.equal(r.status, 0, r.output);
    assert.match(r.output, /2\/2 test files passed/);
    const { r1, r2 } = r.probes;
    assert.ok(r1 && r2, `both fixtures report\n${r.output}`);
    assert.equal(r1.after, r1.before + 1, 'the first file wrote its row');
    assert.equal(r2.pid, r1.pid, 'the second file ran in the first file\'s worker process');
    assert.equal(r2.probes, 0, 'the first file\'s row is gone on the second boot');
    assert.equal(r2.total, r1.before, 'the second boot starts from the same baseline');
    assert.match(r.output, /pool worker 1: 2 files/);
}

// (11) A pooled file shares its worker with the files after it, and nothing it does at top level is undone:
// a global or a built-in export it replaces there (`globalThis.fetch = offline`), or an environment variable
// it sets or deletes, stays for the rest of the worker's files. stages-matrix.test.js replaced fetch and failed
// strict-schema.test.js after it ("stages-matrix test must not use the network (fetch)"). Such a file owns its
// process (`// ov-test: own-process` as its first line). Globals are not put back by the worker: libraries
// wrap them once per process on purpose (openvibe-sdk/testing unrefs PGlite's alarms through setTimeout).
{
    const { isBuiltin } = require('node:module');
    const OWN = /^\s*\/\/\s*ov-test:\s*own-process\b/;
    const leaks = [];
    for (const name of fs.readdirSync(__dirname).filter((n) => n.endsWith('.test.js')).sort()) {
        const source = fs.readFileSync(path.join(__dirname, name), 'utf8');
        if (OWN.test(source)) continue;
        const shared = new Set(['globalThis', 'global']);
        for (const m of source.matchAll(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/gm)) {
            if (isBuiltin(m[2])) shared.add(m[1]);
        }
        const found = [];
        for (const m of source.matchAll(/^([A-Za-z_$][\w$]*)((?:\.[A-Za-z_$][\w$]*)+)\s*=(?!=)/gm)) {
            if (shared.has(m[1]) || (m[1] === 'process' && m[2].startsWith('.env.'))) found.push(`${m[1]}${m[2]}`);
        }
        for (const m of source.matchAll(/^delete\s+(process\.env\.[A-Za-z_$][\w$]*|(?:globalThis|global)\.[A-Za-z_$][\w$]*)/gm)) found.push(`delete ${m[1]}`);
        if (found.length) leaks.push(`${name}: ${found.join(', ')}`);
    }
    assert.deepEqual(leaks, [], `pooled files change process-wide state at top level; mark them // ov-test: own-process:\n${leaks.join('\n')}`);
}

console.log('worker-pool: beforeExit drains, exit-listener work ownership, late listeners, caught exits, worker reuse and baseline reset match stock Node; no pooled file leaves globals or env behind');
