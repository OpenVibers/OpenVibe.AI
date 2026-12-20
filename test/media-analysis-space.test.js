'use strict';
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createFetcher } = require('../server/fetcher');
const { createMediaAnalysis } = require('../server/workflows/media-analysis');

const MiB = 1024 * 1024;
const fixture = Buffer.from('small media fixture');

function stubDecode(_cmd, args) {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
    queueMicrotask(() => {
        if (args[2] === 'ffprobe') child.stdout.emit('data', '{"format":{"duration":1},"streams":[{"codec_type":"audio"}]}');
        child.emit('close', 0);
    });
    return child;
}

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-media-space-'));
    const statfs = fs.statfsSync;
    const server = http.createServer((req, res) => {
        if (req.url === '/small') return res.writeHead(200, { 'Content-Length': fixture.length }).end(fixture);
        if (req.url === '/unavailable') return res.writeHead(503).end();
        if (req.url === '/pending') {
            res.writeHead(200, { 'Content-Type': 'video/mp4' });
            res.write(fixture);
            return;
        }
        if (req.url === '/unknown-size') {
            res.writeHead(200, { 'Content-Type': 'video/mp4' });
            res.write(Buffer.alloc(2048));
            return res.end();
        }
        // No payload is needed: the fetcher refuses this declared size before downloading.
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 90 * MiB });
        res.flushHeaders();
    });
    try {
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const base = 'http://127.0.0.1:' + server.address().port;
        const config = { media: { internalUrl: base, publicUrl: base } };
        const fetcher = createFetcher(config);
        fs.statfsSync = (p, ...args) => p === dir ? { bavail: 84 * MiB, bsize: 1 } : statfs(p, ...args);
        const analyse = (maxBytes, mediaFetch = fetcher, spawnImpl = () => assert.fail('a refused download must not reach the decoder')) => createMediaAnalysis({
            fetcher: mediaFetch, config: { mediaAnalysis: { workDir: dir, reserveBytes: 4 * MiB, maxBytes, fetchTimeoutMs: 5000 } },
            registry: { resolveRoute: async () => null, activeTemplate: async () => null }, spawnImpl,
        });
        const call = (worker, url) => worker.step({}, { media_url: base + url, media_sha256: 'a'.repeat(64) }, {}, {}, {});
        const expected = (status, code) => (e) => e.status === status && e.code === code;
        await assert.rejects(call(analyse(100 * MiB), '/declared'), expected(503, 'media.no_space'));
        await assert.rejects(call(analyse(70 * MiB), '/declared'), expected(413, 'source.too_large'));
        await assert.rejects(call(analyse(80 * MiB), '/declared'), expected(413, 'source.too_large'));
        await assert.rejects(call(analyse(85 * MiB), '/declared'), expected(413, 'source.too_large'));
        await assert.rejects(call(analyse(1024), '/unknown-size'), (err) => expected(413, 'source.too_large')(err) && err.observedBytes === 2048);
        await assert.rejects(call(analyse(100 * MiB), '/unavailable'), expected(502, 'source.unavailable'));
        // The fetcher's running-byte check uses the same error for a missing Content-Length.
        // Check the disk-bound case without transferring or writing an 80 MiB fixture.
        const partial = (observedBytes) => ({ loadMediaToFile: async (_input, { maxBytes }) => {
            assert.equal(maxBytes, 80 * MiB);
            throw Object.assign(new Error('partial download exceeded its limit'), { status: 413, code: 'source.too_large', observedBytes });
        } });
        await assert.rejects(call(analyse(100 * MiB, partial(81 * MiB)), '/unknown-size'), expected(503, 'media.no_space'));
        await assert.rejects(call(analyse(85 * MiB, partial(86 * MiB)), '/unknown-size'), expected(413, 'source.too_large'));
        const hash = createHash('sha256').update(fixture).digest('hex');
        const { output } = await analyse(100 * MiB, fetcher, stubDecode)
            .step({}, { media_url: base + '/small', media_sha256: hash }, {}, {}, {});
        assert.equal(output.duration_seconds, 1);
        assert.equal(output.media_sha256, hash, 'a small clip still downloads, verifies, and reaches analysis');
        assert.deepEqual(fs.readdirSync(dir), [], 'downloads leave no files after success or failure');

        // Delay the ordinary local writer's open to make cancellation during setup deterministic.
        const writeStream = fs.createWriteStream;
        const controller = new AbortController();
        let markStarted;
        const started = new Promise((resolve) => { markStarted = resolve; });
        let allowOpen;
        let writer;
        let finishClose;
        const closed = new Promise((resolve) => { finishClose = resolve; });
        fs.createWriteStream = (file) => {
            writer = writeStream(file, { fs: {
                open: (...args) => {
                    allowOpen = () => { allowOpen = null; fs.open(...args); };
                    markStarted();
                },
                write: fs.write, writev: fs.writev, close: fs.close,
            } });
            writer.once('close', finishClose);
            return writer;
        };
        try {
            const pending = fetcher.loadMediaToFile({ media_url: base + '/pending' },
                { dir, maxBytes: 1024, timeoutMs: 5000, signal: controller.signal });
            let settled = false;
            const check = assert.rejects(pending, expected(409, 'run.cancelled'));
            check.catch(() => {});
            void pending.then(() => { settled = true; }, () => { settled = true; });
            await Promise.race([started, pending]);
            controller.abort();
            await new Promise(setImmediate);
            assert.equal(settled, false, 'cancellation must wait for a pending file writer to close');
            allowOpen();
            await check;
            await closed;
            assert.deepEqual(fs.readdirSync(dir), [], 'cancelled download leaves no file');
        } finally {
            fs.createWriteStream = writeStream;
            // Also dispose the original implementation's writer when this regression fails.
            writer?.destroy();
            allowOpen?.();
            if (writer) await closed;
        }
    } finally {
        fs.statfsSync = statfs;
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('media-analysis-space: disk headroom, upload cap, ties, chunked downloads and fetch errors pass');
})().catch((e) => { console.error(e); process.exitCode = 1; });
