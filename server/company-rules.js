'use strict';
/**
 * The rules a model's own company sets on it, beside the list of AI companies we send work to (server/companies.js):
 * who may use it (age, places, business or private), what it may not be used for (only the lines that go past ordinary
 * law), and with whose key it runs here. What is kept or trained on is the offer's data_policy and the list of AI
 * companies, not repeated here. The models API (server/exchange/catalog.js) gives each model its `rules`, and
 * OpenVibe.Exchange's model page and its Markdown twin read them from there.
 *
 * Every line is the company's own words, shortened, with the company's own page and the day it was read. A line with
 * no page on the company's site, or no real day, is refused when this file loads, so it can never ship. A model whose
 * company nobody has read, and a line nobody has read, says "Not checked yet": never a guess.
 *
 * A model is matched by its catalog slug ("<org>/<model>"). An open model follows its license, so the terms of a
 * company's own service (`served_by`: its provider keys) hold only for a model every offer of which that service runs;
 * the same model run by another company is "Not checked yet" until its license is read. A closed model's company rules
 * hold wherever it is offered, except for a model marked open and for the company's own open models (`open_models`:
 * OpenAI's gpt-oss and Whisper), which hold only on the company's own service (`served_by`) until their license is read.
 * A license that has been read is its own entry (`open: true`), placed before its company's: the first match wins, so
 * gpt-oss follows its Apache 2.0 license and usage policy, whoever runs it.
 * Model sync never marks a row open_weights, so an open model is known by its slug here, not by that mark alone.
 */
const NOT_CHECKED = 'Not checked yet';
const FIELDS = ['age', 'places', 'business'];

// The pages, as read on 2026-12-24.
const READ = '2026-12-24';
const P = {
    openaiTerms: 'https://openai.com/policies/row-terms-of-use/', openaiUsage: 'https://openai.com/policies/usage-policies/',
    openaiCountries: 'https://platform.openai.com/docs/supported-countries',
    claudeConsumer: 'https://www.anthropic.com/legal/consumer-terms', claudeCommercial: 'https://www.anthropic.com/legal/commercial-terms',
    claudeUsage: 'https://www.anthropic.com/legal/aup', claudeRegions: 'https://www.anthropic.com/supported-countries',
    gemini: 'https://ai.google.dev/gemini-api/terms',
    deepseekTerms: 'https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html',
    deepseekPlatform: 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html',
    mistralConsumer: 'https://legal.mistral.ai/terms/row-consumer-terms', mistralCommercial: 'https://legal.mistral.ai/terms/commercial-terms-of-service',
    mistralUsage: 'https://legal.mistral.ai/terms/usage-policy',
    llama31: 'https://www.llama.com/llama3_1/license/', llama31Use: 'https://www.llama.com/llama3_1/use-policy/',
    llama32: 'https://www.llama.com/llama3_2/license/', llama32Use: 'https://www.llama.com/llama3_2/use-policy/',
    llama33: 'https://www.llama.com/llama3_3/license/', llama33Use: 'https://www.llama.com/llama3_3/use-policy/',
    llama4: 'https://www.llama.com/llama4/license/', llama4Use: 'https://www.llama.com/llama4/use-policy/',
    qwen3: 'https://huggingface.co/Qwen/Qwen3-235B-A22B/blob/main/LICENSE',
    gptOss: 'https://huggingface.co/openai/gpt-oss-120b/blob/main/LICENSE', gptOssUse: 'https://huggingface.co/openai/gpt-oss-120b/blob/main/USAGE_POLICY',
    xaiTerms: 'https://x.ai/legal/terms-of-service', xaiUsage: 'https://x.ai/legal/acceptable-use-policy',
    minimax: 'https://platform.minimax.io/protocol/terms-of-service',
};
const r = (says, source, read_on = READ) => ({ says, source, read_on });

const LLAMA_WHO = (license) => ({
    age: r('Anyone of the age the law sets to agree to a contract.', license),
    places: null,
    business: r('Private or business; a product with over 700 million monthly users needs Meta\'s own license.', license),
});
const LLAMA_NOT = (use) => [r('Not for military, warfare, nuclear or spying uses.', use)];
// A Llama version by its slug, as the providers name it: "llama-3.1-8b-instant" (Groq), "llama3.1-8b" (Cerebras),
// "meta-llama-3.1-8b-instruct-turbo" (Together). "3.1" is not "3.10".
const llama = (v) => new RegExp(`^meta(-llama)?/(meta-)?llama-?${v.replace('.', '\\.')}(?![0-9])`);
// Llama 3.2's and Llama 4's use policies: their multimodal models' rights are not granted to people or companies based in the EU.
const LLAMA_EU = (use) => r('Its picture-reading models are not licensed to people or companies based in the EU (people using a product built on them may).', use);

/** The companies' rules. `pages` are the company's own sites: a line's page must be on one of them. */
const COMPANIES = [
    // gpt-oss's own license and usage policy, before OpenAI's service terms (which never covered it run elsewhere).
    { id: 'openai-gpt-oss', company: 'OpenAI', pages: ['huggingface.co/openai/'], match: /^openai\/gpt-oss/, open: true,
        age: null, places: r('Its license (Apache 2.0) sets no place.', P.gptOss),
        business: r('Private or business, under the Apache 2.0 license.', P.gptOss),
        may_not: [r('Its usage policy asks only that you follow the law; keep its license notice.', P.gptOssUse)] },
    { id: 'openai', company: 'OpenAI', pages: ['openai.com'], match: /^openai\//, open_models: /^openai\/(gpt-oss|whisper)/, served_by: ['openai'],
        age: r('13 or older; under 18 only with a parent\'s or guardian\'s permission.', P.openaiTerms),
        places: r('Only from the countries and territories on its list.', P.openaiCountries),
        business: r('Its API is under its business terms, for businesses and developers.', P.openaiTerms),
        may_not: [
            r('No political campaigning or lobbying.', P.openaiUsage),
            r('No high-stakes decisions about a person made by the model without a person reviewing them.', P.openaiUsage),
            r('Not to train models meant to replace OpenAI\'s.', P.openaiUsage),
            r('No real-money gambling.', P.openaiUsage),
        ] },
    { id: 'anthropic', company: 'Anthropic', pages: ['anthropic.com'], match: /^anthropic\//,
        age: r('18 or older.', P.claudeConsumer),
        places: r('Only from the countries on its list, and not for companies owned from a country that is not on it.', P.claudeRegions),
        business: r('Its API is for businesses, not for consumer use.', P.claudeCommercial),
        may_not: [
            r('No sexually explicit content or erotic chat.', P.claudeUsage),
            r('Not to train another AI model on its answers without Anthropic\'s permission.', P.claudeUsage),
            r('Advice or decisions on health, law, money, work or housing need a qualified person accountable, and the person told AI was used.', P.claudeUsage),
        ] },
    { id: 'google', company: 'Google', pages: ['ai.google.dev', 'google.com'], match: /^google\/gemini/,
        age: r('18 or older, and not in an app made for, or likely used by, people under 18.', P.gemini),
        places: r('Only in its available regions; for people in the EEA, Switzerland or the UK only its paid tier.', P.gemini),
        business: r('For professional or business use, not for consumer use.', P.gemini),
        may_not: [
            r('Not to build models that compete with Gemini.', P.gemini),
            r('Not in clinical practice or to give medical advice.', P.gemini),
        ] },
    { id: 'deepseek', company: 'DeepSeek', pages: ['deepseek.com'], match: /^deepseek(-ai)?\//, served_by: ['deepseek'],
        age: r('Under 18 only with a legal guardian\'s consent.', P.deepseekTerms),
        places: null,
        business: r('For developers, alone or for a company.', P.deepseekPlatform),
        may_not: [
            r('No sexual chatbots.', P.deepseekTerms),
            r('Answers used for decisions about people must be reviewed by a person.', P.deepseekTerms),
        ] },
    { id: 'mistral', company: 'Mistral AI', pages: ['mistral.ai'], match: /^mistral(ai)?\//, served_by: ['mistral'],
        age: r('13 or older, with a parent\'s permission where the law asks for it.', P.mistralConsumer),
        places: null,
        business: r('Businesses sign its commercial terms; people use its consumer terms.', P.mistralCommercial),
        may_not: [r('No weapons development, military or warfare content.', P.mistralUsage)] },
    { id: 'meta-llama-3.1', company: 'Meta', pages: ['llama.com'], match: llama('3.1'), open: true,
        ...LLAMA_WHO(P.llama31), may_not: LLAMA_NOT(P.llama31Use) },
    { id: 'meta-llama-3.2', company: 'Meta', pages: ['llama.com'], match: llama('3.2'), open: true,
        ...LLAMA_WHO(P.llama32), places: LLAMA_EU(P.llama32Use), may_not: LLAMA_NOT(P.llama32Use) },
    { id: 'meta-llama-3.3', company: 'Meta', pages: ['llama.com'], match: llama('3.3'), open: true,
        ...LLAMA_WHO(P.llama33), may_not: LLAMA_NOT(P.llama33Use) },
    { id: 'meta-llama-4', company: 'Meta', pages: ['llama.com'], match: /^meta(-llama)?\/llama-4/, open: true,
        ...LLAMA_WHO(P.llama4),
        places: LLAMA_EU(P.llama4Use),
        may_not: LLAMA_NOT(P.llama4Use) },
    { id: 'qwen3', company: 'Qwen', pages: ['huggingface.co/Qwen/'], match: /^qwen\/qwen3-235b-a22b/, open: true,
        age: null, places: r('Its license (Apache 2.0) sets no place.', P.qwen3),
        business: r('Private or business, under the Apache 2.0 license.', P.qwen3),
        may_not: [r('Its license adds no use bans; keep its license notice.', P.qwen3)] },
    { id: 'xai', company: 'xAI', pages: ['x.ai'], match: /^x-?ai\//,
        age: r('13 or older; 13 to 17 only with a parent\'s permission.', P.xaiTerms),
        places: r('Only where it offers the service.', P.xaiUsage),
        business: r('Its API is under its enterprise terms, for developers and businesses.', P.xaiTerms),
        may_not: [r('No high-stakes automated decisions about a person\'s safety or rights.', P.xaiUsage)] },
    { id: 'minimax', company: 'MiniMax', pages: ['minimax.io'], match: /^minimax(ai)?\//, served_by: ['minimax'],
        age: null, places: null,
        business: r('Accounts must pass its real-name check.', P.minimax),
        may_not: [
            r('Not to use it or its answers to improve any other AI model.', P.minimax),
            r('Not to run nuclear plants, air traffic control or life support.', P.minimax),
        ] },
];

const realDay = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`))
    && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d;
/** Is the page on one of the company's own sites ("openai.com" or a subdomain; "host/path/" for a path on a shared host)? */
function ownPage(url, pages) {
    let u;
    try { u = new URL(url); } catch { return false; }
    if (u.protocol !== 'https:') return false;
    return pages.some((p) => (p.includes('/') ? `${u.host}${u.pathname}`.startsWith(p) : u.host === p || u.host.endsWith(`.${p}`)));
}

/** Refuses a line with no words, no page on the company's site, or no real day (or a day still to come: after today, UTC). */
function checkRule(line, pages, where, now = Date.now()) {
    if (!line || typeof line.says !== 'string' || !line.says.trim() || line.says.length > 300) throw new Error(`company rules: ${where} says nothing`);
    if (typeof line.source !== 'string' || !ownPage(line.source, pages)) throw new Error(`company rules: ${where} has no page of the company's own`);
    if (!realDay(line.read_on) || line.read_on > new Date(now).toISOString().slice(0, 10)) throw new Error(`company rules: ${where} has no day it was read`);
    return line;
}

/** Checks every company's lines; a field left null is "Not checked yet", not an error. Throws on the first bad line. */
function checkTable(table, now = Date.now()) {
    const ids = new Set();
    for (const c of table) {
        if (!c || typeof c.id !== 'string' || ids.has(c.id) || !(c.match instanceof RegExp) || !Array.isArray(c.pages) || !c.pages.length
            || (c.open_models != null && (!(c.open_models instanceof RegExp) || !Array.isArray(c.served_by) || !c.served_by.length))) {
            throw new Error(`company rules: ${c && c.id} is not a whole entry`);
        }
        ids.add(c.id);
        for (const f of FIELDS) if (c[f] != null) checkRule(c[f], c.pages, `${c.id}.${f}`, now);
        if (!Array.isArray(c.may_not)) throw new Error(`company rules: ${c.id}.may_not is not a list`);
        c.may_not.forEach((line, i) => checkRule(line, c.pages, `${c.id}.may_not[${i}]`, now));
    }
    return table;
}
checkTable(COMPANIES);

const notChecked = () => ({ says: NOT_CHECKED, source: null, read_on: null });
const copy = (line) => (line ? { says: line.says, source: line.source, read_on: line.read_on } : notChecked());

/** With whose key a model runs here: an open model, or ours (the catalog never lists a model only your own key runs). */
function keyOf(open) {
    return open ? { answer: 'open', says: 'An open model: its license lets others run it, and here OpenVibe runs it for you.' }
        : { answer: 'ours', says: 'It runs here on OpenVibe\'s own key: you need no key of your own.' };
}

/** Is this model open: a row marked open, an open company's model, or a closed company's open model by its slug? */
function isOpen(c, slug, openWeights) {
    return Boolean(openWeights || (c && (c.open || (c.open_models && c.open_models.test(slug)))));
}

/** Do this company's rules hold for this model, as it is offered here? */
function holds(c, slug, openWeights, providers) {
    if (c.open) return true;
    const ownService = Array.isArray(c.served_by) && providers.length > 0 && providers.every((p) => c.served_by.includes(p));
    // Every model of the company is open (DeepSeek, Mistral, MiniMax): its service terms hold only on its service.
    if (c.served_by && !c.open_models) return ownService;
    // A closed company's open model (by its slug, or a row marked open): another company runs it under its license.
    if (isOpen(c, slug, openWeights)) return ownService;
    return true;
}

/** A model's rules, by its catalog slug and the providers of its offers. A company nobody has read: "Not checked yet". */
function rulesFor({ slug, open_weights: openWeights = false, providers = [] } = {}, table = COMPANIES) {
    const s = String(slug || '').toLowerCase();
    const c = table.find((x) => x.match.test(s)) || null;
    const entry = c && holds(c, s, Boolean(openWeights), providers) ? c : null;
    return {
        company: entry ? entry.company : null,
        age: copy(entry && entry.age), places: copy(entry && entry.places), business: copy(entry && entry.business),
        may_not: entry && entry.may_not.length ? entry.may_not.map(copy) : [notChecked()],
        // The same open-model test as the terms: Whisper or gpt-oss run by another company is open even with no mark.
        key: keyOf(isOpen(c, s, openWeights)),
    };
}

module.exports = { rulesFor, checkTable, checkRule, COMPANIES, NOT_CHECKED };
