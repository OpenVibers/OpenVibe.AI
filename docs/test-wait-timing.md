# AI test waits: timing and fixture changes

Baseline `dcd27d7e` contains 379 executable `test/*.test.js` files. The
measurement treats each as a separate process, like the repository runner;
the other files in `test/` are helpers and fixtures, not standalone tests.
We used an isolated synthetic PGlite fixture, a clean environment with no
provider/account credentials, local loopback responses only, and
`OV_SKIP_BROWSER=1`. No live provider request or account operation was
performed. The executable `/usr/bin/time` is absent on the test computer
(`No such file or directory`); wall time is monotonic elapsed time and user
and system CPU are Linux `wait4` child usage, equivalent fields to
`time -f '%e %U %S'`. Each original file has one first-pass row; only
the targeted comparisons and resource-failure retries have separate rows.
A 180-second limit is the existing test runner's per-file ceiling.

The waiting estimate is wall minus user and system CPU, not a measurement
of a specific sleeping thread. Negative values are normal for multicore
PGlite and other multithreaded libraries; contention and cold initialization
can increase the gap. The shared computer has other test workloads. Initial
two-child sampling was reduced to one database-heavy child after actual
SIGKILLs; a disjoint lightweight lane was later allowed concurrently.
All nonzero exits and explicit skips remain visible in the raw table. Timing
comparisons are paired single-lane reruns, not a promise of hosted-CI timing.

## Shared repairs

- `test/helpers/waits.js`: a deadline belongs to the pending event. Clear
  the timer when either result arrives, preserve the original rejection and
  the original timeout outcome, and keep the same timeout duration. The
  audio-stream fixture was keeping the process alive for up to eight seconds
  after receiving the frame it was waiting for. Local fixture HTTP teardown
  also waits for the actual close callback and releases remaining test
  connections, rather than keeping a client's idle timeout.
- `test/helpers.js`: a freshly seeded public database already matches its
  baseline. Take the same backup, but do not truncate/re-insert identical
  rows on the first lease. Mark it used before handing it out, so every
  later lease (including after a failed boot) still performs the full
  schema-checked exact restore. Explicit restart fixtures and PostgreSQL's
  separate per-test database path are unchanged.
- `test/public-conditional-reads.test.js`: the existing generated-at
  comparison advances the existing injectable fixed clock rather than
  sleeping five actual milliseconds.

No production source, production timeout, assertion, expected result or
test skip condition is changed. HTTP close cleanup is only after fixture
checks, not a substitute for a production drain test.

## Assertion inventory and mutation sensitivity

Direct assertion callsites in every changed existing test file are identical
(the runtime count can be higher where a loop uses one callsite):

| File | Before | After |
|---|---:|---:|
| abuse-review.test.js | 114 | 114 |
| audio-stream.test.js | 68 | 68 |
| console-models-page.test.js | 101 | 101 |
| public-conditional-reads.test.js | 23 | 23 |
| helpers.js | 0 | 0 |
| helpers/waits.js (new) | 0 | 0 |
| fixture-waits.test.js (new) | 0 | 15 |

The actual three independent throwaway mutations were performed only on
synthetic data and then reverted; none is part of the bundle.

| Test | Temporary wrong behavior | Existing/new assertion that rejected it |
|---|---|---|
| audio-stream.test.js | omitted accumulated cue offset | segment offsets accumulate; flushed partial clips its cue to the end (actual full test exit 1) |
| public-conditional-reads.test.js | ordinary weak tag comparison always false | exact existing named comparison test 0/1 passed (exit 1; pure assertion only, no service boot) |
| fixture-waits.test.js | skipped the subsequent fixture restore | second lease must restore (0 instead of 1; actual full test exit 1) |

## Targeted timing

Measured under the same local fixture methodology; small differences are
not promises about wall time on a shared computer. Two unrelated HTTP teardown experiments and a synthetic search-stop wait
experiment did not demonstrate a consistent improvement and are not in
the final changes. Candidate timing ran one measured process at a time,
but the independent baseline lanes were still active for parts of it.

| File | Single-lane baseline wall (s) | Candidate wall (s) | Result |
|---|---:|---:|---|
| audio-stream.test.js | 12.324 | 4.553 | pass → pass |
| abuse-review.test.js | 14.275 | 12.22 | pass → pass |
| console-models-page.test.js | 17.16 | 13.69 | pass → pass |
| public-conditional-reads.test.js | 6.85 | 6.49 | pass → pass |
| helpers-baseline.test.js (unchanged assertions/source) | 6.96 | 5.71 | pass → pass |
| fixture-waits.test.js (new) | — | 0.127 | pass |

The first-pass audio measurement was 11.59 s (CPU 3.66 s), while the
candidate was 4.55 s (CPU 3.79 s): the removed idle deadline, not an
eliminated assertion, is the main measured gain. The helper regression also
checks that both successful and rejected waits clear their deadline, timeout
still reports its original result, close failure remains a rejection, and
only the first pristine database lease can omit restore.

## Complete first pass

All 379/379 original standalone files were measured: 369 exit 0, 10 nonzero (5 killed), 2 with an explicit skip marker. A skip marker can represent a subcase, not an entire file. This is a timing census, not a full-suite green result.

The [complete first-pass CSV](test-wait-timings.csv) preserves every actual result; the [paired timing CSV](test-wait-timing-pairs.csv) records wall/user/system CPU for the retained changes. The lane column distinguishes execution load: initial two-child, serial, main + light, parallel light, guarded main and guarded medium.

| Rank | File | Wall s | User s | System s | Wall minus CPU s | Exit |
|---:|---|---:|---:|---:|---:|---:|
| 1 | `test/slow-offer-first-answer.test.js` | 35.978 | 15.645 | 5.009 | 15.325 | 0 |
| 2 | `test/abuse-review.test.js` | 25.056 | 9.354 | 3.556 | 12.146 | 0 |
| 3 | `test/audio-stream.test.js` | 11.585 | 2.828 | 0.827 | 7.930 | 0 |
| 4 | `test/exchange-mcp-research.test.js` | 6.561 | 0.404 | 0.132 | 6.025 | 0 |
| 5 | `test/search-stop.test.js` | 4.742 | 1.029 | 0.115 | 3.598 | 0 |
| 6 | `test/batch-waits.test.js` | 4.817 | 2.877 | 0.973 | 0.968 | 0 |
| 7 | `test/whisper-read-timeout.test.js` | 0.243 | 0.085 | 0.037 | 0.121 | 0 |
| 8 | `test/d28-dispatch-budget.test.js` | 0.202 | 0.090 | 0.037 | 0.075 | 0 |
| 9 | `test/routes-offers-parallel.test.js` | 1.440 | 1.144 | 0.258 | 0.038 | 0 |
| 10 | `test/catalog-provider-names.test.js` | 0.121 | 0.055 | 0.031 | 0.035 | 0 |
| 11 | `test/floor-minors-near.test.js` | 0.123 | 0.042 | 0.046 | 0.035 | 0 |
| 12 | `test/guarded-fetch-status.test.js` | 0.282 | 0.176 | 0.071 | 0.035 | 0 |
| 13 | `test/basic-auth.test.js` | 0.082 | 0.031 | 0.018 | 0.032 | 0 |
| 14 | `test/catalog-availability.test.js` | 0.121 | 0.060 | 0.029 | 0.032 | 0 |
| 15 | `test/word-timing.test.js` | 0.123 | 0.074 | 0.017 | 0.032 | 0 |
| 16 | `test/compat-routing.test.js` | 0.367 | 0.147 | 0.189 | 0.031 | 0 |
| 17 | `test/asr-cooling-honest.test.js` | 0.204 | 0.093 | 0.082 | 0.029 | 0 |
| 18 | `test/catalog-retention.test.js` | 0.129 | 0.081 | 0.019 | 0.028 | 0 |
| 19 | `test/image-rank.test.js` | 0.081 | 0.026 | 0.027 | 0.028 | 0 |
| 20 | `test/model-gone.test.js` | 0.081 | 0.020 | 0.033 | 0.028 | 0 |

The largest gaps measure elapsed-minus-CPU, not verified idle sleep. The retained changes specifically remove redundant fixture wait overhead. The scaled slow-offer first-answer fixture deliberately exercises real elapsed limits, and the research fixture waits for a report; without an independently proven equivalent, their timing and expected consequences remain unchanged. Negative gaps are normal on multithreaded tests; do not sort by absolute value.

### First-pass nonzero exits

| File | Exit | Note |
|---|---:|---|
| `test/agent-effort.test.js` | -9 | SIGKILL observed under initial concurrent load; exact signal cause not established |
| `test/agent-files.test.js` | -9 | SIGKILL observed under initial concurrent load; exact signal cause not established |
| `test/app-access.test.js` | -9 | SIGKILL observed under initial concurrent load; exact signal cause not established |
| `test/batch-run.test.js` | -9 | SIGKILL observed under initial concurrent load; exact signal cause not established |
| `test/bench-learning.test.js` | -9 | SIGKILL observed under initial concurrent load; exact signal cause not established |
| `test/community-endpoints.test.js` | 1 | external-network fixture guard refused a request; not counted green |
| `test/memory-m5.test.js` | 1 | assertion under hermetic harness; network-dependent behavior not independently validated |
| `test/price-book.test.js` | 1 | default transport assertion failed under hermetic harness; no external request performed |
| `test/search-answer-write-retry.test.js` | 1 | baseline synthetic test failed; not counted green |
| `test/search-contents.test.js` | 1 | baseline synthetic test failed; not counted green |

### Separate retries

The [resource retry CSV](test-wait-timing-retries.csv) retains these distinct reruns; they do not replace the first-pass timings.

| File | Wall s | User s | System s | Exit |
|---|---:|---:|---:|---:|
| `test/agent-effort.test.js` | 11.354 | 17.116 | 4.751 | 0 |
| `test/agent-files.test.js` | 12.911 | 13.398 | 5.543 | 0 |
| `test/app-access.test.js` | 13.376 | 16.906 | 7.068 | 0 |
| `test/batch-run.test.js` | 46.449 | 58.649 | 16.480 | 0 |
| `test/bench-learning.test.js` | 19.513 | 21.551 | 6.421 | 0 |

### Additional shared-fixture smoke

These three unpaired candidate runs verify the original error, migration and cache outcomes. They ran concurrently with the baseline census and are not a wall-time comparison.

| File | Wall s | User s | System s | Exit |
|---|---:|---:|---:|---:|
| `test/db-close-errors.test.js` | 25.086 | 25.953 | 11.815 | 0 |
| `test/config-migration.test.js` | 10.271 | 11.461 | 4.585 | 0 |
| `test/cache.test.js` | 13.191 | 14.786 | 4.411 | 0 |

No candidate full-suite green claim is made. The paired changed tests, new helper regression and existing fixture-baseline test passed; the baseline failures and skips above remain visible. Neither production data nor external services were used.
