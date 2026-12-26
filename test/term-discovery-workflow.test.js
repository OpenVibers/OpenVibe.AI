'use strict';
// network.term_discovery (plan-link-graph-1218 piece 4): the publishing-time extraction template and workflow are
// registered, ask for strict JSON of notable outside concepts only, exclude people and OpenVibe's own sites, and use
// the cheapest small structured route.
const assert = require('assert');
const mod = require('../server/workflows/term-discovery');
const { templates, workflows, ROUTE, SYSTEM } = mod;
const template = templates[0];
const workflow = workflows[0];

assert.strictEqual(template.key, 'network.term_discovery');
assert.strictEqual(workflow.key, 'network.term_discovery');
assert.strictEqual(workflow.namespace, 'network');
assert.strictEqual(workflow.owner, 'network');
assert.deepStrictEqual(workflow.output_schema.properties.concepts.items, { type: 'string', maxLength: 80 });
assert.strictEqual(workflow.output_schema.properties.concepts.maxItems, 8);
assert.deepStrictEqual(workflow.input_schema.required, ['site', 'url', 'revision', 'title', 'text']);
assert.strictEqual(workflow.input_schema.properties.revision.maxLength, 128);
assert.strictEqual(workflow.metadata.retain_input, false, 'published page text is never retained on the run record');
assert.strictEqual(workflow.metadata.effort, 'low');
assert.strictEqual(workflow.default_route, 'network.term_discovery');
assert.strictEqual(workflow.steps[0].template, 'network.term_discovery');
assert.strictEqual(workflow.steps[0].output, 'json');
assert.strictEqual(workflow.steps[0].params.max_tokens, 600);
assert.strictEqual(workflow.cache_mode, 'none');
assert.deepStrictEqual(ROUTE.settings.constraints, { objective: 'cheapest', latency_class: 'interactive' });
assert.strictEqual(ROUTE.settings.response_format, 'json');
assert.strictEqual(template.system_prompt, SYSTEM);
assert.match(SYSTEM, /Never return a person's name/);
assert.match(SYSTEM, /Never return an OpenVibe site, product, feature or term/);
assert.match(SYSTEM, /IP address/);
assert.match(SYSTEM, /domain name/);
assert.match(SYSTEM, /STRICT JSON only/);
assert.match(template.user_prompt, /Publication site: \{\{site\}\}/);
assert.match(template.user_prompt, /Revision: \{\{revision\}\}/);
assert.match(template.user_prompt, /Text:\n\{\{text\}\}/);
assert.doesNotMatch(template.user_prompt + template.system_prompt, /\$\{/);

const seed = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'workflows', 'seed.js'), 'utf8');
assert.match(seed, /const termDiscovery = require\('\.\/term-discovery'\)/);
assert.match(seed, /seedVersioned\('route', 'network\.term_discovery'/);
assert.match(seed, /\.\.\.termDiscovery\.templates/);
assert.match(seed, /\.\.\.termDiscovery\.workflows/);

console.log('term discovery workflow: strict JSON outside concepts, people and OpenVibe excluded, cheapest structured route, seeded');
