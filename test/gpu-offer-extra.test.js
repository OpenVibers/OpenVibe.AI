'use strict';
// A rental's storage and network cost an hour, per offer (plan 3.4b, 12-11): RunPod bills its container disk at $0.10
// per GB-month while running and transfer is free (docs.runpod.io/pods/pricing), so its extra is known and counted
// exactly; every other marketplace's is unknown (Vast bills bandwidth per use outside its hourly price) and stays at
// the owner's allowance.
const assert = require('assert');
const { offerExtraHourlyNano } = require('../server/gpu/provisioner');

let failed = 0;
const check = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); } catch (err) { failed += 1; console.log(`  ✗ ${name}\n      ${String(err && err.message).split('\n').slice(0, 5).join('\n      ')}`); } };

check('RunPod: 60 GB of container disk is about $0.0082 an hour', () => {
    const x = offerExtraHourlyNano({ marketplace: 'runpod', disk_gb: 60 });
    assert.strictEqual(typeof x, 'bigint');
    assert.strictEqual(x, 8219179n, `${x} nano-dollars`);   // ceil(60 x 0.10 / 730 x 1e9)
    assert.ok(Number(x) / 1e9 < 0.009, 'under a cent an hour');
    assert.strictEqual(offerExtraHourlyNano({ marketplace: 'runpod', disk_gb: 0 }), 0n);
});

check('other marketplaces: unknown, so the owner\'s allowance applies', () => {
    for (const m of ['vast', 'shadeform', 'tensordock', 'runpod_serverless']) assert.strictEqual(offerExtraHourlyNano({ marketplace: m, disk_gb: 60 }), null, m);
    assert.strictEqual(offerExtraHourlyNano({ marketplace: 'runpod', disk_gb: 'lots' }), null, 'a disk size that is not a number');
    assert.strictEqual(offerExtraHourlyNano(null), null);
});

if (failed) { console.log(`${failed} failed`); process.exitCode = 1; } else console.log('gpu-offer-extra: passed');
