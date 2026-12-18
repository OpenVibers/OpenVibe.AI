# D28 managed credit: dispatch boundary (not wired)

This change adds a tested interface, not a new runtime budget. No application entry point imports it. No service configuration, routing, credentials, cash limits, endpoint, or database changes. The function `dispatchManagedCredit` is also default off; even if called with an enabled option, it refuses an older ledger that doesn't explicitly support the v1 dispatch contract.

At the selected managed provider's actual dispatch boundary (currently `server/providers/index.js`), after existing route/quality/privacy checks:

1. Supply a trusted billing binding from locked operator configuration: provider + stable dispatch-credential ID → one billing organization. Never infer it from the provider name, take it from the request, or use an admin report key for dispatch. Personal and project credentials stay in their existing lanes.
2. Supply a stable, persisted ID for this exact attempt and a priced upper bound in integer USD millionths for the fully shaped request, including output limit. A replay of an existing attempt is not permission to send again.
3. The v1 ledger reserves under its lock with a minimum usable grant lifetime through the request timeout plus a safety margin. A new authorization must echo exact attempt, account, and estimate, identify its grant and attest its expiry. The wrapper checks that lifetime again immediately before opening the wire. This contract is intentionally stronger than the draft ledger from AI #923; don't just add a version marker to that ledger.
4. Separate asynchronous `prepare` (no billable request; returns the already-priced request and the matching provider, credential ID, and account IDs) from `openWire` (the trusted low-level opener). Do not pass an entire asynchronous provider adapter as the opener: it must start the actual transport synchronously when invoked, even if interpreting the reply is asynchronous, and resolve the chosen credential by the supplied bound ID. The one-shot boundary gives it the remaining timeout and an abort signal only after checking final preparation identity, grant expiry and cancellation. A late preparation result cannot open the wire. Timeout before the wire is known local no-charge; after the wire it is not.
5. Only the trusted adapter attests no charge or gives an exact charge. Each ledger operation has a reply deadline; the ledger may still commit after an aborted or lost reply, so an unconfirmed reserve, settle or release is unresolved and neither retried nor treated as a refund. Provider exceptions, unknown usage, malformed reservations, and duplicate IDs also stop. If a charge exceeds the estimate, record the full amount, surface the mismatch, and don't retry.
6. A definitive insufficient-credit/refunded result may tell the outer policy to evaluate *another eligible credit lane only*. This module never authorizes paid dispatch or increments a cash cap. An unresolved result must not enter ordinary provider failover.

The next PRs must prove the durable ledger adapter, source the account binding and priced estimate, and cover the other dispatch paths (batch, images, streaming, and explicitly billable remote sources, as applicable) before enabling any real traffic. Live can consume a scoped, read-only allowance/next-eligible hint for scheduling after that contract exists; the hint is not admission or permission for paid fallback. Keep Live's old gate in shadow/unknown states and leave Rundown's route quality unchanged. Hero copy continues to need a last-good/static fallback.

Local contract test (no database/provider access, production settings, or spend):

```sh
node --test test/d28-dispatch-budget.test.js
```
