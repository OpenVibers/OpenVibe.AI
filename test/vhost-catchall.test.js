'use strict';
// deploy/nginx/ai.openvibe.services.conf: the catch-all hands GET/HEAD to the app, so browsers get its /favicon.ico and
// its own 404 page (with lang and the Frame) instead of nginx's bare page; every other method is refused at nginx.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const conf = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'nginx', 'ai.openvibe.services.conf'), 'utf8');
const catchAll = conf.slice(conf.lastIndexOf('    location / {'));
assert.match(catchAll, /limit_except GET HEAD \{ deny all; \}/, 'the catch-all only passes GET and HEAD');
assert.match(catchAll, /proxy_pass http:\/\/127\.0\.0\.1:4700;/, 'and lets the app answer (favicon, 404 page)');
assert.ok(!/location \/ \{\s*return 404;\s*\}/.test(conf), "nginx's bare 404 page (no lang) is gone");
assert.match(conf, /location ~\* \^\/metrics\(\/\|\$\) \{ return 404; \}/, '/metrics stays refused');
const reports = /location = \/release-metrics \{([\s\S]*?)\n    \}/.exec(conf);
assert.ok(reports && /limit_except POST \{ deny all; \}/.test(reports[1]) && /proxy_pass http:\/\/127\.0\.0\.1:4700;/.test(reports[1]), 'open tabs\' release reports (POST /release-metrics) reach the app');
assert.ok(conf.indexOf('location = /release-metrics') < conf.lastIndexOf('    location / {'), 'before the GET-only catch-all');
// 2026-11-12: Decisions is a public API (Exchange's /decisions page names it), so it passes like the direct operations.
const apps = /location ~ \^\/api\/v1\/\(([a-z|]+)\)\$ \{([\s\S]*?)\n    \}/.exec(conf);
assert.ok(apps && apps[1].split('|').includes('decisions'), 'POST /api/v1/decisions reaches the app');
assert.ok(/limit_except POST \{ deny all; \}/.test(apps[2]) && /limit_req zone=ovai_apps/.test(apps[2]), 'POST only, rate limited like the other operations');
// 2026-11-13: the compatible API beyond chat, messages and models was answered by the app but refused by nginx (403 on
// ai.openvibe.services, 404 on api.openvibe.exchange). Every route passes on both hosts, and Gemini's path never logs a query.
const exchangeConf = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'nginx', 'api.openvibe.exchange.conf'), 'utf8');
for (const [name, text] of [['ai.openvibe.services', conf], ['api.openvibe.exchange', exchangeConf]]) {
    const many = /location ~ \^\/v1\/\(([a-z|/]+)\)\$ \{([\s\S]*?)\n    \}/.exec(text);
    assert.ok(many, `${name}: the compatible POST routes`);
    assert.deepStrictEqual(many[1].split('|').sort(), ['completions', 'embeddings', 'images/generations', 'moderations', 'rerank', 'responses'], name);
    assert.ok(/limit_except POST \{ deny all; \}/.test(many[2]) && /proxy_buffering off;/.test(many[2]), `${name}: POST only, streamed`);
    assert.ok(/location = \/v1\/audio\/transcriptions \{[\s\S]*?client_max_body_size 6m;/.test(text), `${name}: the transcription upload`);
    assert.ok(/location = \/v1\/generation \{/.test(text), `${name}: GET /v1/generation`);
    const gemini = /location ~ \^\/v1beta\/models\/[^\n]*\{([\s\S]*?)\n    \}/.exec(text);
    assert.ok(gemini && /access_log \S+ ovai_noquery;/.test(gemini[1]), `${name}: Gemini's path logs no query (a ?key= never reaches a log)`);
}
assert.match(conf, /log_format ovai_noquery '[^']*\$uri[^']*';/, 'the path-only log format (no $request, no $args)');
assert.ok(!/log_format ovai_noquery '[^']*(\$request |\$request"|\$args|\$request_uri)/.test(conf), 'it never logs the query');
// 2026-11-14: the public price table (plan §AB.10, §AB.17) is a GET like the creations list: it passes.
const prices = /location ~ \^\/api\/v1\/prices\/\(([a-z|]+)\)\$ \{([\s\S]*?)\n    \}/.exec(conf);
assert.ok(prices && prices[1].split('|').sort().join(',') === 'gpus,servers', 'GET /api/v1/prices/{gpus,servers} reaches the app');
assert.ok(/limit_except GET OPTIONS \{ deny all; \}/.test(prices[2]), 'GET only');
// 2026-11-17: a service's per-person reads (Actor's fall back to the person's key, its check that a turn fits) answered
// this host's /api/ 404: they pass, GET only, one person id each.
const reads = /location ~ "\^\/api\/v1\/\(([a-z|-]+)\)\/usr_[^"]+" \{([\s\S]*?)\n    \}/.exec(conf);
assert.ok(reads && reads[1].split('|').sort().join(',') === 'allowance,allowed-keys', 'GET /api/v1/{allowed-keys,allowance}/usr_… reaches the app');
assert.ok(/limit_except GET \{ deny all; \}/.test(reads[2]) && /proxy_pass http:\/\/127\.0\.0\.1:4700;/.test(reads[2]), 'GET only, to the app');
assert.ok(conf.indexOf('(allowed-keys|allowance)') < conf.indexOf('    location /api/ {'), 'before the /api/ 404');
// 2026-12-23: OpenVibe Find on api.openvibe.exchange. nginx waits longer than a find may run (it answers what it has by
// FIND_TIME_MS), else the caller gets a 504 for a find that ran on and was charged; a 5 MB photo fits as base64 JSON.
{
    const { FIND_TIME_MS } = require('../server/search/find-profiles');
    const find = /location = \/v1\/find \{([\s\S]*?)\n    \}/.exec(exchangeConf);
    assert.ok(find && /limit_except POST \{ deny all; \}/.test(find[1]) && /proxy_pass http:\/\/127\.0\.0\.1:4700;/.test(find[1]), 'POST /v1/find reaches the app');
    const wait = /proxy_read_timeout (\d+)s;/.exec(find[1]);
    assert.ok(wait && Number(wait[1]) * 1000 >= FIND_TIME_MS + 10000, `nginx waits ${wait && wait[1]} s for a find that may run ${FIND_TIME_MS / 1000} s`);
    const body = /client_max_body_size (\d+)m;/.exec(find[1]);
    assert.ok(body && Number(body[1]) * 1024 * 1024 >= Math.ceil(5 * 1024 * 1024 / 3) * 4 + 64 * 1024, 'a 5 MB photo as a data URL fits');
    const profiles = /location = \/v1\/find\/profiles \{([\s\S]*?)\n    \}/.exec(exchangeConf);
    assert.ok(profiles && /limit_except GET \{ deny all; \}/.test(profiles[1]), 'GET /v1/find/profiles');
}
console.log('vhost catch-all: GET/HEAD reach the app (favicon, 404 page); other methods refused; /metrics refused; POST /release-metrics passes; POST /api/v1/decisions passes; the public price table passes');
