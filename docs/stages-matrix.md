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
| 5 | Community verification: canaries, fingerprint, reputation | AI `server/community/index.js`, `docs/community-offers.md` | On main; declared-quantization strictness + latency reputation factor in AI#959 (open PR) |
| 6 | Demand-gated GPU supply planner (rent only when measured demand beats reselling) | AI `server/platform/supply.js` (`decide`), asked by the provisioner tick in `server/gpu/provisioner.js`; owner ceilings enforced at rent time | On main |
| 7 | Earned community credits become spendable | AI `server/community/index.js` — earnings recorded `pending`; on main nothing flips them (no caller ever set `ctx.requesterChargeId`) | Settlement trigger implemented in AI#960 (open PR), not yet on main |
| 8 | Per-user compute cost reporting | Run broker user report | Implemented in Run#491 (open PR) alongside #3 |

Reading: rows 1, 2, 4, 5 (base), 6 are the stages that exist on main today. Rows 3, 7, 8 were the
audit's named gaps; each is closed by the open PR in its row and moves to "on main" when that PR
merges — this table should be updated then, not before. Nothing here decides prices, rental caps or
payouts: those stay the owner's switches (`exchange_supply_settings`, plan ceilings, Billing).
