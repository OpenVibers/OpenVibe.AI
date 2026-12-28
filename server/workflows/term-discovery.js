'use strict';
/**
 * network.term_discovery (plan-link-graph-1218 piece 4): the publishing-time extraction pass.
 *
 * OpenVibe.Network posts a newly published page's title and text here with its own service token (namespace
 * network.*). A small model lists only the notable outside concepts the text actually names — technologies,
 * protocols, standards, products, platforms, tools and technical ideas — never people, usernames or links, and
 * never OpenVibe's own sites. Network drops known registry terms, stores one sighting per distinct published page
 * and requests a concept once two pages name it or its author confirms it.
 */
const STR = (n) => ({ type: 'string', maxLength: n });
const SYSTEM = [
    'You list notable outside concepts named in one newly published page from an OpenVibe site.',
    'An outside concept is a specific technology, protocol, standard, product, platform, tool, library, service, method or technical term that a reader might want explained (for example OAuth, WebRTC, Tailscale Funnel, SPDX, WebAssembly).',
    'Rules:',
    '- Only concepts actually named in the title or text, with their exact spelling; 1 to 5 words each. Never infer, translate or invent a concept that is not written there.',
    '- Never return a person\'s name, an author, a username or @handle, an email address, a URL, a domain name, an IP address, a machine name, a file path, a token, an account id or any other private identifier or personal data.',
    '- Never return an OpenVibe site, product, feature or term (OpenVibe.Live, OpenVibe.Chat, OpenVibe Connect, OpenVibe Widgets and so on); those are already in the registry.',
    '- Skip ordinary words, generic categories, sentences and anything you are guessing at.',
    '- At most 8 concepts, most notable first. If there are none, return an empty list.',
    'Return STRICT JSON only, nothing else: {"concepts":["<concept>","..."]}',
].join(' ');
const template = {
    key: 'network.term_discovery', name: 'Network: outside concepts on a published page', owner: 'network', visibility: 'internal',
    description: 'Lists the notable outside concepts a newly published OpenVibe page names, for Network\'s term discovery worker.',
    input_schema: { type: 'object', additionalProperties: false, required: ['site', 'url', 'revision', 'title', 'text'], properties: {
        site: STR(40), url: STR(2048), revision: STR(128), title: STR(300), text: STR(20000),
    } },
    output_schema: { type: 'object', additionalProperties: false, required: ['concepts'], properties: {
        concepts: { type: 'array', maxItems: 8, items: STR(80) },
    } },
    system_prompt: SYSTEM,
    user_prompt: 'Publication site: {{site}}\nURL: {{url}}\nRevision: {{revision}}\nTitle: {{title}}\n\nText:\n{{text}}',
    default_route: 'network.term_discovery',
};
const workflow = {
    key: 'network.term_discovery', name: 'Discover outside concepts on a published page', namespace: 'network', owner: 'network',
    description: 'One small-model extraction pass over a newly published page; Network filters and requests the concepts.',
    input_schema: template.input_schema, output_schema: template.output_schema, default_route: 'network.term_discovery',
    steps: [{ kind: 'llm', template: 'network.term_discovery', operation: 'generate', output: 'json', params: { max_tokens: 600, temperature: 0.1, timeout_ms: 30000 } }],
    cache_mode: 'none',
    // The page text is never kept on the run record; Network also sends data_policy: 'private' with each run so only
    // offers that keep nothing and train on nothing (or OpenVibe's own deployment) are eligible providers. A failed or
    // cancelled run recovers through retry with fresh publisher input (still unretained), idempotently and bounded.
    metadata: { effort: 'low', retain_input: false },
};
/** The route's pool settings (seed.js): cheapest healthy structured offer, small extraction budget. */
const ROUTE = { timeoutMs: 30000, settings: { constraints: { objective: 'cheapest', latency_class: 'interactive' }, options: { temperature: 0.1 }, max_output_tokens: 600, response_format: 'json' } };

module.exports = { templates: [template], workflows: [workflow], ROUTE, SYSTEM };
