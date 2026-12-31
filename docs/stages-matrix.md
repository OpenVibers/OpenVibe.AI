# Stages matrix (plan item 123, recorded 2026-12-19)

The source plan's "Stages" section claims a ladder from rented machines to a self-supplying network.
This page records, per claim, where the mechanism actually lives and whether it is on main or in an
open PR. Verified against `origin/main` of each repo on the date above (Run claims re-checked with
`git grep` on `origin/main:docs/compute-broker.md` and `server/sessions/service.js`).

| # | Stage claim | Where it lives | Status |
|---|---|---|---|
| 1 | Compute pools auto-scale (opt-in), rentals capped | Run `docs/compute-broker.md`; `server/compute/` broker + reconciler | On main |
| 2 | Provider snapshot/image inputs (prepared E2B/Daytona images) | Run `docs/compute-broker.md` ("prepared `image`") | On main |
| 3 | Durable session snapshots (capture + restore a desk session) | Run `server/sessions/service.js` — still the `available: false` stub on main | Implemented in Run#491 (open PR), not yet on main |
| 4 | Policy admission for managed supply (who may use which tier) | AI `server/policy/tier.js` | On main |
| 5 | Community verification: canaries, fingerprint (declared-quantization strictness), reputation, latency factor | AI `server/community/index.js` (`latencyPenalty`), `docs/community-offers.md` | On main |
| 6 | Demand-gated GPU supply planner (rent only when measured demand beats reselling) | AI `server/platform/supply.js` (`decide`), asked by the provisioner tick in `server/gpu/provisioner.js`; owner ceilings enforced at rent time | On main |
| 7 | Earned community credits become spendable | AI `server/community/index.js` (`markSpendable`) — earnings recorded `pending`, flipped to `spendable` by the paid share of the settled charge (`server/credit-settlements.js`, `server/credits.js`) | On main |
| 8 | Per-user compute cost reporting | Run broker user report | Implemented in Run#491 (open PR) alongside #3 |

Reading: rows 1, 2, 4, 5, 6, 7 are the stages that exist on main today. Rows 3, 7, 8 were the
audit's named gaps; row 7 closed with AI#960, and rows 3 and 8 are closed by the open PR in their row and moves to "on main" when that PR
merges, not before. Nothing here decides prices, rental caps or payouts: those stay the owner's
switches (`exchange_supply_settings`, plan ceilings, Billing).

Who updates the table: `test/stages-matrix.test.js` ties the AI rows to code, offline. Row 5
follows `latencyPenalty` in `server/community/index.js` (AI#959 landed it, and the row with it). Row 7 follows `markSpendable`
there (AI#960 landed it, and the row with it); while row 7 was open, nothing in `server/` could set `requesterChargeId`. So AI#959 and
AI#960 failed their own CI, once they merged main, until they updated their row in the same PR. Rows 3
and 8 are Run work this repo cannot see. The test only stops them from being marked "On main"
early. The Run#491 author updates them, together with that test check, in a follow-up AI PR once
Run#491 merges.
