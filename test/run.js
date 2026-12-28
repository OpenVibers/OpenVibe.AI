#!/usr/bin/env node
/**
 * Runs every test in test/ — the files named *.test.js — in a small pool of long-lived worker
 * processes (min(4, cores/2), or AI_TEST_WORKERS), each loading the seeded PGlite baseline once and
 * resetting it for every file; a worker recycles after 8 files or at 1.2 GB RSS, whichever is first.
 * A file that must own its process (env it does not restore, globals, timers left running) opts out
 * with `// ov-test: own-process` as its first line and runs in a fresh child.
 * PostgreSQL (npm run test:pg) uses the same pool; every boot owns its own schema.
 *
 *   npm test                     # everything
 *   npm test -- quota cache      # only files whose name contains one of the words
 *   npm test -- --strict         # a skipped test fails the run too
 *   npm test -- --allow-empty    # exit 0 when no file matches (or OV_TEST_ALLOW_EMPTY=1)
 *   OV_TEST_PARALLEL=2 npm test  # choose the number of pooled workers (default min(4, cores/2))
 *   AI_TEST_WORKERS=2 npm test   # same when OV_TEST_PARALLEL is unset
 *   AI_TEST_WORKER_FILES=8       # recycle a worker after this many files
 *   AI_TEST_WORKER_RSS_MB=1229   # ... or when its peak RSS reaches this many MB (default 1.2 GiB)
 *   AI_TEST_REVERSE=1 npm test   # reverse the file order (isolation proof)
 *
 * A test that cannot run something here prints `<label>: skipped (<why>)`: that file is listed with
 * ○ and not counted as passed (openvibe-shared/test-runner's skip convention).
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, fork } = require('child_process');
const { StringDecoder } = require('string_decoder');
const { skipsIn } = require('openvibe-shared/test-runner');

const DIR = __dirname;
const CWD = path.join(DIR, '..');
const WORKER = path.join(DIR, 'run-worker.js');
const TIMEOUT_SCALE = Math.min(10, Math.max(1, Number(process.env.OV_TEST_TIMEOUT_SCALE) || 1));
const TIMEOUT_MS = Math.round(180000 * TIMEOUT_SCALE);
const PAD = 32;
const MAX_WORKER_FILES = Math.max(1, parseInt(process.env.AI_TEST_WORKER_FILES, 10) || 8);
const MAX_WORKER_RSS_MB = Math.max(1, Number(process.env.AI_TEST_WORKER_RSS_MB) || 1.2 * 1024);
const MAX_WORKER_RSS_BYTES = MAX_WORKER_RSS_MB * 1024 * 1024;
const OWN_PROCESS = /^\s*\/\/\s*ov-test:\s*own-process\b/;

function ownProcess(file) {
    try {
        return OWN_PROCESS.test(fs.readFileSync(path.join(DIR, file), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0]);
    } catch {
        return false;
    }
}

function makeResult(file, code, output, ms) {
    const ok = code === 0;
    const skips = ok ? skipsIn(output) : [];
    return { file, ok, state: !ok ? 'fail' : skips.length ? 'skip' : 'pass', skips, code, ms, output };
}

function runStandalone(file) {
    return new Promise((resolve) => {
        const started = Date.now();
        const child = spawn(process.execPath, [path.join(DIR, file)], {
            cwd: CWD, env: { ...process.env, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        const outDec = new StringDecoder('utf8');
        const errDec = new StringDecoder('utf8');
        let flushed = false;
        const flush = () => {
            if (flushed) return;
            flushed = true;
            output += outDec.end() + errDec.end();
        };
        child.stdout.on('data', (d) => { output += outDec.write(d); });
        child.stderr.on('data', (d) => { output += errDec.write(d); });
        const timer = setTimeout(() => {
            flush();
            output += `\n[run] timed out after ${TIMEOUT_MS}ms`;
            try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }, TIMEOUT_MS);
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            flush();
            resolve(makeResult(file, code === 0 ? 0 : (code ?? signal ?? 1), output, Date.now() - started));
        });
        child.on('error', (err) => {
            clearTimeout(timer);
            flush();
            resolve(makeResult(file, 1, `${output}\n${err && err.stack ? err.stack : err}\n`, Date.now() - started));
        });
    });
}

const workerReports = [];
const teardownFailures = [];
let nextWorkerId = 0;
function reportWorker(worker) {
    if (!worker || !worker._stats || worker._stats.reported || !worker._stats.files) return;
    worker._stats.reported = true;
    workerReports.push(worker._stats);
}

function makeSlot() {
    return { worker: null, pending: null, raw: '', closing: null };
}

function retireSlotWorker(slot, worker) {
    if (slot.worker === worker) slot.worker = null;
}

function shutdownWorker(worker) {
    if (!worker) return Promise.resolve({ ok: true });
    if (worker._shutdownPromise) return worker._shutdownPromise;
    worker._shutdownPromise = new Promise((resolve) => {
        let done = false;
        let timedOut = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            reportWorker(worker);
            try {
                const flushed = (worker._stdoutDecoder ? worker._stdoutDecoder.end() : '') + (worker._stderrDecoder ? worker._stderrDecoder.end() : '');
                if (flushed) worker._stderrTail = (worker._stderrTail + flushed).slice(-8192);
            } catch { /* decoders gone */ }
            const t = worker._teardown;
            let ok = true;
            let error = null;
            if (timedOut) {
                ok = false;
                error = 'worker teardown timed out after 10000ms';
            } else if (!t) {
                ok = false;
                error = `worker exited without teardown confirmation (code ${worker.exitCode}, signal ${worker.signalCode})`;
            } else if (t.ok === false) {
                ok = false;
                error = t.error || 'shared database teardown failed';
            }
            if (!ok) {
                const output = String(worker._stderrTail || '').trim();
                teardownFailures.push({ id: worker._stats.id, timedOut, error, output: output && !error.includes(output) ? output : '' });
            }
            resolve({ ok, error });
        };
        const timer = setTimeout(() => {
            timedOut = true;
            try { worker.kill('SIGKILL'); } catch { /* gone */ }
            finish();
        }, 10_000);
        if (timer.unref) timer.unref();
        if (worker.exitCode !== null || worker.signalCode !== null) {
            finish();
            return;
        }
        worker.once('exit', finish);
        try {
            worker.send({ type: 'shutdown' }, (err) => {
                if (!err) return;
                try { worker.kill('SIGKILL'); } catch { /* gone */ }
                finish();
            });
        } catch {
            try { worker.kill('SIGKILL'); } catch { /* gone */ }
            finish();
        }
    });
    return worker._shutdownPromise;
}

function ensureWorker(slot) {
    if (slot.worker && slot.worker.exitCode === null && slot.worker.signalCode === null) return slot.worker;
    if (slot.worker) { const dead = slot.worker; slot.worker = null; reportWorker(dead); }
    const child = fork(WORKER, [], {
        cwd: CWD, env: { ...process.env, NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child._stats = { id: ++nextWorkerId, files: 0, peakRssKb: 0, reported: false };
    slot.worker = child;
    child._stderrTail = '';
    child._stdoutDecoder = new StringDecoder('utf8');
    child._stderrDecoder = new StringDecoder('utf8');
    child.stdout.on('data', (d) => {
        const text = child._stdoutDecoder.write(d);
        if (slot.pending && slot.pending.worker === child) slot.raw += text;
    });
    child.stderr.on('data', (d) => {
        const text = child._stderrDecoder.write(d);
        if (slot.pending && slot.pending.worker === child) slot.raw += text;
        child._stderrTail = (child._stderrTail + text).slice(-8192);
    });
    child.on('message', (msg) => {
        if (msg && msg.type === 'teardown') {
            child._teardown = { ok: msg.ok !== false, error: msg.error || null, code: Number(msg.code) || 0 };
            try { child.send({ type: 'teardown-ack' }); } catch { /* gone */ }
            return;
        }
        const pending = slot.pending;
        if (!pending || pending.worker !== child || !msg || msg.type !== 'result' || msg.id !== pending.id) return;
        const output = `${msg.output == null ? '' : msg.output}${slot.raw}`;
        child._stderrTail = '';
        const code = Number(msg.code) || 0;
        const stats = child._stats;
        stats.files += 1;
        const reportedKb = Number(msg.peakRssKb) || Math.round((Number(msg.rssBytes) || 0) / 1024);
        stats.peakRssKb = Math.max(stats.peakRssKb, reportedKb);
        const rss = Number(msg.rssBytes) || reportedKb * 1024;
        const recycle = code === 0 && (stats.files >= MAX_WORKER_FILES || rss >= MAX_WORKER_RSS_BYTES || reportedKb * 1024 >= MAX_WORKER_RSS_BYTES);
        if (code !== 0 || recycle) {
            retireSlotWorker(slot, child);
            slot.closing = shutdownWorker(child);
        }
        pending.finish(makeResult(pending.file, code, output, Date.now() - pending.started));
    });
    child.on('exit', (code, signal) => {
        reportWorker(child);
        retireSlotWorker(slot, child);
        const pending = slot.pending;
        if (!pending || pending.worker !== child) return;
        const output = `${slot.raw}\n[run] worker exited before reporting (code ${code}, signal ${signal})\n`;
        pending.finish(makeResult(pending.file, code === 0 ? 1 : (code ?? signal ?? 1), output, Date.now() - pending.started));
    });
    child.on('error', (err) => {
        reportWorker(child);
        retireSlotWorker(slot, child);
        const pending = slot.pending;
        if (pending && pending.worker === child) pending.finish(makeResult(pending.file, 1, `${slot.raw}\n${err && err.stack ? err.stack : err}\n`, Date.now() - pending.started));
    });
    return child;
}

let nextId = 0;
function runPooled(slot, file) {
    return new Promise((resolve) => {
        const worker = ensureWorker(slot);
        const started = Date.now();
        const id = ++nextId;
        let timer = null;
        const pending = {
            id, file, started, worker,
            finish(result) {
                if (timer) clearTimeout(timer);
                if (slot.pending === pending) { slot.pending = null; slot.raw = ''; }
                resolve(result);
            },
        };
        slot.pending = pending;
        slot.raw = '';
        timer = setTimeout(() => {
            const output = `${slot.raw}\n[run] timed out after ${TIMEOUT_MS}ms\n`;
            retireSlotWorker(slot, worker);
            pending.finish(makeResult(file, 1, output, Date.now() - started));
            try { worker.kill('SIGKILL'); } catch { /* already gone */ }
        }, TIMEOUT_MS);
        try {
            worker.send({ type: 'run', id, file }, (err) => {
                if (!err) return;
                const output = `${slot.raw}\n[run] could not send ${file} to worker: ${err.message || err}\n`;
                retireSlotWorker(slot, worker);
                pending.finish(makeResult(file, 1, output, Date.now() - started));
                try { worker.kill('SIGKILL'); } catch { /* already gone */ }
            });
        } catch (err) {
            const output = `${slot.raw}\n[run] could not send ${file} to worker: ${err && err.message ? err.message : err}\n`;
            retireSlotWorker(slot, worker);
            pending.finish(makeResult(file, 1, output, Date.now() - started));
        }
    });
}

async function drainClosing(slot) {
    if (!slot.closing) return;
    const closing = slot.closing;
    slot.closing = null;
    await closing;
}

async function run() {
    workerReports.length = 0;
    teardownFailures.length = 0;
    const argv = process.argv.slice(2);
    const strict = argv.includes('--strict') || process.env.OV_TEST_STRICT === '1';
    const allowEmpty = argv.includes('--allow-empty') || process.env.OV_TEST_ALLOW_EMPTY === '1';
    const filters = argv.filter((a) => !a.startsWith('-'));
    const files = fs.readdirSync(DIR).filter((f) => /\.test\.js$/.test(f))
        .filter((f) => !filters.length || filters.some((w) => f.includes(w))).sort();
    if (process.env.AI_TEST_REVERSE === '1') files.reverse();
    if (!files.length) {
        const summary = allowEmpty ? 'no test files matched (allowed)' : 'no test files matched';
        console.log(summary);
        return { results: [], passed: 0, skipped: 0, failed: 0, strict, exitCode: allowEmpty ? 0 : 1, summary };
    }
    const cores = Math.max(1, (os.cpus() || []).length);
    const defaultWorkers = Math.max(1, Math.min(4, Math.floor(cores / 2)));
    const ciWorkers = Math.floor(Number(process.env.OV_TEST_PARALLEL));
    const wantedWorkers = Math.floor(Number(process.env.AI_TEST_WORKERS));
    let targetWorkers = defaultWorkers;
    if (Number.isFinite(ciWorkers) && ciWorkers >= 1) targetWorkers = Math.min(32, ciWorkers);
    else if (Number.isFinite(wantedWorkers) && wantedWorkers >= 1) targetWorkers = wantedWorkers;
    const workers = Math.max(1, Math.min(files.length, targetWorkers));
    const slots = Array.from({ length: workers }, makeSlot);
    const own = files.filter(ownProcess);
    const queue = files.filter((f) => !ownProcess(f));
    const ownQueue = own.slice();
    const results = [];
    const printResult = (r) => {
        const mark = r.state === 'pass' ? '✓' : r.state === 'skip' ? '○' : '✗';
        const note = r.state === 'skip' ? `  SKIPPED${r.skips.length ? ` — ${r.skips.join('; ')}` : ''}` : '';
        console.log(`${mark} ${r.file.padEnd(PAD)} ${String(r.ms).padStart(6)}ms${note}`);
    };
    await Promise.all(slots.map(async (slot) => {
        while (queue.length) {
            const file = queue.shift();
            const result = await runPooled(slot, file);
            await drainClosing(slot);
            results.push(result);
            printResult(result);
        }
    }));
    // Close the pooled workers (and report their peak RSS) before the own-process files start: a fresh
    // standalone child boots its own baseline, and keeping idle pooled workers beside it wastes memory.
    await Promise.all(slots.map(async (slot) => {
        await drainClosing(slot);
        if (slot.worker) {
            const worker = slot.worker;
            slot.worker = null;
            await shutdownWorker(worker);
        }
    }));
    await Promise.all(slots.map(async () => {
        while (ownQueue.length) {
            const file = ownQueue.shift();
            const result = await runStandalone(file);
            results.push(result);
            printResult(result);
        }
    }));
    results.sort((a, b) => a.file.localeCompare(b.file));
    const failed = results.filter((r) => r.state === 'fail');
    const skipped = results.filter((r) => r.state === 'skip');
    for (const r of failed) {
        console.log(`\n── ${r.file} (exit ${r.code}) ──`);
        console.log(r.output.split('\n').slice(-40).join('\n'));
    }
    for (const t of teardownFailures) {
        console.log(`\n── worker ${t.id} teardown (${t.timedOut ? 'timeout' : 'error'}) ──`);
        if (t.error) console.log(String(t.error).split('\n').slice(-40).join('\n'));
        if (t.output) console.log(t.output.split('\n').slice(-40).join('\n'));
    }
    const passed = results.length - failed.length - skipped.length;
    if (workerReports.length) {
        console.log(`pool: ${workerReports.length} worker processes (recycle at ${MAX_WORKER_FILES} files or ${Math.round(MAX_WORKER_RSS_MB)} MB RSS)`);
        for (const w of workerReports) console.log(`pool worker ${w.id}: ${w.files} files, peak RSS ${Math.round(w.peakRssKb / 1024)} MB`);
    }
    let summary = skipped.length
        ? `${passed}/${results.length} test files passed, ${skipped.length} skipped (${skipped.map((r) => `${r.file}: ${r.skips.join('; ')}`).join(' | ')})${strict ? ' — strict: skips fail the run' : ''}`
        : `${passed}/${results.length} test files passed`;
    if (teardownFailures.length) summary += `; ${teardownFailures.length} worker teardown failure${teardownFailures.length === 1 ? '' : 's'}`;
    console.log(`\n${summary}`);
    const exitCode = failed.length || teardownFailures.length || (strict && skipped.length) ? 1 : 0;
    return { results, passed, skipped: skipped.length, failed: failed.length, teardownFailures: teardownFailures.slice(), strict, exitCode, summary, workers };
}

if (require.main === module) {
    run().then((r) => process.exit(r.exitCode), (err) => { console.error(err); process.exit(1); });
}

module.exports = { run, ownProcess };
