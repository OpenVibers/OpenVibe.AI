'use strict';
/**
 * A migrated database for one test boot (ADR-035), from openvibe-sdk/testing: PGlite by default; with
 * AI_TEST_STORE=pg (npm run test:pg) the PostgreSQL + PgBouncer containers, with roles and a schema of its own.
 *
 * `seededTestDb` bakes a default boot's seed rows into the PGlite snapshot, so a test boot starts from the
 * same registry, routes, templates, workflows and tasks a fresh boot would seed, without re-inserting them
 * (the seed is idempotent and skips unchanged rows) in every test process. Direct `testDb()` callers keep
 * the unseeded migrated database they ask for.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createTestDb, pgAvailable } = require('openvibe-sdk/testing');
const { MIGRATIONS } = require('../server/db');

const testDb = ({ store = process.env.AI_TEST_STORE || 'pglite', max = 4 } = {}) => createTestDb({ migrations: MIGRATIONS, store, service: 'ai', max });

const BASELINE_ENV = { NODE_ENV: 'test', PORT: '0', AI_PROVIDER_RETRY_DELAY_MS: '5', AI_QUOTA_SERVICE_RPM: '0', AI_QUOTA_SERVICE_RPD: '0' };

/** The rows a default test boot seeds (providers, models, routes, templates, workflows, tasks, settings), built once into the snapshot. */
async function seedBaseline(db) {
    const { load } = require('../server/config');
    const { start } = require('../server/index');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-baseline-'));
    const { publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const env = { ...BASELINE_ENV, OV_NETWORK_PUBLIC_KEY: publicKey, AI_MEDIA_ANALYSIS_DIR: path.join(dir, 'media-tmp') };
    const silent = { log() {}, warn() {}, error() {} };
    const h = await start({ config: load(env), db, env, log: silent, listen: false });
    try { await h.close(); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** The seed inputs: every server file the default boot's seed can read, so a code change can never reuse obsolete rows. */
let seedKeyCache = null;
function seedInputsHash() {
    if (seedKeyCache) return seedKeyCache;
    const hash = crypto.createHash('sha256');
    const root = path.join(__dirname, '..');
    const walk = (dir) => {
        for (const name of fs.readdirSync(dir).sort()) {
            const full = path.join(dir, name);
            const st = fs.statSync(full);
            if (st.isDirectory()) walk(full);
            else if (st.isFile() && /\.(js|json)$/.test(name)) {
                hash.update(path.relative(root, full));
                hash.update('\0');
                hash.update(fs.readFileSync(full));
                hash.update('\0');
            }
        }
    };
    walk(path.join(root, 'server'));
    hash.update(fs.readFileSync(path.join(root, 'package.json')));
    seedKeyCache = hash.digest('hex');
    return seedKeyCache;
}

const seededTestDb = ({ store = process.env.AI_TEST_STORE || 'pglite', max = 4 } = {}) =>
    createTestDb({ migrations: MIGRATIONS, seed: seedBaseline, seedKey: `ai-test-baseline:${seedInputsHash()}`, store, service: 'ai', max });

module.exports = { testDb, seededTestDb, pgAvailable, BASELINE_ENV };
