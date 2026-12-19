# Rundown prompt-cache and route gate

This change does not switch routes. The Anthropic Messages adapter already marks
the static system rules. OpenRouter's Claude Chat Completions gets an explicit
5-minute breakpoint on those same rules for segment and topic; preferences and
the changing input follow it unmarked. Other gateways are unchanged. See
[OpenRouter prompt caching](https://openrouter.ai/docs/guides/best-practices/prompt-caching)
and [Anthropic prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

## Prove a provider hit

Use a disposable AI instance and the approved evaluation key with a hard spend
ceiling, not the Live service's daily budget or a production registry edit. Confirm
the current route version, provider API and actual model with the operator first.
Use the active production prompt/template revision, but two different synthetic
public inputs per workflow. Disable answer caching on both calls. Send the
second request after the first has finished and before its breakpoint expires.
Compare request-row provider, model, route version, cache-write and cache-read
counts and retain the upstream usage receipt. Treat fallback to a different
model/endpoint, synthetic output, or an exact answer-cache hit as inconclusive.

A pass is a cold write followed by a nonzero provider read on the second,
different input, separately for segment and topic. If both counters stay zero
check the cache switch, selected provider and model prefix minimum before tuning
TTL. Use the actual model tokenizer/count estimate, not the full transcript
length. In particular topic has a much shorter rules block. Do not put takes,
preferences or transcripts inside a breakpoint to meet the minimum. If
considering a longer TTL, include its cache-write premium in the comparison;
an unwarmed 1-hour cache can cost more than no cache.

## Compare creative vs JSON before changing defaults

1. Use 10 approved public segment stretches and 5 public topics. Keep exact
   input JSON and expected speaker/quote/interval facts in the evaluation
   workspace, not in Git. Include low-signal stretches, other voices or
   game audio, ambiguous quotes, repeat subjects, and disagreeing takes.
2. In separately seeded disposable configs run each identical input and
   workflow/template revision against each route (30 runs). Preserve
   each route's normal model selection; log what actually answered, including
   fallbacks, empty/invalid responses, wall time, billed tokens and cost,
   including cache writes. Keep temperature/limits as configured and record
   them. Stop at the operator-approved hard cap. Do not set a production
   default or relax route permissions for the experiment.
3. Blind the route labels and alternate presentation order. Hard failures:
   invalid output, fabricated claim, misattributed or nonverbatim quote,
   incorrect source interval, or disclosure forbidden by the Rundown rules.
   Score remaining outputs for specificity, accuracy of the take, and whether
   the headline and desk line are worth publishing. Record ties and examples.
   Require no new hard failures, no material writing loss, and lower actual
   cost including failed attempts before moving each workflow independently.
   If the evidence is mixed, keep creative. Do not change the episode route.

`node --test test/rundown-prompt-cache.test.js` exercises the real adapters
with synthetic upstream replies. Its counters are fixture evidence, not a
measured production cache hit or a model quality comparison.
