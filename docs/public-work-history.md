# Public work history

`GET /api/v1/work-day` supplies the public AI at work page and feed. Daily `total`, `work`, `from`, `as_of`, `hours` and `by_hour` remain. Hour bins now also contain `work`; `history` contains 720 completed UTC hour bins. `comparisons` supplies the prior 24-hour window and the same window seven days earlier. `periods.week` and `.month` contain 7/30-day counts and the preceding equally long `previous` period.

Only successful, non-synthetic service requests in the fixed workflow allowlist count. Anything with `on_behalf_of` is excluded. Shared workflow keys are additionally restricted to the named source services. Public chat replies are excluded because they are personal requests. No input, output, person, model, run ID, price, budget, credential or execution explanation leaves this endpoint.

Suppression happens at fixed workflow/UTC-created-hour cells before every sum. A cell below five contributes nothing to the daily, hourly, historical or comparison total. Multiple small cells do not become a visible count when combined. This is stricter than the former daily threshold. Work is successful at read time and attributed to its creation hour, as in the original daily endpoint; it is not a publication count. Sixty days are read to provide the preceding thirty-day comparison, but only thirty days of bins are returned.

Facts use recorded start/finish timestamps (not queue wait). `average_ms` is null below five timed runs. `own_runs` and `lent_runs` use only the explicit local-execution flag and community-payment classification, exclude cache hits and cannot overlap. `located_runs` is the observed denominator, not all runs. Small nonzero location/sample counts are null. Missing language observations are not guessed. Workflows and UTC hours are the only dimensions; raw records are never serialized.

`ov test test/work-day.test.js` covers boundaries, source filtering, personal-work exclusion, fixed-cell suppression, thirty-day sums, comparisons, timing/location coverage and the public response projection. Deploy this extension before the Network page consumes its history. No library tag is changed here.
