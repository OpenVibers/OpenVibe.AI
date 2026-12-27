# Resting drafts stay in one run

A blog draft refused with `ai.resting` stays running while it retries after 1, 2, 4, 8, 15 and 15 minutes. Cancellation stops the wait. Exhausting these pauses creates one terminal failure, with no retry child or additional admission. Blog supplies a persistent daily idempotency key for automatic work.

The person's action feed retains seven days (up to 1,000 items), uses the Contracts error words and derives an opaque work key from subject, workflow, target and input identity. Automatic Chat/Network speech and historical patch-note drafts are excluded. Retrying retained work is idempotent. Speech allowance refusals report the next UTC reset.

Release and pin the companion Contracts manifest/schema first; then deploy AI before Blog and Network. No dependency version is bumped in this PR.
