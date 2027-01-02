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
 * company nobody has read, and a line nobody has read, says "Not checked yet": never a guess. A license read that sets no
 * age, place or business rule says so ("Its license (MIT) sets no age."), with its page: that is an answer.
 *
 * A model is matched by its catalog slug ("<org>/<model>"). An open model follows its license, so the terms of a
 * company's own service (`served_by`: its provider keys) hold only for a model every offer of which that service runs;
 * the same model run by another company is "Not checked yet" until its license is read. A closed model's company rules
 * hold wherever it is offered, except for a model marked open and for the company's own open models (`open_models`:
 * OpenAI's gpt-oss and Whisper), which hold only on the company's own service (`served_by`) until their license is read.
 * The first applicable matching entry wins. gpt-oss follows its license wherever it runs; DeepSeek and Mistral's
 * own service terms come first, and a verified weight license follows when those terms do not hold.
 * Model sync never marks a row open_weights, so an open model is known by its slug here, not by that mark alone.
 */
const NOT_CHECKED = 'Not checked yet';
const FIELDS = ['age', 'places', 'business'];

// The pages, as read on 2026-12-24.
const READ = '2026-12-24';
const AGE_PLACES_READ = '2027-01-02';
const P = {
    openaiTerms: 'https://openai.com/policies/row-terms-of-use/', openaiUsage: 'https://openai.com/policies/usage-policies/',
    openaiCountries: 'https://platform.openai.com/docs/supported-countries',
    claudeConsumer: 'https://www.anthropic.com/legal/consumer-terms', claudeCommercial: 'https://www.anthropic.com/legal/commercial-terms',
    claudeUsage: 'https://www.anthropic.com/legal/aup', claudeRegions: 'https://www.anthropic.com/supported-countries',
    gemini: 'https://ai.google.dev/gemini-api/terms',
    deepseekTerms: 'https://cdn.deepseek.com/policies/en-US/deepseek-terms-of-use.html',
    deepseekPlatform: 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html',
    mistralConsumer: 'https://legal.mistral.ai/terms/row-consumer-terms', mistralCommercial: 'https://legal.mistral.ai/terms/commercial-terms-of-service',
    mistralPlaces: 'https://legal.mistral.ai/terms/commercial-terms-of-service/',
    mistralUsage: 'https://legal.mistral.ai/terms/usage-policy',
    llama31: 'https://www.llama.com/llama3_1/license/', llama31Use: 'https://www.llama.com/llama3_1/use-policy/',
    llama32: 'https://www.llama.com/llama3_2/license/', llama32Use: 'https://www.llama.com/llama3_2/use-policy/',
    llama33: 'https://www.llama.com/llama3_3/license/', llama33Use: 'https://www.llama.com/llama3_3/use-policy/',
    llama4: 'https://www.llama.com/llama4/license/', llama4Use: 'https://www.llama.com/llama4/use-policy/',
    qwen3: 'https://huggingface.co/Qwen/Qwen3-235B-A22B/blob/main/LICENSE',
    gptOss: 'https://huggingface.co/openai/gpt-oss-120b/blob/main/LICENSE', gptOssUse: 'https://huggingface.co/openai/gpt-oss-120b/blob/main/USAGE_POLICY',
    xaiTerms: 'https://x.ai/legal/terms-of-service', xaiUsage: 'https://x.ai/legal/acceptable-use-policy',
    minimax: 'https://platform.minimax.io/protocol/terms-of-service',
    minimaxPrivacy: 'https://platform.minimax.io/protocol/privacy-policy',
    // Gemma 4's license link (ai.google.dev/gemma/docs/gemma_4_license) leads to Apache 2.0 on gemma.ai; Gemma's terms say
    // they cover the models in their appendix, "For Gemma 4 terms, see the Gemma 4 license".
    gemma4: 'https://gemma.ai/resources/apache-2/', gemmaTerms: 'https://gemma.ai/resources/terms/',
    metaTerms: 'https://dev.meta.ai/legal/terms-of-service', metaUse: 'https://dev.meta.ai/legal/acceptable-use-policy',
    metaPlaces: 'https://dev.meta.ai/legal/geographic-use-policy',
    whisper: 'https://github.com/openai/whisper/blob/main/LICENSE', whisperCard: 'https://github.com/openai/whisper/blob/main/model-card.md',
    clip: 'https://github.com/openai/CLIP/blob/main/LICENSE', clipCard: 'https://github.com/openai/CLIP/blob/main/model-card.md',
    bge: 'https://huggingface.co/BAAI/bge-small-en-v1.5',
};
const QWEN_WHISPER_READ = '2027-01-02';
const r = (says, source, read_on = READ) => ({ says, source, read_on });
// A license that sets no age, no place and no business rule says so, each line with its own page.
const FREE_LICENSE = (name, page, business = `Private or business, under the ${name} license.`, read_on = READ) => ({
    age: r(`Its license (${name}) sets no age.`, page, read_on), places: r(`Its license (${name}) sets no place.`, page, read_on), business: r(business, page, read_on),
});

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

// Read these exact weight releases on 2027-01-02. Do not match a family or future revision by prefix:
// DeepSeek V3 has a separate model license, the R1 distills retain base-model terms, and Mistral has
// other open-weight licenses (e.g. Large 4, Medium 3.5, Codestral). Unknowns stay Not checked yet.
const WEIGHTS_READ = '2027-01-02';
const deepseekCard = (model) => 'https://huggingface.co/deepseek-ai/' + model + (model === 'DeepSeek-V3.2-Speciale' ? '' : '/blob/main/LICENSE');
const mistralCard = (model) => 'https://huggingface.co/mistralai/' + model;
const mistralDoc = (model) => 'https://docs.mistral.ai/models/' + model;
const exactModel = (org, models) => new RegExp('^' + org + '/(?:' + models.map(m => m.toLowerCase().replace(/\./g, '\\.')).join('|') + ')$');
function weightLicense(id, company, org, models, license, page, pages) {
    return { id, company, pages, match: exactModel(org, models), open: true,
        ...FREE_LICENSE(license, page, undefined, WEIGHTS_READ),
        may_not: [r('Its license adds no use bans; keep its license notice.', page, WEIGHTS_READ)] };
}
const deepseekWeights = [
    'DeepSeek-R1', 'DeepSeek-R1-0528', 'DeepSeek-V3.1', 'DeepSeek-V3.1-Terminus',
    'DeepSeek-V3.2', 'DeepSeek-V3.2-Exp', 'DeepSeek-V3.2-Speciale',
    'DeepSeek-V4-Flash', 'DeepSeek-V4-Flash-0731', 'DeepSeek-V4-Pro', 'DeepSeek-V4-Pro-0813',
    'DeepSeek-V4.1-Flash', 'DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4.1-Flash-1214',
].map(model => weightLicense('deepseek-weight-' + model.toLowerCase(), 'DeepSeek', 'deepseek(?:-ai)?',
    [model], 'MIT', deepseekCard(model), ['huggingface.co/deepseek-ai/']));
// The maker's API docs (https://api-docs.deepseek.com/quick_start/pricing/) identify the Flash alias as
// the 1214 release today. The two dated provider aliases are also identified in the catalogue's pricebook fixtures.
deepseekWeights.push(
    weightLicense('deepseek-weight-flash-alias', 'DeepSeek', 'deepseek(?:-ai)?', ['deepseek-flash'],
        'MIT', deepseekCard('DeepSeek-V4.1-Flash-1214'), ['huggingface.co/deepseek-ai/']),
    weightLicense('deepseek-weight-flash-dated', 'DeepSeek', 'deepseek(?:-ai)?', ['deepseek-v4-flash-20260423'],
        'MIT', deepseekCard('DeepSeek-V4-Flash'), ['huggingface.co/deepseek-ai/']),
    weightLicense('deepseek-weight-flash-1017-dated', 'DeepSeek', 'deepseek(?:-ai)?', ['deepseek-v4.1-flash-20261017'],
        'MIT', deepseekCard('DeepSeek-V4.1-Flash-1017'), ['huggingface.co/deepseek-ai/']),
);
const mistralWeights = [
    'Mistral-7B-v0.1', 'Mistral-7B-Instruct-v0.1', 'Mistral-7B-Instruct-v0.2', 'Mistral-7B-v0.3', 'Mistral-7B-Instruct-v0.3',
    'Mixtral-8x7B-v0.1', 'Mixtral-8x7B-Instruct-v0.1', 'Mixtral-8x22B-v0.1', 'Mixtral-8x22B-Instruct-v0.1',
    'Mistral-Nemo-Base-2407', 'Mistral-Nemo-Instruct-2407', 'Mistral-Small-24B-Instruct-2501',
    'Mistral-Small-3.1-24B-Instruct-2503', 'Mistral-Small-3.2-24B-Instruct-2506', 'Mistral-Small-4-119B-2603',
    'Pixtral-12B-2409', 'Magistral-Small-2506', 'Magistral-Small-2509', 'Devstral-Small-2505', 'Devstral-Small-2507',
    'Devstral-Small-2-24B-Instruct-2512', 'Mistral-Large-3-675B-Instruct-2512',
    'Ministral-3-3B-Instruct-2512', 'Ministral-3-8B-Instruct-2512', 'Ministral-3-14B-Instruct-2512',
].map(model => weightLicense('mistral-weight-' + model.toLowerCase(), 'Mistral AI', 'mistral(?:ai)?',
    [model], 'Apache 2.0', mistralCard(model), ['huggingface.co/mistralai/']));
// Versioned service aliases explicitly listed on the maker's model cards. No rolling "-latest" aliases.
for (const [alias, model] of [
    ['open-mistral-nemo-2407', 'mistral-nemo-12b-24-07'],
    ['mistral-small-2506', 'mistral-small-3-2-25-06'],
    ['mistral-small-2603', 'mistral-small-4-0-26-03'],
    ['mistral-large-2512', 'mistral-large-3-25-12'],
    ['labs-devstral-small-2512', 'devstral-small-2-25-12'],
    ['ministral-3b-2512', 'ministral-3-3b-25-12'],
    ['ministral-8b-2512', 'ministral-3-8b-25-12'],
    ['ministral-14b-2512', 'ministral-3-14b-25-12'],
]) mistralWeights.push(weightLicense('mistral-alias-' + alias, 'Mistral AI', 'mistral(?:ai)?',
    [alias], 'Apache 2.0', mistralDoc(model), ['mistral.ai']));
// Chutes' model documentation names this exact catalogue slug as a mirror of Mistral's Nemo weights:
// https://chutes.ai/docs/models/chutes-unsloth-mistral-nemo-instruct-2407-tee
mistralWeights.push(weightLicense('mistral-nemo-chutes-mirror', 'Mistral AI', 'unsloth',
    ['Mistral-Nemo-Instruct-2407-TEE'], 'Apache 2.0', mistralCard('Mistral-Nemo-Instruct-2407'), ['huggingface.co/mistralai/']));

/** The companies' rules. `pages` are the company's own sites: a line's page must be on one of them. */
const COMPANIES = [
    // gpt-oss's own license and usage policy, before OpenAI's service terms (which never covered it run elsewhere).
    { id: 'openai-gpt-oss', company: 'OpenAI', pages: ['huggingface.co/openai/'], match: /^openai\/gpt-oss/, open: true,
        ...FREE_LICENSE('Apache 2.0', P.gptOss),
        may_not: [r('Its usage policy asks only that you follow the law; keep its license notice.', P.gptOssUse)] },
    // OpenAI's MIT releases that run on machines OpenVibe runs: whisper.cpp runs Whisper's own weights, and CLIP ViT-B/32.
    { id: 'openai-whisper', company: 'OpenAI', pages: ['github.com/openai/whisper/'], match: /^whisper\/whisper\.cpp$/, open: true,
        ...FREE_LICENSE('MIT', P.whisper),
        may_not: [r('Its license adds no use bans; its model card warns against transcribing people recorded without their consent, and against high-stakes decisions.', P.whisperCard)] },
    // OpenAI's original Whisper weight releases, not the hosted whisper-1 API or unknown future versions.
    // https://github.com/openai/whisper/blob/main/README.md explicitly licenses the original weights under MIT.
    { id: 'openai-whisper-weights', company: 'OpenAI', pages: ['github.com/openai/whisper/'],
        match: /^openai\/whisper-(?:(?:tiny|base|small|medium)(?:\.en)?|large(?:-v[123])?|large-v3-turbo|turbo)$/, open: true,
        ...FREE_LICENSE('MIT', P.whisper, undefined, QWEN_WHISPER_READ),
        may_not: [r('Its license adds no use bans; its model card warns against transcribing people recorded without their consent, and against high-stakes decisions.', P.whisperCard, QWEN_WHISPER_READ)] },
    { id: 'openai-clip', company: 'OpenAI', pages: ['github.com/openai/CLIP/'], match: /^(clip|local)\/clip-vit-b-32$/, open: true,
        ...FREE_LICENSE('MIT', P.clip),
        may_not: [
            r('Its license adds no use bans; its model card says surveillance and face recognition are always out of scope.', P.clipCard),
            r('Its model card calls any deployed use, commercial or not, out of scope without thorough testing for that use.', P.clipCard),
        ] },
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
    // Gemma 4 is Apache 2.0: Gemma's Prohibited Use Policy belongs to the older Gemma terms, and the Gemini API's terms to Gemini.
    { id: 'google-gemma-4', company: 'Google', pages: ['gemma.ai'], match: /^google\/gemma-4(-|$)/, open: true,
        ...FREE_LICENSE('Apache 2.0', P.gemma4),
        may_not: [r('Its license adds no use bans: Gemma\'s terms and Prohibited Use Policy cover the older Gemma models, not Gemma 4.', P.gemmaTerms)] },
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
        places: r('Not for use in or for a country subject to comprehensive sanctions under applicable law; its API terms do not name individual countries.', P.deepseekPlatform, AGE_PLACES_READ),
        business: r('For developers, alone or for a company.', P.deepseekPlatform),
        may_not: [
            r('No sexual chatbots.', P.deepseekTerms),
            r('Answers used for decisions about people must be reviewed by a person.', P.deepseekTerms),
        ] },
    ...deepseekWeights,
    { id: 'mistral', company: 'Mistral AI', pages: ['mistral.ai'], match: /^mistral(ai)?\//, served_by: ['mistral'],
        age: r('13 or older, with a parent\'s permission where the law asks for it.', P.mistralConsumer),
        places: r('Its commercial terms exclude customers and personnel based in regions fully sanctioned or embargoed by the EU, US or Singapore. Examples on Sep 25, 2026: Cuba, Iran, North Korea, Syria, Crimea, Donetsk and Luhansk.', P.mistralPlaces, AGE_PLACES_READ),
        business: r('Businesses sign its commercial terms; people use its consumer terms.', P.mistralCommercial),
        may_not: [r('No weapons development, military or warfare content.', P.mistralUsage)] },
    ...mistralWeights,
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
    // Meta's own models on its Model API (closed): its terms, use policy and places policy hold wherever they are offered.
    { id: 'meta-muse', company: 'Meta', pages: ['dev.meta.ai'], match: /^meta\/muse-/,
        age: r('18 or older, for you and everyone using what you build; nothing made for people under 18.', P.metaTerms),
        places: r('Only where Meta has turned it on, and never from its restricted list (among them China, Russia, Iran and Pakistan).', P.metaPlaces),
        business: r('For commercial use, unless Meta offers it for personal use.', P.metaTerms),
        may_not: [
            r('Not to be resold, or offered through a model aggregator, API gateway or proxy, without Meta\'s written permission.', P.metaTerms),
            r('Not to train, fine-tune or distill a model that competes with Meta\'s.', P.metaTerms),
            r('Not for military, warfare, nuclear or spying uses.', P.metaUse),
            r('No face recognition or tracking a person by their body without a lawful basis and consent.', P.metaUse),
        ] },
    { id: 'qwen3', company: 'Qwen', pages: ['huggingface.co/Qwen/'], match: /^qwen\/qwen3-235b-a22b$/, open: true,
        ...FREE_LICENSE('Apache 2.0', P.qwen3),
        may_not: [r('Its license adds no use bans; keep its license notice.', P.qwen3)] },
    // Exact published Qwen weight releases, each with its own license page; never a Qwen3 family wildcard.
    // Chutes identifies Qwen3-32B-TEE as Qwen3-32B weights: https://chutes.ai/docs/models/chutes-qwen-qwen3-32b-tee/
    ...[
        ['Qwen3-0.6B'], ['Qwen3-1.7B'], ['Qwen3-4B'], ['Qwen3-8B'], ['Qwen3-14B'], ['Qwen3-32B', '/blob/main/LICENSE', 'Qwen3-32B-TEE'],
        ['Qwen3-30B-A3B'], ['Qwen3-4B-Instruct-2507'], ['Qwen3-4B-Thinking-2507'],
        ['Qwen3-30B-A3B-Instruct-2507'], ['Qwen3-30B-A3B-Thinking-2507'],
        ['Qwen3-235B-A22B-Instruct-2507'], ['Qwen3-235B-A22B-Thinking-2507'],
        ['Qwen3-Coder-30B-A3B-Instruct'], ['Qwen3-Coder-480B-A35B-Instruct'],
        ['Qwen3-Next-80B-A3B-Thinking'], ['Qwen3-Next-80B-A3B-Instruct', ''], ['Qwen3-Coder-Next', ''],
        ['Qwen3.8-27B'],
    ].map(([model, suffix = '/blob/main/LICENSE', alias]) => {
        const page = `https://huggingface.co/Qwen/${model}${suffix}`;
        const names = [model, ...(alias ? [alias] : [])].map(m => m.toLowerCase().replace(/\./g, '\\.'));
        return { id: `qwen-weight-${model.toLowerCase()}`, company: 'Qwen', pages: ['huggingface.co/Qwen/'],
            match: new RegExp(`^qwen/(?:${names.join('|')})$`), open: true,
            ...FREE_LICENSE('Apache 2.0', page, undefined, QWEN_WHISPER_READ),
            may_not: [r('Its license adds no use bans; keep its license notice.', page, QWEN_WHISPER_READ)] };
    }),
    { id: 'xai', company: 'xAI', pages: ['x.ai'], match: /^x-?ai\//,
        age: r('13 or older; 13 to 17 only with a parent\'s permission.', P.xaiTerms),
        places: r('Only where it offers the service.', P.xaiUsage),
        business: r('Its API is under its enterprise terms, for developers and businesses.', P.xaiTerms),
        may_not: [r('No high-stakes automated decisions about a person\'s safety or rights.', P.xaiUsage)] },
    { id: 'baai-bge', company: 'BAAI', pages: ['huggingface.co/BAAI/'], match: /^(local|baai)\/bge-small-en-v1\.5(?![0-9])/, open: true,
        ...FREE_LICENSE('MIT', P.bge, 'Private or business: its card says the models may be used commercially, free of charge.'),
        may_not: [r('Its license adds no use bans; keep its license notice.', P.bge)] },
    { id: 'minimax', company: 'MiniMax', pages: ['minimax.io'], match: /^minimax(ai)?\//, served_by: ['minimax'],
        age: r('Its terms require legal capacity to contract; under 18 requires guardian consent before use.', P.minimax, AGE_PLACES_READ),
        places: r('Not for those based, operating or living in fully sanctioned regions. Examples in its Dec 20, 2026 terms: Iran, Cuba, North Korea, Syria, Crimea/Sevastopol, Donetsk and Luhansk.', P.minimax, AGE_PLACES_READ),
        business: r('Accounts must pass its real-name check.', P.minimax),
        may_not: [
            // A separate rule and source: guardian consent is not permission for under-16s.
            r('Under 16 must not use the Open Platform, under its privacy policy.', P.minimaxPrivacy, AGE_PLACES_READ),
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

/**
 * With whose key a model runs here: an open model (on machines OpenVibe runs, or a provider's on our key), or ours. The
 * catalog never lists a model only your own key runs. `own`: every offer runs on our own machines (OWN_DEPLOYMENT).
 */
function keyOf(open, own) {
    if (open && own) return { answer: 'open', says: 'An open model, run on machines OpenVibe runs: no key is needed, yours or anyone\'s.' };
    if (open) return { answer: 'open', says: 'An open model: its license lets others run it, and here a provider runs it on OpenVibe\'s own key: you need no key of your own.' };
    return { answer: 'ours', says: 'It runs here on OpenVibe\'s own key: you need no key of your own.' };
}

/** Is this model open: a row marked open, an open company's model, or a closed company's open model by its slug? */
function isOpen(c, slug, openWeights) {
    return Boolean(openWeights || (c && (c.open || (c.open_models && c.open_models.test(slug)))));
}

/** Do this company's rules hold for this model, as it is offered here? */
function holds(c, slug, openWeights, providers) {
    if (c.open) return true;
    const ownService = Array.isArray(c.served_by) && providers.length > 0 && providers.every((p) => c.served_by.includes(p));
    // A company's service-only terms hold only on that service, not on another company's offers.
    if (c.served_by && !c.open_models) return ownService;
    // A closed company's open model (by its slug, or a row marked open): another company runs it under its license.
    if (isOpen(c, slug, openWeights)) return ownService;
    return true;
}

/** A model's rules, by its catalog slug and the providers of its offers. A company nobody has read: "Not checked yet". */
function rulesFor({ slug, open_weights: openWeights = false, providers = [], own = false } = {}, table = COMPANIES) {
    const s = String(slug || '').toLowerCase();
    const matches = table.filter((x) => x.match.test(s));
    const entry = matches.find((c) => holds(c, s, Boolean(openWeights), providers)) || null;
    return {
        company: entry ? entry.company : null,
        age: copy(entry && entry.age), places: copy(entry && entry.places), business: copy(entry && entry.business),
        may_not: entry && entry.may_not.length ? entry.may_not.map(copy) : [notChecked()],
        // The same open-model test as the terms: Whisper or gpt-oss run by another company is open even with no mark.
        key: keyOf(Boolean(openWeights) || matches.some((c) => isOpen(c, s, openWeights)), Boolean(own)),
    };
}

module.exports = { rulesFor, checkTable, checkRule, COMPANIES, NOT_CHECKED };
