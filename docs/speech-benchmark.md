# Speech engine benchmark

Plan-media-brain item 161: benchmark live and batch speech engines on representative streams and
validate accuracy, cost and production availability. This page is the record format and the
results so far; `server/speech-benchmark.js` and `bin/speech-benchmark.js` are the harness.

## What it measures

OpenVibe.AI serves speech to text through the OpenAI-compatible `POST /v1/audio/transcriptions`
route (`ai.transcribe` workflow, route `live.stt`; see `server/api/compat-extra.js`). The
benchmark sends the same recordings to engines in two modes:

- **batch**: the whole recording in one call (VODs, uploads, after-stream retranscription);
- **live**: the recording split into WAV chunks sent one after another (`--chunk_seconds`,
  default 10 s), the way a streamer's live captions arrive.

For each engine the harness reports, from its own observations only:

| Measure | How it is computed | When absent |
|---|---|---|
| Availability | succeeded calls / attempts | `null` with no attempts; failures never fabricate a transcript |
| Accuracy | corpus word error rate (normalized words, Levenshtein errors / reference words) over successful samples with a reference transcript | `null` without a reference or a successful sample |
| Latency | p50 and p95 of successful call latency in milliseconds | `null` with no success |
| Cost | USD per audio hour of successful calls that reported a run cost (`x_openvibe.cost_usd`) and a duration | `null` when no cost was reported; never a guessed price |
| Synthetic | count of successes answered by the deterministic stub provider (`x_openvibe.synthetic`) | — |

The harness also bounds every list and buffer: at most 20 engines, 200 samples, 5,000 words per
comparison, 3 MB per audio file (AI's transcription input cap) and 600 s per live chunk. The
Bearer token is read from `--token` or `AI_BENCH_TOKEN` and is never printed or written into the
record.

## Running it

```bash
node bin/speech-benchmark.js --corpus corpus.json --ai-url https://ai.openvibe.services --token "$AI_BENCH_TOKEN"
node bin/speech-benchmark.js --corpus corpus.json --ai-url http://127.0.0.1:4100 --out record.json
node bin/speech-benchmark.js --corpus corpus.json --dry-run     # validate without calling anything
```

`corpus.json` (audio paths relative to the corpus file; `reference` is the human transcript for
accuracy, `seconds` or `audio_ms` the recording length for cost per hour):

```json
{
  "engines": [
    { "id": "whisper-batch-en", "mode": "batch", "model": "whisper-1", "language": "en" },
    { "id": "parakeet-live-en", "mode": "live", "model": "whisper-1", "language": "en", "chunk_seconds": 10 }
  ],
  "samples": [
    { "id": "stream-a-00:00-00:10", "audio": "audio/stream-a-0000.wav", "reference": "the words spoken", "seconds": 10 }
  ]
}
```

Use real stream recordings with human-checked reference transcripts for a production benchmark, not
TTS clips of the reference itself. `--dry-run` prints the validated engines and samples first.

## Recorded runs

### 2026-12-19 — harness self-check (deterministic stub provider, not a model measurement)

Run on this workstation against a local boot of OpenVibe.AI with its keyless deterministic stub
provider (`synthetic: 1` on every answer), one 2.0 s 8 kHz mono WAV fixture with the reference
`hello world` (batch: one call; live: `chunk_seconds: 1`, two calls):

| Engine | Mode | Availability | WER | Latency p50 | Cost / audio hour | Synthetic |
|---|---|---|---|---|---|---|
| stub-batch-en | batch | 1.0 (1/1) | 12.0 (24 errors / 2 words) | 329 ms | $0 | 1 |
| stub-live-en | live | 1.0 (1/1) | 24.0 (48 errors / 2 words) | 247 ms | $0 | 1 |

This run proves the harness end to end: it records a success, computes WER against the reference,
times the call, reads the run's reported cost and marks synthetic output. It says nothing about a
real speech model's accuracy — the stub invents fixed synthetic sentences regardless of audio.

The stub harness tests (`test/speech-benchmark.test.js`) also verify the empty/failure rules: a
refused call counts against availability and leaves accuracy and cost `null`, never zero.

### Production engines still to measure

No keyed speech provider or whisper.cpp/Parakeet model was available on the workstation for this
record. The same CLI measures them when pointed at a deployment with keys: the hosted `live.stt`
providers (Deepgram Nova-3, per `server/providers/deepgram.js`; Google/Gemini where registered),
and the local whisper.cpp/Parakeet engines OpenVibe.Live runs (`server/ai/transcribe.js`). Record
the corpus (stream names, durations, languages, reference author) and the harness JSON here with
`--out`, and keep the result file in the same commit. Media's transcript pipeline record is in
`OpenVibe.Media/docs/media-transcripts.md` ("Benchmarking").
