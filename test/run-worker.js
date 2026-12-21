'use strict';
/**
 * A long-lived test worker for test/run.js: one process loads the seeded PGlite baseline once and then
 * runs test files one after another with the baseline reset by test/helpers.js on every boot.
 * Results and captured output go to the parent over IPC; process.exit() inside a file ends only that file.
 */
const path = require('path');
const Module = require('module');
const { createHook } = require('async_hooks');
const { clearTimeout: nativeClearTimeout, clearImmediate: nativeClearImmediate } = require('timers');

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

class ExitSignal {
    constructor(code) { this.code = code; }
}

let capture = '';
let current = null;
let patchedExit = null;
let shuttingDown = false;

// Files that call suite().run() end in process.exit (intercepted below), so handles they leave behind
// survive into the next file in this worker; a later file that ends by draining the event loop (no
// process.exit) would then wait forever. Between files, close everything the finished file created:
// timers (async_hooks sees native ones too) and active handles (servers, sockets, child processes).
const baselineHandles = new Set(typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : []);
const trackedTimeouts = new Set();
const trackedImmediates = new Set();
createHook({
    init(_asyncId, type, _triggerAsyncId, resource) {
        if (!current || !resource) return;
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

function captureWrite(chunk, encoding, cb) {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    try {
        capture += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(encoding || 'utf8');
    } catch { capture += String(chunk); }
    if (typeof cb === 'function') process.nextTick(cb);
    return true;
}
process.stdout.write = captureWrite;
process.stderr.write = captureWrite;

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
            process.exit = realExit;
            try {
                const mod = origLoad.apply(this, arguments);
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
    try {
        if (helpersLoaded) await require('./helpers').closeSharedDatabase();
    } catch (err) {
        try { realStderrWrite(`shared database close failed: ${err && err.stack ? err.stack : err}\n`); } catch { /* ignore */ }
        if (!code) code = 1;
    }
    realExit(code);
}

function finish(code, extra = '') {
    if (!current) return;
    const run = current;
    current = null;
    if (extra) capture += extra;
    const output = capture;
    capture = '';
    const exitCode = run.exitRequested !== null ? run.exitRequested : (Number.isInteger(process.exitCode) ? process.exitCode : 0);
    process.exitCode = 0;
    process.argv = realArgv.slice();
    cleanupResources();
    if (process.channel && typeof process.channel.ref === 'function') process.channel.ref();
    const usage = typeof process.resourceUsage === 'function' ? process.resourceUsage() : null;
    const rssBytes = process.memoryUsage().rss;
    const peakRssKb = usage && Number(usage.maxRSS) > 0 ? Number(usage.maxRSS) : Math.round(rssBytes / 1024);
    send({ type: 'result', id: run.id, file: run.file, code: exitCode || 0, output, rssBytes, peakRssKb }, () => {
        // A failed file retires its worker; the parent starts a fresh one for the remaining files.
        if (exitCode !== 0) shutdown(1);
    });
}

process.on('beforeExit', () => {
    if (current) finish();
});

process.on('unhandledRejection', (reason) => {
    if (reason instanceof ExitSignal) { finish(reason.code); return; }
    if (!current) { try { realStderrWrite(`unhandled rejection outside a test: ${reason && reason.stack ? reason.stack : String(reason)}\n`); } catch { /* ignore */ } realExit(1); return; }
    finish(1, `\n${reason && reason.stack ? reason.stack : String(reason)}\n`);
});

process.on('uncaughtException', (err) => {
    if (err instanceof ExitSignal) { finish(err.code); return; }
    if (!current) { try { realStderrWrite(`uncaught exception outside a test: ${err && err.stack ? err.stack : String(err)}\n`); } catch { /* ignore */ } realExit(1); return; }
    finish(1, `\n${err && err.stack ? err.stack : String(err)}\n`);
});

process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'shutdown') { shutdown(0); return; }
    if (msg.type !== 'run') return;
    if (current) { finish(1, '\n[worker] overlapping run request\n'); return; }
    current = { id: msg.id, file: msg.file, exitRequested: null };
    capture = '';
    process.exitCode = 0;
    process.argv = [process.execPath, path.join(__dirname, msg.file)];
    patchExit();
    if (process.channel && typeof process.channel.unref === 'function') process.channel.unref();
    try {
        const file = require.resolve(path.join(__dirname, msg.file));
        delete require.cache[file];
        require(file);
    } catch (err) {
        if (err instanceof ExitSignal) { finish(err.code); return; }
        finish(1, `\n${err && err.stack ? err.stack : String(err)}\n`);
    }
});
