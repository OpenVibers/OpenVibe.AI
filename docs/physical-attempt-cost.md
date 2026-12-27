# Capped completions (physical attempts, v1)

A caller that needs an enforced per-request spend envelope can POST to
`/v1/chat/completions/capped`, using the existing Network/app authorization
and a plain decimal `max_cost_usd` (decimal strings preserve precision).
**Default off:** the route refuses with `billing.physical_disabled` unless
`AI_PHYSICAL_ATTEMPT_CAP=1`. This candidate is **held for full exact hosted
verification**. A bundle import is not approval to merge, deploy, enable this
setting, or activate Actor #859. Don't fall back to `/v1/chat/completions` after any error, including 404: older
versions do not implement this contract. An idempotency key reuses the same
run, not a second provider call. The legacy completion endpoint is unchanged.

This first implementation admits non-streaming managed OpenAI-compatible text
completions with a bounded, exact offer. Text function tools can be described;
the adapter does not execute them. Streaming, media/file handling, batch,
community, direct external credentials, delegated Exchange keys and provider
plans with undocumented or incompatible meters are not part of this path.
Capped requests do not silently adapt an unpriced offer. No tariff or plan has
been changed or enabled by this PR.

## Which offers can be used

The existing model row, not a model-name prefix or the generic default price,
supplies the exact input, cached-read and output rates and a verified upper
context length. A zero is accepted only when explicitly present. Operators
may qualify an existing offer using its model metadata
`physical_meter: { protocol: 'openai-text-v1', request_fee: false, tiers: ['standard', ...] }`.
That assertion is only appropriate when the specific endpoint and fixed model
really enforce the registered context and physical completion-token limit,
bill those token meters only (no request, cache-write, media, or hosted-tool
fees), and cannot use tiers outside the complete declared list. Optional
usage breakdowns that the endpoint omits must mean zero under that protocol;
otherwise do not qualify the offer. All nonstandard
tiers must have a corresponding existing exact provider tier multiplier.
An attestation does not supply new prices, alter normal routing, or prove a
third-party price. Do not attest a gateway that can choose a different model,
endpoint or unlisted tariff. The stored version commits to the exact model,
billable tiers, rates, and context bound; later table edits cannot reprice an
in-flight request.

## Reservation, settlement and integration

Before **each** HTTP request, including the adapter's empty-answer retry and
the router's retry or fallback, reserve the full request context at the more
expensive input meter plus the actual wire completion limit, including
reasoning, at the highest rate the qualified provider can bill. This is
conservative by design. For Balance customers, the existing price/margin
lookup and an independent idempotent Balance hold also apply before the wire.
A known non-dispatch releases the internal reservation; a reported charge
settles the attempt at its observed tier, even if the answer is unusable or
another attempt is needed. Settlement and its idempotent Balance outbox
record commit together. No provider redirect is followed by this transport.

Missing or contradictory usage, an undeclared returning tier, an interrupted
request, or a lost provider response leaves the reservation as unresolved;
do not call it a zero charge. A provider that returns more billable usage than
its qualified envelope is recorded and stops the request; do not enable
that offer for capped traffic without reconciling its real meter. This route
does not establish a wider account or provider price guarantee.

Responses expose the run ID and `X-OpenVibe-Physical-Cost` (also
`x_openvibe.physical_cost` on success) with confirmed spend and held
liability separately in integer nano-USD. For a run-level ceiling shared by
several AI requests, the caller must debit **liability**, including unresolved
holds, before its next call; do not infer that no answer means no charge. If
there is no confirmed final receipt, the caller must conservatively keep its
own reservation. Activate the Actor integration only after deployment and
verification with the exact intended provider tariffs.
