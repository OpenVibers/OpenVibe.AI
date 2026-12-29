'use strict';

/**
 * The product home of OpenVibe.AI (ai.openvibe.services, plan T6: AI as a developer product). The OpenVibe Frame
 * (openvibe-shared/shell) around openvibe-shared/showcase sections for developers. Every claim restates the README
 * (API, Developer apps, OpenAI-compatible endpoint, Providers, Local model) and the code. The numbers and the model
 * table are the /stats rows (provider_stats_daily and the rate cards, nothing per caller), passed in by the route.
 *
 *   renderHome({ siteUrl, stats })   the whole document (siteUrl: the public origin, config.baseUrl; stats: { days, rows })
 *   HOME_CSP                  its Content-Security-Policy (the Frame's scripts and calls to the Network)
 *   llmsTxt({ siteUrl, creations })  /llms.txt, the same facts as plain text, with the live catalogue
 */
const shell = require('openvibe-shared/shell');
const frame = require('openvibe-shared/frame');
const showcase = require('openvibe-shared/showcase');
const ovServe = require('openvibe-shared/serve');
const appIcon = require('openvibe-shared/app-icon');
const seo = require('openvibe-shared/seo');
const { renderMarkdown } = require('./creations');

const SITE_NAME = 'OpenVibe.AI';
const NETWORK_URL = 'https://openvibe.network';
const PROJECTS_URL = 'https://openvibe.services/projects';
const API_DOCS_URL = 'https://openvibe.services/docs/api';
const SOURCE = 'https://github.com/OpenVibers/OpenVibe.AI';
const GUIDE = `${SOURCE}#developer-apps`;
const DESCRIPTION = 'One API for chat, summaries, extraction and embeddings across many models, OpenAI-compatible. Every run says which model answered, why and what it cost.';
// The longer line for AI readers (the page summary): the same facts, with the sandbox.
const SUMMARY = 'One API for chat, generation, summaries, classification, extraction and embeddings across many models. '
    + 'Every run says which model answered, why it was chosen and what it cost, and sandbox apps run on free and local capacity.';

const HOME_CSP = [
    "default-src 'self'",
    // Cloudflare Web Analytics: Cloudflare injects its beacon at the edge on this zone; script-src loads it and connect-src
    // is where it reports (performance timing only, no cookies).
    "script-src 'self' 'unsafe-inline' https://openvibe.network https://static.cloudflareinsights.com",
    "style-src 'self' 'unsafe-inline' https://openvibe.network https://fonts.googleapis.com https://cdnjs.cloudflare.com",
    "font-src 'self' data: https://fonts.gstatic.com https://cdnjs.cloudflare.com",
    "img-src 'self' data: https:",
    "connect-src 'self' https://openvibe.network https://openvibe.chat https://openvibe.events https://cloudflareinsights.com",
    "frame-src 'self' https://openvibe.network https://openvibe.chat",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self' https://openvibe.network",
].join('; ');

const n = (v) => Number(v || 0).toLocaleString('en-US');
const usd = (v) => { const x = Number(v); return `$${x >= 0.01 || x === 0 ? x.toFixed(2) : x.toPrecision(2)}`; };
const esc = showcase.esc;

/** The week in numbers, from the /stats rows: runs answered, models that answered, the share of calls that succeeded. */
/**
 * The home's picture (MOTION-1, 2026-11-02: it drew the generic aura): one run, explained, which is what the page
 * promises. The prompt, what the router optimised for, three candidates with their estimated price and measured
 * latency, the one it picked, and why. The shape of every run's explanation.
 */
function runScene() {
    const cand = (name, price, ms, note, picked) => `<li class="ai-sc-cand${picked ? ' is-on' : ''}"><span class="ai-sc-tick">${picked ? '✓' : ''}</span><code>${name}</code><span>${price}</span><span>${ms}</span>${note ? `<em>${note}</em>` : ''}</li>`;
    return `<div class="ai-scene" aria-hidden="true">
<div class="ai-sc-q"><span>model: auto</span><b>Name three uses for a paperclip.</b></div>
<div class="ai-sc-run"><div class="ai-sc-head"><b>Why this model</b><span>optimised for price, then speed</span></div>
<ol class="ai-sc-list">${cand('deepseek-chat', '$0.0002', '0.4 s', '', true)}${cand('gpt-4.1-mini', '$0.0011', '0.6 s', '', false)}${cand('local · qwen 7B', 'free', '1.8 s', 'slower', false)}</ol>
<p class="ai-sc-why">The cheapest healthy model under your latency limit. Answered in 0.42 s for $0.00018.</p></div>
</div>`;
}

function numbers(stats) {
    const rows = (stats && stats.rows) || [];
    const ok = rows.reduce((a, r) => a + (Number(r.ok) || 0), 0);
    const calls = rows.reduce((a, r) => a + (Number(r.requests) || 0), 0);
    if (!ok) return '';
    const models = rows.filter((r) => Number(r.ok) > 0).length;
    const pct = (100 * ok) / calls;
    const items = [
        [n(ok), `calls answered in the last ${stats.days} days`],
        [n(models), models === 1 ? 'model answered them' : 'models answered them'],
        [`${pct >= 99.95 ? '100' : pct.toFixed(1)}%`, 'of provider calls succeeded'],
    ];
    return `<section class="sc-sec ai-num" aria-label="The last ${esc(stats.days)} days in numbers"><ul>${items.map(([v, label]) => `<li><a href="/stats"><b>${esc(v)}</b><span>${esc(label)}</span></a></li>`).join('')}</ul></section>`;
}

/** Every model that answered in the window, most used first: what it does, typical latency and its price card. */
function models(stats) {
    const rows = ((stats && stats.rows) || []).filter((r) => Number(r.ok) > 0).sort((a, b) => b.ok - a.ok);
    if (!rows.length) return '';
    const price = (cards) => (cards && cards.in && cards.out ? `${usd(cards.in.unit_price_usd)} in · ${usd(cards.out.unit_price_usd)} out per ${cards.in.unit_size === 1e6 ? '1M' : n(cards.in.unit_size)} tokens` : 'not billed');
    const caps = (c) => { const list = String(c || '').split(/,\s*/).filter(Boolean); return list.length > 5 ? `${list.slice(0, 5).join(', ')} and ${list.length - 5} more` : list.join(', '); };
    return `<section class="sc-sec" id="models" aria-labelledby="h-models"><h2 id="h-models">Models that answered this week</h2>
<p class="sc-lede">Every model that answered a call in the last ${esc(stats.days)} days, for OpenVibe's own sites and for apps, with what it does, how fast it usually answered and what it costs. Apps on the router get free and local capacity today (a small local model, without tools); name your project's own provider for anything bigger.</p>
<div class="sc-table-wrap" tabindex="0" role="region" aria-labelledby="h-models"><table class="sc-table"><thead><tr><th scope="col">Model</th><th scope="col">Provider</th><th scope="col">Does</th><th scope="col">Answered</th><th scope="col">Typical latency</th><th scope="col">Price</th></tr></thead><tbody>
${rows.map((r) => `<tr><th scope="row"><code>${esc(r.model || '—')}</code></th><td data-label="Provider"><code>${esc(r.provider)}</code></td><td data-label="Does">${esc(caps(r.capability))}</td><td data-label="Answered">${esc(n(r.ok))}</td><td data-label="Typical latency">${r.p50 == null ? '—' : `under ${esc(r.p50 >= 1000 ? `${(r.p50 / 1000).toLocaleString('en-US', { maximumFractionDigits: 1 })} s` : `${n(r.p50)} ms`)}`}</td><td data-label="Price">${esc(price(r.cards))}</td></tr>`).join('\n')}
</tbody></table></div><p class="sc-note">Latency is the upper bound of a fixed bucket on the slowest day. Every number here, with p95, success rates and free allowances, is on <a href="/stats">Prices and latency</a>.</p></section>`;
}

// The questions developers ask, answered from the README; the FAQPage JSON-LD repeats them word for word.
const FAQ = [
    { q: 'What is OpenVibe.AI for?', a: 'One API for chat, generation, summaries, classification, extraction and embeddings across model providers, used by every OpenVibe site and open to developers.' },
    { q: 'Can I use the OpenAI SDK?', a: 'Yes. Set the client\'s base URL to https://ai.openvibe.services/v1 and pass your app\'s OpenVibe token as the API key. Chat Completions with tools and streaming work, and each answer names the model that ran.' },
    { q: 'Which models can my app use?', a: 'Through the router, free and local capacity: today a small local model without tools. For anything bigger, name your project\'s own OpenAI-format provider; its key stays a project secret, revealed for one run and never stored.' },
    { q: 'How is AI paid for?', a: 'At cost: each project has quotas and budgets, and every run records its model, usage and cost. Sandbox apps use only free and local capacity, so trying it costs nothing.' },
    { q: 'Does it keep my prompts?', a: 'Not on /v1/chat/completions: each request is a run whose usage, cost and explanation are kept, and the prompt is not.' },
    { q: 'Who can read a run?', a: 'Only the project that made it. Runs, usage and the free allowance are per project, and a person\'s own provider key is never used for an app.' },
];
const faq = () => `<section class="sc-sec" id="faq" aria-labelledby="h-faq"><h2 id="h-faq">Questions developers ask</h2><div class="ai-faq">${FAQ.map((p, i) => `<details${i === 0 ? ' open' : ''}><summary><h3>${esc(p.q)}</h3></summary><p>${esc(p.a)}</p></details>`).join('')}</div></section>`;

function sections({ siteUrl, stats }) {
    const token = [
        'TOKEN=$(curl -s -X POST https://openvibe.network/oauth/token \\',
        '  -d grant_type=client_credentials -d client_id=$APP -d client_secret=$SECRET \\',
        '  -d audience=openvibe.ai | jq -r .access_token)',
        '# a five-minute token for your app (app_<ULID>), scoped to its project',
    ].join('\n');
    const chat = [
        `curl -s -X POST ${siteUrl}/api/v1/chat \\`,
        '  -H "Authorization: Bearer $TOKEN" -H \'Content-Type: application/json\' \\',
        '  -d \'{ "messages": [ { "role": "user", "content": "Name three uses for a paperclip." } ] }\'',
        '# Response: { "run": { "id": "run_…", "status": "succeeded", "output": …, "provenance": …, "explain": … } }',
    ].join('\n');
    const read = [
        `curl -s ${siteUrl}/api/v1/runs/$RUN -H "Authorization: Bearer $TOKEN" | jq .run.explain`,
        '# objective, the provider and model selected, and every candidate with its',
        '# estimated cost, latency and the reason it was passed over',
    ].join('\n');
    const python = [
        '# pip install openai requests',
        'import os, requests',
        'from openai import OpenAI',
        '',
        'token = requests.post("https://openvibe.network/oauth/token", data={',
        '    "grant_type": "client_credentials", "audience": "openvibe.ai",',
        '    "client_id": os.environ["OV_CLIENT_ID"], "client_secret": os.environ["OV_CLIENT_SECRET"],',
        '}).json()["access_token"]                     # lasts five minutes',
        '',
        `client = OpenAI(base_url="${siteUrl}/v1", api_key=token)`,
        'reply = client.chat.completions.create(',
        '    model="auto",                              # the router picks; reply.model names the one that ran',
        '    messages=[{"role": "user", "content": "Name three uses for a paperclip."}],',
        ')',
        'print(reply.model, reply.choices[0].message.content)',
    ].join('\n');
    const node = [
        '// npm i openai',
        "import OpenAI from 'openai';",
        '',
        `const client = new OpenAI({ baseURL: '${siteUrl}/v1', apiKey: token });   // token: as in the Python sample`,
        'const stream = await client.chat.completions.create({',
        "    model: 'auto', stream: true,",
        "    messages: [{ role: 'user', content: 'Name three uses for a paperclip.' }],",
        '});',
        "for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? '');",
    ].join('\n');
    return showcase.hero({
        eyebrow: 'OpenVibe.AI · part of OpenVibe Services · alpha',
        title: 'Many models, one API.', accent: 'Every answer explained.',
        lede: 'Chat, generate, summarize, classify, extract and embed through one API, or point any OpenAI client at it. OpenVibe.AI picks a '
            + 'model by price, measured latency and health, falls back when a provider fails, and tells you on every run which model answered, '
            + 'why it was chosen and what it cost.',
        actions: [{ label: 'Start building', href: PROJECTS_URL, primary: true }, { label: 'See prices and latency', href: '/stats' }],
        note: 'Alpha. OpenVibe.Live and OpenVibe.Network already run their AI here in production; developer apps start in the sandbox, on free and local capacity.',
        aside: { html: runScene() },
    }) + '<section class="sc-sec sc-part-of"><p class="sc-note">Part of <a href="https://openvibe.services/">OpenVibe Services</a>: the building blocks every OpenVibe product runs on, with one console, one account and one SDK.</p></section>' + numbers(stats) + showcase.features({
        id: 'get',
        title: 'What you get',
        items: [
            { icon: 'ov:text', title: 'Six operations, and OpenAI\'s API', text: 'Chat, generate, summarize, classify, extract and embed, with JSON output on a schema. Any OpenAI client works too: point it at /v1 for Chat Completions with tools.' },
            { icon: 'ov:map', title: 'Routing you can read', text: 'Every run carries an explanation: what it optimised for, the model it picked, and every other candidate with its estimated cost and latency.' },
            { icon: 'ov:history', title: 'Fallbacks on the record', text: 'A provider that is down, out of credentials or too slow is skipped and logged. When a fallback answers, the run says so.' },
            { icon: 'ov:host', title: 'Free and local first', text: 'A small open model runs on OpenVibe\'s own server, beside free providers. Sandbox apps use only that capacity, so trying it costs nothing.' },
            { icon: 'ov:account', title: 'Your project\'s runs', text: 'Runs belong to your project: another project can never read them. Usage is metered per project, with a free allowance first.' },
            { icon: 'ov:code', title: 'Open source', text: 'AGPL-3.0, built in the open. Every guarantee on this page has a test in the repository.' },
        ],
    }).replace('<div class="sc-grid">', '<div class="sc-grid" role="region" aria-label="What you get" tabindex="0">') + models(stats)
    + '<section class="sc-sec" id="build" aria-labelledby="h-build"><details class="ai-fold"><summary><h2 id="h-build">Build with it</h2><span>the OpenAI SDK, curl, four steps, sandbox and production</span></summary>'
    + showcase.code({
        id: 'openai',
        title: 'Use the OpenAI SDK you already have',
        lede: `Point its base URL at ${siteUrl}/v1 and use your app's OpenVibe token as the key. Streaming and tools work; the answer's model names the model that ran.`,
        samples: [
            { label: 'Python', lang: 'python', code: python },
            { label: 'Node, streaming', lang: 'js', code: node },
        ],
    }) + showcase.code({
        id: 'examples',
        title: 'Token, chat, explain',
        lede: 'With an app from OpenVibe.Services: get a token from OpenVibe.Network, call an operation, then read why that model answered.',
        samples: [
            { label: 'Token', lang: 'bash', code: token },
            { label: 'Chat', lang: 'bash', code: chat },
            { label: 'Explain', lang: 'bash', code: read },
        ],
    }) + showcase.steps({
        title: 'Start in four steps',
        items: [
            { title: 'Create a project', text: 'Sign in at openvibe.services/projects with your OpenVibe account and create a project.', href: PROJECTS_URL },
            { title: 'Add an app', text: 'Add an app to it. A confidential app gets a client id and a secret, shown once.' },
            { title: 'Get a token', text: 'Exchange them at OpenVibe.Network for a five-minute token with the audience openvibe.ai.' },
            { title: 'Call an operation', text: 'POST to /api/v1/chat or any of the other five, and keep the run id to read it later.' },
        ],
    }) + showcase.limits({
        title: 'Sandbox and production',
        lede: 'Both environments call the same API; the token says which one an app is in.',
        columns: ['Sandbox', 'Production'],
        rows: [
            { label: 'Access to ai.app.run', values: ['Every sandbox app, without asking', 'Once OpenVibe staff add it to the project'] },
            { label: 'Models', values: ['Free and local capacity only', 'Free and local capacity; metered models open with project budgets'] },
            { label: 'Your project\'s own provider', values: ['On /v1/chat/completions, keyed by a project secret granted to ai', 'The same'] },
            { label: 'Free allowance', values: ['Per project, per provider', 'Per project, per provider'] },
            { label: 'Who can read a run', values: ['The project that made it', 'The project that made it'] },
            { label: 'A person\'s own provider key', values: ['Never used', 'Never used'] },
        ],
    }) + '</details></section>' + faq() + showcase.nextSteps({
        items: [
            { what: 'Prices and latency', text: 'Measured per provider and model over the last seven days.', href: '/stats' },
            { what: 'Create a project and an app', text: 'Sign in with your OpenVibe account; the sandbox is open to every project.', href: PROJECTS_URL, to: 'services' },
            { what: 'API reference', text: 'The OpenAPI document generated from the published contracts.', href: API_DOCS_URL, to: 'services' },
            { what: 'Developer guide', text: 'Tokens, limits, billing and the sandbox, in full.', href: GUIDE },
        ],
    });
}

// What the kit does not draw: the numbers row, the FAQ cards, and code samples one under another (their lines are long).
const HOME_STYLE = `<style>
.ai-scene{position:relative;width:min(100%,370px);margin:0 auto;display:grid;gap:10px}.ai-sc-q{display:grid;gap:4px;padding:12px 14px;border-radius:14px;border:1px solid var(--border,#1f2d47);background:var(--bg-card,var(--bg-secondary,#101828))}.ai-sc-q span{font:600 11.5px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--text-muted,#7386a3)}.ai-sc-q b{font-size:14.5px;color:var(--text-primary,#e6edf7)}.ai-sc-run{display:grid;gap:10px;padding:14px;border-radius:16px;border:1px solid color-mix(in srgb,var(--accent,#3b82f6) 40%,var(--border,#1f2d47));background:var(--bg-card,var(--bg-secondary,#101828));box-shadow:0 12px 30px rgba(0,0,0,.22)}.ai-sc-head{display:flex;justify-content:space-between;align-items:baseline;gap:10px;flex-wrap:wrap}.ai-sc-head b{font-size:14px;color:var(--text-primary,#e6edf7)}.ai-sc-head span{font-size:12px;color:var(--text-muted,#7386a3)}.ai-sc-list{list-style:none;margin:0;padding:0;display:grid;gap:6px}.ai-sc-cand{display:grid;grid-template-columns:18px minmax(0,1fr) auto auto;gap:10px;align-items:center;padding:8px 10px;border-radius:10px;font-size:12.5px;color:var(--text-secondary,#96a7c2);font-variant-numeric:tabular-nums}.ai-sc-cand code{font-size:12.5px;color:var(--text-primary,#e6edf7);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ai-sc-cand em{grid-column:2/-1;margin-top:-4px;font-style:normal;font-size:11.5px;color:var(--text-muted,#7386a3)}.ai-sc-cand.is-on{background:color-mix(in srgb,var(--accent,#3b82f6) 14%,transparent)}.ai-sc-tick{color:var(--accent,#3b82f6);font-weight:800}.ai-sc-why{margin:0;font-size:12.5px;color:var(--text-secondary,#96a7c2);border-top:1px solid var(--border,#1f2d47);padding-top:10px}
.ai-num{margin-top:28px}.ai-num ul{list-style:none;margin:0;padding:0;display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr))}
.ai-num a{display:flex;flex-direction:column;gap:2px;height:100%;padding:14px 16px;border-radius:14px;border:1px solid var(--border,#1f2d47);background:var(--bg-secondary,#101828);color:inherit;text-decoration:none}
.ai-num a:hover,.ai-num a:focus-visible{border-color:var(--accent,#3b82f6)}.ai-num b{font-size:26px;font-weight:800;letter-spacing:-.5px;line-height:1.15}.ai-num span{font-size:13px;line-height:1.35;color:var(--text-secondary,#96a7c2)}
#openai .sc-code,#examples .sc-code{grid-template-columns:minmax(0,1fr)}
#models table{min-width:860px}#models td:nth-child(3){min-width:190px}#models td,#models th{vertical-align:top}#models th code{white-space:nowrap}#models td:nth-child(4),#models td:nth-child(5){white-space:nowrap}
.ai-faq{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(min(320px,100%),1fr))}
.ai-faq>details{padding:16px 18px;border-radius:16px;border:1px solid var(--border,#1f2d47);background:var(--bg-secondary,#101828)}
.ai-faq h3{margin:0;font-size:15.5px;line-height:1.35}.ai-faq p{margin:6px 0 0;font-size:14px;line-height:1.55;color:var(--text-secondary,#96a7c2)}
.ai-faq summary{list-style:none;cursor:pointer}.ai-faq summary::-webkit-details-marker{display:none}.ai-faq summary h3::after{content:'+';float:right;margin-left:10px;color:var(--text-muted,#7386a3);font-weight:400}.ai-faq details[open] summary h3::after{content:'\\2212'}
/* 6 touch targets (2026-10-29). */
@media (pointer:coarse){.ai-faq summary{min-height:44px}}
.ai-fold{border:1px solid var(--border,#1f2d47);border-radius:16px;background:var(--bg-secondary,#101828)}
.ai-fold>summary{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:56px;padding:0 18px;cursor:pointer;list-style:none}
.ai-fold>summary::-webkit-details-marker{display:none}.ai-fold>summary h2{margin:0}
.ai-fold>summary span{color:var(--text-muted,#7386a3);font-weight:600;font-size:.86rem;text-align:right}
.ai-fold>summary:focus-visible{outline:2px solid var(--accent,#3b82f6);outline-offset:-2px;border-radius:16px}
.ai-fold .sc-sec{max-width:none;margin:0;padding:0 18px 18px}
/* Phones (2026-10-29): a taste and a door. */
@media (max-width:599px){
.ai-num ul{display:flex;flex-wrap:nowrap;overflow-x:auto;scrollbar-width:none;gap:8px;margin:0 -16px;padding:0 16px 2px}.ai-num ul::-webkit-scrollbar{display:none}.ai-num li{flex:0 0 auto;width:148px}
@media (max-width:600px){#models .sc-table-wrap{overflow:visible}#models .sc-table-wrap{border:0;border-radius:0}#models table.sc-table{min-width:0;border-collapse:separate}#models .sc-table td{min-width:0!important;white-space:normal!important}#models .sc-table td code{overflow-wrap:anywhere}#models .sc-table,#models .sc-table tbody,#models .sc-table tr,#models .sc-table tbody th,#models .sc-table td{display:block;width:auto}#models .sc-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}#models .sc-table tr{margin:0 0 8px;padding:12px 14px;border:1px solid var(--border,color-mix(in srgb,currentColor 14%,transparent));border-radius:12px;background:var(--bg-card,color-mix(in srgb,currentColor 3%,transparent))}#models .sc-table tbody th{padding:0 0 6px;border:0;white-space:normal;overflow-wrap:anywhere}#models .sc-table td{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:3px 0;border:0;font-size:.86rem;text-align:right}#models .sc-table td::before{content:attr(data-label);flex:none;color:var(--text-muted,color-mix(in srgb,currentColor 62%,transparent));text-align:left}}#get .sc-grid{display:flex;flex-wrap:nowrap;overflow-x:auto;scroll-snap-type:x mandatory;scroll-padding-inline:16px;scrollbar-width:none;gap:10px;margin:0 -16px;padding:0 16px 4px}#get .sc-grid::-webkit-scrollbar{display:none}#get .sc-grid>*{flex:0 0 80%;min-width:0;scroll-snap-align:start}
.ai-fold>summary span{display:none}
}
/* Touch targets on phones (fleet audit, 2026-10-29): touch pointers only. */
@media (pointer: coarse){
.ai-faq>summary{min-height:44px}
}
</style>`;

const NAV_LINKS = [{ label: 'Prices', href: '/stats' }, { label: 'Guide', href: GUIDE }];
const FOOTER = { service: 'ai', variant: 'full', mount: '#ov-footer', brandName: SITE_NAME, updates: '/updates' };

// The page's type: shell.page sets no font and showcase.css styles only its own sections, so without these rules
// /updates fell back to the browser's Times New Roman (domain sweep, 2026-11-01). Zero specificity: any site rule wins.
const UPDATES_FONT = "<style>:where(body){font-family:var(--ov-font,'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif)}:where(main.page){display:block;max-width:880px;margin:0 auto;padding:24px max(16px,env(safe-area-inset-right,0px)) 56px max(16px,env(safe-area-inset-left,0px))}:where(.ov-updates h1){font-size:clamp(1.6rem,5.4vw,2.2rem);line-height:1.15;margin:0 0 10px;text-wrap:balance}</style>";

// /stats in the site's own Frame and type. A table on a wide screen; on a phone each row is a card that names its
// numbers (the labels come from the cells' data-label), so nothing scrolls sideways and nothing is left out.
const STATS_STYLE = `<style>
.st-head{margin-top:clamp(20px,4vw,44px);padding-top:0}.st-head h1{font-size:clamp(28px,6vw,44px);line-height:1.1;letter-spacing:-.8px;margin:0 0 12px;font-weight:800;text-wrap:balance}
.st-table td,.st-table th{vertical-align:top}.st-table code{white-space:nowrap}.st-table .nowrap{white-space:nowrap}.st-table td[data-label="Free allowance"] .nowrap{white-space:normal}
.st-table td[data-label="Model"] code{font-weight:700;color:var(--text-primary,#e6edf7)}
.st-caps{display:flex;flex-wrap:wrap;gap:4px}.st-caps span{padding:1px 8px;border-radius:999px;font-size:12px;line-height:1.6;border:1px solid var(--border,#1f2d47);color:var(--text-secondary,#96a7c2)}
.st-ok{color:var(--success-text,var(--success,#22c55e))}.st-none{color:var(--text-muted,#7386a3)}
.st-empty{padding:18px;border-radius:14px;border:1px dashed var(--border,#1f2d47);color:var(--text-secondary,#96a7c2)}
@media (min-width:821px){.st-table{min-width:860px}.st-table td[data-label="Capability"]{min-width:200px}}
@media (max-width:820px){
.st-wrap{border:0;border-radius:0;overflow:visible}
.st-table,.st-table tbody{display:block}
.st-table thead{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.st-table tr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) minmax(0,1fr);gap:12px 14px;margin:0 0 12px;padding:16px;border:1px solid var(--border,#1f2d47);border-radius:16px;background:var(--bg-secondary,#101828)}
.st-table tr:last-child>*{border-bottom:0}
.st-table td{display:block;padding:0;border:0;min-width:0}
.st-table td::before{content:attr(data-label);display:block;margin-bottom:3px;font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:var(--text-muted,#7386a3)}
.st-table td[data-label="Model"]{order:-2;grid-column:1/-1;font-size:16px}.st-table td[data-label="Model"]::before{display:none}
.st-table td[data-label="Model"] code{white-space:normal;overflow-wrap:anywhere}
.st-table td[data-label="Provider"]{order:-1;grid-column:1/-1}.st-table td[data-label="Provider"]::before{display:inline;margin-right:6px}
.st-table td[data-label="Capability"],.st-table td[data-label="Price"],.st-table td[data-label="Free allowance"]{grid-column:1/-1}
}
</style>`;

/**
 * /stats: price and latency of every model OpenVibe.AI called in the window, from provider_stats_daily and the rate
 * cards only: nothing here is per caller. rows: { provider, model, capability, requests, ok, p50, p95, cards }, most
 * answered first. The cells are the console's own formatters (views.statsFormat), so the numbers read the same there.
 */
function renderStats({ siteUrl, days, from, to, rows = [] }) {
    const { statsFormat: f } = require('./console/views');
    const site = String(siteUrl).replace(/\/+$/, '');
    const list = rows.slice().sort((a, b) => (Number(b.ok) || 0) - (Number(a.ok) || 0) || (Number(b.requests) || 0) - (Number(a.requests) || 0));
    const caps = (c) => { const l = String(c || '').split(/,\s*/).filter(Boolean); return l.length ? `<span class="st-caps">${l.map((x) => `<span>${esc(x)}</span>`).join(' ')}</span>` : '—'; };
    const rate = (r) => { const s = f.rate(r.ok, r.requests); return Number(r.ok) > 0 ? `<span class="st-ok">${esc(s)}</span>` : `<span class="st-none">${esc(s)}</span>`; };
    const caption = `Providers and models, ${from} to ${to}`;
    const table = list.length
        ? `<div class="sc-table-wrap st-wrap" role="region" tabindex="0" aria-labelledby="h-rows"><table class="sc-table st-table"><caption class="sr-only">${esc(caption)}</caption>
<thead><tr>${['Provider', 'Model', 'Capability', 'p50', 'p95', 'Success rate', 'Price', 'Free allowance'].map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>
${list.map((r) => `<tr><td data-label="Provider"><code>${esc(r.provider)}</code></td><td data-label="Model">${r.model ? `<code>${esc(r.model)}</code>` : '—'}</td><td data-label="Capability">${caps(r.capability)}</td>`
        + `<td data-label="p50" class="nowrap">${esc(f.ms(r.p50))}</td><td data-label="p95" class="nowrap">${esc(f.ms(r.p95))}</td><td data-label="Success rate">${rate(r)}</td>`
        + `<td data-label="Price">${f.price(r.cards)}</td><td data-label="Free allowance">${f.allowance(r.cards)}</td></tr>`).join('\n')}
</tbody></table></div>`
        : `<p class="st-empty">Nothing to measure yet: no provider calls in the last ${esc(days)} days.</p>`;
    return shell.page({
        name: SITE_NAME, service: 'ai', lang: 'en',
        title: 'Price and latency',
        siteName: SITE_NAME,
        description: `Price and latency of every AI model OpenVibe.AI called in the last ${days} days: p50 and p95 latency, success rate, price per million tokens and the free allowance.`,
        canonical: `${site}/stats`,
        agentLayer: true, llms: '/llms.txt',   // the head names the Markdown twin (SEO-1)
        robots: 'index,follow',
        navbar: { service: 'ai', apiBase: NETWORK_URL, links: NAV_LINKS, history: { type: 'page', title: SITE_NAME } },
        footer: FOOTER, home: '/', navLinks: NAV_LINKS,
        head: [appIcon.headTags({ site: 'ai' }), `<link rel="stylesheet" href="${ovServe.url(showcase.STYLESHEET)}">`, HOME_STYLE, STATS_STYLE].join('\n'),
        body: `<div id="navbar-mount"></div>
<main id="main" class="page">
<section class="sc-sec st-head"><p class="sc-eyebrow">Prices and latency</p><h1>What each model costs, and how fast it answered</h1>
<p class="sc-lede">Every provider and model AI called in the last ${esc(days)} UTC days (${esc(from)} to ${esc(to)}). Latency is the upper bound of a fixed latency bucket, the slowest day in the window; prices are per million tokens from the current rate cards. Nothing here is per caller.</p></section>
${numbers({ days, rows })}
<section class="sc-sec" aria-labelledby="h-rows"><h2 id="h-rows">${esc(caption)}</h2>
${table}
<p class="sc-note">Apps on the router get free and local capacity; a project can name its own provider for anything bigger. <a href="/">How OpenVibe.AI works</a>.</p></section>
</main>`,
    });
}

/** /updates: what shipped on this site (the network's shared update log, openvibe-shared/frame updatesBody). */
function renderUpdates({ siteUrl }) {
    return shell.page({
        name: SITE_NAME, service: 'ai', lang: 'en',
        title: `What shipped on ${SITE_NAME}`,
        siteName: SITE_NAME,
        description: `Every change deployed to ${SITE_NAME}, newest first.`,
        canonical: `${siteUrl}/updates`,
        agentLayer: true, llms: '/llms.txt',
        robots: 'index, follow',
        navbar: { service: 'ai', apiBase: NETWORK_URL, links: NAV_LINKS, history: { type: 'page', title: SITE_NAME } },
        footer: FOOTER, home: '/', navLinks: NAV_LINKS,
        head: [appIcon.headTags({ site: 'ai' }), UPDATES_FONT].join('\n'),
        body: `<div id="navbar-mount"></div>
<main id="main" class="page">
${frame.updatesBody({ service: 'ai', siteName: SITE_NAME })}
</main>
<script src="${ovServe.url('shipped.js')}" defer></script>`,
    });
}

function renderHome({ siteUrl, stats = null }) {
    const navLinks = NAV_LINKS;
    const nav = { service: 'ai', apiBase: NETWORK_URL, links: navLinks, history: { type: 'page', title: SITE_NAME } };
    const footer = FOOTER;
    const site = String(siteUrl).replace(/\/+$/, '');
    return shell.page({
        name: SITE_NAME, service: 'ai', lang: 'en',
        title: `${SITE_NAME}: many models, one API, every answer explained`,
        siteName: SITE_NAME,
        description: DESCRIPTION,
        summary: SUMMARY,
        canonical: `${siteUrl}/`,
        agentLayer: true, llms: '/llms.txt',
        robots: 'index, follow',
        jsonLd: [
            seo.jsonLd.website({ name: SITE_NAME, url: site, description: DESCRIPTION }),
            seo.jsonLd.softwareApp({ name: SITE_NAME, url: `${site}/`, description: DESCRIPTION, category: 'DeveloperApplication', keywords: 'ai api, llm router, openai compatible api, model routing, ai gateway, open source' }),
            seo.jsonLd.faq(FAQ),
        ],
        navbar: nav, footer, home: '/', navLinks,
        head: [
            appIcon.headTags({ site: 'ai' }),
            `<link rel="stylesheet" href="${ovServe.url(showcase.STYLESHEET)}">`,
            HOME_STYLE,
        ].join('\n'),
        body: `<div id="navbar-mount"></div>
<main id="main" class="page">
${sections({ siteUrl, stats })}
</main>`,
    });
}

/**
 * The public page catalogue: /sitemap.xml lists these paths and /llms-full.txt describes them, so the
 * two artifacts cannot drift apart. The API reference is a section body rather than a page: it is
 * generated from the contracts at openvibe.services/docs/api, not served from this origin.
 */
const PUBLIC_PAGES = [
    { path: '/', title: 'OpenVibe.AI home', text: 'One API for chat, generation, summaries, classification, extraction and embeddings across many models, OpenAI-compatible. Every run says which model answered, why it was chosen and what it cost; developer apps, tokens and the sandbox are explained here.' },
    { path: '/stats', title: 'Prices and measured latency', text: 'Rate cards per provider and model and the measured p50 and p95 latency from the last seven days, with the number of calls each model answered. Nothing per caller.' },
    { path: '/updates', title: 'What shipped on OpenVibe.AI', text: 'The shared changelog for OpenVibe.AI, newest first.' },
];

function llmsFullTxt({ siteUrl }) {
    return seo.llmsFull({
        site: SITE_NAME,
        summary: SUMMARY,
        base: siteUrl,
        maxBytes: 256 * 1024,
        sections: [
            { title: 'Pages', pages: PUBLIC_PAGES.map((p) => ({ url: `${siteUrl}${p.path}`, title: p.title, text: p.text })) },
            { title: 'Developer API', body: [
                `OpenAPI reference (generated from the published contracts): ${API_DOCS_URL}`,
                `Developer guide (tokens, limits, billing, sandbox): ${GUIDE}`,
                `Create a project and an app: ${PROJECTS_URL}`,
                `POST ${siteUrl}/api/v1/chat, /generate, /summarize, /classify, /extract, /embed`,
                `POST ${siteUrl}/v1/chat/completions and GET ${siteUrl}/v1/models (OpenAI-compatible)`,
                `GET ${siteUrl}/api/v1/runs/:id for your own runs`,
            ].join('\n') },
        ],
    });
}

// llmstxt.org: the pages as links, each of this site's own at its Markdown twin (AGT-5, openvibe-shared 4.108.0's markdown
// mode); the developer-app facts as plain lines; ## Optional last.
function llmsTxt({ siteUrl, creations = [] }) {
    const head = seo.llmsTxt({
        name: SITE_NAME,
        summary: DESCRIPTION,
        markdown: true,
        base: siteUrl,
        sections: [
            { title: 'Start here', links: [
                { title: 'What AI can make (the same catalogue as data; public, cached, CORS open)', url: `${siteUrl}/api/v1/creations` },
                { title: 'What AI can make, as Markdown', url: `${siteUrl}/api/v1/creations.md` },
                { title: 'The human site (home, prices, status, console)', url: 'https://openvibe.exchange/' },
                { title: 'Developer guide (tokens, limits, billing, sandbox)', url: GUIDE },
                { title: 'API reference (OpenAPI, generated from the contracts)', url: API_DOCS_URL },
                { title: 'Create a project and an app', url: PROJECTS_URL },
            ] },
        ],
    });
    const optional = seo.llmsTxt({ name: '', sections: [], optional: [
        { title: 'Owner AI operator console', url: 'https://openvibe.exchange/console' },
        { title: 'Your keys and accounts', url: 'https://openvibe.exchange/privacy/keys' },
        { title: 'Source (AGPL-3.0)', url: SOURCE },
    ], markdown: true, base: siteUrl }).split('\n## Optional\n')[1];
    return [
        head.replace(/\n+$/, ''),
        '',
        '## Developer apps',
        '',
        '- Token: POST https://openvibe.network/oauth/token with grant_type=client_credentials, your app\'s client id and secret, audience=openvibe.ai (five minutes).',
        `- Operations: POST ${siteUrl}/api/v1/chat, /generate, /summarize, /classify, /extract, /embed; GET ${siteUrl}/api/v1/runs/:id for your own runs.`,
        `- OpenAI-compatible: POST ${siteUrl}/v1/chat/completions (Chat Completions with tools; stream: true streams the upstream's deltas) and GET ${siteUrl}/v1/models (the models that answer first; ?available=1 lists only those; with no token it answers the public list, each model with its price, context, availability and free: true when a key calls it at no cost), with the same token. Point an OpenAI client's base URL at ${siteUrl}/v1.`,
        `- An app's own provider: add x_openvibe.provider { base_url, model, secret } to name the project's own OpenAI-format API; secret is a project secret granted to ai for reveal to that origin (ADR-056), revealed per run and never stored.`,
        '- Every run response carries explain: the objective, the model selected and every candidate with its estimated cost, latency and excluded reason.',
        '- Sandbox apps run on free and local capacity only; runs, usage and the free allowance are per project; a person\'s own provider key is never used for an app.',
        '',
        '## What AI can make',
        '',
        `The live catalogue, built from the registered workflows and tasks: ${creations.length} creation${creations.length === 1 ? '' : 's'} today. Each line names what a person gives it, what comes back, who may use it, whether it can cost coins and where to start.`,
        '',
        renderMarkdown(creations, { heading: false }),
        '',
        '## Command line',
        '',
        'Public AI JSON and Markdown with curl and jq:',
        '',
        '```sh',
        `curl -fsS "${siteUrl}/api/v1/creations" | jq '.count'`,
        `curl -fsS "${siteUrl}/api/health" | jq '{status, service}'`,
        `curl -fsS "${siteUrl}/api/v1/creations.md" | head -20`,
        '```',
        '',
        `## Optional\n${optional}`,
    ].join('\n');
}

/**
 * The page a browser gets for a path nothing serves: the site's own Frame, one way back, and no clue
 * about what was asked for. An API client keeps the problem document (server/app.js).
 */
function renderNotFound({ siteUrl = 'https://ai.openvibe.services' } = {}) {
    const host = String(siteUrl).replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    return shell.page({
        name: SITE_NAME, service: 'ai', lang: 'en',
        title: `Page not found · ${SITE_NAME}`,
        siteName: SITE_NAME,
        description: `There is no page at this address on ${host}.`,
        robots: 'noindex, follow',
        navbar: { service: 'ai', apiBase: NETWORK_URL, links: NAV_LINKS, history: { type: 'page', title: SITE_NAME } },
        footer: FOOTER, home: '/', navLinks: NAV_LINKS,
        head: [
            appIcon.headTags({ site: 'ai' }),
            `<link rel="stylesheet" href="${ovServe.url(showcase.STYLESHEET)}">`,
        ].join('\n'),
        body: `<div id="navbar-mount"></div>
<main id="main" class="page">
<h1>Page not found</h1>
<p>There is no page at this address on ${esc(host)}. The link may be old or mistyped.</p>
<div class="sc-actions">
<a class="sc-btn sc-primary" href="/">${SITE_NAME} home</a>
<a class="sc-btn" href="/stats">Prices and latency</a>
<a class="sc-btn" href="${GUIDE}">Developer guide</a>
</div>
</main>`,
    });
}

module.exports = { renderHome, renderUpdates, renderStats, llmsTxt, llmsFullTxt, PUBLIC_PAGES, HOME_CSP, SITE_NAME, renderNotFound, FAQ, DESCRIPTION };
