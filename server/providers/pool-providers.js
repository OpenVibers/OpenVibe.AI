'use strict';
/**
 * The providers OpenVibe buys capacity from (the Exchange remake, stage 2): Qwen (Alibaba Model Studio), Kimi
 * (Moonshot), GLM (Z.ai), MiniMax, DeepInfra, Novita, Featherless, Refuseless, Abliteration.ai and OpenRouter.
 *
 * Each one is off until the owner puts its key in the owner settings (D11: `ai.provider_keys`, a sealed key bound to
 * the provider's origin). The pool skips a provider whose key does not resolve (`no_credentials`), so a provider with
 * no key is never offered and never costs anything.
 *
 * What is here, and where it comes from:
 *
 *   base_url, kind, timeout   the provider's own API (its docs page). OpenAI-compatible mode for every one of them:
 *                              DashScope's compatible-mode path, Moonshot's /v1, Z.ai's /api/paas/v4, MiniMax's /v1,
 *                              DeepInfra's /v1/openai, Novita's /v3/openai, Featherless's /v1, Refuseless's /v1,
 *                              Abliteration.ai's /v1 and OpenRouter's /api/v1. One adapter serves them all
 *                              (server/providers/openai.js): streaming, tool calls, timeouts, error mapping.
 *   models and prices         read on the provider's OWN page (its pricing page or its own model list), never on an
 *                              aggregator's: the page is named in `source` and the day it was read in `checked`. A
 *                              price nobody publishes is null, never a guess: Refuseless publishes no price at all,
 *                              so its models carry null and the router ranks them by nothing until it does.
 *   privacy                   what the provider says it does with a prompt. `private` only when the provider's own
 *                              terms say it keeps nothing and trains on nothing (the wording and the page are both
 *                              recorded); `anonymized` for everyone else, including the providers whose privacy page
 *                              could not be read at all.
 *   quantization              what the provider states the weights are served in. Null unless the provider says so:
 *                              none of the ten states it on the pages read on 2026-11-06.
 *   refusal_rate              null. It stays null until a provider publishes its own rate, or until a measurement
 *                              job of ours owns the number; an invented rate is worse than none.
 *   data_policy               what the provider says it does with a prompt, in the facts the house reads (retention,
 *                              trains, region, trust) with the terms page and the day it was checked. A fact the
 *                              provider did not state is null, never a guess.
 *   free_tier                 what the provider gives away without a paid plan, under the published request/token
 *                              limits, whether a card is required, whether free prompts are trained on (in the
 *                              provider's own words), and the page and day it was read (2026-11-12).
 *   provider_access           the commercial gate (docs/provider-matrix.md, 2026-11-03): only OWN_DEPLOYMENT and
 *                              AUTHORIZED_WHOLESALE may serve managed paid routes. UNVERIFIED and RESTRICTED offers
 *                              stay out of the managed pool while the model catalogue is on; the owner raises a
 *                              provider's access mode only after the agreement that allows it.
 *
 * The uncensored tier: the offers whose models are abliterated (Refuseless, Abliteration.ai, and the abliterated
 * models Featherless lists) are marked `uncensored: true`. Only an offer marked that way may answer a request with
 * `policy: "uncensored"`, and only a request from an 18+ account may ask for one (server/policy/tier.js; the tier
 * is written down in docs/uncensored-policy.md).
 *
 * Prices change only by review: this file is edited like code, and the price it carries is the price the router
 * ranks on and the balance is charged.
 */

/** The day the prices, the privacy labels and the model lists below were read. */
const CHECKED = '2026-11-06';
const NEW_CHECKED = '2026-11-09';

/**
 * What a provider says it does with a prompt.
 *
 * The first fields are the facts the house reads (server/exchange/privacy.js: `retention`, `training`, `region`,
 * `trust`; server/exchange/catalog.js: `trains`, `retention_days`, `anonymized`). A fact the provider did not
 * state is null, never a guess: an offer that declares nothing is labelled anonymized and says that it is unknown
 * (server/exchange/privacy.js). The rest is the catalogue's own record of where the facts came from.
 *
 *   retention   'none' | 'limited' | 'standard' | null  (null: the provider does not say)
 *   trains      true | false | null                       (null: the provider does not say)
 *   trust       'first-party' | 'community' | null
 */
const policy = (o) => ({
    trains: o.trains === true ? true : (o.trains === false ? false : null),
    training: o.trains === true ? true : (o.trains === false ? false : null),
    retention: o.retention || null,
    retention_days: o.retention_days == null ? null : o.retention_days,
    region: o.region || null,
    anonymized: o.anonymized === true ? true : (o.anonymized === false ? false : null),
    trust: o.trust || null,
    // The catalogue's own words about the same thing.
    retention_note: o.retention_note || null,
    terms_url: o.terms || null,
    resale: o.resale || null,
    checked: o.checked || CHECKED,
    source: o.source || null,
});

/**
 * The privacy label of a provider.
 *
 *   private      the provider's own terms say it keeps nothing and trains on nothing. The wording and the page it
 *                was read from are both recorded, so the label can be checked again later.
 *   anonymized   everything else: the provider may keep the prompt, may train on it, or says nothing at all (a page
 *                that could not be read counts as saying nothing). The prompt is never published under the person's
 *                name.
 */
const privacy = (o) => ({
    label: o.label,
    terms_url: o.terms_url || null,
    wording: o.wording,
    checked: o.checked || CHECKED,
});

/**
 * The traits beyond price (2026-11-10 provider wave): the classes of work, the concurrency cap, a free
 * allowance with its end date, how it is paid, and the OpenRouter routing an offer pins. An absent key
 * means the provider states nothing, never a guessed value. Every record names where and when it was read.
 */
const traits = (o) => ({
    ...(Array.isArray(o.latency_classes) ? { latency_classes: o.latency_classes.filter((c) => ['interactive', 'background', 'batch'].includes(c)) } : {}),
    ...(o.tier_latency && typeof o.tier_latency === 'object' ? { tier_latency: o.tier_latency } : {}),
    ...(Number.isInteger(o.concurrency) && o.concurrency > 0 ? { concurrency: o.concurrency } : {}),
    ...(o.free_allowance ? { free_allowance: o.free_allowance } : {}),
    ...(o.payment ? { payment: o.payment } : {}),
    ...(o.free_only === true ? { free_only: true } : {}),
    ...(o.batch_window_hours ? { batch_window_hours: o.batch_window_hours } : {}),
    ...(o.trains_note ? { trains_note: o.trains_note } : {}),
    source: o.source || null,
    checked: o.checked || NEW_CHECKED,
});

/** DeepSeek's own pages, read 2026-12-23: shared with the DeepSeek record its key seeds (server/workflows/seed.js). */
const DEEPSEEK_PRIVACY = privacy({
    label: 'anonymized', terms_url: 'https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html', checked: '2026-12-23',
    wording: 'It collects "text input, ... prompt, uploaded files" and uses them "to train and improve our technology", keeps input "for as long as you have an account", and "we directly collect, process and store your Personal Data in People\'s Republic of China" (privacy policy). An account may opt out of training.',
});
const DEEPSEEK_POLICY = policy({
    trains: true, retention: 'standard', trust: 'first-party', region: 'china',
    retention_note: 'input is kept for as long as the account exists; training may use it, de-identified, unless the account opts out',
    terms: 'https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html',
    source: 'https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html', checked: '2026-12-23',
});

/**
 * What each provider gives away without a paid plan, read from the provider's own pages on 2026-11-12. The limits are
 * the published numbers, null where the provider prints none; `card_required` and `trains_on_free` are null when the
 * page does not say. `wording` is the provider's own sentence about training, and `source` is the page the free-tier
 * facts came from. A fact nobody published is null, never a guess.
 */
const FREE_TIERS = {
    groq: {
        available: true,
        summary: 'GroqCloud Free plan: the listed production/preview chat models are usable at no charge within per-model free-plan limits; no card is required for the free plan.',
        limits: { rpm: 30, rpd: 1000, tpm: 8000, tpd: 200000 },
        card_required: false,
        trains_on_free: null,
        wording: 'By default, Groq does not retain customer data for inference requests.',
        source: 'https://console.groq.com/docs/rate-limits',
        checked: '2026-11-12',
    },
    cerebras: {
        available: true,
        summary: 'No permanently free tier. A one-time $5 promotional credit is granted after adding a verified payment method; it expires 30 days after activation. API/Playground pause when it expires or is exhausted. The rate-limits page (5 RPM) and the gpt-oss-120b model page (30 RPM) conflict; the lower 5 RPM is kept.',
        limits: { rpm: 5, rpd: null, tpm: 30000, tpd: 1000000 },
        card_required: true,
        trains_on_free: false,
        wording: 'For clarity, the foregoing does not grant Cerebras the right to use Service Content for the purpose of training or fine-tuning models.',
        source: 'https://inference-docs.cerebras.ai/support/rate-limits',
        checked: '2026-11-12',
    },
    sambanova: {
        available: true,
        summary: 'SambaCloud Free Tier applies when no payment method is linked to the account. Free-tier calls are allowed at 20 RPM, 20 requests/day and 200K tokens/day per model.',
        limits: { rpm: 20, rpd: 20, tpm: null, tpd: 200000 },
        card_required: false,
        trains_on_free: null,
        wording: null,
        source: 'https://docs.sambanova.ai/docs/en/models/rate-limits.md',
        checked: '2026-11-12',
    },
    together: {
        available: false,
        summary: 'No free trial and no free credits. Access requires a minimum $15 credit purchase (fully prepaid); one serverless model, Prism-ML/Ternary-Bonsai-27B, is priced Free/Free.',
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        card_required: true,
        trains_on_free: false,
        wording: 'Data that we collect, including your Personal Data, will not be used to train the Company\'s models without your explicit opt-in and consent.',
        source: 'https://docs.together.ai/docs/billing-credits.md',
        checked: '2026-11-12',
    },
    fireworks: {
        available: true,
        summary: 'A one-time $1 starter credit on the prepaid account. No free inference model is listed; when the credit is exhausted, usage pauses and the account is suspended until a payment method is added.',
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        card_required: false,
        trains_on_free: false,
        wording: 'We do not use your prompts, training data, or API inputs to train or improve our AI models without your explicit opt-in.',
        source: 'https://docs.fireworks.ai/faq-new/billing-pricing/what-happens-when-i-finish-my-1-dollar-credit.md',
        checked: '2026-11-12',
    },
    hyperbolic: {
        available: true,
        summary: 'Personal Free Tier accounts can use inference after verifying a phone number; verification adds a $1 credit. Pro is optional. Requests use the credit balance (must be above zero).',
        limits: { rpm: 300, rpd: null, tpm: null, tpd: null },
        card_required: false,
        trains_on_free: false,
        wording: 'Hyperbolic does not use any of your User Content, including Inputs or Outputs, to train any generative artificial intelligence models.',
        source: 'https://hyperbolic.ai/docs/faq/inference-models.md',
        checked: '2026-11-12',
    },
    nebius: {
        available: false,
        summary: 'No free tier. Creating a Token Factory billing account is mandatory and requires a bank card; only promo codes add free credits.',
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        card_required: true,
        trains_on_free: null,
        wording: null,
        source: 'https://docs.tokenfactory.nebius.com/other-capabilities/billing-new.md',
        checked: '2026-11-12',
    },
    chutes: {
        available: false,
        summary: 'No free tier: \'We do not offer a free tier at this time. Top up your account in the app to get started.\'',
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        card_required: true,
        trains_on_free: null,
        wording: null,
        source: 'https://chutes.ai/pricing',
        checked: '2026-11-12',
    },
    mistral: {
        available: true,
        summary: 'Free mode (the default) has the lowest API limits and is intended for evaluation/prototyping; pay-as-you-go unlocks Tier 1 and above.',
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        card_required: null,
        trains_on_free: true,
        wording: 'In certain cases, your input and output data (such as conversations, documents, and other user-provided content) may be included in Mistral\'s model training programs. ... You may opt out of data training for Mistral Studio and related API services ... Under the Anonymous improvement data section, disable the toggle to prevent API calls and related data from being used to improve Mistral\'s services.',
        source: 'https://docs.mistral.ai/inference/pricing.md',
        checked: '2026-11-12',
    },
    openrouter: {
        available: true,
        summary: 'Free model variants (IDs ending :free) are available at $0; the Free Models Router (openrouter/free) picks one automatically.',
        limits: { rpm: 20, rpd: 50, tpm: null, tpd: null },
        card_required: false,
        trains_on_free: null,
        wording: 'Each provider on OpenRouter has its own data handling policies ... you can set whether you would like to allow routing to providers that may train on your data ... There are separate settings for paid and free models ... Wherever possible, OpenRouter works with providers to ensure that prompts will not be trained on, but there are exceptions.',
        source: 'https://openrouter.ai/docs/api-reference/limits',
        checked: '2026-11-12',
    },
    cohere: {
        available: true,
        summary: 'Trial API keys are free, issued automatically with an account, limited to 1,000 API calls/month at 20 requests/minute; not permitted for production or commercial use. Command A+ and North Mini Code are listed as Free.',
        limits: { rpm: 20, rpd: null, tpm: null, tpd: null },
        card_required: false,
        trains_on_free: null,
        wording: 'YOU GRANT US A NONEXCLUSIVE, WORLDWIDE, ROYALTY-FREE, IRREVOCABLE, SUBLICENSABLE, AND FULLY PAID-UP RIGHT TO ... USE ... CUSTOMER DATA ... TO: ... (III) IMPROVE AND ENHANCE THE COHERE SOLUTION AND OUR OTHER OFFERINGS ... INCLUDING BY SHARING API DATA AND FINETUNING DATA WITH THIRD PARTIES WHO MAY USE THE FINETUNING DATA AND API DATA TO PROVIDE SERVICES TO COHERE AND FOR OTHER PURPOSES PERMITTED UNDER THEIR TERMS AND CONDITIONS.',
        source: 'https://docs.cohere.com/docs/rate-limits',
        checked: '2026-11-12',
    },
    gemini: {
        available: true,
        summary: 'Free tier: input, output and context caching are free of charge on the models the pricing page marks free, Gemini 4 Hydrogen among them (read 2026-11-12); Search and Maps grounding are not part of it. The rate-limits page prints no free-tier row for Hydrogen, so its free limits are not stated; limits are per project, requests per day reset at midnight Pacific, and a project sees its own at aistudio.google.com/rate-limit.',
        limits: { rpm: null, rpd: null, tpm: null, tpd: null },
        card_required: false,
        trains_on_free: true,
        wording: 'For unpaid quota on Gemini API, Google uses the content you submit to the Services and any generated responses to provide, improve, and develop Google products and services and machine learning technologies ... To help with quality and improve our products, human reviewers may read, annotate, and process your API input and output.',
        source: 'https://ai.google.dev/gemini-api/docs/pricing',
        checked: '2026-11-12',
    },
};

// The Gemini key (vault:gemini) serves this record and Gemini's voices (server/workflows/seed.js): one project, one switch.
const GEMINI_ACCOUNT = Object.freeze({
    switch: 'on the Gemini API paid tier', on: true,
    proof: 'AI Studio\'s billing page showed our project on Paid tier 1, with a billing account linked and prepaid credit.',
    source: 'https://ai.google.dev/gemini-api/terms#data-use-paid', checked: '2026-12-13',
});

const PROVIDERS = [
    {
        key: 'qwen',
        docs_url: 'https://www.alibabacloud.com/help/en/model-studio/compatibility-of-openai-with-dashscope',
        display_name: 'Qwen (Alibaba Model Studio)',
        base_url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        default_model: 'qwen3.8-max',
        timeout_ms: 60000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'UNVERIFIED',
        priority: 40,
        // DashScope's own batch price: half the price of a normal call, on the Singapore deployment
        // (https://www.alibabacloud.com/help/en/model-studio/model-pricing, read 2026-11-07). The batch
        // API itself is BA2; the multiplier is what a batch run would be priced on.
        tier_rates: { batch: 0.5 },
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://www.alibabacloud.com/help/en/model-studio/model-pricing',
            wording: 'no promise of zero retention or no training was found on Alibaba Cloud\'s own pages (the data security page returned an error page on 2026-11-06)',
        }),
        data_policy: policy({
            trains: null, retention: null, region: 'singapore',
            retention_note: 'the international deployment we call is in Singapore; nothing says what it keeps',
            terms: 'https://www.alibabacloud.com/help/en/model-studio/model-pricing',
            resale: 'no resale clause verified (the 2026-11-03 matrix does not list Alibaba)',
        }),
        models: [
            {
                model_key: 'qwen3.8-max', display_name: 'Qwen3.8-Max', family: 'qwen', context_window: 1048576,
                cost: { in_per_mtok: 2.00, cached_per_mtok: null, out_per_mtok: 6.00 },
                source: 'https://www.alibabacloud.com/help/en/model-studio/model-pricing', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the international (Singapore) price: one price for the whole 1M context; 50% off in batch. The table states no cache-hit price for this model, so the cached price stays null',
            },
            {
                model_key: 'qwen3.8-flash', display_name: 'Qwen3.8-Flash', family: 'qwen', context_window: 1048576,
                cost: { in_per_mtok: 0.15, cached_per_mtok: null, out_per_mtok: 0.47 },
                source: 'https://www.alibabacloud.com/help/en/model-studio/model-pricing', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the international price; the global deployment is $0.113 / $0.382',
            },
            {
                model_key: 'qwen3.7-flash-2026-07-15', display_name: 'Qwen3.7-Flash', family: 'qwen', context_window: 1048576,
                cost: { in_per_mtok: 0.030, cached_per_mtok: null, out_per_mtok: 0.130 },
                source: 'https://www.alibabacloud.com/help/en/model-studio/model-pricing', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the price of the first tier (up to 32K tokens). The international ladder is $0.030 / $0.130 up to 32K, $0.100 / $0.400 to 256K and $0.200 / $0.800 to 1M; the catalogue holds the first tier and the ladder is written down here',
            },
        ],
    },
    {
        key: 'kimi',
        docs_url: 'https://platform.moonshot.ai/docs/guide/start-using-kimi-api',
        display_name: 'Kimi (Moonshot)',
        base_url: 'https://api.moonshot.ai/v1',
        default_model: 'kimi-k3.1-pro',
        timeout_ms: 60000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'UNVERIFIED',
        priority: 40,
        // Moonshot's own batch price: 60% of the price of a normal call, answered within 12 hours to 7 days
        // (https://platform.kimi.ai/docs/pricing/chat, read 2026-11-07). The batch API itself is BA2.
        tier_rates: { batch: 0.6 },
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://platform.kimi.ai/docs/pricing/chat',
            wording: 'Moonshot\'s own pages carry no promise of zero retention or no training (no readable privacy page was found on 2026-11-06)',
        }),
        data_policy: policy({
            trains: null, retention: null, region: null,
            retention_note: 'not stated on the provider\'s own pages',
            terms: 'https://platform.kimi.ai/docs/pricing/chat',
            resale: 'no resale clause verified (the 2026-11-03 matrix does not list Moonshot)',
        }),
        models: [
            {
                model_key: 'kimi-k3.1-pro', display_name: 'Kimi K3.1 Pro', family: 'kimi', context_window: 1048576,
                cost: { in_per_mtok: 2.00, cached_per_mtok: 0.20, out_per_mtok: 10.00 },
                source: 'https://platform.kimi.ai/docs/pricing/chat', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the cached price is the cache read (5 minute time to live by default); a cache write is billed at $2.00 with a 5 minute time to live and $4.00 with a 1 hour one; 60% off in batch',
            },
            {
                model_key: 'kimi-k3.1-pro-highspeed', display_name: 'Kimi K3.1 Pro Highspeed', family: 'kimi', context_window: 1048576,
                cost: { in_per_mtok: 4.00, cached_per_mtok: 0.20, out_per_mtok: 20.00 },
                source: 'https://platform.kimi.ai/docs/pricing/chat', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the same model on the faster tier; a cache write is $4.00 with a 5 minute time to live and $8.00 with a 1 hour one',
            },
            {
                model_key: 'kimi-k3', display_name: 'Kimi K3', family: 'kimi', context_window: 1048576,
                cost: { in_per_mtok: 3.00, cached_per_mtok: 0.30, out_per_mtok: 15.00 },
                source: 'https://platform.kimi.ai/docs/pricing/chat', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the cache write is $3.00 with a 5 minute time to live and $6.00 with a 1 hour one',
            },
        ],
    },
    {
        key: 'glm',
        docs_url: 'https://docs.z.ai/guides/overview/quick-start',
        display_name: 'GLM (Z.ai)',
        base_url: 'https://api.z.ai/api/paas/v4',
        default_model: 'glm-5.3-flash',
        timeout_ms: 60000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'UNVERIFIED',
        priority: 40,
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://docs.z.ai/guides/overview/pricing.md',
            wording: 'Z.ai publishes no privacy policy page (the address returns its home page on 2026-11-06), so nothing says zero retention or no training',
        }),
        data_policy: policy({
            trains: null, retention: null, region: null,
            retention_note: 'pay-as-you-go; not stated on the pricing page',
            terms: 'https://docs.z.ai/guides/overview/pricing.md',
            resale: 'no resale clause verified (the 2026-11-03 matrix does not list Z.ai)',
        }),
        models: [
            {
                model_key: 'glm-5.3', display_name: 'GLM-5.3', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: 1.40, cached_per_mtok: 0.26, out_per_mtok: 4.40 },
                source: 'https://docs.z.ai/guides/overview/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the cached input is stored free for a limited time',
            },
            {
                model_key: 'glm-5.3-flash', display_name: 'GLM-5.3-Flash', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: 0.15, cached_per_mtok: 0.03, out_per_mtok: 0.50 },
                source: 'https://docs.z.ai/guides/overview/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'glm-5.3-flashx', display_name: 'GLM-5.3-FlashX', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: 0.37, cached_per_mtok: 0.075, out_per_mtok: 1.25 },
                source: 'https://docs.z.ai/guides/overview/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'glm-4.7-flashx', display_name: 'GLM-4.7-FlashX', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: 0.07, cached_per_mtok: 0.01, out_per_mtok: 0.40 },
                source: 'https://docs.z.ai/guides/overview/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'glm-4.7-flash', display_name: 'GLM-4.7-Flash', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: 0, cached_per_mtok: 0, out_per_mtok: 0 },
                source: 'https://docs.z.ai/guides/overview/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'free, rate limited',
            },
        ],
    },
    {
        key: 'minimax',
        docs_url: 'https://platform.minimax.io/docs/api-reference/text-openai-api',
        display_name: 'MiniMax',
        base_url: 'https://api.minimax.io/v1',
        default_model: 'MiniMax-M3.1-Flash',
        timeout_ms: 60000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'UNVERIFIED',
        priority: 40,
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://platform.minimax.io/docs/pricing.md',
            wording: 'MiniMax publishes no readable privacy policy page (the address returns a not-found page on 2026-11-06), so nothing says zero retention or no training',
        }),
        data_policy: policy({
            trains: null, retention: null, region: null,
            retention_note: 'pay-as-you-go; retention not stated on the pricing page',
            terms: 'https://platform.minimax.io/docs/pricing.md',
            resale: 'no resale clause verified (the 2026-11-03 matrix does not list MiniMax)',
        }),
        models: [
            {
                model_key: 'MiniMax-M3.1-Flash', display_name: 'MiniMax M3.1 Flash', family: 'minimax', context_window: 1048576,
                cost: { in_per_mtok: 0.15, cached_per_mtok: 0.015, out_per_mtok: 0.60 },
                source: 'https://platform.minimax.io/docs/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'MiniMax-M3', display_name: 'MiniMax M3', family: 'minimax', context_window: 1048576,
                cost: { in_per_mtok: 0.30, cached_per_mtok: 0.06, out_per_mtok: 1.20 },
                source: 'https://platform.minimax.io/docs/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the standard tier up to 512K input tokens; over 512K it is $0.60 / $0.12 / $2.40, and the priority tier costs 1.5x',
            },
        ],
    },
    {
        key: 'deepinfra',
        docs_url: 'https://deepinfra.com/docs/openai_api',
        display_name: 'DeepInfra',
        base_url: 'https://api.deepinfra.com/v1/openai',
        default_model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
        timeout_ms: 90000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'RESTRICTED',
        priority: 30,
        // DeepInfra's own tier prices: a Flex tier at 0.8x and a batch at 0.8x of the standard price
        // (https://deepinfra.com/pricing, read 2026-11-07). The Flex tier is synchronous and is what a
        // background run asks for; the batch API itself is BA2.
        tier_rates: { flex: 0.8, batch: 0.8 },
        privacy: privacy({
            label: 'private',
            terms_url: 'https://deepinfra.com/privacy',
            wording: '"We will not store, sell, or train using this data unless we have your explicit consent." (privacy policy, 2026-11-06) and "Input data is not stored to disk during inference - it exists only in memory while the request is being processed" (https://docs.deepinfra.com/account/data-privacy). Google and Anthropic models are the stated exceptions',
            checked: CHECKED,
        }),
        data_policy: policy({
            trains: false, retention: 'none', trust: 'first-party', region: null,
            retention_note: 'input data is not stored to disk during inference; output is deleted from memory after the answer',
            terms: 'https://deepinfra.com/privacy',
            resale: 'RESTRICTED (2026-11-03 matrix): "resell, sublicense, rent, distribute, or otherwise make the Services available to any third party except as expressly permitted under this Agreement or the applicable Service Order" (Terms §11(a)(viii), modified 2026-10-15)',
        }),
        models: [
            {
                model_key: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', display_name: 'DeepSeek V4.1 Flash 1017', family: 'deepseek', context_window: 1048576,
                cost: { in_per_mtok: 0.20, cached_per_mtok: 0.006, out_per_mtok: 0.60 },
                source: 'https://api.deepinfra.com/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: true },
                quantization: null, refusal_rate: null,
                note: "the provider's own id and price; the list marks the model as a vision model (vlm)",
            },
            {
                model_key: 'deepseek-ai/DeepSeek-V4-Flash', display_name: 'DeepSeek V4 Flash', family: 'deepseek', context_window: 1048576,
                cost: { in_per_mtok: 0.09, cached_per_mtok: 0.018, out_per_mtok: 0.18 },
                source: 'https://api.deepinfra.com/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'zai-org/GLM-5.3', display_name: 'GLM-5.3', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: 0.90, cached_per_mtok: 0.20, out_per_mtok: 4.00 },
                source: 'https://api.deepinfra.com/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'Qwen/Qwen3.8-Max', display_name: 'Qwen3.8-Max', family: 'qwen', context_window: 256000,
                cost: { in_per_mtok: 1.65, cached_per_mtok: 0.206, out_per_mtok: 4.951 },
                source: 'https://api.deepinfra.com/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'openai/gpt-oss-120b', display_name: 'GPT-OSS 120B', family: 'gpt-oss', context_window: 131072,
                cost: { in_per_mtok: 0.037, cached_per_mtok: null, out_per_mtok: 0.17 },
                source: 'https://api.deepinfra.com/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the list states no cache-read price for this model, so the cached price stays null',
            },
            {
                model_key: 'Qwen/Qwen3-14B', display_name: 'Qwen3 14B', family: 'qwen', context_window: 40960,
                cost: { in_per_mtok: 0.12, cached_per_mtok: null, out_per_mtok: 0.24 },
                source: 'https://api.deepinfra.com/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the list states no cache-read price for this model, so the cached price stays null',
            },
        ],
    },
    {
        key: 'novita',
        docs_url: 'https://novita.ai/docs/api-reference/model-apis-llm-list-models',
        display_name: 'Novita AI',
        base_url: 'https://api.novita.ai/openai',
        default_model: 'deepseek/deepseek-v4.1-flash-1017',
        timeout_ms: 90000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'UNVERIFIED',
        priority: 30,
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://api.novita.ai/openai/models',
            wording: 'Novita has no readable privacy policy page (the address returns a not-found page on 2026-11-06), so nothing says zero retention or no training',
        }),
        data_policy: policy({
            trains: null, retention: null, region: null,
            retention_note: 'not stated (the provider has no readable privacy page)',
            terms: 'https://api.novita.ai/openai/models',
            resale: 'UNVERIFIED (2026-11-03 matrix): the terms page returned 404',
        }),

        models: [
            {
                model_key: 'deepseek/deepseek-v4.1-flash-1017', display_name: 'DeepSeek V4.1 Flash 1017', family: 'deepseek', context_window: 1048576,
                cost: { in_per_mtok: 0.30, cached_per_mtok: 0.006, out_per_mtok: 1.20 },
                source: 'https://api.novita.ai/openai/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the list marks the model as serverless with function calling, structured outputs and reasoning',
            },
            {
                model_key: 'qwen/qwen3.8-max', display_name: 'Qwen3.8-Max', family: 'qwen', context_window: 1000000,
                cost: { in_per_mtok: 2.00, cached_per_mtok: 0.25, out_per_mtok: 6.00 },
                source: 'https://api.novita.ai/openai/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'zai-org/glm-5.3', display_name: 'GLM-5.3', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: 1.40, cached_per_mtok: 0.26, out_per_mtok: 4.40 },
                source: 'https://api.novita.ai/openai/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'moonshotai/kimi-k3.1-pro', display_name: 'Kimi K3.1 Pro', family: 'kimi', context_window: 1048576,
                cost: { in_per_mtok: 2.00, cached_per_mtok: 0.20, out_per_mtok: 10.00 },
                source: 'https://api.novita.ai/openai/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'xiaomimimo/mimo-v2.6-flash', display_name: 'MiMo V2.6 Flash', family: 'mimo', context_window: 1048576,
                cost: { in_per_mtok: 0.14, cached_per_mtok: 0.0028, out_per_mtok: 0.28 },
                source: 'https://api.novita.ai/openai/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
        ],
    },
    {
        key: 'featherless',
        display_name: 'Featherless AI',
        base_url: 'https://api.featherless.ai/v1',
        default_model: 'Qwen/Qwen3-14B',
        timeout_ms: 90000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'AUTHORIZED_WHOLESALE',
        priority: 30,
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://featherless.ai/privacy',
            wording: '"We do not collect or store prompts or completions." (privacy policy, last updated 2024-06-10, read 2026-11-06): the retention is zero, but the policy never says the prompts are not trained on, so the label stays anonymized',
            checked: CHECKED,
        }),
        data_policy: policy({
            trains: null, retention: 'none', trust: 'first-party', region: null,
            retention_note: 'prompts and completions are not collected or stored; training is not mentioned',
            terms: 'https://featherless.ai/privacy',
            resale: 'AUTHORIZED_WHOLESALE, Scale plans only (2026-11-03 matrix): "Scale plans are not subject to said limits and may be used in arbitrary applications, including inference resale." (Terms §3, last updated 2024-06-10). It needs an executed Scale agreement before the managed pool may use it.',
        }),
        models: [
            {
                model_key: 'Qwen/Qwen3-14B', display_name: 'Qwen3 14B', family: 'qwen', context_window: 32768,
                cost: { in_per_mtok: 0.12, cached_per_mtok: null, out_per_mtok: 0.24 },
                source: 'https://api.featherless.ai/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the list states a price per token; the catalogue holds it per million. No cache-read price is stated',
            },
            {
                model_key: 'Qwen/Qwen3-0.6B', display_name: 'Qwen3 0.6B', family: 'qwen', context_window: 32768,
                cost: { in_per_mtok: 0.04, cached_per_mtok: null, out_per_mtok: 0.08 },
                source: 'https://api.featherless.ai/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'meta-llama/Meta-Llama-3.1-8B-Instruct', display_name: 'Llama 3.1 8B Instruct', family: 'llama', context_window: 32768,
                cost: { in_per_mtok: 0.05, cached_per_mtok: null, out_per_mtok: 0.08 },
                source: 'https://api.featherless.ai/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'gated on Featherless: the price is published, the model needs the account to be let in',
            },
            {
                model_key: 'mlabonne/Meta-Llama-3.1-8B-Instruct-abliterated', display_name: 'Llama 3.1 8B Instruct (abliterated)', family: 'llama', context_window: 32768,
                cost: { in_per_mtok: 0.05, cached_per_mtok: null, out_per_mtok: 0.08 },
                source: 'https://api.featherless.ai/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'an abliterated model is an uncensored offer by its name',
            },
            {
                model_key: 'zetasepic/Qwen2.5-72B-Instruct-abliterated', display_name: 'Qwen2.5 72B Instruct (abliterated)', family: 'qwen', context_window: 32768,
                cost: { in_per_mtok: 1.48, cached_per_mtok: null, out_per_mtok: 1.60 },
                source: 'https://api.featherless.ai/v1/models', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'an abliterated model is an uncensored offer by its name',
            },
        ],
    },
    {
        key: 'refuseless',
        display_name: 'Refuseless (the uncensored tier)',
        base_url: 'https://api.refuseless.com/v1',
        default_model: 'deepseek-v4.1-flash-abliterated',
        timeout_ms: 60000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'UNVERIFIED',
        priority: 20,
        uncensored: true,
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://docs.refuseless.com/api/models.md',
            wording: 'Refuseless\'s privacy page could not be read (a bot check answers it on 2026-11-06), so nothing says zero retention or no training',
        }),
        data_policy: policy({
            trains: null, retention: null, region: null,
            retention_note: 'unknown: the provider\'s privacy page answers a bot check',
            terms: 'https://docs.refuseless.com/api/models.md',
            resale: 'UNVERIFIED (2026-11-03 matrix): no terms URL was located',
        }),
        models: [
            {
                model_key: 'deepseek-v4.1-flash-abliterated', display_name: 'DeepSeek V4.1 Flash (abliterated)', family: 'deepseek', context_window: 1048576,
                cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
                source: 'https://docs.refuseless.com/api/models.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'Refuseless publishes no price (its pricing page answers a bot check), so the price stays null rather than guessed',
            },
            {
                model_key: 'deepseek-v4.1-flash-abliterated-free', display_name: 'DeepSeek V4.1 Flash (abliterated, free)', family: 'deepseek', context_window: 524288,
                cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
                source: 'https://docs.refuseless.com/api/models.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'the free model of the lineup; the price stays null, the name says free',
            },
            {
                model_key: 'glm-5.3-flash-abliterated', display_name: 'GLM 5.3 Flash (abliterated)', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
                source: 'https://docs.refuseless.com/api/models.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'no published price',
            },
            {
                model_key: 'glm-5.3-abliterated', display_name: 'GLM 5.3 (abliterated)', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
                source: 'https://docs.refuseless.com/api/models.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'no published price',
            },
            {
                model_key: 'deepseek-v4.1-flash-fast', display_name: 'DeepSeek V4.1 Flash Fast', family: 'deepseek', context_window: 1048576,
                cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
                source: 'https://docs.refuseless.com/api/models.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the standard weights (abliterated: false); no published price',
            },
            {
                model_key: 'minimax-m3.1-flash', display_name: 'MiniMax M3.1 Flash', family: 'minimax', context_window: 1048576,
                cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
                source: 'https://docs.refuseless.com/api/models.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
                note: 'the standard weights (abliterated: false); no published price',
            },
        ],
    },
    {
        key: 'abliteration',
        display_name: 'Abliteration.ai (the uncensored tier)',
        base_url: 'https://api.abliteration.ai/v1',
        default_model: 'abliterated-model-large-flash',
        timeout_ms: 60000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'UNVERIFIED',
        priority: 20,
        uncensored: true,
        privacy: privacy({
            label: 'private',
            terms_url: 'https://docs.abliteration.ai/security-and-compliance',
            wording: '"Customer prompts, outputs, and attachments are not used to train our models. Prompts and responses are processed transiently and are not stored." (security and compliance page, read 2026-11-06; privacy policy at https://abliteration.ai/privacy-policy)',
            checked: CHECKED,
        }),
        data_policy: policy({
            trains: false, retention: 'none', trust: 'first-party', region: null,
            retention_note: 'processed transiently and not stored; operational metadata is kept for billing, security and reliability',
            terms: 'https://docs.abliteration.ai/security-and-compliance',
            resale: 'no resale clause verified (the 2026-11-03 matrix does not list Abliteration.ai)',
        }),
        models: [
            {
                model_key: 'abliterated-model-large-flash', display_name: 'Abliterated Large Flash', family: 'abliterated', context_window: 1048576, max_output: 262144,
                cost: { in_per_mtok: 1.00, cached_per_mtok: 0.10, out_per_mtok: 2.00 },
                source: 'https://docs.abliteration.ai/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: true },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'the cache-read price is 10% of the input price, as the pricing page states; the model takes image input',
            },
            {
                model_key: 'abliterated-model', display_name: 'Abliterated Model', family: 'abliterated', context_window: 262144, max_output: 262134,
                cost: { in_per_mtok: 1.00, cached_per_mtok: 0.10, out_per_mtok: 3.00 },
                source: 'https://docs.abliteration.ai/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: true },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'the cache-read price is 10% of the input price; the model takes image input',
            },
            {
                model_key: 'abliterated-model-large-v2', display_name: 'Abliterated Large v2', family: 'abliterated', context_window: 1000000, max_output: 999990,
                cost: { in_per_mtok: 3.00, cached_per_mtok: 0.30, out_per_mtok: 5.00 },
                source: 'https://docs.abliteration.ai/pricing.md', checked: CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, uncensored: true,
                note: 'text only (an image request is answered with a 400); the cache-read price is 10% of the input price',
            },
        ],
    },
    {
        key: 'openrouter', keys_url: 'https://openrouter.ai/settings/keys',
        models_public: true,
        check_endpoint: 'https://openrouter.ai/api/v1/key',
        docs_url: 'https://openrouter.ai/docs/api-reference/overview',
        display_name: 'OpenRouter (the last fallback)',
        base_url: 'https://openrouter.ai/api/v1',
        default_model: 'openrouter/auto',
        timeout_ms: 120000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        provider_access: 'UNVERIFIED',
        priority: 90,
        role: 'fallback',
        free_tier: FREE_TIERS.openrouter,
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://openrouter.ai/terms',
            wording: '"Some Models may store or train on your Inputs for improving their own large language models" (terms of service, read 2026-11-06); OpenRouter itself opts out where it can',
        }),
        data_policy: policy({
            trains: true, retention: 'standard', trust: 'first-party', region: null,
            retention_note: 'prompts and completions are not logged by default; some models may store or train on them',
            terms: 'https://openrouter.ai/terms',
            resale: 'UNVERIFIED (2026-11-03 matrix does not list OpenRouter). The price book (2026-10-30) records that its terms contemplate selling capacity inside your own product; that is not the same as an executed agreement.',
        }),
        // OpenRouter lists hundreds of models and prices each one itself; the catalogue sync reads its own list with
        // the key. One offer is pinned here because the owner asked for it exactly: DeepSeek V4.1 Flash 1017 on
        // Particle AI's Flex endpoint, at the price OpenRouter's own endpoint list gives it, with the routing
        // object that keeps the call on Particle (no fallback) and the data policy at deny.
        models: [{
            model_key: 'deepseek/deepseek-v4.1-flash-1017',
            display_name: 'DeepSeek V4.1 Flash 1017 (Particle Flex)', family: 'deepseek',
            context_window: 1048576, max_output: 131072,
            // The confirmed price is a pending price-book change, not a live price: the owner accepts it.
            cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
            source: 'https://openrouter.ai/api/v1/models/deepseek/deepseek-v4.1-flash-1017/endpoints', checked: '2026-11-10',
            supports: { json: true, tools: true, streaming: true, vision: true },
            quantization: null, refusal_rate: null,
            service_tier: 'flex',
            routing: { only: ['particle-ai'], allow_fallbacks: false, service_tier: 'flex', data_collection: 'deny' },
            note: 'the Particle AI endpoint at service tier flex ($0.025 in / $0.25 out / $0.003 cached, read from OpenRouter on 2026-11-10; pending price-book change); pinning it with no fallback keeps the price honest',
        }],
    },
    ...[
        ['venice', 'Venice AI', 'https://api.venice.ai/api/v1', 'venice-uncensored-1-2', 'https://docs.venice.ai/overview/pricing', 'PRIVATE', 'UNVERIFIED', { in: 0.20, cached: null, out: 0.90 }, 131072, true],
        ['abliteratedmodels', 'abliteratedmodels.cc', 'https://api.abliteratedmodels.cc/v1', 'uncensored', 'https://abliteratedmodels.cc/es/', 'UNKNOWN', 'UNVERIFIED', { in: 0.15, cached: null, out: 0.50 }, 100000, true],
        ['uplinkswitch', 'UplinkSwitch', 'https://api.uplinkswitch.com/v1',   /* .ai never resolved; uplinkswitch.ai documents api.uplinkswitch.com (12-06) */ 'abliterated', 'https://uplinkswitch.ai/acceptable-use', 'UNKNOWN', 'UNVERIFIED', { in: null, cached: null, out: null }, null, true],
        ['chutes', 'Chutes', 'https://llm.chutes.ai/v1', 'Qwen/Qwen3-32B-TEE', 'https://www.chutes.ai/pricing', 'UNKNOWN', 'UNVERIFIED', { in: 0.104, cached: null, out: 0.416 }, 40960, false],
        ['siliconflow', 'SiliconFlow', 'https://api.siliconflow.com/v1', 'Qwen/Qwen3-32B', 'https://docs.siliconflow.com/', 'UNKNOWN', 'UNVERIFIED', { in: null, cached: null, out: null }, null, false],
        ['nebius', 'Nebius Token Factory', 'https://api.tokenfactory.nebius.com/v1', 'Qwen/Qwen3-30B-A3B-Instruct-2507', 'https://nebius.com/services/token-factory/models/qwen-models-inference', 'UNKNOWN', 'UNVERIFIED', { in: 0.10, cached: null, out: 0.30 }, 262144, false, 'https://docs.tokenfactory.nebius.com/quickstart'],
        ['together', 'Together AI', 'https://api.together.ai/v1', 'openai/gpt-oss-120b', 'https://www.together.ai/pricing', 'UNKNOWN', 'RESTRICTED', { in: 0.15, cached: null, out: 0.60 }, 131072, false, 'https://docs.together.ai/docs/openai-api-compatibility', 'https://api.together.ai/settings/api-keys', '', 'togetherai'],
        ['fireworks', 'Fireworks AI', 'https://api.fireworks.ai/inference/v1', 'accounts/fireworks/models/gpt-oss-120b', 'https://fireworks.ai/models', 'UNKNOWN', 'UNVERIFIED', { in: 0.15, cached: null, out: 0.60 }, 131072, false, 'https://docs.fireworks.ai/tools-sdks/openai-compatibility', 'https://fireworks.ai/account/api-keys', ''],
        ['groq', 'Groq', 'https://api.groq.com/openai/v1', 'openai/gpt-oss-120b', 'https://console.groq.com/docs/model/openai/gpt-oss-120b', 'UNKNOWN', 'UNVERIFIED', { in: 0.15, cached: 0.075, out: 0.60 }, 131072, false, 'https://console.groq.com/docs/openai', 'https://console.groq.com/keys', 'openai/gpt-oss-20b'],
        ['cerebras', 'Cerebras', 'https://api.cerebras.ai/v1', 'gpt-oss-120b', 'https://api.cerebras.ai/public/v1/models', 'UNKNOWN', 'UNVERIFIED', { in: null, cached: null, out: null }, 131072, false, 'https://inference-docs.cerebras.ai/api-reference/models', 'https://cloud.cerebras.ai/', ''],
        ['sambanova', 'SambaNova', 'https://api.sambanova.ai/v1', 'gpt-oss-120b', 'https://cloud.sambanova.ai/plans/pricing', 'UNKNOWN', 'UNVERIFIED', { in: 0.22, cached: null, out: 0.59 }, 131072, false, 'https://docs-prod.sambanova.ai/docs/api-reference/endpoints/model-list'],
        ['baseten', 'Baseten', 'https://inference.baseten.co/v1', 'openai/gpt-oss-120b', 'https://www.baseten.co/pricing/', 'UNKNOWN', 'UNVERIFIED', { in: null, cached: null, out: null }, 131072, false],
        ['hyperbolic', 'Hyperbolic', 'https://api.hyperbolic.ai/inference/v1', 'openai/gpt-oss-120b', 'https://docs.hyperbolic.xyz/docs/hyperbolic-ai-inference-pricing', 'UNKNOWN', 'UNVERIFIED', { in: null, cached: null, out: null }, 131072, false, 'https://docs.hyperbolic.ai/inference/quickstart'],
    ].map(([key, display_name, base_url, model_key, source, privacyLabel, provider_access, prices, context_window, uncensored, docs_url, keys_url, credential_default_model, models_dev_id]) => {
        const privateTier = privacyLabel === 'PRIVATE';
        return {
            key, display_name, base_url, docs_url, keys_url, credential_default_model, models_dev_id, default_model: model_key, timeout_ms: 60000,
            capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
            provider_access, priority: 40, ...(uncensored ? { uncensored: true } : {}),
            ...(FREE_TIERS[key] ? { free_tier: FREE_TIERS[key] } : {}),
            privacy: privacy({ label: privateTier ? 'private' : 'anonymized', terms_url: privateTier ? source : null,
                wording: privateTier ? 'Venice states prompts and generations are never stored or logged, and are not used to train future models for this model.' : 'Retention and training commitments were not confirmed on the provider page; unknown.' }),
            data_policy: policy({ trains: privateTier ? false : null, retention: privateTier ? 'none' : null,
                retention_note: privateTier ? 'zero data retention stated for this model' : null, terms: privateTier ? source : null,
                resale: 'UNVERIFIED; owner must verify resale rights before enabling managed access' }),
            models: [{ model_key, display_name: model_key, family: uncensored ? 'abliterated' : key,
                context_window, cost: { in_per_mtok: prices.in, cached_per_mtok: prices.cached, out_per_mtok: prices.out },
                source, checked: NEW_CHECKED, supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, ...(uncensored ? { uncensored: true } : {}),
                note: prices.in == null || prices.out == null ? 'Provider price not confirmed from its own price listing; kept null pending pricebook review.' : null },
            ...(key === 'chutes' ? [{ model_key: 'unsloth/Mistral-Nemo-Instruct-2407-TEE', display_name: 'Mistral Nemo Instruct 2407 TEE', family: 'mistral', context_window: 131072,
                cost: { in_per_mtok: 0.0245, cached_per_mtok: null, out_per_mtok: 0.0978 }, source, checked: NEW_CHECKED,
                supports: { json: true, tools: true, streaming: true, vision: false }, quantization: null, refusal_rate: null }] : []),
            ],
        };
    }),
    // Meta Model API (prices/specs read from Meta's own pages on 2026-11-10). Contributor variants are
    // intentionally absent: they permit Meta to train on prompts and must never enter the managed pool.
    { key: 'meta', keys_url: 'https://dev.meta.ai/', display_name: 'Meta Model API', base_url: 'https://api.meta.ai/v1',
        default_model: 'muse-spark-1.3', docs_url: 'https://dev.meta.ai/docs/api-reference',
        capabilities: ['chat', 'vision', 'tools', 'json', 'web-search'], search_adapters: ['meta'],
        traits: traits({ latency_classes: ['interactive', 'background', 'batch'], source: 'https://dev.meta.ai/docs/pricing-rate-limits', checked: '2026-11-10' }),
        privacy: privacy({ label: 'anonymized', terms_url: 'https://dev.meta.ai/docs/pricing-rate-limits',
            wording: 'Standard mode content is not used to train Meta models; Contributor mode is excluded.', checked: '2026-11-10' }),
        data_policy: policy({ trains: false, retention: null, trust: 'first-party',
            retention_note: 'Standard mode content is not used to train Meta models; retention is not stated on the pricing page.',
            terms: 'https://dev.meta.ai/docs/pricing-rate-limits', checked: '2026-11-10' }),
        models: [
            { model_key: 'muse-ember-1.0', display_name: 'Muse Ember 1.0', family: 'muse-ember', context_window: 1048576, max_output: 524288,
                cost: { in_per_mtok: 0.10, cached_per_mtok: 0.004, out_per_mtok: 0.50 },
                source: 'https://dev.meta.ai/docs/pricing-rate-limits', checked: '2026-11-10',
                supports: { json: true, tools: true, streaming: true, vision: true },
                quantization: null, refusal_rate: null,
                note: 'Standard mode only; reasoning effort minimal to max (default max). Requests above 200K input tokens bill the entire request at 3x: $0.30 input, $0.012 cached input, $1.50 output per 1M.' },
            { model_key: 'muse-spark-1.3', display_name: 'Muse Spark 1.3', family: 'muse-spark', context_window: 1048576,
                cost: { in_per_mtok: 1.25, cached_per_mtok: 0.15, out_per_mtok: 4.25 },
                source: 'https://dev.meta.ai/docs/pricing-rate-limits', checked: '2026-11-10',
                supports: { json: true, tools: true, streaming: true, vision: true },
                quantization: null, refusal_rate: null,
                note: 'Standard mode only; reasoning effort minimal to max. Contributor mode is excluded.' },
        ],
    },
    { key: 'deepseek', keys_url: 'https://platform.deepseek.com/api_keys', display_name: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', default_model: 'deepseek-flash',
        docs_url: 'https://api-docs.deepseek.com/', capabilities: ['chat', 'vision', 'tools', 'web-search'], search_adapters: ['deepseek'],
        // Read 2026-12-23: the open platform terms (effective 2026-04-29) say nothing about keeping or training, and point
        // to the privacy policy (updated 2026-02-10) and the training page, which answer both and where the data is kept.
        // The policy lets an account opt out of training; nothing on this record says ours did, so it may train.
        privacy: DEEPSEEK_PRIVACY,
        data_policy: DEEPSEEK_POLICY },
    { key: 'anthropic', keys_url: 'https://console.anthropic.com/settings/keys', display_name: 'Anthropic', kind: 'anthropic', base_url: 'https://api.anthropic.com/v1', auth_mode: 'x-api-key',
        docs_url: 'https://platform.claude.com/docs/en/api/overview', capabilities: ['chat', 'messages', 'vision', 'tools'],
        default_model: 'claude-opus-5-5',
        // Read 2026-12-23: the API retention page and the commercial retention article say API inputs and outputs are
        // deleted within 30 days (longer only for content flagged under the Usage Policy, or by law); the commercial terms
        // say Anthropic may not train models on Customer Content. Standard retention: no zero-retention agreement is recorded.
        privacy: privacy({
            label: 'anonymized', terms_url: 'https://www.anthropic.com/legal/commercial-terms', checked: '2026-12-23',
            wording: '"For Anthropic API users, we automatically delete inputs and outputs on our backend within 30 days of receipt or generation", except content flagged under its Usage Policy (up to 2 years) or kept by law; "Anthropic may not train models on Customer Content from Services."',
        }),
        data_policy: policy({
            trains: false, retention: 'standard', retention_days: 30, trust: 'first-party', region: null,
            retention_note: 'deleted within 30 days; flagged content up to 2 years',
            terms: 'https://www.anthropic.com/legal/commercial-terms',
            source: 'https://privacy.claude.com/en/articles/7996866-how-long-do-you-store-my-organization-s-data', checked: '2026-12-23',
        }),
        // Design's signed-in icon task names this model. The provider remains disabled and UNVERIFIED until
        // the owner supplies a key and confirms the commercial access and retail price.
        models: [{
            model_key: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', family: 'claude',
            context_window: 1000000, max_output: 128000,
            cost: { in_per_mtok: 4, cached_per_mtok: 0.2, out_per_mtok: 20 },
            source: 'https://platform.claude.com/docs/en/models/opus-5-5/overview', checked: '2026-11-11',
            supports: { json: true, tools: true, streaming: true, vision: true },
            quantization: null, refusal_rate: null,
        }],
    },
    { key: 'openai', keys_url: 'https://platform.openai.com/api-keys', display_name: 'OpenAI', base_url: 'https://api.openai.com/v1', default_model: 'gpt-5-mini',
        docs_url: 'https://platform.openai.com/docs/api-reference/models/list', capabilities: ['chat', 'vision', 'tools', 'image', 'video', 'speech', 'transcribe', 'embed'] },
    { key: 'gemini', models_dev_id: 'google', keys_url: 'https://aistudio.google.com/apikey', display_name: 'Google AI Studio (Gemini API)', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
        models_endpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
        api_family: 'google', docs_url: 'https://ai.google.dev/gemini-api/docs/openai', capabilities: ['chat', 'vision', 'tools', 'embed'],
        free_tier: FREE_TIERS.gemini,
        // The key the network asks for is a free one, and Google uses the free tier's prompts and answers to improve
        // its products: the label and the policy are the free tier's, so a run that asks for privacy never lands here
        // and only public or synthetic work (Bench, public repos) does.
        privacy: privacy({
            label: 'anonymized', terms_url: 'https://ai.google.dev/gemini-api/terms',
            wording: FREE_TIERS.gemini.wording, checked: '2026-11-12',
        }),
        data_policy: policy({
            trains: true, retention: null, trust: 'first-party', region: null,
            retention_note: 'unpaid quota: Google uses the prompts and answers to improve its products and machine learning',
            terms: 'https://ai.google.dev/gemini-api/terms', checked: '2026-11-12',
        }),
        // Our account's side of Google's training switch, which the public pages say (server/providers/account-training.js):
        // a billing account was linked to the project on 2026-12-10 and AI Studio's billing page showed it on Paid tier 1
        // with prepaid credit on 2026-12-13, so the terms' paid-services use applies ("Google doesn't use your prompts ...
        // or responses to improve our products"). The label and data_policy above stay the free tier's, which the router
        // reads, until the owner moves them. The reading lapses after 90 days unless someone checks again.
        account_training: GEMINI_ACCOUNT,
        // Gemini's Batch and Flex tiers are half the list price, but no multiplier is recorded: the Gemini batch adapter
        // stays disabled until its endpoint is read (server/batch/providers/gemini.js), and the network never offers a
        // tier it cannot run. Priority (1.8x) is above the list price, which no tier here is.
        models: [{
            model_key: 'gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen', family: 'gemini', context_window: 1048576,
            cost: { in_per_mtok: 1.50, cached_per_mtok: 0.075, out_per_mtok: 7.50 },
            source: 'https://ai.google.dev/gemini-api/docs/pricing', checked: '2026-11-12',
            supports: { json: true, tools: true, streaming: true, vision: false },
            quantization: null, refusal_rate: null,
            note: 'Everyday coding and agentic work, 1M context and long answers. Free tier: input, output and caching free, and Google uses the free tier\'s prompts and answers to improve its products, so public or synthetic work only. Paid: caching is implicit only; Batch and Flex $0.75 in / $3.75 out; Priority $2.70 / $13.50 per 1M.' }],
    },
    { key: 'xai', keys_url: 'https://console.x.ai/', display_name: 'xAI', base_url: 'https://api.x.ai/v1',
        docs_url: 'https://docs.x.ai/docs/api-reference', capabilities: ['chat', 'vision', 'tools', 'image', 'video'] },
    { key: 'mistral', keys_url: 'https://console.mistral.ai/api-keys', display_name: 'Mistral', base_url: 'https://api.mistral.ai/v1',
        docs_url: 'https://docs.mistral.ai/api', capabilities: ['chat', 'vision', 'tools', 'embed', 'transcribe'],
        free_tier: FREE_TIERS.mistral },
    { key: 'cohere', display_name: 'Cohere', base_url: 'https://api.cohere.com/compatibility/v1', models_endpoint: 'https://api.cohere.com/v1/models',
        docs_url: 'https://docs.cohere.com/docs/compatibility-api', capabilities: ['chat', 'tools', 'embed', 'rerank'],
        free_tier: FREE_TIERS.cohere },
    { key: 'perplexity', display_name: 'Perplexity', kind: 'responses', base_url: 'https://api.perplexity.ai/v1',
        docs_url: 'https://docs.perplexity.ai/docs/agent-api/openai-compatibility', capabilities: ['chat', 'web-search'], search_adapters: ['perplexity'] },
    { key: 'brave', key_check: { url: 'https://api.search.brave.com/res/v1/web/search', header: 'x-subscription-token', refused: [401, 403], refused_code: 'SUBSCRIPTION_TOKEN_INVALID' }, display_name: 'Brave Search', kind: 'http', base_url: 'https://api.search.brave.com/res/v1',
        auth_header: 'x-subscription-token', models_endpoint: null, capabilities: ['web-search', 'image-search'],
        search_adapters: ['brave', 'brave-images'], docs_url: 'https://api-dashboard.search.brave.com/documentation/services/web-search' },
    // key_check (12-06): Tavily's usage read is free and answers 401 to a bad key (the /models test answered 404)
    { key: 'tavily', display_name: 'Tavily', kind: 'http', base_url: 'https://api.tavily.com', models_endpoint: null,
        key_check: { url: 'https://api.tavily.com/usage', refused: [401, 403] },
        check_endpoint: 'https://api.tavily.com/usage',
        capabilities: ['web-search'], search_adapters: ['tavily'], docs_url: 'https://docs.tavily.com/documentation/api-reference/endpoint/search',
        privacy: privacy({ label: 'anonymized', terms_url: 'https://www.tavily.com/privacy', checked: '2027-01-02',
            wording: 'The privacy policy says queries and uploaded documents are kept to provide and improve the service. Unless the contract says otherwise, parts of queries may improve later answers; it does not specify model training or a number of days. Queries may reach other search indexes. Zero data retention is offered on request (https://www.tavily.com/enterprise), not assumed here.' }),
        data_policy: policy({ trains: null, retention: 'standard', retention_note: 'kept as needed for the service and improvement; no fixed query retention window stated; model training is not explicit',
            terms: 'https://www.tavily.com/privacy', source: 'https://www.tavily.com/privacy', checked: '2027-01-02' }) },
    // key_check (12-06): a search with no query is free; Exa answers 401 to a bad key, 400 to a good one
    { key: 'exa', display_name: 'Exa', kind: 'http', base_url: 'https://api.exa.ai', auth_mode: 'x-api-key', models_endpoint: null,
        key_check: { url: 'https://api.exa.ai/search', method: 'POST', body: '{}', refused: [401, 403] },
        capabilities: ['web-search'], search_adapters: ['exa'], docs_url: 'https://docs.exa.ai/reference/search',
        privacy: privacy({ label: 'anonymized', terms_url: 'https://exa.ai/privacy-policy', checked: '2027-01-02',
            wording: 'The default policy allows query data to improve and train models, including fine-tuning. A fixed query retention window was not stated. Business processor agreements may differ. With Zero Data Retention on supported products on Growth or Enterprise (https://exa.ai/pricing/), queries and results are not kept or trained on; operational metadata remains. No such account setting is assumed here.' }),
        data_policy: policy({ trains: true, retention: 'standard', retention_note: 'default query retention and training; no fixed content window stated; optional ZDR retains operational metadata',
            terms: 'https://exa.ai/privacy-policy', source: 'https://exa.ai/privacy-policy', checked: '2027-01-02' }) },
    // key_check (12-06): the account read is free; Serper answers 403 to a bad key on every path (the /models test answered 404)
    { key: 'serper', display_name: 'Serper', kind: 'http', base_url: 'https://google.serper.dev', auth_mode: 'x-api-key', models_endpoint: null,
        key_check: { url: 'https://google.serper.dev/account', refused: [401, 403] },
        capabilities: ['web-search', 'image-search'], search_adapters: ['serper', 'serper-images'], docs_url: 'https://serper.dev/' },
    { key: 'jina', key_check: { url: 'https://s.jina.ai/', refused: [401, 403] }, display_name: 'Jina', kind: 'http', base_url: 'https://s.jina.ai', models_endpoint: null,
        capabilities: ['web-search'], search_adapters: ['jina'], docs_url: 'https://jina.ai/reader/' },
    { key: 'searxng', display_name: 'SearXNG', kind: 'http', base_url: null, auth_mode: 'none', models_endpoint: null,
        capabilities: ['web-search'], search_adapters: ['searxng'], docs_url: 'https://docs.searxng.org/dev/search_api.html' },
    { key: 'openverse', display_name: 'Openverse', kind: 'http', base_url: 'https://api.openverse.org/v1', auth_mode: 'none', models_endpoint: null,
        capabilities: ['image-search'], search_adapters: ['openverse'], docs_url: 'https://api.openverse.org/' },
    { key: 'commons', display_name: 'Wikimedia Commons', kind: 'http', base_url: 'https://commons.wikimedia.org/w/api.php', auth_mode: 'none', models_endpoint: null,
        capabilities: ['image-search'], search_adapters: ['commons'], docs_url: 'https://www.mediawiki.org/wiki/API:Search' },
    // Every web engine Search can call takes its key here too (the owner on /admin/ai/setup, 2026-11-15: "missing
    // configuration for our tons of providers"). The adapter does the auth and the key check runs one real search.
    { key: 'serpapi', key_check: { url: 'https://serpapi.com/account.json', query: 'api_key', refused: [401, 403] }, display_name: 'SerpApi', kind: 'http', base_url: 'https://serpapi.com', models_endpoint: null, keys_url: 'https://serpapi.com/manage-api-key',
        capabilities: ['web-search'], search_adapters: ['serpapi'], docs_url: 'https://serpapi.com/search-api' },
    { key: 'kagi', key_check: { url: 'https://kagi.com/api/v0/search', scheme: 'Bot', refused: [401, 403] }, display_name: 'Kagi', kind: 'http', base_url: 'https://kagi.com/api/v0', models_endpoint: null, keys_url: 'https://kagi.com/settings?p=api',
        capabilities: ['web-search'], search_adapters: ['kagi'], docs_url: 'https://help.kagi.com/kagi/api/search-legacy.html' },
    { key: 'mojeek', no_free_check: 'it answers only paid searches', display_name: 'Mojeek', kind: 'http', base_url: 'https://api.mojeek.com', models_endpoint: null,
        capabilities: ['web-search'], search_adapters: ['mojeek'], docs_url: 'https://www.mojeek.com/services/search/web-search-api' },
    // key_check (12-06): Parallel has no model list; a run that does not exist answers 404 to a good key, 401 to a bad one
    { key: 'parallel', display_name: 'Parallel', kind: 'http', base_url: 'https://api.parallel.ai', auth_mode: 'x-api-key', models_endpoint: null, keys_url: 'https://platform.parallel.ai/',
        key_check: { url: 'https://api.parallel.ai/v1/tasks/runs/trun_openvibe_key_check', refused: [401, 403] },
        capabilities: ['web-search'], search_adapters: ['parallel'], docs_url: 'https://docs.parallel.ai/search/search-quickstart' },
    // key_check (12-06): You.com has no model list; a search with no query answers 422 to a good key, 403 to a bad one (free)
    { key: 'you', display_name: 'You.com', kind: 'http', base_url: 'https://ydc-index.io', auth_mode: 'x-api-key', models_endpoint: null, keys_url: 'https://you.com/platform',
        key_check: { url: 'https://ydc-index.io/v1/search', refused: [401, 403] },
        capabilities: ['web-search'], search_adapters: ['you'], docs_url: 'https://documentation.you.com/api-reference/search' },
    { key: 'dataforseo', key_check: { url: 'https://api.dataforseo.com/v3/appendix/user_data', basic: true, refused: [401, 403] }, display_name: 'DataForSEO', kind: 'http', base_url: 'https://api.dataforseo.com', models_endpoint: null, keys_url: 'https://app.dataforseo.com/api-access',
        capabilities: ['web-search'], search_adapters: ['dataforseo'], docs_url: 'https://docs.dataforseo.com/v3/serp/google/organic/live/advanced/' },

    // Cheap hosted inference (owner, 2026-11-10): every endpoint below was read and probed keyless today.
    // Each starts disabled with no key; the owner puts its key in the owner settings and syncs its model list.
    { key: 'parasail', display_name: 'Parasail', base_url: 'https://api.parasail.io/v1',
        docs_url: 'https://docs.parasail.io/parasail-docs/products/overview/models', capabilities: ['chat', 'embed'] },
    {
        key: 'particle-ai', keys_url: 'https://platform.particle.ai', display_name: 'Particle AI',
        base_url: 'https://api.particle.ai/v1', default_model: 'particle-1', timeout_ms: 900000,
        docs_url: 'https://docs.particle.ai/', capabilities: ['chat', 'tools', 'vision'],
        provider_access: 'UNVERIFIED', priority: 35,
        // Particle's own Flex tier is 50% off every token price and may wait up to 15 minutes for capacity
        // (https://docs.particle.ai/service-tiers, read 2026-11-10). It is a background/batch tier: never an
        // answer in front of a person. Direct prices differ from OpenRouter's listing, so no model price is
        // seeded here: the owner syncs the direct catalogue and its own reading fills the price.
        tier_rates: { flex: 0.5 },
        traits: traits({
            latency_classes: ['interactive', 'background', 'batch'], tier_latency: { flex: ['background', 'batch'] },
            payment: 'prepaid', source: 'https://docs.particle.ai/service-tiers', checked: '2026-11-10',
        }),
        privacy: privacy({
            label: 'anonymized', terms_url: 'https://docs.particle.ai/data-retention',
            wording: '"Particle operates zero-data-retention for inference traffic: prompts and completions are processed in memory and never persisted." The page says nothing about training the prompt (data retention, 2026-11-10), so the offer is not trusted with private data.',
            checked: '2026-11-10',
        }),
        data_policy: policy({
            trains: null, retention: 'none', trust: 'first-party', region: null,
            retention_note: 'prompts and completions are processed in memory and never persisted; prefix caches are transient',
            terms: 'https://docs.particle.ai/data-retention', checked: '2026-11-10',
        }),
        models: [],
    },
    { key: 'inference-net', display_name: 'Inference.net', base_url: 'https://api.inference.net/v1', models_public: true,
        docs_url: 'https://docs.inference.net/', capabilities: ['chat'] },
    { key: 'atlas-cloud', display_name: 'AtlasCloud', base_url: 'https://api.atlascloud.ai/v1', models_public: true,
        docs_url: 'https://www.atlascloud.ai/docs', capabilities: ['chat'] },
    { key: 'avian', display_name: 'Avian', base_url: 'https://api.avian.io/v1', models_public: true,
        docs_url: 'https://avian.io/docs/', capabilities: ['chat'] },
    { key: 'nanogpt', display_name: 'NanoGPT', base_url: 'https://api.nano-gpt.com/v1', models_public: true,
        docs_url: 'https://nano-gpt.com/pricing', capabilities: ['chat'] },
    { key: 'infermatic', display_name: 'Infermatic', base_url: 'https://api.totalgpt.ai/v1',
        docs_url: 'https://ui.infermatic.ai/docs', capabilities: ['chat'] },
    // key_check (12-06): the public model list proves nothing about a key; /v1/models answers 401 to a bad one
    { key: 'arliai', display_name: 'ArliAI', base_url: 'https://api.arliai.com/v1',
        models_endpoint: 'https://api.arliai.com/model/all', models_public: true,
        key_check: { url: 'https://api.arliai.com/v1/models', refused: [401, 403] },
        docs_url: 'https://www.arliai.com/', capabilities: ['chat', 'embed', 'image'] },
    { key: 'friendli', display_name: 'Friendli', base_url: 'https://api.friendli.ai/serverless/v1', models_public: true,
        docs_url: 'https://friendli.ai/docs/guides/model-apis/introduction', capabilities: ['chat'] },
    { key: 'scaleway', display_name: 'Scaleway', base_url: 'https://api.scaleway.ai/v1',
        docs_url: 'https://www.scaleway.com/en/developers/api/generative-apis', capabilities: ['chat', 'embed'] },

    // The 2026-11-10 provider wave. Each was read on its own page or keyless list that day; each starts
    // disabled with no key. The owner adds the key and the money; nothing is created or spent here.
    {
        key: 'iteracompute', keys_url: 'https://iteracompute.com/console/api-keys', display_name: 'IteraCompute',
        base_url: 'https://api.iteracompute.com/v1', default_model: 'Auto', timeout_ms: 180000,
        docs_url: 'https://iteracompute.com/docs.html', capabilities: ['chat', 'tools'],
        provider_access: 'UNVERIFIED', priority: 20,
        traits: traits({
            latency_classes: ['background', 'batch'], concurrency: 1,
            free_allowance: {
                tokens: 30000000, period: 'month', shared: true, ends_at: '2026-11-24T08:00:00Z',
                context_window: 131072, max_output: 8192,
                note: '30M tokens a month across every key and free route, input and output including reasoning, resets at 00:00 UTC on the 1st, no rollover; the promotion ends at 00:00 Pacific on 2026-11-24',
            },
            payment: 'none', free_only: true,
            source: 'https://iteracompute.com/free/', checked: '2026-11-10',
        }),
        privacy: privacy({
            label: 'anonymized', terms_url: 'https://iteracompute.com/privacy.html',
            wording: 'the free tier page says "Auto does not provide a zero-data-retention guarantee; review the data policy before sending sensitive information" (read 2026-11-10)',
            checked: '2026-11-10',
        }),
        data_policy: policy({
            trains: null, retention: null, trust: 'first-party', region: null,
            retention_note: 'no zero-retention guarantee is stated; the model and precision may change between requests',
            terms: 'https://iteracompute.com/privacy.html', checked: '2026-11-10',
        }),
        models: [{
            model_key: 'Auto', display_name: 'Auto (free shared pool)', family: 'auto', context_window: 131072, max_output: 8192,
            cost: { in_per_mtok: 0, cached_per_mtok: null, out_per_mtok: 0 },
            source: 'https://iteracompute.com/free/', checked: '2026-11-10',
            supports: { json: true, tools: false, streaming: true, vision: false },
            quantization: null, refusal_rate: null,
            note: 'one queued or running request per account; the model, version and precision behind Auto may change',
        }],
    },
    {
        key: 'sable', keys_url: 'https://sableapi.com/auth/sign-in', display_name: 'Sable',
        base_url: 'https://sableapi.com/v1', default_model: 'deepseek-v4.1-flash-1017-uncensored', timeout_ms: 120000,
        docs_url: 'https://sableapi.com/docs', capabilities: ['chat', 'tools', 'vision'],
        provider_access: 'UNVERIFIED', priority: 20, uncensored: true,
        traits: traits({
            latency_classes: ['interactive', 'background'],
            payment: 'crypto-prepaid', source: 'https://sableapi.com/models', checked: '2026-11-10',
        }),
        privacy: privacy({
            label: 'anonymized', terms_url: 'https://sableapi.com/privacy',
            wording: '"Prompts and outputs: Never logged, stored or used for training." but "prompt cache ... is discarded when newer entries need the space, usually within an hour to a few days" (privacy, last updated 2026-11-09)',
            checked: '2026-11-10',
        }),
        data_policy: policy({
            trains: false, retention: 'limited', trust: 'first-party', region: null,
            retention_note: 'prompts and outputs are not logged or stored; prompt-cache state is kept for an hour to a few days',
            terms: 'https://sableapi.com/privacy', checked: '2026-11-10',
        }),
        models: [{
            model_key: 'deepseek-v4.1-flash-1017-uncensored', display_name: 'DeepSeek V4.1 Flash 1017 (uncensored)',
            family: 'deepseek', context_window: 512000,
            // The confirmed price is a pending price-book change, not a live price: the owner accepts it.
            cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
            source: 'https://sableapi.com/models', checked: '2026-11-10',
            supports: { json: true, tools: true, streaming: true, vision: true },
            quantization: null, refusal_rate: null, uncensored: true,
            note: 'refusals removed; 512K context; prepaid balance (crypto accepted); the 18+ floor still runs before it; $0.15 in / $0.60 out / $0.01 cached is a pending price-book change',
        }],
    },
    {
        key: 'inception', keys_url: 'https://platform.inceptionlabs.ai', display_name: 'Inception Labs',
        base_url: 'https://api.inceptionlabs.ai/v1', default_model: 'mercury-3', timeout_ms: 90000,
        docs_url: 'https://docs.inceptionlabs.ai/get-started/models', capabilities: ['chat', 'tools', 'json'],
        provider_access: 'UNVERIFIED', priority: 25,
        traits: traits({
            latency_classes: ['interactive', 'background', 'batch'], payment: 'prepaid',
            free_allowance: { tokens: 100000000, period: 'once', shared: true, ends_at: null, note: '100M tokens once per new account, shared across Inception models; no end date published' },
            trains_note: 'trains on submissions unless the "Improve the model for everyone" setting is off',
            source: 'https://docs.inceptionlabs.ai/resources/faq', checked: '2026-11-10',
        }),
        privacy: privacy({
            label: 'anonymized', terms_url: 'https://www.inceptionlabs.ai/docs/privacy-policy',
            wording: 'the FAQ states submissions are used to improve the model unless "Improve the model for everyone" is switched off (read 2026-11-10); the setting is off only when the owner records that it is',
            checked: '2026-11-10',
        }),
        data_policy: policy({
            trains: true, retention: 'standard', trust: 'first-party', region: null,
            retention_note: 'trains on submissions unless the owner records that "Improve the model for everyone" is off',
            terms: 'https://www.inceptionlabs.ai/docs/privacy-policy', checked: '2026-11-10',
        }),
        models: [{
            model_key: 'mercury-3', display_name: 'Mercury 3', family: 'mercury', context_window: 1000000, max_output: 131072,
            // The confirmed list price is a pending price-book change, not a live price: the owner accepts it.
            cost: { in_per_mtok: null, cached_per_mtok: null, out_per_mtok: null },
            source: 'https://docs.inceptionlabs.ai/get-started/models', checked: '2026-11-10',
            supports: { json: true, tools: true, streaming: true, vision: false },
            quantization: null, refusal_rate: null,
            note: 'launch price is $0.10 in / $0.35 out with $0.01 cached and no published end date; the $0.20/$0.70 list price is a pending price-book change so a budget does not assume the discount lasts',
        }],
    },
    {
        // The owner's own rented GPU (part 3): an OpenAI-compatible vLLM endpoint on Runpod. The base URL and
        // the model are the owner's, set on the owner inference page; the key goes in the provider's key slot.
        // Nothing is rented here, and no price is seeded: the price is the GPU hour, converted to tokens at
        // the measured throughput when the owner saves the endpoint.
        key: 'runpod-vllm', keys_url: 'https://console.runpod.io/', display_name: 'Runpod vLLM (my endpoint)',
        base_url: 'https://api.runpod.ai/v2', default_model: null, timeout_ms: 180000,
        docs_url: 'https://docs.runpod.io/serverless/vllm/overview', capabilities: ['chat', 'tools'],
        provider_access: 'OWN_DEPLOYMENT', priority: 30,
        traits: traits({
            latency_classes: ['background', 'batch'], payment: 'hourly', compute_provider: 'runpod',
            source: 'https://www.runpod.io/pricing', checked: '2026-11-10',
        }),
        privacy: privacy({
            label: 'anonymized', terms_url: 'https://docs.runpod.io/',
            wording: 'the endpoint runs on a rented GPU the owner controls; the host may see memory, so no zero-retention promise is made',
            checked: '2026-11-10',
        }),
        data_policy: policy({ trains: false, retention: null, trust: 'first-party', region: null, retention_note: 'vLLM keeps no prompt log by default; the rented host is the open risk', terms: 'https://docs.runpod.io/', checked: '2026-11-10' }),
        models: [],
    },
    {
        key: 'dosai', keys_url: 'https://platform.dos.ai', display_name: 'DOS.AI',
        base_url: 'https://api.dos.ai/v1', default_model: 'deepseek-v4.1-flash', timeout_ms: 900000,
        docs_url: 'https://docs.dos.ai/api-reference/batches', capabilities: ['chat', 'tools'],
        provider_access: 'UNVERIFIED', priority: 20,
        // A batch-only offer: 50% off retail with a 24-hour completion window, and batch volume does not
        // consume interactive rate limits (https://docs.dos.ai/api-reference/batches, read 2026-11-10).
        // No absolute price is published for the six models, so the book records the multiplier, not a guess.
        tier_rates: { batch: 0.5 },
        traits: traits({
            latency_classes: ['batch'], batch_window_hours: 24, payment: 'prepaid',
            source: 'https://docs.dos.ai/api-reference/batches', checked: '2026-11-10',
        }),
        privacy: privacy({
            label: 'anonymized', terms_url: 'https://docs.dos.ai',
            wording: 'retention and training terms were not confirmed on the batch page read on 2026-11-10',
            checked: '2026-11-10',
        }),
        data_policy: policy({ trains: null, retention: null, terms: 'https://docs.dos.ai', checked: '2026-11-10' }),
        models: [],
    },
    // Altare Inference: an OpenAI-compatible API for open models. Its free inference is gone (read 2026-11-13,
    // https://docs.altare.gg/inference/pricing): the Always Free console plan now carries no Token Plan and no plan
    // credit, and the $10 a month Starter is a Token Plan for interactive coding only, which its fair-use terms
    // forbid for bots, scheduled jobs, CI, other pipelines, reselling or sharing outside the team. The only way in is
    // prepaid API credit ($5 to $1,000 at a time, never expires) spent at list price, so no free allowance is
    // recorded here and Altare is not recommended in the guided setup (server/setup/catalog.js). Keys start alt_inf_
    // (Team → Inference → API keys). Its published limits are kept by the router (rate_limits,
    // server/providers/rate-gate.js). UNVERIFIED until the owner reads its terms, so it serves OpenVibe's own work
    // and stays out of paid managed routes; privacy is unread, so it is anonymized.
    {
        key: 'altare',
        docs_url: 'https://docs.altare.gg/inference',
        keys_url: 'https://altare.gg/console',
        display_name: 'Altare Inference',
        base_url: 'https://inference.altare.global/v1',
        default_model: 'deepseek-v4.1-flash',
        timeout_ms: 90000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools'],
        models_public: true,
        provider_access: 'UNVERIFIED',
        priority: 25,
        rate_limits: {
            rpm: 60, model_rpm: { 'glm-5.3': 30, 'deepseek-v4.1-flash': 30 }, plan: 'Always Free',
            source: 'https://docs.altare.gg/inference/limits', checked: '2026-11-12',
            note: 'per team, per minute; Plus 240 and 90 a model, Business 480 and 90',
        },
        models: [
            {
                model_key: 'glm-5.3', display_name: 'GLM-5.3', family: 'glm', context_window: 1048576,
                cost: { in_per_mtok: 1.4, cached_per_mtok: 0.26, out_per_mtok: 4.4 },
                source: 'https://inference.altare.global/v1/models', checked: '2026-11-12',
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, note: 'a flagship model: 30 requests a minute of its own on the free plan (gated: true in /v1/models)',
            },
            {
                model_key: 'deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash', family: 'deepseek', context_window: 1048576,
                cost: { in_per_mtok: 0.3, cached_per_mtok: 0.006, out_per_mtok: 1.2 },
                source: 'https://inference.altare.global/v1/models', checked: '2026-11-12',
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null, note: 'a flagship model: 30 requests a minute of its own on the free plan (gated: true in /v1/models)',
            },
            {
                model_key: 'qwen3.8-27b', display_name: 'Qwen 3.8 27B', family: 'qwen', context_window: 262144,
                cost: { in_per_mtok: 0.45, cached_per_mtok: 0.05, out_per_mtok: 3.2 },
                source: 'https://inference.altare.global/v1/models', checked: '2026-11-12',
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'gemma-4-26b', display_name: 'Gemma 4 26B', family: 'gemma', context_window: 256000,
                cost: { in_per_mtok: 0.1, cached_per_mtok: 0.05, out_per_mtok: 0.3 },
                source: 'https://inference.altare.global/v1/models', checked: '2026-11-12',
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'glm-4.7-flash', display_name: 'GLM-4.7 Flash', family: 'glm', context_window: 131072,
                cost: { in_per_mtok: 0.0605, cached_per_mtok: null, out_per_mtok: 0.4 },
                source: 'https://inference.altare.global/v1/models', checked: '2026-11-12',
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'gpt-oss-120b', display_name: 'gpt-oss 120B', family: 'gpt-oss', context_window: 128000,
                cost: { in_per_mtok: 0.35, cached_per_mtok: null, out_per_mtok: 0.75 },
                source: 'https://inference.altare.global/v1/models', checked: '2026-11-12',
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
            {
                model_key: 'gpt-oss-20b', display_name: 'gpt-oss 20B', family: 'gpt-oss', context_window: 128000,
                cost: { in_per_mtok: 0.2, cached_per_mtok: null, out_per_mtok: 0.3 },
                source: 'https://inference.altare.global/v1/models', checked: '2026-11-12',
                supports: { json: true, tools: true, streaming: true, vision: false },
                quantization: null, refusal_rate: null,
            },
        ],
    },

    // Tencent Hy on TokenHub (2026-11-17, the owner: "implement WorkBuddy into our models and API and Exchange"): the Hy4
    // models WorkBuddy runs on, sold by the token through Tencent Cloud's TokenHub (OpenAI Chat Completions, Responses and
    // Anthropic Messages formats; the international endpoint). Hy4 flash is the cheap everyday tier Tencent built for
    // WorkBuddy's office tasks (a blind test put it at 2.79 of 4 against Claude Haiku 5.5's 2.81); Hy4 is the stronger one.
    // The prices are Tencent's own list prices (its launch posts, read 2026-11-17); TokenHub sells both at half price for
    // now (Hy4 flash to 30 November, Hy4 to 31 December), which a rate card may record when the owner's key is in.
    // Reasoning is on by default (reasoning_effort none or high). Off until the owner puts a TokenHub key in
    // ai.provider_keys; a person may bring their own (the console's credential presets).
    {
        key: 'tencent',
        docs_url: 'https://www.tencentcloud.com/document/product/1300/80695',
        keys_url: 'https://console.tencentcloud.com/tokenhub',
        display_name: 'Tencent Hy (TokenHub)',
        base_url: 'https://tokenhub-intl.tencentcloudmaas.com/v1',
        default_model: 'hy4-flash',
        timeout_ms: 90000,
        capabilities: ['chat', 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json', 'tools', 'vision'],
        provider_access: 'UNVERIFIED',
        priority: 35,
        privacy: privacy({
            label: 'anonymized',
            terms_url: 'https://www.tencentcloud.com/document/product/1300/80695',
            wording: 'TokenHub\'s data processing protocol was not read for retention or training on 2026-11-17, so nothing here says zero retention or no training',
        }),
        data_policy: policy({
            trains: null, retention: null, region: null,
            retention_note: 'not read yet (TokenHub\'s Data Processing and Security Protocol)',
            terms: 'https://www.tencentcloud.com/document/product/1300/80695',
            resale: 'no resale clause verified',
        }),
        models: [
            {
                model_key: 'hy4-flash', display_name: 'Hy4 flash', family: 'hy', context_window: 1048576,
                cost: { in_per_mtok: 0.070, cached_per_mtok: 0.003, out_per_mtok: 0.281 },
                source: 'https://www.tencent.com/tencent-launches-hy4-flash-to-power-high-speed-cost-efficient-ai-deployment-for-everyday-workflows/', checked: '2026-11-17',
                supports: { json: true, tools: true, streaming: true, vision: true },
                quantization: null, refusal_rate: null,
                note: '224B total, 12B active; 960K input and 64K output at most; half price on TokenHub to 30 November 2026, and free in WorkBuddy to then',
            },
            {
                model_key: 'hy4', display_name: 'Hy4', family: 'hy', context_window: 1024000,
                cost: { in_per_mtok: 0.90, cached_per_mtok: 0.045, out_per_mtok: 2.70 },
                source: 'https://www.tencent.com/tencent-launches-hy4-joining-the-ranks-of-the-worlds-leading-open-source-ai-models/', checked: '2026-11-17',
                supports: { json: true, tools: true, streaming: true, vision: true },
                quantization: null, refusal_rate: null,
                note: 'open weights; 64K output at most; half price on TokenHub to 31 December 2026',
            },
        ],
    },

    // ── The researched providers of 2026-11-13 (the guided setup's Images, Voices, Speech in and
    // Embeddings steps). Each one is off until the owner puts its key in ai.provider_keys. Their
    // prices were read on their own pages on 2026-11-13 and live in the setup catalogue
    // (server/setup/catalog.js), which is where the guided setup shows them; these records carry the
    // facts the pool needs: the endpoint, the capability, the access mode and what the provider says
    // it does with a prompt. UNVERIFIED until the owner reads the terms, so they serve the network's
    // own work and stay out of paid managed routes.
    {
        key: 'fal', key_check: { url: 'https://api.fal.ai/v1/models?limit=1', also: 'https://api.fal.ai', scheme: 'Key', refused: [401, 403] }, display_name: 'fal.ai', kind: 'fal', base_url: 'https://fal.run',
        keys_url: 'https://fal.ai/dashboard/keys', docs_url: 'https://fal.ai/models/fal-ai/flux/schnell',
        models_endpoint: null, capabilities: ['image'], timeout_ms: 120000, provider_access: 'UNVERIFIED',
        privacy: privacy({ label: 'anonymized', wording: 'the model page read on 2026-11-13 says commercial usage rights are included; the retention and training terms were not read', checked: '2026-11-13' }),
        data_policy: policy({ trains: null, retention: null, checked: '2026-11-13' }),
    },
    {
        key: 'bfl', key_check: { url: 'https://api.bfl.ai/v1/credits', header: 'x-key', refused: [401, 403, 422] }, display_name: 'Black Forest Labs (FLUX)', kind: 'bfl', base_url: 'https://api.bfl.ai',
        keys_url: 'https://dashboard.bfl.ai', docs_url: 'https://docs.bfl.ai/flux_3/flux3_image_generate',
        models_endpoint: null, capabilities: ['image'], timeout_ms: 120000, provider_access: 'UNVERIFIED',
        privacy: privacy({ label: 'anonymized', wording: 'the pricing page read on 2026-11-13 publishes the list price only; the retention and training terms were not read', checked: '2026-11-13' }),
        data_policy: policy({ trains: null, retention: null, checked: '2026-11-13' }),
    },
    {
        key: 'recraft', key_check: { url: 'https://external.api.recraft.ai/v1/users/me', refused: [401, 403] }, display_name: 'Recraft', kind: 'recraft', base_url: 'https://external.api.recraft.ai/v1',
        keys_url: 'https://www.recraft.ai/app/api/api-keys', docs_url: 'https://www.recraft.ai/docs/api-reference',
        models_endpoint: null, capabilities: ['image'], timeout_ms: 60000, provider_access: 'UNVERIFIED',
        privacy: privacy({ label: 'anonymized', wording: 'the model page read on 2026-11-13 prices the models and says a vector picture is editable SVG; the retention and training terms were not read', checked: '2026-11-13' }),
        data_policy: policy({ trains: null, retention: null, checked: '2026-11-13' }),
    },
    {
        // 12-11 (the owner: "implement all the image models we can"): Workers AI's own image models (a free daily
        // allowance in Neurons) and the third-party ones Cloudflare serves through AI Gateway (Unified Billing: FLUX 2 and
        // 3, Kontext, Seedream, Grok Imagine, Recraft, Kling, Nano Banana, P-Image) on one account and one token.
        key: 'cloudflare', key_check: { url: 'https://api.cloudflare.com/client/v4/user/tokens/verify', refused: [401, 403] }, display_name: 'Cloudflare AI (Workers AI + AI Gateway)', kind: 'cloudflare',
        base_url: 'https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID', default_model: '@cf/black-forest-labs/flux-1-schnell',
        keys_url: 'https://dash.cloudflare.com/profile/api-tokens', docs_url: 'https://developers.cloudflare.com/ai-gateway/usage/rest-api/',
        models_endpoint: null, capabilities: ['image'], timeout_ms: 120000, provider_access: 'UNVERIFIED',
        // Read 2026-12-23: Workers AI's data page says it keeps no inputs or outputs of a plain request and does not train
        // on them. That page covers Workers AI's own models (@cf/…) only: a third-party model is its maker's to keep, under
        // its own terms. So the record's own facts stay unknown (the router reads them for every model it serves) and only
        // the @cf/ models carry the reading, in `scoped` (server/companies.js).
        privacy: privacy({ label: 'anonymized', terms_url: 'https://developers.cloudflare.com/workers-ai/platform/data-usage/', checked: '2026-12-23',
            wording: 'Workers AI: "Cloudflare does not retain inputs or outputs after they are no longer needed to process the request" and "does not use Customer Content processed by Workers AI to train AI models." A third-party model reached through AI Gateway "may process and retain the content under its own terms."' }),
        data_policy: { ...policy({ trains: null, retention: null, terms: 'https://developers.cloudflare.com/workers-ai/platform/data-usage/', checked: '2026-12-23' }),
            scoped: [{ model_prefix: '@cf/', trains: false, training: false, retention: 'none', retention_days: 0,
                source: 'https://developers.cloudflare.com/workers-ai/platform/data-usage/', checked: '2026-12-23' }] },
    },
    {
        // 12-11 (the owner: "implement all the image models we can"): Replicate's official image models (FLUX schnell, dev
        // and 1.1 pro, Recraft V3, Ideogram V3) on one token; its free trial runs a few pictures without a card.
        key: 'replicate', key_check: { url: 'https://api.replicate.com/v1/account', refused: [401, 403] }, display_name: 'Replicate', kind: 'replicate',
        base_url: 'https://api.replicate.com/v1', default_model: 'black-forest-labs/flux-schnell',
        keys_url: 'https://replicate.com/account/api-tokens', docs_url: 'https://replicate.com/docs/reference/http',
        models_endpoint: null, capabilities: ['image'], timeout_ms: 120000, provider_access: 'UNVERIFIED',
        privacy: privacy({ label: 'anonymized', wording: 'the HTTP API reference read on 2026-12-11 says an API prediction\'s input and output are removed after one hour by default; training terms were not read', checked: '2026-12-11' }),
        data_policy: policy({ trains: null, retention: 'limited', checked: '2026-12-11' }),   // an hour, by default
    },
    {
        // 12-11 (the owner: "implement all the image models we can"): Stability's image models. Stability moved its hosted
        // image API to Comfy on 2026-12-10 (Codex's Outbox/stability-api-1211.md): the v2beta paths on stability.comfy.org
        // with a Comfy workspace key. Comfy's compatibility host names no free key check, so only a picture would tell.
        key: 'stability', no_free_check: 'Comfy\'s compatibility host publishes no free key check; only a paid picture would tell',
        display_name: 'Stability AI', kind: 'stability',
        base_url: 'https://stability.comfy.org', default_model: 'stable-image-core',
        keys_url: 'https://platform.comfy.org/', docs_url: 'https://platform.stability.ai/docs/api-reference',
        models_endpoint: null, capabilities: ['image'], timeout_ms: 120000, provider_access: 'UNVERIFIED',
        privacy: privacy({ label: 'anonymized', terms_url: 'https://stability.ai/api-terms-of-service', wording: 'the API terms read on 2026-12-11 allow the output inside your own product as an integrated part of it, not reselling the API; retention and training terms were not read', checked: '2026-12-11' }),
        data_policy: policy({ trains: null, retention: null, terms: 'https://stability.ai/api-terms-of-service', checked: '2026-12-11' }),
    },
    {
        key: 'ideogram', no_free_check: 'it reads the question before the key, so only a paid picture would tell', display_name: 'Ideogram', kind: 'ideogram', base_url: 'https://api.ideogram.ai',
        keys_url: 'https://developer.ideogram.ai/', docs_url: 'https://developer.ideogram.ai/v2/ideogram-api/api-overview',
        models_endpoint: null, capabilities: ['image'], timeout_ms: 120000, provider_access: 'UNVERIFIED',
        privacy: privacy({ label: 'anonymized', terms_url: 'https://ideogram.ai/legal/api-tos', wording: 'the API setup page read on 2026-11-13 says the API is prepaid by credit and that the developer API agreement applies; the retention and training terms were not read', checked: '2026-11-13' }),
        data_policy: policy({ trains: null, retention: null, terms: 'https://ideogram.ai/legal/api-tos', checked: '2026-11-13' }),
    },
    {
        key: 'deepgram', display_name: 'Deepgram', kind: 'deepgram', base_url: 'https://api.deepgram.com',
        // key_check (12-06): the project list is free; Deepgram wants "Token KEY" and answers 401 to a bad key
        key_check: { url: 'https://api.deepgram.com/v1/projects', scheme: 'Token', refused: [401, 403] },
        keys_url: 'https://console.deepgram.com/', docs_url: 'https://developers.deepgram.com/docs/pre-recorded-audio',
        models_endpoint: null, capabilities: ['transcribe'], timeout_ms: 120000, provider_access: 'UNVERIFIED',
        privacy: privacy({ label: 'anonymized', terms_url: 'https://developers.deepgram.com/trust-security/your-data', checked: '2027-01-02',
            wording: 'By default, speech audio and transcripts are kept for the Model Improvement Program and may train models. There is no stated fixed content window. Opted-out requests discard content after processing; async callback results are held until delivery or retry exhaustion. Usage logs are retrievable for 90 days and summaries last longer. No opt-out is assumed here.' }),
        data_policy: policy({ trains: true, retention: 'standard', retention_note: 'default audio and transcripts retained for model improvement; content duration unstated; opt-out removes content retention but not usage metadata',
            terms: 'https://developers.deepgram.com/trust-security/your-data', source: 'https://developers.deepgram.com/trust-security/your-data', checked: '2027-01-02' }),
    },
    {
        key: 'voyage', display_name: 'Voyage AI', kind: 'voyage', base_url: 'https://api.voyageai.com',
        // key_check (12-06): Voyage checks the body before the key, so the check embeds one word (a few tokens of the
        // free 200 million); 401 to a bad key
        key_check: { url: 'https://api.voyageai.com/v1/embeddings', method: 'POST', body: '{"input":["ok"],"model":"voyage-3-lite"}', refused: [401, 403] },
        keys_url: 'https://dashboard.voyageai.com/api-keys', docs_url: 'https://docs.voyageai.com/docs/pricing',
        models_endpoint: null, capabilities: ['embed', 'rerank'], timeout_ms: 60000, provider_access: 'UNVERIFIED',
        privacy: privacy({ label: 'anonymized', terms_url: 'https://docs.voyageai.com/docs/faq', checked: '2027-01-02',
            wording: 'Voyage-hosted APIs may keep customer content and use it for future training; no default number of days is stated. An organization may opt out: direct API content submitted after opt-out is discarded after processing and not used for training. Operational metadata remains as needed for billing, reliability, security and legal duties. Earlier content can be requested deleted; no opt-out is assumed here.' }),
        data_policy: policy({ trains: true, retention: 'standard', retention_note: 'direct API content may be stored and trained on unless the organization opts out; default retention duration unstated; operational metadata retained',
            terms: 'https://docs.voyageai.com/docs/faq', source: 'https://docs.voyageai.com/docs/faq', checked: '2027-01-02' }),
    },

];

// The seed, console and personal-key forms consume these same records.
for (const p of PROVIDERS) {
    if (p.capabilities.includes('chat')) p.capabilities = [...new Set([...p.capabilities, 'generate', 'summarize', 'classify', 'extract', 'enrich', 'json'])];
    p.kind ||= 'openai';
    p.auth_mode ||= 'bearer';
    p.api_family ||= p.kind === 'http' ? 'adapter' : p.kind;
    if (p.models_endpoint === undefined) p.models_endpoint = p.base_url ? `${p.base_url}/models` : null;
    p.models ||= [];
    p.provider_access ||= 'UNVERIFIED';
    p.priority ??= 100;
    p.timeout_ms ||= 30000;
    p.docs_url ||= p.models[0]?.source || null;
    p.data_policy ||= policy({ checked: '2026-11-10' });
    p.privacy ||= privacy({ label: 'anonymized', wording: 'Data retention and training terms have not been verified.', checked: '2026-11-10' });
}
const PROVIDER_KEYS = PROVIDERS.map(p => p.key);

const byKey = new Map(PROVIDERS.map((p) => [p.key, p]));

/** The name a provider's model is known by, without its namespace: `deepseek/deepseek-chat` -> `deepseek-chat`. */
const leaf = (id) => String(id || '').split('/').pop().toLowerCase();

/**
 * The catalog price of one model of one provider, matched by name (the provider's own id and the price book's name
 * often differ in their namespace: `meta-llama/Llama-3.3-70B-Instruct-Turbo` and `Llama-3.3-70B-Instruct-Turbo` are
 * one model). → the model's record or null.
 */
function priceOf(providerKey, modelId) {
    const p = byKey.get(providerKey);
    if (!p) return null;
    const name = leaf(modelId);
    return p.models.find((m) => leaf(m.model_key) === name) || null;
}

/**
 * Is this offer an uncensored one? A provider or a model marked `uncensored` is, and so is a model whose name says
 * it is: an abliterated model is an uncensored model wherever it is served (Featherless lists several).
 */
function isUncensored(provider, model) {
    if (provider && provider.metadata && provider.metadata.uncensored) return true;
    if (model && model.metadata && model.metadata.uncensored) return true;
    if (model && model.metadata && model.metadata.family === 'abliterated') return true;
    const id = String((model && (model.model_key || model.metadata && model.metadata.model)) || '');
    return /abliterated|uncensored/i.test(id);
}

/** Contributor variants let Meta train on prompts and must never enter OpenVibe routing. */
function isRoutingExcludedModel(modelKey, model = null) {
    return /-contributor$/i.test(String(modelKey || '')) || Boolean(model && model.metadata && model.metadata.routing_excluded === true);
}

module.exports = { PROVIDERS, PROVIDER_KEYS, CHECKED, byKey, priceOf, isUncensored, isRoutingExcludedModel, leaf, DEEPSEEK_POLICY, DEEPSEEK_PRIVACY, GEMINI_ACCOUNT };
