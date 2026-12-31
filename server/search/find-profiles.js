'use strict';
/**
 * OpenVibe Find's profiles: what is worth knowing about each kind of thing (server/search/find.js). A profile is data,
 * so a new kind of thing needs a row here (or in createSearch's findProfiles), or the caller's own `fields` or `schema`,
 * and no code: nothing in find.js or find-agree.js names a profile or a field.
 *
 * A profile: { about, kinds: [the kind its things are], fields, look? (what names one in a photo) }.
 * A field: { name, label, type, about, many?, owner? }.
 *   label  what a card calls it ("Style code"): the row's own, else its name in words. /v1/find answers each field's label
 *          and type beside the things (find.js), so a site's card shows the profile's words, not a guess from the name
 *   type   text · code (an exact mark: style code, version) · number · money · date (a day or a moment) · url
 *   many   the thing has several at once (stores, sizes): each value is a fact of its own, never a disagreement
 *   owner    its value names a maker or a shop (brand, publisher, store): that one's own site settles a fact
 *   earlier  its value is one from before (a deal's was): "was", "originally" or "usually" before it are its own words
 */
const MARKS = ['many', 'owner', 'earlier'];
// A mark that is { label } is the field's own label; the others are marks.
const f = (name, type, about, ...marks) => ({ name, type, about, ...Object.assign({}, ...marks.filter((m) => m && typeof m === 'object')),
    ...Object.fromEntries(MARKS.filter((m) => marks.includes(m)).map((m) => [m, true])) });

const PROFILES = {
    any: { about: 'anything', kinds: ['thing'], fields: [
        f('maker', 'text', 'who makes, publishes or runs it', 'owner'), f('date', 'date', 'when it came or comes out'), f('price', 'money', 'what it costs'),
        f('where', 'text', 'where to get or see it', 'many'), f('status', 'text', 'announced, out, sold out, ended'),
    ] },
    shoe_release: { about: 'a shoe and its release', kinds: ['shoe'], look: 'brand, model, colourway, who it was made with', fields: [
        f('brand', 'text', 'the shoe brand', 'owner'), f('model', 'text', 'the model'), f('with', 'text', 'who it was made with', 'many', 'owner', { label: 'Made with' }), f('colourway', 'text', 'the colour name'),
        f('style_code', 'code', 'the maker\'s style code or SKU'), f('price', 'money', 'the retail price'), f('pairs', 'number', 'how many pairs are made or sold', { label: 'Pairs made' }),
        f('release', 'date', 'when it goes on sale'), f('raffle_opens', 'date', 'when the raffle or draw opens'), f('raffle_closes', 'date', 'when it closes'),
        f('who_can_enter', 'text', 'who may buy or enter'), f('stores', 'text', 'shops that sell it', 'many', 'owner'), f('official_page', 'url', 'the maker\'s or the shop\'s own page'),
    ] },
    product: { about: 'a product', kinds: ['product'], look: 'brand, model, variant, the code on its label', fields: [
        f('brand', 'text', 'the maker', 'owner'), f('model', 'text', 'the model'), f('variant', 'text', 'size, colour or version'), f('code', 'code', 'UPC, EAN or part number: each one it has', 'many'),
        f('price', 'money', 'the usual price'), f('release', 'date', 'when it came out'), f('stores', 'text', 'shops that sell it', 'many', 'owner'), f('official_page', 'url', 'the maker\'s own page'),
    ] },
    deal: { about: 'an offer on a product', kinds: ['deal'], fields: [
        f('product', 'text', 'what is on offer'), f('price', 'money', 'the price now'), f('was', 'money', 'the price before', 'earlier'), f('code', 'code', 'the coupon code'),
        f('store', 'text', 'the shop', 'owner'), f('ends', 'date', 'when it ends'), f('conditions', 'text', 'membership, region or minimum order'), f('page', 'url', 'the offer\'s own page', { label: 'Offer page' }),
    ] },
    ai_model: { about: 'an AI model', kinds: ['ai_model'], fields: [
        f('maker', 'text', 'the lab', 'owner'), f('release', 'date', 'when it was released'), f('sizes', 'text', 'parameter counts', 'many'), f('licence', 'text', 'the licence of the weights'),
        f('open_weights', 'text', 'yes or no', { label: 'Open weights' }), f('context', 'number', 'context length in tokens', { label: 'Context (tokens)' }), f('price_in', 'money', 'per million input tokens', { label: 'Input price' }), f('price_out', 'money', 'per million output tokens', { label: 'Output price' }),
        f('takes', 'text', 'text, image, audio or video in', 'many', { label: 'Takes in' }), f('official_page', 'url', 'the lab\'s own page or model card'),
    ] },
    software_release: { about: 'a release of a program or library', kinds: ['software_release'], fields: [
        f('project', 'text', 'the project', 'owner'), f('version', 'code', 'the version'), f('release', 'date', 'when it was released'), f('changes', 'text', 'the main changes', 'many'),
        f('breaking', 'text', 'what breaks', 'many', { label: 'Breaking changes' }), f('licence', 'text', 'its licence'), f('official_page', 'url', 'its release notes'),
    ] },
    event: { about: 'an event', kinds: ['event'], fields: [
        f('starts', 'date', 'when it starts'), f('ends', 'date', 'when it ends'), f('where', 'text', 'the place, or online'), f('organiser', 'text', 'who runs it', 'owner'),
        f('price', 'money', 'what a ticket costs'), f('tickets', 'url', 'where to get one'), f('status', 'text', 'on, moved, sold out, cancelled'),
    ] },
    media_release: { about: 'a film, show, game, book or record', kinds: ['media_release'], fields: [
        f('maker', 'text', 'studio, author or artist', 'owner'), f('release', 'date', 'when it comes out'), f('platforms', 'text', 'where it plays or is sold', 'many'),
        f('region', 'text', 'where this date holds'), f('price', 'money', 'what it costs'), f('official_page', 'url', 'its own page'),
    ] },
};
const TYPES = ['text', 'code', 'number', 'money', 'date', 'url'];
const NAME = /^[a-z][a-z0-9_]{0,39}$/;
const said = (s, max) => String(s).replace(/\s+/g, ' ').trim().slice(0, max);
/** A field's name in words, for a card: style_code → "Style code". */
const words = (name) => { const s = name.replace(/_/g, ' '); return s[0].toUpperCase() + s.slice(1); };

/** One field, checked: a profile's or a caller's. fail(message) throws. */
function fieldOf(x, fail) {
    if (!x || typeof x !== 'object' || Array.isArray(x) || typeof x.name !== 'string' || !NAME.test(x.name)) fail('a field needs a name of lower-case letters, digits and _');
    for (const k of Object.keys(x)) if (!['name', 'label', 'type', 'about', ...MARKS].includes(k)) fail(`"${said(k, 40)}" is not a field setting (name, label, type, about, ${MARKS.join(', ')})`);
    for (const k of MARKS) if (x[k] != null && typeof x[k] !== 'boolean') fail(`a field's ${k} must be true or false`);
    if (x.type != null && !TYPES.includes(x.type)) fail(`a field's type must be one of ${TYPES.join(', ')}`);
    if (x.about != null && (typeof x.about !== 'string' || x.about.length > 200)) fail('a field\'s about must be up to 200 characters');
    if (x.label != null && (typeof x.label !== 'string' || x.label.length > 60)) fail('a field\'s label must be up to 60 characters');
    return Object.freeze({ name: x.name, label: said(x.label || '', 60) || words(x.name), type: x.type || 'text', about: said(x.about || x.name.replace(/_/g, ' '), 200), ...Object.fromEntries(MARKS.filter((m) => x[m] === true).map((m) => [m, true])) });
}

/**
 * The caller's own JSON schema as fields: each property one field. string, number, integer or boolean, or an array of
 * one (many); a string's format date or date-time is a date, uri a url, and money or code those types. Its description
 * is the field's about and its title (words, up to 60 characters) its label; x-owner: true marks a maker's or a shop's name,
 * x-earlier: true a value from before. Other keywords (required, $schema), and a title that is not short words, are let be.
 */
function schemaFields(schema, fail) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema) || (schema.type != null && schema.type !== 'object')) fail('schema must be a JSON schema of type object');
    const props = schema.properties;
    if (!props || typeof props !== 'object' || Array.isArray(props) || !Object.keys(props).length || Object.keys(props).length > 24) fail('schema needs 1–24 properties');
    return Object.entries(props).map(([name, p]) => {
        if (!p || typeof p !== 'object' || Array.isArray(p)) fail(`schema property "${said(name, 40)}" must be an object`);
        const one = p.type === 'array' ? p.items : p;
        const t = one && typeof one === 'object' ? one.type : undefined;
        if (!['string', 'number', 'integer', 'boolean'].includes(t)) fail(`schema property "${said(name, 40)}" must be a string, number, integer or boolean, or an array of one`);
        const type = t === 'number' || t === 'integer' ? 'number' : t !== 'string' ? 'text'
            : ({ date: 'date', 'date-time': 'date', uri: 'url', url: 'url', money: 'money', code: 'code' })[one.format] || 'text';
        if (p.description != null && typeof p.description !== 'string') fail(`schema property "${said(name, 40)}": description must be words`);
        const label = typeof p.title === 'string' && p.title.length <= 60 && said(p.title, 60);
        return fieldOf({ name, type, ...(label ? { label } : {}), ...(p.description ? { about: said(p.description, 200) } : {}), ...(p.type === 'array' ? { many: true } : {}), ...(p['x-owner'] === true ? { owner: true } : {}), ...(p['x-earlier'] === true ? { earlier: true } : {}) }, fail);
    });
}

/** One profile row, checked and frozen, so a row that is wrong stops the boot and no request can change one. */
function checkProfile(id, p) {
    const fail = (m) => { throw new Error(`find profile "${id}": ${m}`); };
    if (!NAME.test(id)) fail('its id must be lower-case letters, digits and _');
    if (!p || typeof p !== 'object' || typeof p.about !== 'string' || !p.about.trim() || p.about.length > 120) fail('about must be 1–120 characters');
    if (!Array.isArray(p.kinds) || !p.kinds.length || p.kinds.some((k) => typeof k !== 'string' || !NAME.test(k))) fail('kinds must name the kind of its things');
    if (p.look != null && (typeof p.look !== 'string' || p.look.length > 200)) fail('look must be up to 200 characters');
    if (!Array.isArray(p.fields) || !p.fields.length || p.fields.length > 24) fail('it needs 1–24 fields');
    const fields = p.fields.map((x) => fieldOf(x, fail));
    if (new Set(fields.map((x) => x.name)).size !== fields.length) fail('two fields have the same name');
    return Object.freeze({ about: p.about.trim(), kinds: Object.freeze([...p.kinds]), ...(p.look ? { look: p.look } : {}), fields: Object.freeze(fields) });
}
for (const id of Object.keys(PROFILES)) PROFILES[id] = checkProfile(id, PROFILES[id]);
Object.freeze(PROFILES);
/** The built-in profiles and those given as data (createSearch's findProfiles), which add kinds and never replace one. */
function profileSet(extra = null) {
    if (extra == null) return PROFILES;
    if (typeof extra !== 'object' || Array.isArray(extra)) throw new Error('findProfiles must be an object of profiles by id');
    const out = { ...PROFILES };
    for (const [id, p] of Object.entries(extra)) {
        if (Object.hasOwn(PROFILES, id)) throw new Error(`find profile "${id}" is built in`);
        out[id] = checkProfile(id, p);
    }
    return Object.freeze(out);
}


/**
 * The request as a JSON schema: the API document and the MCP tool show the same one. ids are the profiles the finder that
 * answers has (its findProfiles().data ids): a finder given extra profiles documents them, and the built-in ones are the default.
 */
const DOMAINS = { type: 'array', maxItems: 20, items: { type: 'string', maxLength: 253 } };
const findBody = (ids = Object.keys(PROFILES)) => ({ type: 'object', additionalProperties: false, properties: {
    url: { type: 'string', maxLength: 2000, description: 'A page to start from: a shop, an article, a post' },
    image: { type: 'object', additionalProperties: false, minProperties: 1, maxProperties: 1, properties: { url: { type: 'string', maxLength: 2000 }, data_url: { type: 'string', description: 'A base64 image data URL, 5 MB at most' } }, description: 'A photo to start from. It is read once and never kept, and nobody in it is named' },
    q: { type: 'string', maxLength: 500, description: 'Words to start from, or a hint beside a link or a photo. Give a url, an image or q' },
    profile: { type: 'string', enum: [...ids], default: 'any', description: 'Which facts are worth knowing (GET /v1/find/profiles lists each one\'s fields)' },
    fields: { type: 'array', minItems: 1, maxItems: 24, items: { oneOf: [{ type: 'string' }, { type: 'object', required: ['name'], properties: {
        name: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,39}$' }, type: { type: 'string', enum: TYPES, default: 'text' }, about: { type: 'string', maxLength: 200 }, many: { type: 'boolean', description: 'It has several at once, like shops' },
        owner: { type: 'boolean', description: 'Its value names a maker or a shop, whose own site settles a fact' },
        earlier: { type: 'boolean', description: 'Its value is one from before, like the price before an offer' },
        label: { type: 'string', maxLength: 60, description: 'What a card calls it; its name in words when not given' },
    } }] }, description: 'The profile\'s fields by name (only those are answered), your own added as objects, or both' },
    schema: { type: 'object', description: 'Your own JSON schema of the facts, instead of fields: only its properties are answered. Each is a string, number, integer or boolean, or an array of one; format date, date-time, uri, money or code; title is its label; x-owner: true for a maker\'s or a shop\'s name, x-earlier: true for a value from before' },
    agree: { type: 'integer', minimum: 1, maximum: 5, default: 2, description: 'How many separate sites make a fact confirmed. The maker\'s own site is enough' },
    official_domains: { ...DOMAINS, description: 'Sites whose word settles a fact' },
    sources: { type: 'integer', minimum: 0, maximum: 10, default: 6, description: 'Pages to read beside the link; 0 reads only what was given' },
    max_things: { type: 'integer', minimum: 1, maximum: 10, default: 3 },
    depth: { type: 'string', enum: ['fast', 'standard', 'deep'], default: 'standard' },
    from: { type: 'string', description: 'Only pages from this day on (YYYY-MM-DD)' }, freshness: { type: 'string', enum: ['day', 'month', 'year'] },
    include_domains: DOMAINS, exclude_domains: DOMAINS, free_only: { type: 'boolean', description: 'Only engines and page readers that cost nothing; the model steps still run' },
    language: { type: 'string', default: 'en', description: 'The language names and phrases are answered in' }, region: { type: 'string', pattern: '^[A-Z]{2}$', description: 'Where the asker is, like JP' },
    max_cost_usd: { type: 'number', minimum: 0.02, description: 'The most this call may spend' },
} });
const BODY = findBody();
/**
 * How long a find may run before it answers with what it has (find.js). Below the 180 s api.openvibe.exchange's nginx waits
 * for /v1/find, and the MCP tool waits longer than this (mcp/exchange.js), so the answer always reaches whoever asked.
 */
const FIND_TIME_MS = 150000;
/** GET /v1/find/profiles: every profile with its fields. */
const listProfiles = (profiles = PROFILES) => ({ data: Object.entries(profiles).map(([id, p]) => ({ id, about: p.about, fields: p.fields })), types: TYPES });

module.exports = { PROFILES, TYPES, BODY, findBody, FIND_TIME_MS, listProfiles, profileSet, checkProfile, fieldOf, schemaFields };
