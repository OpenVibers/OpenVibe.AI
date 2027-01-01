# Exchange search engines

`POST /v1/search`, `/v1/search/images`, `/v1/search/icons`, `/v1/search/reverse-image`, `/v1/search/images/unsplash/download` and `/v1/fetch` use the existing Exchange key, person, service or app authentication. The routes and JSON schemas are in `/openapi.json`. Search responses validate against `exchange.search-result@1` and `exchange.image-result@1`. Contracts **0.399.0** carries the search receipts and their optional ordered attempts. Reverse-image and download responses validate against the existing `exchange.image-result@1` and a small `{tracked, already}` object; no new catalog schema is added here.

The icons route also takes the first-party capability `exchange.search.icons` (Contracts **0.407.0**): a service holding it and nothing else reaches `/v1/search/icons` and gets its own free-search bucket (`AI_EXCHANGE_ICONS_RPM`, 60 calls a minute by default), never web, image or fetch search. OpenVibe.Design holds it for the references shown beside a glyph draft, so no Exchange key is needed there.

```json
{"q":"solar lantern","engine":"auto","freshness":"month","limit":10,"max_cost_usd":0.01}
```

Search requires a nonblank query of up to 500 characters (DeepSeek supports 128, including its date operator). Limit is 1–50; provider result limits may be lower. Freshness is `day`, `month` or `year`; auto considers only engines that support it. Image filters include `license`, `commercial`, `size`, `orientation`, `format`, `color`, `after`, `type: "icon"`, icon `set` and `style`; web adds `freshness`, and `safe_search: "strict"` is available where an engine can honour it. Network/language filters are not yet part of the request shape. Size uses the longest side: small below 800px, medium 800–1999px, large at least 2000px. Unknown dimensions or licences never satisfy corresponding filters.

Each engine card carries a `filters` map whose values are `native` (the provider applies it), `local` (the router filters the returned rows) or `unsupported`. A requested filter an explicit engine cannot honour is refused with 422 and the filter name; on auto it is skipped and the receipt has `unsupported`. A licence or safe-search filter is never silently dropped. `GET /api/v1/exchange/search/engines` also names `upstreams` (Google, Bing, Yandex, SearXNG, etc.), `included_allowance`, `onboarding` and whether an engine accepts an image `uploads`.

Every response has `receipt: {engine, cost_usd, time_ms, attempts?, rate_card?, terms?, purpose, estimate, actual, cache?}`. The receipt names the rate card that priced the call (`rate_card: {id, version}`), the day the provider's terms were reviewed (`terms: {reviewed_on}`), the purpose the call was made for (`purpose`, from the request), the hold it reserved (`estimate: {nano_usd}`) and what it settled (`actual: {nano_usd}`). The money is integer nano-USD as text, never a float: the hold is the card's ceiling × the units the call may use, the settle is the card's price × the units it used. Every result has `rank` (OpenVibe's order) and `upstream_rank` (the provider's own position); image rows also name their `upstream`. Cost is the provider cost in USD, and time includes fallback attempts. `attempts` lists each engine in the order it was considered: `provider`, `engine`, `status` (`ok`, `error` or `skipped`), a safe `reason` (`disabled`, `unsupported`, `no_credentials`, `circuit_open`, `daily_cap`, `budget`, `timeout`, `upstream_error` or `invalid_response`), its `time_ms` and its `cost_usd`. Never an upstream error body or a credential. A provider turned off by its owner, one in cooldown and one over `max_cost_usd` stay in that list as skipped with their reason. A personal key has **zero Exchange charge and zero fee**, even though the receipt still shows the upstream cost. Shared-key cost is settled against the Exchange key's monthly cap; concurrent searches reserve their potential costs before calling. `max_cost_usd` caps provider cost for either key source. Free allowances and volume discounts are excluded from the baseline tariff. A timeout or malformed successful response can already have cost money: its ceiling is conservatively counted before any fallback; known HTTP rejections cost zero. If all attempts fail, the known/conservative charge still settles. No test or key-save operation makes a paid call.

Auto first selects the authenticated person's eligible stored keys, then sorts by price and skips unhealthy engines. Without a personal key, it sorts configured shared engines by price. A failure cools that engine/key down for 60 seconds; a person's bad key cannot poison shared-engine health. Once personal keys are selected, failure never switches to shared keys. An explicit engine may be retried during cooldown. Free engines are therefore usually preferred for unrestricted shared-key searches; select an engine explicitly to compare providers.

## Configuration and prices

The price of an engine is a **versioned rate card** (`search_rate_cards`, migration `0089`), not a number in the adapter: what one unit costs, the conservative ceiling a hold reserves, the currency, the monthly allowance, the page it was read on and the day it was read. A card is never edited: a new price is a new version, a draft until the owner activates it, and activating it retires the card it replaces. Exactly one ACTIVE card exists per (engine, unit). The table below is what version 1 says — the prices that were checked **2026-11-09** (the new image adapters **2026-11-13**), USD per 1,000 requests unless qualified — and the owner changes it through `GET/POST /api/v1/admin/search/rate-cards` (owner only): a POST writes a draft, `POST /api/v1/admin/search/rate-cards/{id}/activate` activates it. A draft is never used by the search, so the price of today does not change until the owner activates the card. `GET /api/v1/exchange/search/engines` exposes availability of shared keys, BYOK capability, supported freshness, health, the engine's active card(s) (price, ceiling, unit, the day it was read, and `stale` when it is older than ninety days), plus the filter support map, upstreams, included allowance and onboarding state. A keyed adapter is unavailable without its own key. Provider accounts and keys must already exist. The new migrations only add the provider-side event table, the rate cards and widen the existing encrypted credential store's provider allowlist.

| Engine ID | Shared key environment variable | Baseline tariff | Public source |
|---|---|---|---|
| deepseek | SEARCH_DEEPSEEK_KEY | $0.75 search; $0.75 fetch; empty searches are free | [DeepSeek](https://api-docs.deepseek.com/guides/search/) |
| wikipedia | none (the public MediaWiki API, a named User-Agent) | No provider fee | [MediaWiki API:Search](https://www.mediawiki.org/wiki/API:Search) |
| brave | SEARCH_BRAVE_KEY | $5 | [Brave](https://api-dashboard.search.brave.com/app/plans) |
| exa | SEARCH_EXA_KEY | $7 auto search with up to 10 results; $1 per 1,000 additional results | [Exa](https://exa.ai/docs/admin/pricing) |
| tavily | SEARCH_TAVILY_KEY | $8 basic, one credit; pay as you go | [Tavily](https://www.tavily.com/pricing) |
| serper | SEARCH_SERPER_KEY | $1, starter prepaid $50/50,000 pack | [Serper](https://serper.dev/) |
| serpapi | SEARCH_SERPAPI_KEY | $25, starter $25/month for 1,000 | [SerpAPI](https://serpapi.com/pricing) |
| jina | SEARCH_JINA_KEY | Search from $0.50; reader $0.05/M tokens | [Jina Reader](https://jina.ai/reader/#apiform), [public product table](https://dash.jina.ai/api/v1/product) |
| perplexity | SEARCH_PERPLEXITY_KEY | No flat answer price: Sonar $0.25/M input, $2.50/M output, $0.0625/M cached; web search $2.50/1,000 tool calls | [pricing](https://docs.perplexity.ai/docs/getting-started/pricing), [Sonar model rates](https://docs.perplexity.ai/docs/agent-api/models) |
| kagi | SEARCH_KAGI_KEY | $25 on the documented legacy v0 API | [Kagi](https://help.kagi.com/kagi/api/search-legacy.html) |
| google | SEARCH_GOOGLE_KEY | $5 after the daily free allowance; also requires SEARCH_GOOGLE_CX | [Google](https://developers.google.com/custom-search/v1/overview) |
| unsplash | SEARCH_UNSPLASH_KEY | $0 | [Unsplash](https://unsplash.com/developers) |
| pexels | SEARCH_PEXELS_KEY | $0 | [Pexels](https://www.pexels.com/api/) |
| pixabay | SEARCH_PIXABAY_KEY | $0 | [Pixabay](https://pixabay.com/api/docs/) |
| brave-images | SEARCH_BRAVE_IMAGES_KEY | $5 | [Brave](https://api-dashboard.search.brave.com/app/plans) |
| serper-images | SEARCH_SERPER_KEY | $1, shares the Serper pack | [Serper](https://serper.dev/) |
| meta | SEARCH_META_KEY | Muse Spark 1.3 tokens plus $2.50/1,000 queries | [Meta](https://dev.meta.ai/docs/pricing-rate-limits) |
| serpapi-images | SEARCH_SERPAPI_KEY | $25; shares the SerpApi allowance | [SerpApi](https://serpapi.com/google-images-api) |
| serpapi-reverse | SEARCH_SERPAPI_KEY | $25; separate Google Reverse Image operation | [SerpApi](https://serpapi.com/google-reverse-image) |
| searchapi-images | SEARCH_SEARCHAPI_KEY | $4 ($40/month for 10,000); 100 trial | [SearchAPI](https://www.searchapi.io/docs/google-images) |
| tineye | SEARCH_TINEYE_KEY | $40 (example $200 per 5,000; verify) | [TinEye](https://api.tineye.com/python/docs/) |
| mojeek | SEARCH_MOJEEK_KEY | £2 per 1,000 requests (Startup, up to 10 results); £3 on Business; published in GBP, read as $2.65 at 1 GBP = 1.3227 USD | [Mojeek](https://www.mojeek.com/services/search/web-search-api) |
| parallel | SEARCH_PARALLEL_KEY | $1 per 1,000 fast requests (10 results); $5 in basic or advanced; $1 per 1,000 for results beyond the first 10 | [Parallel](https://docs.parallel.ai/getting-started/pricing) |
| you | SEARCH_YOU_KEY | $5.00 per 1,000 calls (up to 100 results per call); page extraction $1.00 per 1,000 pages, not requested | [You.com](https://you.com/docs/administration/billing) |
| dataforseo | SEARCH_DATAFORSEO_KEY | Live mode $2.00 per 1,000 SERPs (10 organic results each); $50 minimum top-up | [DataForSEO](https://dataforseo.com/pricing/google-serp/google-organic-serp-api) |
| dataforseo-images | SEARCH_DATAFORSEO_KEY | Live mode $2.00 per 1,000 SERPs (up to 100 images each); shares the DataForSEO key | [DataForSEO](https://dataforseo.com/pricing/google-serp/google-images-serp-api) |
| europeana | SEARCH_EUROPEANA_KEY | No provider fee; Europeana publishes no price list | [Europeana](https://api.europeana.eu/record/v2/search.json) |
| smithsonian | SEARCH_SMITHSONIAN_KEY | No provider fee; the Open Access API is free with an api.data.gov key | [Smithsonian](https://www.si.edu/openaccess/devtools) |
| nasa | — | No provider fee; the Image and Video Library API is public and needs no key | [NASA](https://images.nasa.gov/docs/images.nasa.gov_api_docs.pdf) |

Jina's current displayed $50/1B token pack is $0.05/M; search starts at 10,000 tokens. Receipts use returned usage, with a 100,000-token request budget ($0.005 ceiling). Perplexity uses the current Agent API with `perplexity/sonar`, web search enabled, at most three steps and 1,024 output tokens; its conservative admission ceiling is $0.10. The receipt uses `usage.cost.total_cost`. Its answer is retained in the snippet of each returned source. Google is closed to new customers and ends 2027-01-01; Pexels currently pauses new key issuance. Kagi uses the still-documented v0 endpoint and its corresponding tariff.

Meta web search uses the Responses API with Muse Spark 1.3, one built-in query and `store: false`; it is explicit selection only (`engine: "meta"`) and reserves a $4 ceiling for the bounded call. Serper image search uses `/images`, shares the Serper credential, and is also explicit selection only (`engine: "serper-images"`).

The existing free engines remain: Openverse, Wikimedia Commons, Iconify, OpenVibe Search, and operator-configured SearXNG (`EXCHANGE_SEARXNG_URL`). Free direct fetching is `openvibe-egress`. Each adapter provides its own metadata instead of the router inventing a zero price or disabling BYOK.

**Mojeek** is an independent index: its terms allow commercial use, AI use, re-ranking and combining with other sources, and its Startup plan allows a one hour cache for the same user (Business and Enterprise add storage rights). **Parallel** returns pages and excerpts for an objective, not a ranked list of links; its customer terms let a customer show the output to one end customer per query and forbid caching it, reselling the service and using it to train a model. **You.com** forbids selling or distributing the service, extracting the output automatically and building a competing product, so `you` is explicit selection only (`manual_only`): a person's own key, never a shared one. **DataForSEO** is a SERP proxy for Google (the upstream index is Google, every row says so) and authenticates with HTTP Basic: the key is the login and the password joined by a colon. White label, MCP and reselling the raw API need a separate agreement, so those uses are not cleared for a shared key.

**Europeana** is an open catalog: the rights come from the record's own rights statement, never from the CC0 licence of the API's metadata, and a preview Europeana marks as no-distribute is not returned. **Smithsonian**'s metadata is CC0 for every record, but a media file is only given for an object whose underlying work is in the public domain, so a picture from this engine is a public-domain object and a record without a media file is not a picture. **NASA** content is generally not copyrighted, but NASA also hosts third party material it marks as copyright protected, so only a NASA-created record is `public_domain` and every other record keeps its rights unknown. **DataForSEO images** is a discovery engine: it finds where a picture appears and grants nothing, so its rights are unknown.

## Engine classes

Every adapter says what class of engine it is, and the class is what the router compares before it compares prices. A raw index, a SERP proxy, an answer engine and a page reader do not sell the same thing: an answer engine that costs a few cents a call must never beat a raw index that costs less than a cent a query, because those are not the same unit. Auto therefore keeps the classes the request asked for first, and only then sorts by price, health and terms inside that set.

| Engine | Class | What the provider says |
|---|---|---|
| openvibe | first_party_index | OpenVibe's own index of OpenVibe's own services (search.openvibe.network) |
| brave | independent_index | Brave Search is its own index of the web |
| mojeek | independent_index | "Mojeek is an independent search engine" |
| kagi | independent_index | Kagi's own index of the web |
| google | independent_index | Google Custom Search answers from Google's web index |
| deepseek | independent_index | DeepSeek's own search engine, behind `/v1/tools/search` |
| tavily | independent_index | "Tavily Search, a powerful search engine for LLM agents" |
| serpapi | serp_proxy | SerpApi asks Google's results page and returns it as data |
| serper | serp_proxy | Serper returns the Google results page as JSON |
| searchapi-images | serp_proxy | SearchAPI.io returns Google, Bing or Yandex results |
| dataforseo | serp_proxy | DataForSEO's live SERP: the upstream index is Google |
| exa | semantic | Exa searches meaning, not keywords (neural index) |
| parallel | semantic | "natural language web searches": an objective replaces keyword queries |
| perplexity | answer_engine | Sonar answers, with its citations |
| you | answer_engine | You.com's search answers the question |
| meta | answer_engine | Muse Spark answers from a web search and cites it |
| searxng | metasearch | SearXNG gathers other engines' results |
| wikipedia | independent_index | Wikipedia's own search over its articles; search v2 ranks it after the web engines (a reference engine) |
| jina | page_reader | Jina Reader reads a page (and s.jina.ai searches for one) |
| openvibe-egress | page_reader | OpenVibe's own egress reads a page |
| openverse | open_asset_catalog | Openverse is an open catalog of media with the licence it claims |
| commons | open_asset_catalog | Wikimedia Commons is an open catalog of media |
| europeana | open_asset_catalog | Europeana is an open cultural catalog |
| smithsonian | open_asset_catalog | The Smithsonian Open Access catalog |
| nasa | open_asset_catalog | The NASA Image and Video Library |
| unsplash | provider_asset_catalog | Unsplash's own photographs under its licence |
| pexels | provider_asset_catalog | Pexels' own photographs under its licence |
| pixabay | provider_asset_catalog | Pixabay's own pictures under its licence |
| brave-images | web_image_discovery | Brave Images finds where a picture appears |
| serper-images | web_image_discovery | Google Images through Serper |
| serpapi-images | web_image_discovery | SerpApi's Google Images |
| dataforseo-images | web_image_discovery | DataForSEO's Google Images |
| iconify | icon_catalog | Iconify is an icon set |
| serpapi-reverse | reverse_image | Google Reverse Image |
| tineye | reverse_image | TinEye finds the pages that carry an image |

The classes a kind uses when a request names none: a **web** search uses `independent_index`, `serp_proxy`, `first_party_index` and `metasearch`; an **images** search uses `open_asset_catalog`, `provider_asset_catalog` and `web_image_discovery`; an **icons** search uses `icon_catalog`; a **fetch** uses `page_reader`; a **reverse_image** uses `reverse_image`. An answer engine or a semantic engine joins a web search only when the request asks for that class, or when the purpose is `answer_grounding` or `agent_research`.

A request may name the classes it wants: `"class": "serp_proxy"` or `"class": ["independent_index", "serp_proxy"]`. Only engines of those classes are called; an unknown class is 422, and a class with no engine behind it for that search is 422 as well. The receipt then names the class of the engine that answered (`class`), the classes the request allowed (`classes_allowed`) and the engines whose class kept them out (`not_considered`, each with its class and the reason).

## The rate cards

Before a call the search **holds** the card's ceiling × the units the call may use, in integer nano-USD (the same parsing as `max_cost_usd`, never a float). After it, the search **settles** at the card's price × the units it used. A card's unit is what the provider counts: a `request` (a search or a call), a `result` (the rows it returns), a `page` (a page read), and the rest of the vocabulary (`token_in`, `token_out`, `tool_call`, `feature_unit`, `credit`) for an engine that prices its tokens or its credits. An engine whose price is genuinely variable (Jina's reader is token-priced, Perplexity and Meta price tokens and queries) keeps its own reserve, and the receipt settles at what the provider reported.

A card older than ninety days says so: the engines list carries `stale` on the card and `pricing_stale` on the engine, so a stale price is visible rather than silently trusted. The owner routes are `GET /api/v1/admin/search/rate-cards` (every card: active, draft and retired), `POST /api/v1/admin/search/rate-cards` (a new version, as a draft) and `POST /api/v1/admin/search/rate-cards/{id}/activate` (the draft becomes the one active card for its engine and unit, and the card it replaces is retired). They need the owner's own service principal with the owner's role, like the other owner routes.

## The caches

What may be kept of a search is decided by the provider's **own terms**, not by us: each reviewed engine carries a `cache: {scope, ttl_s}` in its terms (see `GET /api/v1/exchange/search/engines`), and the scope says whose answer it may be.

| Engine | Scope | TTL | What decided it |
|---|---|---|---|
| brave, brave-images | `same_user` | 300 s | Terms §3(b)(i): no storing or caching of results beyond transient storage for operation |
| pixabay | `shared` | 86400 s | API docs: "requests must be cached for 24 hours" |
| mojeek | `same_user` | 3600 s | Exclusions 1: without storage rights, cache only temporarily, to serve the same user, for up to 1 hour |
| exa | `same_user` | 600 s | §1(c): it may cache the output itself, so ours only spares the price of a repeat |
| perplexity | `same_user` | 600 s | §2.2: it keeps the Search Data anyway, so ours only spares the price of a repeat |
| parallel | `none` | — | §2(b): the output "shall not be copied, cached, stored, or made available to other End Customers" |
| you, dataforseo | `same_user` | 600 s | no storage rule is published, so the conservative reading holds |
| every other engine | `same_user` | 600 s | terms not reviewed: the same person, ten minutes, nobody else |

A `shared` cache answers anyone (the provider allows the storage); a `same_user` cache names the person in its key and never answers anybody else. A **private request is never cached and never answered from a cache**, whatever the provider allows. A page read (`/v1/fetch`) is not a search result and is not kept.

The copy lives in **Valkey** when the service has one, so every process shares it; without Valkey (tests, a small install) it is a Map in that process. It is **never PostgreSQL**: no provider's terms allow a search result to be stored durably. The key is `search:cache:<scope>:<engine>:<sha256 of kind, normalized query, filters, purpose and the person for same_user>`, and the value is the normalized results, capped at 256 KB (a bigger answer is not kept at all).

A **cache hit costs nothing**: the provider is not called, the receipt settles at zero and says `cache: {hit: true, age_s}` (the age of the kept answer in seconds). A miss says `cache: {hit: false}` and stores the normalized results for the provider's own TTL. The receipt of a request with no cache at all (a private request, an engine whose terms forbid caching) carries no `cache` field.

## The breaker and the keys in the query string

A failing engine cools down for 60 seconds. With a Valkey connection the cooldown is shared by every process of the service: the key is `search:circuit:<scope>:<engine>`, the value is the time the circuit opens again and the TTL is that same time (`scope` is `shared` for a key the service holds, `k:<hash>` for a person's own key). Without Valkey (tests, a small install) the breaker is a Map in that process.

Some providers take their key in the query string. One redaction (`server/redact.js`) masks `api_key`, `apikey`, `key`, `token`, `access_token`, `app_id`, `app_key` and `client_secret` in every URL, every bare `name=value` pair and every authorization header, and it is used wherever a URL can reach a log, an error, a receipt or a trace: a search error, the deep dive's warnings and the API layer's error log. A key never appears in an answer, a receipt or a log line.

## Personal keys

Use the same person authentication and origin rules as `/api/v1/me/credentials`:

- `PUT /api/v1/me/search-credentials/:engine` with `{"key":"<your existing engine key>"}` stores/replaces a key without testing it or spending a search.
- `GET /api/v1/me/search-credentials` lists stored engine IDs and update dates, never keys.
- `DELETE /api/v1/me/search-credentials/:engine` removes it.

Keys use the existing AES-256-GCM store and encryption configuration, bound to `self|subject|search-engine`. The new provider IDs `search-searchapi` and `search-tineye` are added by migration `0086_search_image_credentials.sql`; SerpApi Images and its reverse operation reuse `search-serpapi`. Brave web/images share the personal `brave` credential. Search keys are excluded from model credential listings/routing. A service/app cannot choose somebody else's key by submitting `subject` or `on_behalf_of`; only an authenticated person or their Exchange key reaches their own search keys. Secret-bearing management routes stay outside the public OpenAPI document, following the existing credential-route rule.

## Images and fetch

Image rows carry a source page, thumbnail, full image URL, width/height where supplied, licence, licence URL, author and attribution. Missing rights/creator data is null, especially for Brave's, Serper's, SerpApi's and SearchAPI's indexed images. Preserve provider attribution and links.

**Unsplash.** Use `POST /v1/search/images/unsplash/download` with the result's `download_location` when a person chooses or imports a picture, never for every search result. The subject and URL are the idempotency key (`search_asset_events`), so a repeat returns `already: true` without a second upstream event. The server uses the person's stored Unsplash key when present, otherwise the shared key, and only calls `api.unsplash.com/photos/…/download`.

**Pixabay.** The adapter caches the parsed answer for 24 hours per key (hashed) and query. Its result URLs point at `GET /v1/search/images/pixabay/:id`, a short-lived byte proxy backed by the cached Pixabay image record; no permanent Pixabay CDN URL is returned. **Pexels.** Existing keys still work, but it is marked `onboarding: "paused"` and the pages say new keys are not offered while issuance is paused.

**SerpApi Images and reverse.** `serpapi-images` is Google Images; `serpapi-reverse` is Google Reverse Image as a separate `reverse_image` operation, sharing the `search-serpapi` personal key. **SearchAPI.io** is one supplier (`searchapi-images`) with `upstream: google|bing|yandex`; the chosen engine is sent and every row names it. **TinEye** (`tineye`) accepts `image_url` or a base64 image `image` upload (PNG/JPEG/GIF/BMP/TIFF/WebP, 5 MB decoded) and returns matches with their backlink pages. Reverse image is explicit selection only and is never a keyword search.

Fetch accepts `{"url":"https://example.org/article","engine":"auto"}`; choose `deepseek`, `jina` or `openvibe-egress` explicitly. Auto prefers an eligible personal reader key, otherwise free local egress. The local reader returns stripped text; Jina/DeepSeek return Markdown. Output is capped at 200,000 characters.

Every provider API call uses a module-owned host allowlist, HTTPS, disabled redirects, a deadline, and the existing guarded fetcher (public addresses checked at connect time, 8 MiB response limit). Only `/v1/fetch` accepts a target URL; remote-reader targets pass the same public DNS/address guard before submission. Remote fetch redirects and page execution take place at the provider and remain subject to that provider's security rules. SearXNG's fixed origin is operator configuration, never request input. Keys, upstream error bodies and credential-bearing query strings are never returned in errors.

`ov test search-adapters search-image-adapters search-download-event search-routing search-attempts search-rate-cards exchange-platform openapi me-credentials credentials ssrf` uses saved synthetic answers in `test/fixtures/search/` and injected transports; it needs no provider accounts, keys or internet access.

## Find: what a link, a photo or words are about

`POST /v1/find` (`server/search/find.js`, 12-21) answers what a thing is, the facts worth knowing about it, and which
pages say so. One finder for every site: `profile` picks the facts (`any`, `shoe_release`, `product`, `deal`, `ai_model`,
`software_release`, `event`, `media_release`; `GET /v1/find/profiles` lists their fields), and `fields` chooses among them
or adds your own; `schema` instead gives your own JSON schema, and only its properties are answered (each a string, number,
integer or boolean, or an array of one; `format` `date`, `date-time`, `uri`, `money` or `code`).
The answer's `fields` is each field asked for, in the order asked (names and your own objects where you put them; only
objects: the profile's fields, then yours), as `{ name, label, type }`: the profile's own label ("Made with",
"Input price"), a field's own `label`, a schema property's `title`, else the name in words (`style_code` is "Style code"),
so a site's card (openvibe-shared `ov-find.js`) shows those words and draws each value as its type
(`test/find-fields.test.js`).

A profile is data (`server/search/find-profiles.js`): `{ about, kinds, fields, look? }`, checked at boot. Nothing in the
code names a profile or a field: a field marked `owner` (a brand, a publisher, a shop) names whose own site settles a fact,
`earlier` holds a value from before (a deal's `was`: "was $59" speaks for it and never for the price now), `many` has
several at once (a card's part number and UPC), and `look` says what names one in a photo. A new kind of thing is one
row and no code; `test/find-profiles.test.js` proves every profile over recorded pages and adds a `board_game` as data
only. A thing stands only when a page the model cites for it names it, or writes one of its numbers, prices, days, codes
or addresses whole in its own words: a page about something else gives `things: []` and says so in `gaps`. Being at an
address is no proof of what a page shows, and a bare number is no price ("bake at 250 degrees" is no US$250).

The `profile` list in `/openapi.json` and in the MCP `exchange_find` tool is the running finder's set: a profile given to it
as data (`createSearch`'s `findProfiles`, which production does not set) is listed beside the built-in ones. The MCP server
reads that set from `GET /v1/find/profiles` once, and lists the built-in profiles when that read fails or takes over 5 s
(`test/find-profiles-documented.test.js`).

```json
{ "url": "https://…", "image": { "data_url": "…" }, "q": "limited to 150 pairs?", "profile": "shoe_release" }
```

- **Confirmed or reported.** A fact is `confirmed` by the maker's own site (its exact name, given by another site, or one
  of your `official_domains`) or by `agree` separate sites (2 unless you say). Pages of one site, and pages with the same
  text, are one voice. Everything else is `reported`. Only a page that says the whole value, in one place, counts as a
  voice: a price with the currency written beside it and meaning one currency (`US$30`, `30 USD`, `39,600円`; `$30` and
  `¥30` are some dollar or yen, unless the page's own site is of a country whose currency the sign can mean: `¥` on a
  `.jp` site is yen, `$` on a `.ca` site or a `/en-us/` page of a shop is Canadian or US dollars, when the page names
  no other currency the sign could be (`All prices in USD. $30` on a `.ca` site stays some dollar); the site is the one
  the link led to, after its redirects, for a page found by the search too, whose title, date and words are then that page's own, never the search's title, date or snippet of the address searched; a currency named elsewhere on the page never fills one in, though it rules one
  out: `$30` on a page in CAD is no US price), a number with its sign (a dash with a space after it, a range such as `10-30`
  or `10 -30`, and a piece of a code such as `TB-30` are neither 30 nor -30, while a spaced em dash after words, or an
  en dash before a currency, is a pause: `Trail Boot — CAD 240` is 240, but after an amount it is a range:
  `20 USD — 30 USD` gives no price, and the end of `20 USD to 30 USD` is no whole one), a day with its year beside it (not the
  page's only year, not its publication date), an hour beside that mention of the day and in the zone the page writes
  there, a code whole (not `TB0A2X-001`, `TB0A2X–001` nor `TB0A2X 001`). A page that says only a part is listed among the
  sources and confirms nothing, and a value that is no whole fact itself (a price without its currency, an hour without
  its zone) is never confirmed. When pages differ, `others` keeps every value with its pages, and two values with the
  same standing are `disputed`. Prices in different currencies are separate facts (US$240 and ¥39,600 are both
  answered, never disputed), and an amount whose currency no page tells is a fact of its own with `unknown: ["currency"]`.
- **Decided in code.** A model reads the pages; `server/search/find-agree.js` decides. A number, price, day, code or
  address that no cited page carries, or a value that is none (an object, two currencies, `24:00`), is dropped
  (`receipt.facts_dropped`). A field of your own takes only `name`, `type`, `about`, `many`, `owner` and `earlier` (each true or false).
- **Photos** are read once, never kept, and never used to name a person. A photo that shows nothing with a name says so.
- **Posts behind a sign-in** (many Instagram posts) can't be read: a page that is a sign-in or cookie wall, or says next
  to nothing but the account's or site's name, counts as not read. The wall's sentences (cookies, consent, privacy,
  signing in, personalised ads) are left out however long they are; cookies, privacy and personalised are a wall's
  words only as a footer link or beside what a wall does with them (`we use cookies`, `privacy settings`), so a page of
  `Chocolate Chip Cookies` or a privacy screen is read; what is left needs six words, or three on a page
  with no wall, or a price with its currency (`Trail Boot — CAD 240` is a product card, read). With nothing else given, nothing is searched, `things`
  is empty and `gaps` asks for a photo or a few words. When a link or a photo is given, every thing answered is one it
  names (most of its name, or a price, day, code or address the link's page writes whole); a thing only other pages name
  is left out (`receipt.things_dropped`). A word of the name written in katakana counts as written (`ウォータープルーフブーツ`
  is `Waterproof Boots`) when it has three consonants or more and the vowels katakana writes agree with its spelling
  (`スニーカー` is no `Sonic`) (`server/search/find-kana.js`, `test/find-kana.test.js`). A price is none of the name's
  numbers: `ソニック ブーツ ¥2,000` writes no `Sonic Boots 2`, so beside `ソニック ブーツ 3` the page is still about another boot;
  nor is a count, before the price, after it or with none (`ソニック ブーツ ¥1,000（2色）`, `ソニック ブーツ（2色） ¥1,000` and
  `Sonic Boots (2 colours)` are two colours): a number a counter such as `色` follows, or one in brackets before `colours` or `sizes`. A counter word a colon and a
  value follow labels a field and counts nothing: `Sonic Boots 2 サイズ: 26cm` is a Sonic Boots 2 in size 26cm; a count a
  bracket holds stays a count whatever follows it (`ソニック ブーツ（2色：赤・黒）` is two colours, no Sonic Boots 2). A currency a
  colon and an amount follow labels that amount: `Sonic Boots 2 JPY: 12000` is a Sonic Boots 2 at ¥12,000. A currency
  before an amount is that amount's, whole, before it is ever read as the end of the number before it, whatever bracket,
  colon, sign or symbol stands between: `Sonic Boots 2 (USD) 120`, `USD (120)`, `USD +120` and `USD$120` are a Sonic Boots 2.
- **Time.** A find answers within 150 s (`FIND_TIME_MS`): then nothing more starts, the model step or search still running
  is stopped (`reason: "time"` on its step), and the answer is what was found by then, charged for what ran, with a gap
  that says so. api.openvibe.exchange waits 180 s for it and the MCP tool 170 s, so the answer always reaches the caller.
- **Money.** Held at each step's ceiling, at least $0.02 allowed; `sources: 0` reads only what you gave. Each model step has
  a hard limit over every model it tries (`server/providers/spend-cap.js`): an offer that doesn't fit is passed over, a
  step no offer fits is skipped, and the provider is asked for no more tokens than the money left buys, its thinking
  included, and never asked again with more room. The estimate counts every billable token: the prompt at the dearer of
  the input and the cache-write rate, the output limit with the reasoning in it; what a step cost counts its reasoning as
  output and its cache writes at their rate. The search a find runs has the same limit and the same `private` and
  `purpose` on every one of its model and ranking steps. A step that failed, was left in the middle or asked twice is
  charged what it cost. Work given up on (a page read past its time, a model step a stopped search no longer waits for)
  is booked at its ceiling and marked `unresolved` on the receipt; when it ends, also after the answer went out, the
  charge becomes what it did cost (nothing, for a refusal), and the key's hold settles then (at most a minute later; past
  that, at the ceiling still booked). An attempt whose line broke before the count stays booked at the most it could cost:
  `unresolved_usd`, on its step, on the search around it and on the whole receipt, is that part of `cost_usd`.
  A receipt that goes out while such work still runs says `provisional: true`: its `cost_usd` is the most the answer can
  come to, and what is charged in the end (never more) is on the key's usage. Without it, the amounts are final.
- **`purpose` and `private`** reach every reader, engine and model, and anything else for them is a 422. One whose terms
  don't allow it is left out and `gaps` says so; when nothing is left to go by, the answer is `search.terms` (422). No
  model's terms here were reviewed for an AI-use purpose (`model_evaluation`, `model_training`, …), so a find for one is
  `search.terms` before anything is read. No engine or page reader here promises to
  keep nothing today, so a private find works from a photo alone.

A new kind of thing is a row in `server/search/find-profiles.js`. Agents have it as `exchange_find`.

## Contents: many pages at once

`POST /v1/contents { "urls": [up to 20] }` (`server/search/contents.js`, 12-04, Exa's Contents API) reads pages you
already have, through the same readers as `/v1/fetch` (OpenVibe's free reader first):

| Field | What it does |
|---|---|
| `text` | `true` or `{ "max_characters": 200–50000 }`: the page text (answered when nothing else is asked) |
| `highlights` | `true` or `{ "max_characters", "query" }`: the passages that answer `query`, in page order |
| `summary` | `true` or `{ "query", "schema" }`: a short summary of each page, or an object shaped by `schema` (one model step) |
| `links`, `images` | how many of each page's links (`{ url, text }`) and pictures |
| `subpages`, `subpage_target` | up to 10 more pages of the same site, followed from each page's links, those whose address or words have the target words first |
| `max_age_hours` | `-1` only a read kept here (one process, the last 500), `0` read now, else a kept read younger than this (default 24). A kept read is the same account's, for the same purpose, and the readers' terms are asked again first |
| `as_of` | a date or date-time: the Internet Archive's newest snapshot at or before it, read without its toolbar (`snapshot { url, at }`) |
| `purpose`, `private` | as on `/v1/search`: only a reader whose terms allow it is used, else `search.terms` (422). A private read is never kept and never answered from a kept one |

Each answer has `title`, `published` (from the page's own metadata), `statuses` for every address (`not_kept`,
`no_snapshot`, `archive_unavailable`, `budget`, `timeout`, `page_refused`) and a receipt with every read. A read now
also answers `title`, `published`, `final_url`, `links` and `images` on `/v1/fetch`.

## Monitors: a search on a schedule

`POST /v1/search/monitors { "name", "search": { a /v1/search body }, "every": "1h" | "6h" | "12h" | "1d" | "1w" | "30d",
"max_cost_usd" }` (`server/search/monitors.js`, 12-04, Exa's Monitors). Each run searches as its owner and keeps only
the results no earlier run of the monitor returned (by canonical address; the first run's are all new). A run that
finds something new sends `search.monitor` to the owner's Exchange webhooks (signed and retried like every Exchange
event): `{ monitor: { id, name }, run: { id, at, new_count, cost_usd }, results: [up to 25] }`.

A Find feed's events go to the same webhooks, each as its own type, so a receiver can take only the ones it wants:
`find.feed.new`, `find.feed.changed` and `find.feed.ending` (`server/exchange/webhooks.js` `findFeed`). The body is
`{ feed: { id, name }, event: { id, type, at, run }, thing: { id, version, facts, ends_at }, changes?: { field: { from,
to } }, source?: <the page's address> }`: only the feed's own facts, never a page's text. The delivery's event id comes from the feed
event's id, so a receiver can drop a repeat. They are offered and sent only while `AI_FIND_FEEDS=1` (off by default).

A feed field of type `money` holds every price the pages give for it, one per currency: `[{ amount, currency }]`,
sorted by currency, each with its ISO 4217 code. A price in yen and one in dollars are two prices of one thing, never a
change from one to the other. Each currency changes on its own, and one no page gives this run stays as it was. An
amount without a code (`$` alone) is left out, and so is a currency a page gives two amounts for. A money field is never
part of the key.

- **Money:** made with an Exchange key, each run is held and settled on that key's monthly cap, never more than
  `max_cost_usd` (0.05 by default, at most 5; 0 means free engines only). Made with a person's own sign-in, it runs on
  free engines only.
- **Fresh:** a run never answers from a cache (search v2's `cache: false`, which now also skips each engine's cache).
- `GET /v1/search/monitors`, `GET|PATCH|DELETE /v1/search/monitors/:id` (a new `search` starts over; `status: paused`
  waits), `POST /v1/search/monitors/:id/run` (now), `GET /v1/search/monitors/:id/runs` (newest first, the new results
  kept with each). At most 20 a person; due monitors run once a minute.

## Batches: many requests, answered later

`POST /v1/search/batches { "requests": [{ "custom_id", "path": "/v1/search" | "/v1/contents", "body" }], "max_cost_usd" }`
(`server/search/batches.js`, 12-04, Exa's Batch API): up to 100 requests, each checked as its endpoint checks it, run in
the background three at a time. `GET /v1/search/batches/:id` says where each item stands; `GET …/:id/results` answers
JSON Lines (`{ custom_id, path, status, cost_usd, result | error }`, in order); `POST …/:id/cancel` skips what has not
started. Made with an Exchange key, each item is held and settled on that key at its own cost, and none starts once
the batch's `max_cost_usd` (default 1, at most 50) is spent; made with a person's own sign-in, every search runs on
free engines only. Kept 7 days; at most 5 running at once.

## Exa-compatible: Exa's SDKs, our engines

`server/search/exa-compat.js` (12-04, the owner: "Even implement [Exa]"): code written for Exa's API works against
Exchange by changing the base URL to `https://api.openvibe.exchange/exa` and the key to an Exchange key
(`new Exa(process.env.OPENVIBE_EXCHANGE_KEY, 'https://api.openvibe.exchange/exa')` in exa-js; `Exa(api_key=…,
base_url=…)` in exa-py). The key may come as Exa sends it (`x-api-key`) or as a Bearer token.

| Exa | Ours |
| --- | --- |
| `POST /exa/search` | search v2: `type` instant/lite → instant, fast/keyword/auto → fast, neural/hybrid/deep-lite → standard, deep → deep; `numResults` (≤ 50), domains (≤ 20 each), published dates, `category`, `includeText`/`excludeText`, `objective` + `systemPrompt`, `additionalQueries`, `outputSchema` (text → a sourced answer, object → structured with grounding), `decisions` (noul → yes_no), `contents.text/highlights/summary` |
| `POST /exa/findSimilar` | search v2's `similar_to` (`excludeSourceDomain` leaves the page's site out) |
| `POST /exa/contents` | `/v1/contents`: `urls` or `ids` (≤ 20), text, highlights, summary, `maxAgeHours` (or `livecrawl: "always"`), `subpages`, `subpageTarget`, `extras.links`/`imageLinks`, `snapshotAsOf` (the Internet Archive); `statuses` per URL |
| `POST /exa/answer` | search v2 at standard with a sourced answer (or `outputSchema` filled); `citations` as results; not streamed |

Responses carry Exa's shapes (`requestId`, `results[].id/url/title/publishedDate/text/highlights/summary`,
`costDollars.total`, `output.content/grounding` with low/medium/high confidence). A field we do not have is named in
`warnings` (`IGNORED_FIELD`), never dropped silently. Errors answer `{ requestId, error, tag }`. Each call is held and
settled on the key at what it cost; with a person's own sign-in it runs on free engines only.

## Research: instructions in, a cited report out

`POST /v1/search/research { "instructions", "effort": "minimal" | "low" | "medium" | "high", "output_schema",
"max_cost_usd" }` (`server/search/research.js`, 12-04, Exa's Agent). It runs in the background a step at a time:
1. **Plan:** a model breaks the instructions into short searches (minimal 1, low 3, medium 4, high 6).
2. **Search:** each is a search v2 call with a sourced answer (high: depth deep, medium: standard, else fast).
3. **Gaps** (medium: one round, high: two): a model lists what is still missing; those are searched too.
4. **Write:** the findings' citations become one numbered source list; a report is written with every claim cited
   `[n]` (`output.content`, `output.citations`), or with `output_schema` the object is filled with the sources and
   confidence of each field (`output.structured`, `output.grounding`).

Every step is an event (`plan`, `finding`, `gaps`, `writing`, `output`, then `done`, `cancelled` or `error`):
`GET /v1/search/research/:id` lists them, `GET …/:id/events` streams them as Server-Sent Events and ends with the run.
`POST …/:id/cancel` stops it. Made with an Exchange key it holds `max_cost_usd` (default by effort 0.05, 0.15, 0.4, 1;
at most 10) and settles at what it cost; a person's own run searches free engines only (10 a day). Kept 30 days.

## Lists: find a list, each item checked

`POST /v1/search/lists { "query", "entity", "criteria": [up to 5], "enrichments": [{ "name", "type", "instructions",
"options" }] (up to 10), "count", "max_cost_usd" }` (`server/search/lists.js`, 12-04, Exa's Websets). It builds in
the background, a step at a time (a restart resumes it):
1. **Discover:** a model plans five queries from different angles; they are searched (a company, person or paper list
   uses that category); a model picks the distinct candidates the results name (never one they do not).
2. **Verify:** each candidate gets its own search, then one model step answers every criterion (yes, no or unknown, a
   reason and the sources) and fills every column from those sources. `match`: every criterion yes; `partial`: none
   no; `rejected` is kept (`?rejected=1`) so the list says what it threw away and why.

`candidates` (up to 100 names, or `{ name, url }`) skips discovery: your own list is checked and filled in (Exa's
imports). `exclude` (up to 500 names) are never checked: the ones you already have.

It stops at `count` matches, when the candidates run out, or at `max_cost_usd`. `GET /v1/search/lists/:id` (progress:
candidates, verified, matched; and the items), `GET …/:id/items.csv`, `POST …/:id/cancel`, `DELETE …/:id`. Made with an
Exchange key it holds `max_cost_usd` (default 0.5, at most 20) on the key while it builds and settles at what it cost; a
person's own list searches free engines only (at most 25 items, 5 lists a day). Kept 30 days.

## Search v2

`POST /v1/search` with any of these fields runs search v2 (`server/search/multi.js`); a plain `{ q }` is still one
engine. The page is [openvibe.exchange/search](https://openvibe.exchange/search), the reference is `/openapi.json`.

| Field | What it does |
|---|---|
| `depth` | `instant` (one engine), `fast` (two of different kinds, the default), `standard` (three engines, two rewritten queries, ranked by meaning, the top 3 pages read), `deep` (standard, then a second round for what is missing, 6 pages read) |
| `output` | `results` (default), `answer` (cited `[n]`, conflicts and changes first), `structured` (JSON shaped by `schema`) |
| `queries` | up to 5 more queries merged into the same list |
| `include_domains`, `exclude_domains`, `from`, `freshness`, `limit`, `engines`, `excerpts` | sites (checked again on where a read link led: a result that redirects to an excluded site, or out of the included ones, is left out, `receipt.steps` `redirected_off_domains`), a date, freshness, the list's length, named engines, page reads on or off |
| `region`, `language` | two-letter codes (`jp`, `ja`): each engine searches as from that country, for pages in that language. Strict like `freshness`: only engines that can are asked (Serper and Google: `gl`, `hl`; SearXNG: a language, or a language in a country), a named engine that cannot is refused, and when none can the search answers 422. A category's free indexes are left out. A monitor's search takes them too. |
| `max_cost_usd` | what the search may cost; the hold is the sum of every call's ceiling, capped by it |
| `stream` | `true`: Server-Sent Events, sources first: `started` (the search id), `results` (stage `first`, `merged`, `second_round`, `read`, each a whole list), `answer` or `structured`, `done` with the receipt, or `error` |
| `max_time_ms` | 300–120000: nothing new starts after this long; the search answers with what it has (`receipt.stopped: "time"`) |
| `search_id` | names the search so `POST /v1/search/stop { "id": … }` can end it early (the stream's `started` event names one when none is given) |
| `free_only` | only engines and page readers that cost nothing (OpenVibe's own index, Wikipedia, the metasearch, your own keys) |
| `steps` | `{ "rewrites": 0–5, "second_round": 0–5, "pages_read": 0–10, "rerank": true/false }`: the depth's steps, changed for this search |
| `model` | for `answer` or `structured`: the model to prefer (default `deepseek/deepseek-flash`) |
| `own_index`, `cache` | `false` leaves OpenVibe's own index out, or never answers from memory |
| `category` | `news`, `tech_news`, `research`, `company`, `people`, `code`, `financial`, `pdf`, `security`, `personal_site`, `podcast`: one more query with the category's words, searches on its sites, its free vertical index (research: OpenAlex; tech_news: Hacker News; security: NVD), and its pages ranked first; Exa is told the category in its own words |
| `highlights` | `true` or `{ "max_characters": 100–8000 }`: every result gets the passages of its page that answer the query, in page order |
| `text` | `true` or `{ "max_characters": 200–20000 }`: every read result gets its page text (a read that was redirected also says `final_url`, the page the text is from, `final_title`, that page's own title when it has one, and `final_published`, that page's own date when it gives one) |
| `summary` | `true` or `{ "query", "schema" }`: every read result gets a short summary, or an object shaped by `schema` (one model step) |
| `include_text`, `exclude_text` | up to 5 phrases each: every result must contain / must not contain them (checked on the page when it was read) |
| `to` | YYYY-MM-DD: nothing published after it (with `from`, a date range) |
| `objective` | what the search is for: steers the rewrites, the ranking by meaning, and every written answer, summary and decision |
| `similar_to` | a page's https address: the page is read, queries for pages like it are written, and the search runs on them (`q` optional; the page and its site are left out) |
| `decisions` | typed questions about what was found: `{ "prompt", "questions": { "<name>": { "type": "yes_no" \| "choice" \| "score" \| "number" \| "text", "instructions", "criteria" } } }`; each answer has its value, a confidence, probabilities (yes/no, choice, score), its sources and a reason |

With `output: "structured"` the answer also has `grounding`: for each field the model filled, its path, the sources
behind it and a confidence. Highlights, page text, summaries and the text filters read every result shown (up to ten).
These fields came from a feature-by-feature comparison with Exa (2026-12-04): categories, highlights, summaries, phrase
filters, a date range, an objective, find-similar, Decisions and field-level grounding.

How it runs:

- **Engines by kind:** one engine of each web kind first (independent index, SERP proxy, metasearch), cheapest first
  within a kind; a reference engine (Wikipedia) only fills a place no web engine is left for; OpenVibe's own index only
  for a question about OpenVibe. An engine with a query limit (DeepSeek: 128 characters) gets the question shortened.
- **Merging:** Reciprocal Rank Fusion (k 60) with a boost for agreement, canonical URLs (no tracking, www/m/amp), syndicated
  copies and mirror hosts folded, at most 2 results per site up top, results off the question moved behind.
- **Ranking by meaning (standard, deep):** the question and the top 30 results are embedded (`default.embedding`) and the
  order blends the merged rank and the similarity, half each.
- **Reads:** the top pages through the page reader (`openvibe-egress`: a named User-Agent, redirects followed hop by hop
  through the guarded fetch, http read as https, 5 s per page; a page's refusal never opens the reader's breaker), and
  the passage that answers the question is kept with the result.
- **Answers:** the model step prefers `deepseek/deepseek-flash` (a soft preference the router honours when it can).
- **Stopping early:** a client that hangs up, `POST /v1/search/stop`, or `max_time_ms` running out stops the search:
  no new engine call, read or model step starts, free work in flight is dropped, a paid call in flight finishes so its
  cost is known, and a model step is aborted. The search answers with what it found (`receipt.stopped`: `cancelled`,
  `stopped` or `time`) and the key is charged only what ran (a hang-up used to settle at the whole hold).
- **Free sources first:** OpenVibe's own index (search.openvibe.network: deals, jobs, tours, reviews and the network's
  pages, 180,000 documents on 2026-11-21) is searched alongside every auto search at no cost, within 2 s, without taking
  an engine's place; its results stay only when they are on the question. Pages are read by OpenVibe's own reader first,
  free.
- **Remembered answers:** an identical search by the same account within 10 minutes (5 with `freshness: day`) is answered
  from memory at no cost (`receipt.cache: true`), never another account's; private searches and searches on a person's own
  keys are never kept.
- **What each depth costs:** `GET /api/v1/exchange/search/depths` (public): each depth's plan and the median and 90th
  percentile of the cost and time of its last 200 searches (`search_depth_samples`).

Measured on production (2026-11-20, 40 seeded questions from OpenAI's public SimpleQA, an answer counted right when it
contains the reference): fast 80% (median 2.5 s, $0.0008), standard 85% (6.7 s, $0.0013); deep, 3 questions: 11-14 s,
$0.0012.

