'use strict';
// Plan item 123 (Stages): the matrix in docs/stages-matrix.md must not drift from the code on this
// repo. Pin the on-main AI facts it cites (policy admission, community verification exports, the
// demand-gated supply planner), and pin that the two gaps it marks as open-PR work are named by
// their PRs — so merging them without updating the matrix fails here.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { suite } = require('./helpers');

const t = suite('stages-matrix');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

t.test('the on-main stage mechanisms the matrix cites exist in this repo', async () => {
    assert.ok(fs.existsSync(path.join(root, 'server/policy/tier.js')), 'policy admission (row 4)');
    const community = require('../server/community');
    assert.strictEqual(typeof community.fingerprintMatches, 'function', 'community fingerprint (row 5)');
    const supply = read('server/platform/supply.js');
    assert.match(supply, /function decide\(/, 'supply planner decide() (row 6)');
    const provisioner = read('server/gpu/provisioner.js');
    assert.match(provisioner, /exchange_supply_settings/, 'provisioner enforces approved supply settings (row 6)');
    assert.match(provisioner, /withinApproved/, 'rent-time ceiling enforcement (row 6)');
});

t.test('the matrix names the open-PR gaps instead of claiming them on main', async () => {
    const doc = read('docs/stages-matrix.md');
    for (const needle of ['Run#491', 'AI#959', 'AI#960', 'available: false', 'nothing flips them']) {
        assert.ok(doc.includes(needle), `matrix mentions ${needle}`);
    }
    // Rows 3/7/8 must not be marked "On main" — the PRs are still open.
    for (const row of doc.split('\n').filter((l) => l.startsWith('|'))) {
        if (/\b(3|7|8) \|/.test(row)) assert.ok(!/\| On main \|$/.test(row), `row stays open-PR: ${row.slice(0, 40)}`);
    }
    // The matrix's "open PR" claims must stay true: every PR it cites as open must still be open.
    // Query GitHub (public API; gh CLI fallback) so merging one of these PRs without updating the
    // matrix fails this test instead of leaving the stale table green.
    const refs = [...new Set([...doc.matchAll(/\b(Run|AI)#(\d+)\b/g)].map((m) => `${m[1]}#${m[2]}`))].sort();
    assert.deepStrictEqual(refs, ['AI#959', 'AI#960', 'Run#491'], 'the open-PR gaps referenced by the matrix');
    const stateOf = async (ref) => {
        const [repoName, num] = ref.split('#');
        const repo = repoName === 'AI' ? 'OpenVibe.AI' : `OpenVibe.${repoName}`;
        const api = `repos/OpenVibers/${repo}/pulls/${num}`;
        let state = null;
        try {
            const res = await fetch(`https://api.github.com/${api}`, {
                headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'OpenVibe-stages-matrix-test' },
                signal: AbortSignal.timeout(8000),
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            state = (await res.json()).state;
        } catch (err) {
            try {
                const { execFileSync } = require('child_process');
                state = JSON.parse(execFileSync('gh', ['api', api], { encoding: 'utf8', timeout: 10000 })).state;
            } catch (ghErr) {
                assert.fail(`could not verify ${ref} is open (${err.message}; gh: ${ghErr.message})`);
            }
        }
        return String(state || '').toLowerCase();
    };
    for (const ref of refs) {
        assert.strictEqual(await stateOf(ref), 'open', `${ref} is still open; update docs/stages-matrix.md before merging it`);
    }
});

t.run();
