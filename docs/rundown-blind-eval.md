# D24: Rundown cache and route evaluation

Only segment and topic are in the evaluation. Episode, Today, and the production
routes are unchanged. The production creative receipt already includes Anthropic
cache reads; it does not establish a hit for either individual template. Live's
zero is not evidence of cache misses: Live does not yet copy
`run.usage.tokens_cached`. AI's run detail now returns the count from successful
provider requests on that run, not from an exact-result cache replay.

## Operator run (no production database or service writes)

Run once on an authorized OpenVibe machine with dedicated credentials. Use a
local JSON file containing exactly 10 distinct public Rundown segment inputs and
5 distinct public topic inputs. Use the same shape Live already sends:

- `segments`: objects with `streamer`, optional `title`, `category`, `topics`
  and `earlier`, and `lines: [{t, text}]` (seconds and post-ASR text).
- `topics`: objects with `topic` and `takes: [{streamer, when, what, take, quote}]`.

Never export raw audio, original transcript files, or private/restricted content.
The selected **text** is sent to the two approved model endpoints. If it is not
approved for both endpoints, do not run the hosted comparison on it. Keep the
input file and the route key on the workstation. Scrub the blind copy for
verbatim quotes or other disclosures before sharing it, without changing either
arm's style or ordering. For factual fidelity and quote checks, the operator
scores both outputs against source on the workstation before unblinding.

`LOCAL.env` requires `EVAL_CREATIVE_MODEL`, `EVAL_ANTHROPIC_API_KEY`,
`EVAL_JSON_MODEL`, `EVAL_OPENAI_API_KEY` and `AI_PRICING_JSON` (the service's
ordinary per-model rate table; set verified `in`, `out`, `cached` and
`cache_write` rates). Make the file owner-only. Set the exact observed models
for the controlled comparison (direct Anthropic creative and direct OpenAI
JSON); the harness pins the two named routes **in its disposable AI database**
and disables route fallbacks. It is not a replay of production's adaptive picker.

`PRICES.json` is an array of two price cards. Each has `endpoint` (exactly
`https://api.anthropic.com/v1/messages` or
`https://api.openai.com/v1/chat/completions`), `model`, positive `input` and
`output` worst-case dollars per million tokens and `maxInputTokens`.
Use the highest applicable input rate, including cache writes, and account for
the provider's actual service tier. Verify the price cards before starting;
don't use a provider configuration with unmodeled flat/request charges.

```sh
node scripts/rundown-blind-eval.js FIXTURES.json PRICES.json LOCAL.env NEW_OUTPUT_DIR --run-paid
```

The same $0.50 guard covers both routes, every provider attempt and retry. It
reserves a conservative input/output bound before forwarding, releases unused
reservation only on valid usage, and keeps the entire bound on ambiguous
responses. It is per invocation; never restart a partial run with a fresh cap.
The private receipt includes actual AI ledger costs and conservative reservations
separately. Nonzero exit or fewer than 15 complete pairs is **inconclusive**, not
a route recommendation. Do not bypass the gate to complete missing pairs.

## Proof and decision

For a separately approved candidate-run budget, set `EVAL_RUNDOWN_CACHE_TTL=1h` and supply the matching 1h write rate. Leave it unset for the baseline.

- Inspect `private-route-key.json` for provider, model, route, template,
  attempts, input, cache reads/writes and cost. A provider-reported positive
  cached-token count on a second *different* input with the same template and
  model is evidence; a unit-test fixture or workflow result-cache hit is not.
  Report segment and topic separately. If topic never hits, measure its exact
  provider prefix length before adding text or turning on the longer TTL.
- Static template rules are already the stable prefix; mutable preferences and
  speech/takes are after its breakpoint. A controlled operator can set
  `options.rundown_prompt_cache_ttl: "1h"` on the route for a later canary.
  It only changes the marked Anthropic rules block for segment/topic. Default is
  unchanged. Compare a cold write with a warm read across the actual gap and
  check cost, not just cache hits (longer writes are more expensive). Do not
  count an immediate repeated run as proof of a hit after five minutes.
- Share only `blind-pairs.json`, after review. Judge relevance, readable and
  distinctive copy, named-speaker accuracy, faithful quotes, and privacy.
  Treat fabrication, misattribution and policy failures as hard failures;
  distinguish no useful content from unavailable output. Score and lock the
  blind verdicts before unblinding. Require both workflows to hold up on their
  own and verify realized savings; a good pooled score cannot hide a weak arm.
- To explain Sonnet on production JSON, group the read-only AI receipt by
  workflow, route/version, actual model, attempt status and fallback rather than
  by route name alone. The route is a dynamic background pool, not a model pin.
  Do not call zero-token rows failed without checking their statuses. Before
  switching, either verify that the proposed route actually stays cheap or
  choose an explicitly constrained route and evaluate that policy. Keep
  episode/Today on creative.
