# D28 credit budget: accounting contract

A provider, a billing organization and a credit grant are different identities. Multiple organizations for the same provider must not share a key reference, cost watermark or balance. Use opaque operator-defined account IDs, not email addresses. Provider admin credentials are report-only; dispatch needs a separate key known to bill the same organization.

## Read and attest

- [Anthropic Usage and Cost Analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) and [OpenAI Organization Costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) report aggregate historical usage/cost. They are not a remaining-balance attestation. OpenAI's completions usage is explicitly labelled as narrower than the organization cost report.
- Record a manual observation per organization when the provider does not expose an authoritative balance: `account_id`, `observed_at`, and the remaining amount and expiration of each plan, gift, promo or purchased grant. Use one stable, unique grant ID per issuance. Optional manually observed month-to-date metrics must name their UTC calendar month. A new month gives no authority to recreate an expired credit from the plan sticker price.
- Keep the data cutover and source visible. Deduct posted and carried holds not reflected in that observation. An incomplete or failed API report is unknown or manually sourced, never zero. Don't add a configured plan's face value on top of a snapshot of the same grant.

## Admission and rollout requirements

For a verified grant, pace its observed remainder over the remaining UTC days, including any partial day or expiration. An unspent day's allowance remains in the same grant and is redivided across later days, never across reset or expiry. Deduct today's existing settlements and reservations before offering capacity. Use expiry order first, then a stable grant ID.

The next integration must treat the pacing module as a quote, not a spend authorization. The durable store must lock the organization and grant, admit with a stable request/attempt idempotency key, and settle or release exactly once. Keep ambiguous transport failures reserved until reconciled; never retry those into paid capacity just because the HTTP result was lost. Meter credit, explicit free capacity, and paid debits separately and enforce the existing cash ceilings centrally. Route policy must be confined to eligible models before budget preference, including each workflow's privacy and quality constraints.

The Live quote should be cached for scheduling only; AI remains the authority for each call. Roll out in shadow mode, keep the old cap until reconciliation and outage tests pass, and never let a failed AI quote trigger a paid fallback. The hero needs a last-good batch or built-in copy independently of routing availability.

## Observation-only endpoint

When explicitly enabled, `AI_BUDGET_OBSERVE=1` mounts the owner-only, loopback-protected `GET /internal/budget/accounts`. This does not affect routing or cash caps. `AI_BUDGET_ACCOUNTS` is an array of `provider`, `account_id`, optional `admin_key_ref` (a vault or environment reference, never a key value), and optional `manual` snapshots. Leave it unset for a fail-closed empty inventory. This is an owner receipt, not the later Live workflow admission endpoint.

### Durable credit admission (not wired to dispatch)

Migration 0108 is expand-only. Reservations use integer microdollars and serialize on a
database row. A stable account ID belongs to exactly one provider billing organization.
Use a different grant ID for every billing period. A duplicate attempt never authorizes
another dispatch. If a provider timed out, keep the hold until reliable charge evidence
arrives; only an authoritative no-charge result releases it. Record the entire bill
even if it exceeds the estimate, alert on the mismatch, and do not retry it as unpaid.

The optional `includedBefore` cutoff is exclusive and is not the billing page timestamp.
Enter it only after verifying the balance includes every settled debit before that
instant for that grant. An observation without such proof must keep the prior confirmed
cutoff (or zero for the first reading). All unresolved holds count regardless of age.
Reflected settlements still count toward the UTC-day pace; a refreshed balance
must not start the same day's allowance over.
An expiry or explicit zero-balance observation prevents future admissions; no remaining
credit carries to a new grant. The v1 dispatch contract additionally requires absolute
`minExpiresAt` (UTC epoch milliseconds) at reserve: the transaction selects only grants
with at least that lifetime and replies with the exact attempt, account, priced estimate,
grant identity and expiry. A caller must still recheck the lifetime before opening the wire.
Only call this ledger on the ambient-enabled SDK root database handle, outside any
existing transaction. SDK savepoints are not durable commits; nested mutation calls
must fail instead of returning a reservation, release or settlement receipt.
Cancellation is best effort and cannot prove the database did not commit after a lost reply.
Until verified observation ingestion and route-key-to-billing-org binding are wired and
tested, the ledger is not an authority for real traffic.
