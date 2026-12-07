#!/usr/bin/env node
'use strict';
/**
 * Does every provider's Setup test tell a real key from a made-up one? Runs each test (server/owner-inputs.js testProviderKey) against the live
 * provider with a key nobody has and prints the ones that are wrong. Nothing is spent: no real key, no request that can run.
 *
 *   node scripts/probe-key-checks.js          after adding a provider, and now and then (providers move their addresses)
 *
 * Exit 1 when a test asks an address that does not exist, or a made-up key passes without the answer saying that it proves nothing.
 * 2026-12-07: twelve of 66 passed with a made-up key (their model list is public), and nine asked an address that did not exist.
 */
const pool = require('../server/providers/pool-providers');
const { testProviderKey } = require('../server/owner-inputs');

(async () => {
    const rows = [...pool.byKey.values()].filter((e) => e.base_url && e.auth_mode !== 'none' && !['polly', 'google-tts'].includes(e.kind) && e.key !== 'runpod-vllm');   // an endpoint of our own: no address until one is rented
    const bad = [], unproven = [];
    const one = async (e) => {
        let last = '', status = 0;
        const fetchImpl = async (url, init) => { const r = await fetch(url, init); status = r.status; last = `${init.method || 'GET'} ${String(url).split('?')[0]} ${r.status}`; return r; };
        const r = await testProviderKey({ key: e.key, kind: e.kind || 'openai', display_name: e.display_name, base_url: e.base_url, auth_mode: e.auth_mode || 'bearer', metadata: { auth_header: e.auth_header, models_endpoint: e.models_endpoint || undefined } },
            'made-up-key-0000000000000000', { fetchImpl, env: {} }).catch((err) => ({ ok: null, message: err.message }));
        if (r.ok && r.unproven) unproven.push(`${e.key}: ${r.message}`);
        else if (r.ok || (last && (status === 404 || status === 405))) bad.push(`${e.key}: ${last} → ${r.message}`);
        else if (!last || status >= 500) console.log(`(no verdict) ${e.key}: ${last || r.message}`);
    };
    for (let i = 0; i < rows.length; i += 8) await Promise.all(rows.slice(i, i + 8).map(one));
    console.log(`${rows.length} providers, ${bad.length} wrong, ${unproven.length} that cannot be checked for free`);
    for (const x of [...bad, ...unproven]) console.log('  ' + x);
    process.exit(bad.length ? 1 : 0);
})();
