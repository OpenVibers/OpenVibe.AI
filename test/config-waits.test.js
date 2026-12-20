'use strict';
// AI-WAIT: production waits must not become test waits. In test mode the local-model
// queue wait defaults to milliseconds and explicit small batch intervals are honoured
// (10 ms floor); outside test mode the production defaults and floors are unchanged.
const assert = require('assert');
const { load } = require('../server/config');
const { suite } = require('./helpers');

const t = suite('config-waits');
const SMALL = {
    AI_BATCH_TICK_MS: '10', AI_BATCH_CLAIM_TTL_MS: '10',
    AI_BATCH_NATIVE_MAX_AGE_MS: '10', AI_BATCH_NATIVE_POLL_MS: '10', AI_BATCH_NATIVE_CLAIM_TTL_MS: '10',
};

t.test('test mode: small batch intervals honoured, local queue wait is milliseconds', () => {
    const c = load({ NODE_ENV: 'test', ...SMALL });
    assert.equal(c.batches.tickMs, 10);
    assert.equal(c.batches.claimTtlMs, 10);
    assert.equal(c.batches.native.maxAgeMs, 10);
    assert.equal(c.batches.native.pollMs, 10);
    assert.equal(c.batches.native.claimTtlMs, 10);
    assert.equal(c.localLlm.waitMs, 250);
    const explicit = load({ NODE_ENV: 'test', AI_LOCAL_LLM_WAIT_MS: '777' });
    assert.equal(explicit.localLlm.waitMs, 777, 'an explicit wait still wins');
});

t.test('production and development: defaults and floors unchanged', () => {
    for (const env of [{ NODE_ENV: 'production' }, { NODE_ENV: 'development' }, {}]) {
        const c = load(env);
        assert.equal(c.localLlm.waitMs, 20000);
        assert.equal(c.batches.tickMs, 60000);
        assert.equal(c.batches.native.pollMs, 60000);
    }
    const floored = load({ NODE_ENV: 'production', ...SMALL });
    assert.equal(floored.batches.tickMs, 5000, 'the production floor still guards polling');
    assert.equal(floored.batches.claimTtlMs, 60000);
    assert.equal(floored.batches.native.maxAgeMs, 1000);
    assert.equal(floored.batches.native.pollMs, 5000);
    assert.equal(floored.batches.native.claimTtlMs, 60000);
});

t.run();
