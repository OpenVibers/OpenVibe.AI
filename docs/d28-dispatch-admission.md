# D28 managed credit: dispatch boundary (not wired)

This change adds a tested interface, not a new runtime budget. No application entry point imports it. No service configuration, routing, credentials, cash limits, endpoint, or database changes. The function `dispatchManagedCredit` is also default off; even if called with an enabled option, it refuses an older ledger that doesn't explicitly support the v1 dispatch contract.

At the selected managed provider's actual dispatch boundary (currently `server/providers/index.js`), after existing route/quality/privacy checks:

1. Supply a trusted billing binding from locked operator configuration: provider + stable dispatch-credential ID → one billing organization. Never infer it from the provider name, take it from the request, or use an admin report key for dispatch. Personal and project credentials stay in their existing lanes.
2. Supply a stable, persisted ID for this exact attempt and a priced upper bound in integer USD millionths for the fully shaped request, including output limit. A replay of an existing attempt is not permission to send again.
3. The v1 ledger reserves under its lock with a minimum usable grant lifetime through the request timeout plus a safety margin. A new authorization must echo exact attempt, account, and estimate, identify its grant and attest its expiry. The wrapper checks that lifetime again immediately before opening the wire. AI #923 supplies the unwired v1 credit ledger and an operator observation endpoint; a v1 version marker only describes the ledger, not dispatch authorization.
4. Separate asynchronous `prepare` (no billable request; returns the already-priced request and the matching provider, credential ID, and account IDs) from `openWire` (the trusted low-level opener). Do not pass an entire asynchronous provider adapter as the opener: it must start the actual transport synchronously when invoked, even if interpreting the reply is asynchronous, and resolve the chosen credential by the supplied bound ID. The one-shot boundary gives it the remaining timeout and an abort signal only after checking final preparation identity, grant expiry and cancellation. A late preparation result cannot open the wire. Timeout before the wire is known local no-charge; after the wire it is not. Check monotonic time at both wire entry and result acceptance: promise reactions may win a race with an overdue timer. A late provider answer does not settle or release the hold, even if the adapter reports a charge or no charge; durable reconciliation is responsible.
5. Only the trusted adapter attests no charge or gives an exact charge. Each ledger operation has a reply deadline; the ledger may still commit after an aborted or lost reply, so an unconfirmed reserve, settle or release is unresolved and neither retried nor treated as a refund. Provider exceptions, unknown usage, malformed reservations, and duplicate IDs also stop. If a charge exceeds the estimate, record the full amount, surface the mismatch, and don't retry.
6. A definitive insufficient-credit/refunded result may tell the outer policy to evaluate *another eligible credit lane only*. This module never authorizes paid dispatch or increments a cash cap. An unresolved result must not enter ordinary provider failover.

The next PRs must prove the durable ledger adapter, obtain the app identity from authenticated service context and the exact credential revision and billed organization from an authoritative operator binding, source the priced estimate, and cover the other dispatch paths (batch, images, streaming, and explicitly billable remote sources, as applicable) before enabling any real traffic. The owner-only observation endpoint from AI #923 proves none of those dispatch bindings. Before real dispatch, independently verify that the exact versioned credential cannot fall through to cash when externally available credit runs out, or require a separately approved atomic cash-risk authority that covers every billable path. A signed balance or local reservation cannot supply that guarantee on its own. Missing authority leaves the route unavailable; a paused account stays paused. Live can consume a scoped, read-only allowance/next-eligible hint for scheduling after that contract exists; the hint is not admission or permission for paid fallback. Keep Live's old gate in shadow/unknown states and leave Rundown's route quality unchanged. Hero copy continues to need a last-good/static fallback.

Local contract test (no database/provider access, production settings, or spend):

```sh
node --test test/d28-dispatch-budget.test.js
```

## Optional shadow lineage (no dispatch)

The default is off. `AI_D28_SHADOW_LINEAGE=1` only opts in to local metadata for
new, verified, nondelegated `svc:live` runs of the matching active one-step
`live.rundown.topic` generate workflow. It does not change provider selection,
limits, charges, API output, or retry behavior. The shadow table holds only a run
ID and a server-generated operation UUID. An explicit retry can inherit it only
from a stored parent in the same service and workflow version. A missing link
means unknown, including legacy parents and workflow versions that changed; a
new request without an idempotency key still gets its own run.

The optional insert uses a bounded savepoint inside the run's transaction. A
missing or locked shadow table does not prevent the existing run. Run pruning
deletes that run's link without deleting the inherited identity on a surviving
retry. This is not a durable payment fence after every run has been pruned. No
shadow state authorizes a provider call or mutates a credit or cash ledger.
