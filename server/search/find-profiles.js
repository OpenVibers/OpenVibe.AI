'use strict';
/**
 * OpenVibe Find's profiles: what is worth knowing about each kind of thing (server/search/find.js). A profile is data,
 * so a new site needs a row here, or its own `fields` in the call, and no code.
 *
 * A field: { name, type, about, many? }.
 *   type   text · code (an exact mark: style code, version) · number · money · date (a day or a moment) · url
 *   many   the thing has several at once (stores, sizes): each value is a fact of its own, never a disagreement
 */
const f = (name, type, about, many = false) => ({ name, type, about, ...(many ? { many: true } : {}) });

const PROFILES = {
    any: { about: 'anything', kinds: ['thing'], fields: [
        f('maker', 'text', 'who makes, publishes or runs it'), f('date', 'date', 'when it came or comes out'), f('price', 'money', 'what it costs'),
        f('where', 'text', 'where to get or see it', true), f('status', 'text', 'announced, out, sold out, ended'),
    ] },
    shoe_release: { about: 'a shoe and its release', kinds: ['shoe'], fields: [
        f('brand', 'text', 'the shoe brand'), f('model', 'text', 'the model'), f('with', 'text', 'who it was made with', true), f('colourway', 'text', 'the colour name'),
        f('style_code', 'code', 'the maker\'s style code or SKU'), f('price', 'money', 'the retail price'), f('pairs', 'number', 'how many pairs are made or sold'),
        f('release', 'date', 'when it goes on sale'), f('raffle_opens', 'date', 'when the raffle or draw opens'), f('raffle_closes', 'date', 'when it closes'),
        f('who_can_enter', 'text', 'who may buy or enter'), f('stores', 'text', 'shops that sell it', true), f('official_page', 'url', 'the maker\'s or the shop\'s own page'),
    ] },
    product: { about: 'a product', kinds: ['product'], fields: [
        f('brand', 'text', 'the maker'), f('model', 'text', 'the model'), f('variant', 'text', 'size, colour or version'), f('code', 'code', 'UPC, EAN or part number'),
        f('price', 'money', 'the usual price'), f('release', 'date', 'when it came out'), f('stores', 'text', 'shops that sell it', true), f('official_page', 'url', 'the maker\'s own page'),
    ] },
    deal: { about: 'an offer on a product', kinds: ['deal'], fields: [
        f('product', 'text', 'what is on offer'), f('price', 'money', 'the price now'), f('was', 'money', 'the price before'), f('code', 'code', 'the coupon code'),
        f('store', 'text', 'the shop'), f('ends', 'date', 'when it ends'), f('conditions', 'text', 'membership, region or minimum order'), f('page', 'url', 'the offer\'s own page'),
    ] },
    ai_model: { about: 'an AI model', kinds: ['ai_model'], fields: [
        f('maker', 'text', 'the lab'), f('release', 'date', 'when it was released'), f('sizes', 'text', 'parameter counts', true), f('licence', 'text', 'the licence of the weights'),
        f('open_weights', 'text', 'yes or no'), f('context', 'number', 'context length in tokens'), f('price_in', 'money', 'per million input tokens'), f('price_out', 'money', 'per million output tokens'),
        f('takes', 'text', 'text, image, audio or video in', true), f('official_page', 'url', 'the lab\'s own page or model card'),
    ] },
    software_release: { about: 'a release of a program or library', kinds: ['software_release'], fields: [
        f('project', 'text', 'the project'), f('version', 'code', 'the version'), f('release', 'date', 'when it was released'), f('changes', 'text', 'the main changes', true),
        f('breaking', 'text', 'what breaks', true), f('licence', 'text', 'its licence'), f('official_page', 'url', 'its release notes'),
    ] },
    event: { about: 'an event', kinds: ['event'], fields: [
        f('starts', 'date', 'when it starts'), f('ends', 'date', 'when it ends'), f('where', 'text', 'the place, or online'), f('organiser', 'text', 'who runs it'),
        f('price', 'money', 'what a ticket costs'), f('tickets', 'url', 'where to get one'), f('status', 'text', 'on, moved, sold out, cancelled'),
    ] },
    media_release: { about: 'a film, show, game, book or record', kinds: ['media_release'], fields: [
        f('maker', 'text', 'studio, author or artist'), f('release', 'date', 'when it comes out'), f('platforms', 'text', 'where it plays or is sold', true),
        f('region', 'text', 'where this date holds'), f('price', 'money', 'what it costs'), f('official_page', 'url', 'its own page'),
    ] },
};
const TYPES = ['text', 'code', 'number', 'money', 'date', 'url'];


/** The request as a JSON schema: the API document and the MCP tool show the same one. */
const DOMAINS = { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 253 } };
const BODY = { type: 'object', additionalProperties: false, properties: {
    url: { type: 'string', maxLength: 2000, description: 'A page to start from: a shop, an article, a post' },
    image: { type: 'object', additionalProperties: false, minProperties: 1, maxProperties: 1, properties: { url: { type: 'string', maxLength: 2000 }, data_url: { type: 'string', description: 'A base64 image data URL, 5 MB at most' } }, description: 'A photo to start from. It is read once and never kept, and nobody in it is named' },
    q: { type: 'string', maxLength: 500, description: 'Words to start from, or a hint beside a link or a photo. Give a url, an image or q' },
    profile: { type: 'string', enum: Object.keys(PROFILES), default: 'any', description: 'Which facts are worth knowing (GET /v1/find/profiles lists each one\'s fields)' },
    fields: { type: 'array', minItems: 1, maxItems: 24, items: { oneOf: [{ type: 'string' }, { type: 'object', required: ['name'], properties: {
        name: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' }, type: { type: 'string', enum: TYPES, default: 'text' }, about: { type: 'string', maxLength: 200 }, many: { type: 'boolean', description: 'It has several at once, like shops' },
    } }] }, description: 'The profile\'s fields by name (only those are answered), your own added as objects, or both' },
    agree: { type: 'integer', minimum: 1, maximum: 5, default: 2, description: 'How many separate sites make a fact confirmed. The maker\'s own site is enough' },
    official_domains: { ...DOMAINS, description: 'Sites whose word settles a fact' },
    sources: { type: 'integer', minimum: 0, maximum: 10, default: 6, description: 'Pages to read beside the link; 0 reads only what was given' },
    max_things: { type: 'integer', minimum: 1, maximum: 10, default: 3 },
    depth: { type: 'string', enum: ['fast', 'standard', 'deep'], default: 'standard' },
    from: { type: 'string', description: 'Only pages from this day on (YYYY-MM-DD)' }, freshness: { type: 'string', enum: ['day', 'month', 'year'] },
    include_domains: DOMAINS, exclude_domains: DOMAINS, free_only: { type: 'boolean', description: 'Only engines and page readers that cost nothing; the model steps still run' },
    language: { type: 'string', default: 'en', description: 'The language names and phrases are answered in' }, region: { type: 'string', pattern: '^[A-Z]{2}$', description: 'Where the asker is, like JP' },
    max_cost_usd: { type: 'number', minimum: 0.02, description: 'The most this call may spend' },
} };
/**
 * How long a find may run before it answers with what it has (find.js). Below the 180 s api.openvibe.exchange's nginx waits
 * for /v1/find, and the MCP tool waits longer than this (mcp/exchange.js), so the answer always reaches whoever asked.
 */
const FIND_TIME_MS = 150000;
/** GET /v1/find/profiles: every profile with its fields. */
const listProfiles = () => ({ data: Object.entries(PROFILES).map(([id, p]) => ({ id, about: p.about, fields: p.fields })), types: TYPES });

module.exports = { PROFILES, TYPES, BODY, FIND_TIME_MS, listProfiles };
