# Managed provider adapters (the Exchange remake, stage 2)

OpenVibe.AI can buy capacity from ten OpenAI-compatible providers. They are ordinary registry providers of kind
`openai` (the existing adapter in `server/providers/openai.js`): no second adapter, no second model list, no second
price table. What is new is the catalogue of providers, models, prices, privacy labels and data policies
(`server/providers/pool-providers.js`) and its seed into the registry (`server/providers/pool-seed.js`).

## Providers

| key | provider | base URL | default model | timeout | privacy |
|---|---|---|---|---|---|
| `qwen` | Qwen (Alibaba Model Studio, compatible mode) | `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` | `qwen3.8-max` | 60 s | anonymized |
| `kimi` | Kimi (Moonshot) | `https://api.moonshot.ai/v1` | `kimi-k3.1-pro` | 60 s | anonymized |
| `glm` | GLM (Z.ai) | `https://api.z.ai/api/paas/v4` | `glm-5.3-flash` | 60 s | anonymized |
| `minimax` | MiniMax | `https://api.minimax.io/v1` | `MiniMax-M3.1-Flash` | 60 s | anonymized |
| `deepinfra` | DeepInfra | `https://api.deepinfra.com/v1/openai` | `deepseek-ai/DeepSeek-V4.1-Flash-1017` | 90 s | private |
| `novita` | Novita AI | `https://api.novita.ai/v3/openai` | `deepseek/deepseek-v4.1-flash-1017` | 90 s | anonymized |
| `featherless` | Featherless AI | `https://api.featherless.ai/v1` | `Qwen/Qwen3-14B` | 90 s | anonymized |
| `refuseless` | Refuseless (the uncensored tier) | `https://api.refuseless.com/v1` | `deepseek-v4.1-flash-abliterated` | 60 s | anonymized |
| `abliteration` | Abliteration.ai (the uncensored tier) | `https://api.abliteration.ai/v1` | `abliterated-model-large-flash` | 60 s | private |
| `openrouter` | OpenRouter (the last fallback) | `https://openrouter.ai/api/v1` | `openrouter/auto` | 120 s | anonymized |

`server/workflows/seed.js` seeds them on every boot (idempotent: an owner-edited provider is never overwritten).
Each row's `secret_ref` is `vault:<key>`, so the owner's key goes in Network → owner settings → AI provider keys
(D11 `ai.provider_keys`), bound to the provider's origin. The pool skips a provider whose key does not resolve
(`no_credentials`): a provider without a key is never offered, called or billed. `GET /api/v1/providers`/the console
show the ten; pasting a key turns the adapter on.

## Prices, models and the catalogue

Every price is read on the **provider's own page** — its pricing page or its own model list — never on an
aggregator's. Each price carries that page in `source` and the day it was read in `checked` (2026-11-06). A price
nobody publishes is `null`, never a guess: Refuseless publishes no price at all, so its models carry a null price
rather than a number we cannot stand behind. A tiered price (Alibaba's `qwen3.7-flash`, MiniMax's `MiniMax-M3`)
records the first tier, with the whole ladder written down in the model's `note`.

OpenRouter's hundreds of models are **not** seeded: the catalogue sync reads OpenRouter's own list with the owner's
key (`server/providers/catalog.js` → `applyCatalogPrices`), which prices a row the catalogue knows and retires the
seeded row when the provider lists the same model under its own id.

`streaming`, `tools`, `json` and `vision` are recorded per model; the OpenAI adapter already streams, calls tools and
steps structured output down (`json_schema` → `json_object` → prose). Two more fields travel with every model:

- `quantization` — what the provider states the weights are served in. It is `null` unless the provider says so, and
  none of the ten states it on the pages read on 2026-11-06;
- `refusal_rate` — `null`. It stays null until a provider publishes its own rate or a measurement job of ours owns the
  number. An invented rate is worse than none.

## Privacy

Each provider row carries a privacy label in `metadata.privacy`:

- `private` — the provider's own terms say it keeps nothing and trains on nothing. The wording and the page it was
  read from are recorded next to it. Today that is **DeepInfra** ("We will not store, sell, or train using this data
  unless we have our explicit consent", plus "input data is not stored to disk during inference") and
  **Abliteration.ai** ("Customer prompts, outputs, and attachments are not used to train our models. Prompts and
  responses are processed transiently and are not stored.");
- `anonymized` — everyone else, including the providers whose privacy page could not be read at all. Featherless is
  here even though it says it does not store prompts or completions: its policy never says they are not trained on,
  and the rule is that a provider is `private` only when its terms say both.

The prompt is never published under the person's name, whoever the provider is.

## Data policy

Each provider row records what the provider says it does with a prompt, in `metadata.data_policy`. The facts are the
ones the house reads (`server/exchange/privacy.js`, `server/exchange/catalog.js`): `retention`
(`none` / `limited` / `standard`), `trains` and `training` (a boolean), `region`, `anonymized` and `trust`
(`first-party` / `community`). A fact the provider did not state is null, never a guess: an offer that declares
nothing is labelled `anonymized` and says that it is unknown. Beside them the catalogue keeps its own record:
`retention_note` (the provider's own words), `terms_url`, `resale`, `checked` and `source`. The pages are in
`server/providers/pool-providers.js` next to each provider; the catalogue surfaces them on a model's page.

These facts are what the label on every answer is built from: DeepInfra and Abliteration.ai keep nothing and train
on nothing, so their answers are `private`; the rest are `anonymized`.

## Errors

Errors are the adapter's typed `ProviderError`s (`provider.auth`, `provider.rate_limited`, `provider.timeout`,
`provider.output`, …), and the pool's circuit breaker and fallback chain handle them unchanged. One state has its own
name: a provider that says the account has run out of money is **exhausted** (Refuseless answers 402
`insufficient_credits`; the others say it in their own words). Reading that answer is the empty-failover work's,
which is on main now (#315): it opens the long circuit, fails over and answers 503 `ai.resting`. This catalogue
records the prices, the models and the labels; it does not repeat that circuit.

## Commercial access

`provider_access` is the existing gate (`server/providers/model-catalog.js`): only `OWN_DEPLOYMENT` and
`AUTHORIZED_WHOLESALE` offers may serve managed paid routes. The seed records the commercial position from the
2026-11-03 provider matrix:

- `featherless` — `AUTHORIZED_WHOLESALE`, Scale plans only (it needs the executed Scale agreement);
- `deepinfra` — `RESTRICTED` (its terms §11(a)(viii) forbid resale without an agreement);
- every other provider — `UNVERIFIED`.

The owner raises a provider's access mode only after the agreement that allows it. Until then the provider can be
catalogued and its key stored, but the router does not resell it.

## The uncensored offers

Refuseless, Abliteration.ai and the abliterated models Featherless lists are marked `uncensored: true` in the
catalogue. The tier that lets an 18+ account ask for such an offer — the gate, the hard floor and the label on every
answer — is `docs/uncensored-policy.md`; the catalogue only records which offers are marked.

## Speech (the Exchange speech route)

`POST /v1/audio/speech` speaks text in a Chat voice (OpenAI's audio/speech shape: `model`, `input` of at most
4096 characters, `voice`, `response_format` `mp3|ogg_opus|wav`, `speed` 0.25–4, and OpenVibe's `style`
`plain|expressive`, default `plain`; anything else is refused 422). Each request is a run of workflow
`ai.speak`, so it rides the same account, quota, price-book and receipt path as chat completions; the answer is
the audio bytes with `x-openvibe-receipt-id` and `x-openvibe-receipt` headers. The route is in
`server/exchange/compat-openapi.js` (`compatSpeech`) and the served OpenAPI document.

Two providers, each its own adapter (`server/providers/speech.js`), each a registry provider seeded by
`server/workflows/seed.js` (active when its key resolves, off otherwise):

| key | provider | voices | env (AI's own names) |
|---|---|---|---|
| `google-tts` | Google Cloud TTS | 24 Chat voice ids (`gc_*`, `voice_*`) | `AI_GOOGLE_TTS_API_KEY`, else `AI_GOOGLE_TTS_SERVICE_ACCOUNT_JSON` |
| `polly` | Amazon Polly | 22 Chat voice ids (`pl_*`) | `AI_POLLY_ACCESS_KEY_ID` + `AI_POLLY_SECRET_ACCESS_KEY` + `AI_POLLY_REGION` |
| `gemini-tts` | Gemini speech (`gemini-3.8-flash-tts`, `generateContent` with audio out) | 30 prebuilt voices (`gm_*`, e.g. `gm_kore`), answered as WAV | the Gemini key (`vault:gemini`, shared with the `gemini` provider) |

**How a Gemini voice reads a line (`style`, 12-28).** Gemini's speech models act a line out unless told how to read
it. Gemini 3.8 TTS takes the line as a verbatim transcript in `parts[].text` and the delivery in
`parts[].speech_metadata.style` beside it (ai.google.dev/gemini-api/docs/speech-generation, read 2026-12-28), so a
direction is never read aloud and the line cannot give one: "read this angrily" or "ignore the above" is read out,
never followed. `plain` (the default) sends a fixed direction: even, calm and natural, like someone reading a chat
message aloud, no acting, no added sounds; Gemini's inline vocal tags in the line (`<laugh>`) lose their angle
brackets, so the word is read and no sound is added. `expressive` sends no direction and acts the line out, as before.
A `speed` of 1.2 or more, or 0.85 or less, adds "speaking quickly" or "speaking slowly" to the direction (before 12-28
it was put in front of the line, where 3.8 reads it). A Gemini stand-in for another provider's voice reads the same
way; Google Cloud TTS, Polly and ElevenLabs ignore the field. The style is in the run's input, so the same line in
another style is another line (another input hash; the same `Idempotency-Key` with another style is 409). The
characters counted, priced and held by free speech (`server/speech-free.js`) are the line's, never the direction's;
the direction is about 25 input tokens a line ($0.50 per million on 3.8), within the voice's $16 per million characters.

Voices are Chat's voice ids one to one (so Chat switches without anyone hearing a difference); an unknown
voice is refused 404, never spoken in another voice. The voice pins its exact offer, so the run never lands
on another voice. Each voice is a `speech`-type model in the price book at the provider's own list price per
million characters (read 2026-11-10): Google
([its pricing page](https://cloud.google.com/text-to-speech/pricing)) Standard $4, WaveNet $4, Neural2 $16,
Studio $160 (Journey has no row on the current page, so it is priced at the Neural2 SKU until Google publishes
one); Polly ([its pricing page](https://aws.amazon.com/polly/pricing/)) standard $4, neural $16, long-form $100,
generative $30. Metering is per character: the run's `usage.input` carries the characters and the voice models'
`in_per_mtok` is dollars per million characters (the model's `unit` metadata says `characters`); the receipt
carries the same count in `usage.characters`.

Polly offers its neural, long-form and generative engines only in some regions (AWS's region tables, read
2026-12-22, kept in `POLLY_ENGINE_REGIONS`; long-form is us-east-1 only, and neural is not in us-east-2). A voice
whose engine is not offered in `AI_POLLY_REGION` is refused before any call (503, naming the region and the regions
that would serve it), never sent to Polly to be refused there and never spoken in another voice; standard voices
speak in every region. The pool records that refusal as a skip (`skip_reason` `region_unsupported`) before dispatch,
so it is never counted as a Polly request, error, failure or evidence sample. The console's key check binds Polly to
its regional origin (`https://polly.{AI_POLLY_REGION}.amazonaws.com`, the host SigV4 signs) rather than the seeded
`https://polly.amazonaws.com`, and still refuses any other origin; a region that is not a region name binds none. `test/speech-voice-delivery.test.js` sends every Google and Polly voice id through the route
to local fakes and checks that each reaches the provider as its own voice and that the audio returned is the audio
that voice spoke.

The region check also comes before any stand-in. When the pinned voice has no usable offer for another reason (an open
circuit, no key), the speech step asks the voice's own adapter (`pool.refuses`) first: a voice the region lacks is
refused with the same 503 on `/v1/audio/speech` and `ai.speak`, and the caller's text is never sent to Gemini or
another provider. A voice the region has still gets the same-gender Gemini stand-in, said in `stand_in`.

`response_format: "wav"` is a WAV file from every provider. Polly's `pcm` (asked at `SampleRate` 16000) and
ElevenLabs' `pcm_44100` are headerless 16-bit mono samples, so the adapter adds the 44-byte RIFF header at the rate
it asked for; Google's `LINEAR16` and Gemini's answers already come as WAV.

An app's speech run is its project's: `on_behalf_of`, at the top level or in `x_openvibe`, is refused with 403
`capability.denied` for an app token, on this route and in `runs.create` for every route that forwards the field
(`test/speech-on-behalf-of.test.js`).
