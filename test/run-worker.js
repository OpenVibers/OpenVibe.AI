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

class ExitSignal {
    constructor(code) { this.code = code; }
}

let capture = '';
let current = null;
let patchedExit = null;
let shuttingDown = false;
const fileContext = new AsyncLocalStorage();
let finishShutdown = null;
let internalAsyncCreate = false;
let internalCheckHandle = null;
let captureDecoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];

// Files that call suite().run() end in process.exit (intercepted below), so handles they leave behind
// survive into the next file in this worker; a later file that ends by draining the event loop (no
// process.exit) would then wait forever. Between files, close everything the finished file created:
// timers (async_hooks sees native ones too) and active handles (servers, sockets, child processes).
const baselineHandles = new Set(typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : []);
const trackedTimeouts = new Set();
const trackedImmediates = new Set();
createHook({
    init(_asyncId, type, _triggerAsyncId, resource) {
        if (!current || !resource || internalAsyncCreate) return;
        if (type === 'Timeout') trackedTimeouts.add(resource);
        else if (type === 'Immediate') trackedImmediates.add(resource);
    },
}).enable();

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
            const wanted = code === undefined ? (Number.isInteger(process.exitCode) ? process.exitCode : 0) : (Number(code) || 0);
            if (!current) return realExit(wanted);
            if (current.exitRequested === null) current.exitRequested = wanted;
            throw new ExitSignal(current.exitRequested);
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

function runExitFinalizers(code, run) {
    let diagnostics = '';
    let nestedCode = null;
    let exitRequested = false;
    const savedExit = process.exit;
    process.exitCode = code;
    process.exit = function finalizerExit(requested) {
        exitRequested = true;
        nestedCode = requested === undefined
            ? (Number.isInteger(process.exitCode) ? process.exitCode : 0)
            : (Number(requested) || 0);
        process.exitCode = nestedCode;
        throw FINALIZER_EXIT;
    };
    const listeners = process.listeners('exit').slice();
    try {
        fileContext.run(run, () => {
            for (const listener of listeners) {
                try {
                    listener.call(process, code);
                } catch (err) {
                    if (err === FINALIZER_EXIT) break;
                    diagnostics += `\n${err && err.stack ? err.stack : String(err)}\n`;
                }
            }
        });
    } finally {
        process.exit = savedExit;
    }
    for (const listener of listeners) {
        if (!persistentExitListeners.has(listener)) process.removeListener('exit', listener);
    }
    const finalCode = exitRequested
        ? nestedCode
        : (Number.isInteger(process.exitCode) ? process.exitCode : code);
    return { diagnostics, code: finalCode };
}

function removeFileBeforeExitListeners() {
    for (const listener of process.listeners('beforeExit')) {
        if (!persistentBeforeExitListeners.has(listener)) process.removeListener('beforeExit', listener);
    }
}

function finish(code = null, extra = '') {
    if (!current) return;
    const run = current;
    current = null;
    if (extra) capture += extra;
    const natural = code === null || code === undefined;
    let exitCode = !natural
        ? (Number(code) || 0)
        : (run.exitRequested !== null ? run.exitRequested : (Number.isInteger(process.exitCode) ? process.exitCode : 0));
    process.argv = realArgv.slice();
    cleanupResources();
    const finals = runExitFinalizers(exitCode, run);
    removeFileBeforeExitListeners();
    if (finals.diagnostics) capture += finals.diagnostics;
    exitCode = finals.code;
    if (finals.diagnostics && natural && exitCode === 0) exitCode = 1;
    capture += captureDecoders[0].end() + captureDecoders[1].end();
    resetCaptureDecoders();
    const output = capture;
    capture = '';
    process.exitCode = 0;
    if (process.channel && typeof process.channel.ref === 'function') process.channel.ref();
    const usage = typeof process.resourceUsage === 'function' ? process.resourceUsage() : null;
    const rssBytes = process.memoryUsage().rss;
    const peakRssKb = usage && Number(usage.maxRSS) > 0 ? Number(usage.maxRSS) : Math.round(rssBytes / 1024);
    send({ type: 'result', id: run.id, file: run.file, code: exitCode || 0, output, rssBytes, peakRssKb }, () => {
        // A failed file retires its worker; the parent starts a fresh one for the remaining files.
        if (exitCode !== 0) shutdown(1);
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
            if (!handle || baselineHandles.has(handle) || handle === internalCheckHandle) continue;
            if (handle === process.channel || handle === process.stdout || handle === process.stderr || handle === process.stdin) continue;
            try {
                if (typeof handle.hasRef === 'function' && !handle.hasRef()) continue;
            } catch { /* already gone */ }
            return true;
        }
    }
    return false;
}

function scheduleBeforeExitCheck(run) {
    if (run.beforeExitScheduled) return;
    run.beforeExitScheduled = true;
    internalAsyncCreate = true;
    let handle;
    try {
        handle = setImmediate(() => {
            if (internalCheckHandle === handle) internalCheckHandle = null;
            run.beforeExitScheduled = false;
            if (current !== run) return;
            // Let a beforeExit listener's timer/immediate/handle run and fire beforeExit again; only finish
            // when the loop is still empty after the listeners and their microtasks had their turn.
            if (hasPendingReferencedResources()) return;
            finish();
        });
    } finally {
        internalAsyncCreate = false;
    }
    internalCheckHandle = handle;
}

function onWorkerBeforeExit() {
    if (current) scheduleBeforeExitCheck(current);
}
process.on('beforeExit', onWorkerBeforeExit);
const persistentBeforeExitListeners = new Set(process.listeners('beforeExit'));

function handledProcessError(reason, label) {
    const owner = fileContext.getStore();
    if (reason instanceof ExitSignal) {
        if (current && (!owner || owner === current)) finish(reason.code);
        return;
    }
    // An error whose async context belongs to an earlier (already finished) file must not fail the
    // next file: in its own process that file would already have exited.
    if (owner && owner !== current) return;
    if (current) {
        finish(1, `\n${reason && reason.stack ? reason.stack : String(reason)}\n`);
        return;
    }
    try { realStderrWrite(`${label} outside a test: ${reason && reason.stack ? reason.stack : String(reason)}\n`); } catch { /* ignore */ }
    realExit(1);
}

process.on('unhandledRejection', (reason) => handledProcessError(reason, 'unhandled rejection'));
process.on('uncaughtException', (err) => handledProcessError(err, 'uncaught exception'));

process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'teardown-ack') { if (finishShutdown) finishShutdown(); return; }
    if (msg.type === 'shutdown') { shutdown(0); return; }
    if (msg.type !== 'run') return;
    if (current) { finish(1, '\n[worker] overlapping run request\n'); return; }
    const run = { id: msg.id, file: msg.file, exitRequested: null, beforeExitScheduled: false };
    current = run;
    capture = '';
    resetCaptureDecoders();
    process.exitCode = 0;
    process.argv = [process.execPath, path.join(__dirname, msg.file)];
    patchExit();
    if (process.channel && typeof process.channel.unref === 'function') process.channel.unref();
    try {
        const file = require.resolve(path.join(__dirname, msg.file));
        delete require.cache[file];
        fileContext.run(run, () => { require(file); });
    } catch (err) {
        if (err instanceof ExitSignal) { finish(err.code); return; }
        finish(1, `\n${err && err.stack ? err.stack : String(err)}\n`);
    }
});
