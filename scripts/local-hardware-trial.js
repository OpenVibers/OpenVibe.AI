#!/usr/bin/env node
'use strict';
/**
 * Measure a candidate machine and runtime for the shared local model service on real tasks, against total cost, before
 * any purchase is approved (plan new 243). Run it beside the server under test (llama.cpp, vLLM, any OpenAI-compatible
 * server); nothing on the network changes and nothing is bought.
 *
 *   node scripts/local-hardware-trial.js --url http://127.0.0.1:8080 --model <name> \
 *        --price-usd 480 --watts 210 --idle-watts 35 --usd-per-kwh 0.30 --target-tps 60 \
 *        [--repeats 3] [--concurrency 1] [--life-months 36] [--busy-hours 8] [--budget-usd 500] [--json]
 *
 * --target-tps is DeepSeek Flash's measured decode speed (the Exchange's Measured panel for deepseek/deepseek-flash).
 * --watts and --idle-watts are read at the wall, under this load and idle. Exit 0 when it qualifies, 1 when it does not,
 * 2 on a wrong argument. Qualifying is evidence for the owner, never a purchase approval.
 */
const { parseArgs } = require('util');
const { runTrial, judge } = require('../server/local-trial');

const NUMBERS = ['price-usd', 'watts', 'idle-watts', 'usd-per-kwh', 'target-tps', 'repeats', 'concurrency', 'life-months', 'busy-hours', 'budget-usd'];

async function main(argv = process.argv.slice(2), out = console.log) {
    let values;
    try {
        ({ values } = parseArgs({ args: argv, options: { url: { type: 'string' }, model: { type: 'string' }, json: { type: 'boolean' },
            ...Object.fromEntries(NUMBERS.map((k) => [k, { type: 'string' }])) } }));
    } catch (err) { out(err.message); return 2; }
    const n = (k, fallback) => (values[k] === undefined ? fallback : Number(values[k]));
    // Number('') is 0: an empty --watts= would be read as a machine that draws nothing.
    const bad = NUMBERS.filter((k) => values[k] !== undefined && (!values[k].trim() || !Number.isFinite(Number(values[k]))));
    if (!values.url || bad.length) { out(`usage: --url is required${bad.length ? `; not a number: --${bad.join(', --')}` : ''}`); return 2; }
    const trial = await runTrial({ url: values.url, model: values.model, repeats: n('repeats', 3), concurrency: n('concurrency', 1) });
    const verdict = judge(trial, {
        hardware: { price_usd: n('price-usd'), watts: n('watts'), idle_watts: n('idle-watts'), usd_per_kwh: n('usd-per-kwh'),
            life_months: n('life-months', 36), busy_hours_per_day: n('busy-hours', 8) },
        targetTps: n('target-tps'), budgetUsd: n('budget-usd', 500),
    });
    if (values.json) out(JSON.stringify({ ...verdict, attempts: trial.attempts }, null, 2));
    else {
        const m = verdict.measured, c = verdict.cost;
        out(`${verdict.qualifies ? 'Qualifies' : 'Does not qualify'}: ${m.model || 'the server\'s model'}, ${m.completed} of ${m.attempts} tasks done`);
        out(`  first token p50 ${m.ttft_p50_ms ?? '?'} ms · one stream ${m.decode_tps_p50 ?? '?'} tok/s · ${m.concurrency} at once ${m.sustained_tps ?? '?'} tok/s · tool calls ${m.tool_call_validity ?? '?'}`);
        out(`  per completed task: $${c.local_usd_per_completed_task ?? '?'} here, $${c.api_usd_per_completed_task ?? '?'} from ${c.api} (${c.api_price})`);
        for (const r of verdict.reasons) out(`  - ${r}`);
        out(verdict.note);
    }
    return verdict.qualifies ? 0 : 1;
}

if (require.main === module) main().then((code) => process.exit(code), (err) => { console.error(err.message); process.exit(2); });

module.exports = { main };
