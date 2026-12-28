'use strict';
/**
 * A long-lived test worker for test/run.js: one process loads the seeded PGlite baseline once and then
 * runs test files one after another with the baseline reset by test/helpers.js on every boot.
 * Results and captured output go to the parent over IPC; process.exit() inside a file ends only that file.
 */
const path = require('path');
const Module = require('module');
const { AsyncLocalStorage, createHook } = require('async_hooks');
const { clearTimeout: nativeClearTimeout, clearImmediate: nativeClearImmediate } = require('timers');
const { StringDecoder } = require('string_decoder');

const HELPERS = path.join(__dirname, 'helpers.js');
const realExit = process.exit.bind(process);
const realStdoutWrite = process.stdout.write.bind(process.stdout);
const realStderrWrite = process.stderr.write.bind(process.stderr);
const realArgv = process.argv.slice();
const origLoad = Module._load;

// test/helpers.js registers a beforeExit close for the shared baseline. In a long-lived worker the
// worker closes it once on shutdown instead, so the baseline stays loaded across files.
process._ovAiBaselineHooked = true;
let helpersLoaded = false;
const persistentExitListeners = new Set(process.listeners('exit'));
const FINALIZER_EXIT = Symbol('finalizerExit');
// Marks a promise with the file whose async context created it, so a rejection can be attributed to its file.
const OWNER = Symbol('ovTestFileOwner');
const noop = () => {};

// Thrown by the patched process.exit to unwind the calling file; `run` is the file that asked to exit.
class ExitSignal {
    constructor(run) { this.run = run; }
}

let capture = '';
let current = null;
let patchedExit = null;
let shuttingDown = false;
const fileContext = new AsyncLocalStorage();
let finishShutdown = null;
let captureDecoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];

// Files that call suite().run() end in process.exit (intercepted below), so handles they leave behind
// survive into the next file in this worker; a later file that ends by draining the event loop (no
// process.exit) would then wait forever. Between files, close everything the finished file created:
// timers (async_hooks sees native ones too) and active handles (servers, sockets, child processes).
const baselineHandles = new Set(typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : []);
const trackedTimeouts = new Set();
const trackedImmediates = new Set();

// A file's run moves through phases: 'running', then 'finalizing' while its exit listeners run, then 'ended'.
// In its own process a file's exit listeners are the last code it runs: whatever they queue (timers,
// immediates, ticks, promise jobs, I/O callbacks) never runs. Here it would run later, beside the next
// file, so work owned by an ended file is neutralised or kept from touching the next file's result.
function ended(run) {
    return !!run && run.phase === 'ended';
}

// While callbacks of an ended file run (its ticks, promise jobs, I/O callbacks or those its exit listeners
// queued), any process.exitCode they set is put back afterwards, so it cannot become the next file's exit
// status. Enabled once the first file has ended (until then no callback can belong to an ended file).
const staleExitCodes = new Map();
const staleGuard = createHook({
    before(asyncId) {
        try {
            if (ended(fileContext.getStore())) staleExitCodes.set(asyncId, process.exitCode);
        } catch { /* never throw from a hook */ }
    },
    after(asyncId) {
        if (!staleExitCodes.has(asyncId)) return;
        const saved = staleExitCodes.get(asyncId);
        staleExitCodes.delete(asyncId);
        try { process.exitCode = saved; } catch { /* never throw from a hook */ }
    },
});
let staleGuardEnabled = false;

createHook({
    init(_asyncId, type, _triggerAsyncId, resource) {
        if (!resource) return;
        const owner = fileContext.getStore();
        if (type === 'PROMISE') {
            if (owner) {
                try { resource[OWNER] = owner; } catch { /* frozen */ }
            }
        }
        if (owner && owner.finalizer) {
            // Queued by an exit listener: in the file's own process this never runs.
            try {
                if (type === 'Timeout') {
                    resource._onTimeout = noop;
                    resource._repeat = null;
                    resource.unref();
                } else if (type === 'Immediate') {
                    resource._onImmediate = noop;
                }
            } catch { /* not a timer we know */ }
            return;
        }
        if (!current) return;
        if (type === 'Timeout') trackedTimeouts.add(resource);
        else if (type === 'Immediate') trackedImmediates.add(resource);
    },
}).enable();

// A process listener registered by an exit listener, or by any callback of an ended file (a promise job
// or I/O callback its exit listener queued), never runs in that file's own process: Node emits 'exit' once,
// to the listeners it had then, and the process is gone. Here it would stay registered and run for the
// next file (an 'exit' listener setting process.exitCode would fail a healthy file), so it is not added.
function inertListenerRegistration() {
    const store = fileContext.getStore();
    return !!store && (store.finalizer === true || ended(store));
}
for (const method of ['on', 'addListener', 'prependListener', 'once', 'prependOnceListener']) {
    const native = process[method];
    process[method] = function registerListener(...args) {
        if (inertListenerRegistration()) return this;
        return native.apply(this, args);
    };
}

// A queueMicrotask callback that throws reaches uncaughtException after its async context was left, so
// remember whose callback it was: its error must be attributed like any other callback's.
let lastMicrotaskThrow = null;
const nativeQueueMicrotask = globalThis.queueMicrotask;
globalThis.queueMicrotask = function queueMicrotask(callback) {
    const store = fileContext.getStore();
    if (!store || typeof callback !== 'function') return nativeQueueMicrotask(callback);
    return nativeQueueMicrotask(() => {
        try {
            callback();
        } catch (err) {
            lastMicrotaskThrow = { err, store };
            throw err;
        }
    });
};

function cleanupResources() {
    for (const timer of trackedTimeouts) {
        try { nativeClearTimeout(timer); } catch { /* already gone */ }
    }
    trackedTimeouts.clear();
    for (const im of trackedImmediates) {
        try { nativeClearImmediate(im); } catch { /* already gone */ }
    }
    trackedImmediates.clear();
    if (typeof process._getActiveHandles !== 'function') return;
    for (const handle of process._getActiveHandles()) {
        if (!handle || baselineHandles.has(handle)) continue;
        if (handle === process.channel || handle === process.stdout || handle === process.stderr || handle === process.stdin) continue;
        try {
            if (typeof handle.on === 'function') handle.on('error', () => {});
            if (typeof handle.close === 'function') handle.close();
            else if (typeof handle.destroy === 'function') handle.destroy();
            else if (typeof handle.kill === 'function') handle.kill('SIGKILL');
            else if (typeof handle.unref === 'function') handle.unref();
        } catch { /* already closed */ }
    }
}

function resetCaptureDecoders() {
    captureDecoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
}

function captureWrite(which, chunk, encoding, cb) {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    const store = fileContext.getStore();
    // An ended file's output, or the running file's after its process.exit, is never written in its own process.
    if (ended(store) || (store && store === current && store.exitRequested)) {
        if (typeof cb === 'function') process.nextTick(cb);
        return true;
    }
    try {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : Buffer.from(chunk);
        capture += captureDecoders[which].write(buf);
    } catch { capture += String(chunk); }
    if (typeof cb === 'function') process.nextTick(cb);
    return true;
}
process.stdout.write = (chunk, encoding, cb) => captureWrite(0, chunk, encoding, cb);
process.stderr.write = (chunk, encoding, cb) => captureWrite(1, chunk, encoding, cb);

function patchExit() {
    if (!patchedExit) {
        patchedExit = function exit(code) {
            const owner = fileContext.getStore();
            // A callback of a file that already ended never runs in that file's own process: unwind it
            // without touching the running file.
            if (ended(owner)) throw new ExitSignal(owner);
            if (!current) return realExit.apply(process, arguments);
            // Node's process.exit never returns, so its first call fixes the file's status. Here the unwind
            // reaches the file's own catch and finally blocks (`.catch((e) => { console.error(e);
            // process.exit(1); })` after a suite's process.exit(0)): a later call only unwinds again.
            if (current.exitRequested) throw new ExitSignal(current);
            // As Node's process.exit: an argument becomes process.exitCode (validated by its setter).
            if (arguments.length !== 0) process.exitCode = code;
            const run = current;
            run.exitRequested = true;
            run.exitStatus = process.exitCode;
            // Node's process.exit ends the process here, whatever the caller does next. The unwind below
            // normally reaches the message handler or uncaughtException/unhandledRejection, but a file can
            // catch it (`try { process.exit(0); } catch {}`) and, with a referenced timer still running, never
            // drain to beforeExit either: end the file once the current callback and its microtasks are done.
            fileContext.exit(() => process.nextTick(() => { if (current === run) finish('explicit'); }));
            throw new ExitSignal(run);
        };
    }
    process.exit = patchedExit;
}

// A helper load must see the real process.exit: test/helpers.js captures it as nativeProcessExit, and
// when it is still equal to process.exit its suite runner would close the shared baseline after each file.
Module._load = function load(request, parent, isMain) {
    if (!helpersLoaded) {
        let resolved = null;
        try { resolved = Module._resolveFilename(request, parent, isMain); } catch { /* let the real load report */ }
        if (resolved === HELPERS) {
            const saved = process.exit;
            const beforeExitListeners = new Set(process.listeners('exit'));
            process.exit = realExit;
            try {
                const mod = origLoad.apply(this, arguments);
                for (const listener of process.listeners('exit')) {
                    if (!beforeExitListeners.has(listener)) persistentExitListeners.add(listener);
                }
                helpersLoaded = true;
                return mod;
            } finally {
                process.exit = saved;
            }
        }
    }
    return origLoad.apply(this, arguments);
};

function send(msg, cb) {
    if (typeof process.send !== 'function' || !process.connected) {
        if (typeof cb === 'function') cb();
        return;
    }
    process.send(msg, () => { if (typeof cb === 'function') cb(); });
}

async function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    process.exit = realExit;
    process.stdout.write = realStdoutWrite;
    process.stderr.write = realStderrWrite;
    let teardownError = null;
    try {
        if (helpersLoaded) await require('./helpers').closeSharedDatabase();
    } catch (err) {
        teardownError = err && err.stack ? err.stack : String(err);
        try { realStderrWrite(`shared database close failed: ${teardownError}\n`); } catch { /* ignore */ }
    }
    const finalCode = teardownError ? 1 : code;
    let exited = false;
    let fallback = null;
    const exitNow = () => {
        if (exited) return;
        exited = true;
        if (fallback) clearTimeout(fallback);
        realExit(finalCode);
    };
    finishShutdown = exitNow;
    // Wait for the parent to acknowledge the teardown result before leaving, so its diagnostics and
    // failure status are never lost to an IPC/exit race. The fallback still lets a disconnected worker go.
    fallback = setTimeout(exitNow, 5000);
    try {
        if (typeof process.send === 'function' && process.connected) {
            process.send({ type: 'teardown', ok: !teardownError, error: teardownError, code: finalCode }, (err) => { if (err) exitNow(); });
        } else exitNow();
    } catch { exitNow(); }
}

// Node's process exit, for a file: emit 'exit' to the listeners in order, with the same argument for all,
// while process._exiting is set (process.nextTick is a no-op then). A listener that calls process.exit ends
// it there with process.exitCode (an argument sets it); one that throws ends it too (later listeners never
// run) and the status is process.exitCode if set, else 1. On a natural exit Node then runs the microtasks
// the listeners left (and reports their rejections), where process.exit or a throw end it the same way;
// on an explicit or error exit nothing they queued runs. `kind` is how the file ended: 'natural' (loop
// drained), 'explicit' (process.exit) or 'error' (uncaught). The listeners run in their own async context,
// so what they queue is known: anything Node would never run is neutralised or kept from the next file.
function finalizerEnded(finalizer, outcome, err) {
    if (err !== undefined && err !== FINALIZER_EXIT) finalizer.diagnostics += `\n${err && err.stack ? err.stack : String(err)}\n`;
    if (finalizer.outcome) return;
    finalizer.outcome = outcome;
    finalizer.code = outcome === 'nested' ? (process.exitCode || 0) : (process.exitCode ?? 1);
}

function runExitFinalizers(kind, run) {
    const fallback = kind === 'error' ? 1 : 0;
    if (kind === 'error') process.exitCode = 1;
    const arg = kind === 'explicit' ? (process.exitCode || 0) : (process.exitCode ?? fallback);
    const finalizer = { run, finalizer: true, phase: 'finalizing', outcome: null, code: 0, diagnostics: '' };
    const savedExit = process.exit;
    process.exit = function finalizerExit(requested) {
        if (!finalizer.outcome && arguments.length !== 0) process.exitCode = requested;
        finalizerEnded(finalizer, 'nested');
        throw FINALIZER_EXIT;
    };
    const listeners = process.listeners('exit').slice();
    try { process._exiting = true; } catch { /* older Node */ }
    try {
        fileContext.run(finalizer, () => {
            for (const listener of listeners) {
                try {
                    listener.call(process, arg);
                } catch (err) {
                    finalizerEnded(finalizer, 'threw', err);
                    break;
                }
            }
            if (kind === 'natural' && !finalizer.outcome && typeof process._tickCallback === 'function') process._tickCallback();
        });
    } finally {
        process.exit = savedExit;
        try { process._exiting = false; } catch { /* older Node */ }
        finalizer.phase = 'ended';
    }
    for (const listener of listeners) {
        if (!persistentExitListeners.has(listener)) process.removeListener('exit', listener);
    }
    let code = finalizer.code;
    if (!finalizer.outcome) code = kind === 'explicit' ? (process.exitCode || 0) : (process.exitCode ?? fallback);
    return { diagnostics: finalizer.diagnostics, code: Number(code) || 0 };
}

function removeFileBeforeExitListeners() {
    for (const listener of process.listeners('beforeExit')) {
        if (!persistentBeforeExitListeners.has(listener)) process.removeListener('beforeExit', listener);
    }
}

function finish(kind, extra = '') {
    if (!current) return;
    const run = current;
    // A file that called process.exit ended by that call, with the status it had then: what its code did
    // after it (set process.exitCode, threw, caught the ExitSignal and drained) never runs in its own process.
    if (run.exitRequested) {
        kind = 'explicit';
        extra = '';
        process.exitCode = run.exitStatus;
    }
    run.phase = 'finalizing';
    current = null;
    if (extra) capture += extra;
    process.argv = realArgv.slice();
    const finals = runExitFinalizers(kind, run);
    run.phase = 'ended';
    if (!staleGuardEnabled) { staleGuardEnabled = true; staleGuard.enable(); }
    cleanupResources();
    removeFileBeforeExitListeners();
    if (finals.diagnostics) capture += finals.diagnostics;
    const exitCode = finals.code;
    capture += captureDecoders[0].end() + captureDecoders[1].end();
    resetCaptureDecoders();
    const output = capture;
    capture = '';
    process.exitCode = undefined;
    if (process.channel && typeof process.channel.ref === 'function') process.channel.ref();
    const usage = typeof process.resourceUsage === 'function' ? process.resourceUsage() : null;
    const rssBytes = process.memoryUsage().rss;
    const peakRssKb = usage && Number(usage.maxRSS) > 0 ? Number(usage.maxRSS) : Math.round(rssBytes / 1024);
    // The report and a retiring worker's teardown belong to no file: run them outside every file's context.
    fileContext.exit(() => {
        send({ type: 'result', id: run.id, file: run.file, code: exitCode, output, rssBytes, peakRssKb }, () => {
            // A failed file retires its worker; the parent starts a fresh one for the remaining files.
            if (exitCode !== 0) shutdown(1);
        });
    });
}

function hasPendingReferencedResources() {
    for (const timer of trackedTimeouts) {
        try {
            if (timer._destroyed === true) continue;
            if (typeof timer.hasRef !== 'function' || timer.hasRef()) return true;
        } catch { /* already gone */ }
    }
    for (const im of trackedImmediates) {
        try {
            if (im._destroyed === true) continue;
            if (typeof im.hasRef !== 'function' || im.hasRef()) return true;
        } catch { /* already gone */ }
    }
    if (typeof process._getActiveRequests === 'function') {
        for (const request of process._getActiveRequests()) {
            if (request) return true;
        }
    }
    if (typeof process._getActiveHandles === 'function') {
        for (const handle of process._getActiveHandles()) {
            if (!handle || baselineHandles.has(handle)) continue;
            if (handle === process.channel || handle === process.stdout || handle === process.stderr || handle === process.stdin) continue;
            try {
                if (typeof handle.hasRef === 'function' && !handle.hasRef()) continue;
            } catch { /* already gone */ }
            return true;
        }
    }
    return false;
}

// A file ends naturally where its own process would: Node emits beforeExit when the loop is empty, runs
// the tick queue and microtasks the listeners left, and only then asks whether the loop is alive; if it
// is (a timer, immediate, request or handle), it runs that work and emits beforeExit again when the loop
// empties. Decide at exactly that point, inside the emit, before any of that work can run and finish
// unseen: a later probe (an immediate) let fast work run first and skipped the next beforeExit.
const nativeEmit = process.emit;
process.emit = function emit(event) {
    if (event !== 'beforeExit' || !current || shuttingDown) return nativeEmit.apply(this, arguments);
    const run = current;
    const result = nativeEmit.apply(this, arguments);
    if (current === run && typeof process._tickCallback === 'function') process._tickCallback();
    if (current === run && !hasPendingReferencedResources()) finish('natural');
    return result;
};
const persistentBeforeExitListeners = new Set(process.listeners('beforeExit'));

function handledProcessError(reason, label, promise) {
    if (reason instanceof ExitSignal) {
        if (current && reason.run === current) finish('explicit');
        return;
    }
    const marked = promise && typeof promise === 'object' ? promise[OWNER] : undefined;
    const thrown = lastMicrotaskThrow && lastMicrotaskThrow.err === reason ? lastMicrotaskThrow.store : undefined;
    lastMicrotaskThrow = null;
    const store = marked || thrown || fileContext.getStore();
    // A throw or rejection in the microtasks a natural exit's listeners left ends that exit, as in Node.
    if (store && store.finalizer && store.phase === 'finalizing') {
        finalizerEnded(store, 'threw', reason);
        return;
    }
    if (reason === FINALIZER_EXIT) return;
    const owner = store && store.finalizer ? store.run : store;
    // An error whose async context belongs to an earlier (already finished) file, or to its exit
    // listeners, must not fail the next file: in its own process that file would already have exited.
    if (owner && owner !== current) return;
    if (current) {
        finish('error', `\n${reason && reason.stack ? reason.stack : String(reason)}\n`);
        return;
    }
    try { realStderrWrite(`${label} outside a test: ${reason && reason.stack ? reason.stack : String(reason)}\n`); } catch { /* ignore */ }
    realExit(1);
}

process.on('unhandledRejection', (reason, promise) => handledProcessError(reason, 'unhandled rejection', promise));
process.on('uncaughtException', (err) => handledProcessError(err, 'uncaught exception'));

process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'teardown-ack') { if (finishShutdown) finishShutdown(); return; }
    if (msg.type === 'shutdown') { shutdown(0); return; }
    if (msg.type !== 'run') return;
    if (current) { finish('error', '\n[worker] overlapping run request\n'); return; }
    const run = { id: msg.id, file: msg.file, phase: 'running', exitRequested: false };
    current = run;
    capture = '';
    resetCaptureDecoders();
    // As in a fresh process, process.exitCode starts unset (an exit listener that throws then exits 1).
    process.exitCode = undefined;
    process.argv = [process.execPath, path.join(__dirname, msg.file)];
    patchExit();
    if (process.channel && typeof process.channel.unref === 'function') process.channel.unref();
    try {
        const file = require.resolve(path.join(__dirname, msg.file));
        delete require.cache[file];
        fileContext.run(run, () => { require(file); });
    } catch (err) {
        if (err instanceof ExitSignal) {
            if (err.run === run) finish('explicit');
            return;
        }
        finish('error', `\n${err && err.stack ? err.stack : String(err)}\n`);
    }
});
