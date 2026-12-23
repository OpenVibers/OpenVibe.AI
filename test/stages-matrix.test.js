'use strict';
// Plan item 123 (Stages): the matrix in docs/stages-matrix.md must not drift from the code on this
// repo. Pin the on-main AI facts it cites (policy admission, community verification exports, the
// demand-gated supply planner), and tie the AI rows it marks as open-PR work to the code that PR adds:
// the moment that code lands on main (in the PR's own CI, before it merges) the row must be updated.
// Nothing here asks the network: a test fails because something changed, never because time passed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { suite } = require('./helpers');

// This test reads files only. Any attempt to reach the network (fetch, or shelling out to gh) fails it.
const offline = (what) => () => { throw new Error(`stages-matrix test must not use the network (${what})`); };
globalThis.fetch = offline('fetch');
childProcess.execFileSync = offline('execFileSync');
childProcess.execSync = offline('execSync');

const t = suite('stages-matrix');
const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/** Every .js file under server/, concatenated: what "on main in this repo" means. */
function serverSource() {
    const out = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith('.js')) out.push(fs.readFileSync(p, 'utf8'));
        }
    };
    walk(path.join(root, 'server'));
    return out.join('\n');
}

/** The matrix's numbered rows: { [n]: status cell }. Only a line starting "| <n> |" is a row. */
function rowsOf(doc) {
    const rows = {};
    for (const line of doc.split('\n')) {
        const m = /^\| (\d+) \|/.exec(line);
        if (!m) continue;
        const cells = line.split('|').map((c) => c.trim()).filter(Boolean);
        rows[m[1]] = { line, status: cells[cells.length - 1] };
    }
    return rows;
}

/**
 * What is wrong with the matrix, given the doc and this repo's server code. Empty when they agree.
 * - Rows 3 and 8 are Run#491 (another repo, invisible here): they stay "not on main" statically.
 * - Row 5's extra (AI#959) is the community latency factor: `latencyPenalty` in server/community.
 * - Row 7 (AI#960) is the settlement trigger: `markSpendable` in server/community; while it is open,
 *   the row's claim that no caller sets `ctx.requesterChargeId` must also stay true.
 */
function matrixProblems(doc, { community, server }) {
    const problems = [];
    const rows = rowsOf(doc);
    for (const n of ['1', '2', '3', '4', '5', '6', '7', '8']) if (!rows[n]) problems.push(`row ${n} missing`);
    if (problems.length) return problems;
    const isOnMain = (n) => /^On main$/i.test(rows[n].status);

    for (const n of ['3', '8']) {
        if (isOnMain(n)) problems.push(`row ${n} marked On main, but it is Run#491 work this repo cannot verify`);
        if (!rows[n].line.includes('Run#491')) problems.push(`row ${n} no longer names Run#491`);
    }
    if (!rows['3'].line.includes('available: false')) problems.push('row 3 no longer records the `available: false` stub');

    const latencyOnMain = /\blatencyPenalty\b/.test(community);
    const row5OpenPr = /AI#959 \(open PR\)/.test(rows['5'].line);
    if (latencyOnMain && row5OpenPr) problems.push('row 5: latencyPenalty is on main, so AI#959 is no longer an open-PR gap; update the row');
    if (!latencyOnMain && !row5OpenPr) problems.push('row 5: the latency factor is not on main, so the row must name AI#959 (open PR)');

    const settleOnMain = /\bmarkSpendable\b/.test(community);
    const chargeSetter = /\brequesterChargeId\s*(?::|=(?!=))/.test(server);
    if (settleOnMain) {
        if (!isOnMain('7')) problems.push('row 7: markSpendable is on main, so the settlement trigger is on main; update the row');
    } else {
        if (isOnMain('7')) problems.push('row 7 marked On main, but nothing on main flips pending earnings (no markSpendable)');
        if (!rows['7'].line.includes('AI#960')) problems.push('row 7: the trigger is not on main, so the row must name AI#960');
        if (!rows['7'].line.includes('nothing flips them')) problems.push('row 7 no longer records that nothing flips pending earnings');
        if (chargeSetter) problems.push('row 7 says no caller sets ctx.requesterChargeId, but server/ now sets it; update the row');
    }
    return problems;
}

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

t.test('the matrix agrees with the code on main (no network)', async () => {
    const problems = matrixProblems(read('docs/stages-matrix.md'), {
        community: read('server/community/index.js'), server: serverSource(),
    });
    assert.deepStrictEqual(problems, [], problems.join('\n'));
});

t.test('rows are matched by their leading number only: a cell ending in "8" is not row 8', async () => {
    const doc = read('docs/stages-matrix.md');
    // The old unanchored /\b(3|7|8) \|/ took row 9 below for row 8 (its cell ends "at 8 |") and failed it.
    const extra = `${doc.trimEnd()}\n| 9 | Pools capped at 8 | AI x | On main |\n| 13 | A later claim | AI somewhere | On main |\n| 17 | Another | AI x | On main |\n`;
    const code = { community: read('server/community/index.js'), server: serverSource() };
    assert.deepStrictEqual(matrixProblems(extra, code), [], 'rows 9, 13 and 17 may be On main');
    assert.deepStrictEqual(Object.keys(rowsOf(extra)).sort((a, b) => a - b), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '13', '17']);
});

t.test('when an AI sibling PR lands its code, the stale row fails here (in that PR\'s own CI)', async () => {
    const doc = read('docs/stages-matrix.md');
    const community = read('server/community/index.js');
    const server = serverSource();
    // AI#960 merged into a branch with this test: markSpendable exists, row 7 still says open PR.
    const with960 = `${community}\nfunction markSpendable() {}\n`;
    assert.ok(matrixProblems(doc, { community: with960, server }).some((p) => p.startsWith('row 7: markSpendable is on main')));
    // ... and once the row is updated, it passes.
    const doc7 = doc.split('\n').map((l) => (l.startsWith('| 7 |') ? '| 7 | Earned community credits become spendable | AI `server/community/index.js` `markSpendable` | On main |' : l)).join('\n');
    assert.deepStrictEqual(matrixProblems(doc7, { community: with960, server }), []);
    // A caller starting to set ctx.requesterChargeId contradicts row 7's claim.
    assert.ok(matrixProblems(doc, { community, server: `${server}\nconst ctx = { requesterChargeId: hold.id };\n` })
        .some((p) => p.includes('requesterChargeId')));
    // AI#959 merged: latencyPenalty exists, row 5 still names AI#959 as open.
    const with959 = `${community}\nfunction latencyPenalty() {}\n`;
    assert.ok(matrixProblems(doc, { community: with959, server }).some((p) => p.startsWith('row 5: latencyPenalty is on main')));
    // Rows 3 and 8 can't be marked On main early.
    const doc3 = doc.split('\n').map((l) => (l.startsWith('| 3 |') ? l.replace(/\| [^|]+ \|$/, '| On main |') : l)).join('\n');
    assert.ok(matrixProblems(doc3, { community, server }).some((p) => p.startsWith('row 3 marked On main')));
});

t.test('the suite stays offline: fetch and gh are refused in this process', async () => {
    assert.throws(() => globalThis.fetch('https://api.github.com/'), /must not use the network/);
    assert.throws(() => childProcess.execFileSync('gh', ['api', 'x']), /must not use the network/);
});

t.run();
