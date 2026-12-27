# Exchange observed figures, hourly reads

The catalog (including the catalog instances used for the Exchange pages, Choices and the observations job) now shares a durable hour cache for the real-attempt, cached-answer, speed and token-count evidence in `server/exchange/observed.js`. The existing 20-sample floor, run/attempt exclusions, provider/model matching, UTC day and rolling day/hour semantics are retained. No per-person identifiers, prompts, answers, or individual timing rows are stored in the sums.

The worker claims complete hours one at a time and replaces a whole hour within a transaction. It works backward through the last 90 days, 24 complete hours per pass, and refreshes the ongoing hour without declaring it complete. Source writes invalidate the corresponding hour in the same transaction; a late row or correction cannot silently leave a ready hour stale. A repeatable-read snapshot combines ready complete hours with raw ranges. The current hour, a partial oldest hour (required for exact rolling counts), unfinished/invalidated hours and history older than 90 days remain raw. There is no fabricated zero while backfill runs. The normal five-minute catalog cache still applies. A fixed 4% logarithmic bucket ratio has <2% representative error, exact zero and integer milliseconds up to 1000 ms (a whole-ms p95 that interpolates a small fraction toward a bucketed outlier would otherwise round 1 ms off a small reading: 19 zero-ms answers and one of 110 ms read 5 ms instead of 6); the offer's interpolated percentiles and catalog's upper medians retain their distinct definitions, with a 5% tolerance.

## Reproduce (synthetic data only)

```sh
node test/exchange-observed-hourly.test.js
```

In-memory PGlite with the actual migrations, 12,000 generated run/attempt pairs, 2,400 generated first-token receipts, late, deleted, cached-source and midnight edge rows, fake clock, and `ANALYZE`. No provider or production DB used. The test prints the full `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)` trees and elapsed complete reader times.

One run on the build computer (2026-12-27 UTC, local timings are illustrative, not a deployment benchmark):

| 24-hour read | Plan | Execution |
|---|---|---:|
| Original day-attempt count | HashAggregate → Hash Join, sequential scans on requests and runs | 37.195 ms |
| Original speed rows | Hash Left Join to receipt data, Hash Join and sequential scans on requests and runs | 21.109 ms |
| Ready hourly sums for both | Bitmap Heap Scan on exchange_observed_hourly → Bitmap Index Scan on exchange_observed_hourly_pkey | 0.166 ms |
| Complete original reader (all six source queries) | wall time | 96.13 ms |
| Complete hourly reader (includes raw bounds and parsing) | wall time | 36.96 ms |

That was ~2.6x faster for the complete local reader. Two earlier generated runs measured 120.69→34.61 ms and 110.35→40.30 ms. These results do not promise production speed, and the new write-side invalidation and backfill must be observed on deployment.

Plan excerpts from the final fixture:
```text
day attempts original plan:
HashAggregate  (cost=1494.05..1697.05 rows=5075 width=86) (actual time=37.009..37.034 rows=3.00 loops=1)
  Buffers: shared hit=624
  ->  Hash Join  (cost=684.31..1430.61 rows=5075 width=78) (actual time=17.586..33.059 rows=5380.00 loops=1)
        Buffers: shared hit=624
        ->  Seq Scan on requests q  (cost=0.00..565.14 rows=11009 width=72) (actual time=0.160..7.983 rows=12006.00 loops=1)
              Buffers: shared hit=280
              Buffers: shared hit=344
              ->  Seq Scan on runs r  (cost=0.00..614.92 rows=5551 width=47) (actual time=2.315..8.017 rows=5382.00 loops=1)
                    Buffers: shared hit=344
  Buffers: shared hit=15
Execution Time: 37.195 ms
speed rows original plan:
Hash Left Join  (cost=794.34..1471.87 rows=4713 width=54) (actual time=12.969..20.325 rows=4605.00 loops=1)
  Buffers: shared hit=654
  ->  Hash Join  (cost=710.34..1349.02 rows=4713 width=32) (actual time=11.664..16.798 rows=4605.00 loops=1)
        Buffers: shared hit=624
        ->  Seq Scan on requests q  (cost=0.00..610.16 rows=10860 width=32) (actual time=0.017..5.577 rows=10915.00 loops=1)
              Buffers: shared hit=280
              Buffers: shared hit=344
              ->  Seq Scan on runs r  (cost=0.00..645.03 rows=5225 width=10) (actual time=1.974..5.451 rows=5067.00 loops=1)
                    Buffers: shared hit=344
        Buffers: shared hit=30
        ->  Seq Scan on ai_receipts rc  (cost=0.00..54.00 rows=2400 width=39) (actual time=0.020..0.603 rows=2401.00 loops=1)
              Buffers: shared hit=30
  Buffers: shared hit=27
Execution Time: 21.109 ms
hourly read plan:
Bitmap Heap Scan on exchange_observed_hourly  (cost=4.77..106.37 rows=24 width=65) (actual time=0.039..0.133 rows=24.00 loops=1)
  Buffers: shared hit=25
  ->  Bitmap Index Scan on exchange_observed_hourly_pkey  (cost=0.00..4.77 rows=48 width=0) (actual time=0.022..0.023 rows=26.00 loops=1)
        Buffers: shared hit=3
Execution Time: 0.166 ms
```

Assertions compare exact generated counts against direct SQL and the old raw reader, both timing definitions against the old reader, and verify restart after interruption, repeated passes, dirty old rows and receipts, old source changes/deletion, current-to-finished hour transition and UTC midnight. A legacy ISO string without fractional milliseconds failed before the half-open hour-bound fix (5620 rolled vs 5621 raw); after the fix it agrees. The current reader uses the same text comparison as the original, with a strict exclusive next-hour boundary.
