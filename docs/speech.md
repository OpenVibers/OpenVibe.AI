## Speech on OpenVibe.AI (M26, the shared speech system)

One speech system for the whole network, keyed by Media object: every media type (Live VODs and
clips, video and MediaHub uploads, attachments) goes through the same routes, voices, caps and
caches. The speech map (M23) is the guide; steps 3-7 landed 12-17.

### Routes

| route | what | notes |
|---|---|---|
| `POST /v1/audio/speech` | text to speech (OpenAI shape) | Chat TTS lives here now: one route, the same voices and limits for every caller. `style` is `plain` (the default: a Gemini voice reads the line evenly and calmly, exactly the words) or `expressive` (it acts the line out); other voices ignore it, anything else is 422 (docs/provider-adapters.md). Voice ids are the providers' own (`server/providers/speech.js`); a person's own cloud voice travels as an `on_behalf_of` SubjectRef, hanging off the caller's token, never a raw key. A voice on the person's own computer is `machine:<voice>` with `model` its speech model (plan 141, off unless `AI_MACHINE_VOICES=1`): only for the person's own token or OpenVibe.Network's Frame naming them, 1 to 1000 characters at a speed of 0.5 to 2; it goes through OpenVibe.Bot as the person to a machine of theirs that is on, lets their AI use it and lists the voice and the model (bot.command@1 1.2.0, Link ai 0.7.0). No run, no price, no receipt; the words are not kept; a miss is an error, never an OpenVibe voice. |
| `POST /v1/audio/transcriptions` | speech to text (OpenAI shape) | through the `ai.transcribe` workflow (`live.stt` route); the audio is never kept. |
| `POST /v1/audio/transcribe` | speech to text by Media object | `{ object_id, lang?, words?, start_sec?, seconds?, low_power? }` (seconds is a whole 1–36000 bound): Media confirms the requester (the verified person when the call runs for one, else nobody) may read the object through its generic verified object-access contract before any run, and again at processing time; the verified viewer stays separate from billing attribution. The run stores only the stable Media `media_id`; a fresh signed bytes URL is resolved at processing time and passed to `live.media.transcribe` (same cache as Live's ranges, physical times in the object's own seconds). Returns `object_id`, `lang`, detected `language`, `text`, `segments` (each with optional `words: [{start,end,text}]` when `words: true`) and `run_id`. The transcript is not stored as a shared track. |
| `POST /v1/audio/descriptions` | audio descriptions for one object | grounded sound cues from classifier events the caller supplies (YAMNet tags shaped by `server/providers/descriptions.js` — no model, no invention), plus scene lines fitted into silences. With `consent: true` a model rewrites the scene notes (`ai.describe`); without it they pass through as written. Any scene note describing sex acts or pornography removes every scene cue — the platform line, as on Live. |
| `POST /v1/audio/translate` | caption translation per language | caller segments (`{from, to, text, speaker?}`) chunked into `ai.translate` runs; same-language is a passthrough with no runs. Cached per object and language; unchanged chunks are free on retry. |
| `POST /v1/audio/captions` | read a stored track back | the last completed descriptions (`kind: 'descriptions'`) or translated captions (`kind: 'captions'`) for an object and language, stored by the two routes above (`audio_tracks`). Nothing stored answers `found: false` with empty tracks — never an invented one. OpenVibe.Media's transcript translations hop calls this route with its dedicated Media caption-read grant (`svc:media`, single `ai.run.read` capability, single `media.captions` namespace; ordinary AI readers refuse that namespace) for stored translated captions (`kind: 'captions'`), the exact object id in `X-OV-Media-Authorized-Object`, and the verified viewer (when one exists) in `X-OV-Viewer-Subject`; only that exact internal read contract bypasses the Media access callback, because Media has already authorised and revalidated the requested object. Missing or mismatched proof gets no track; descriptions, another capability/namespace, another service or a malformed viewer never bypass this grant (descriptions keep the ordinary Media check). |

Language is pinned per stream or per object where the caller knows it (Live's transcribe lane
pins the channel's language and falls back to whisper large-v3-turbo; new GPU models come later
from MiniMax's X7 benchmark).

### Auth, caps and consent

Exactly as `/v1/audio/speech`: a first-party service token holding `ai.run.create`, or an app
token holding `ai.app.run` (its project pays, attributed to the project). A person runs only for
themselves. Descriptions' model rewrite and translation spend the caller's allowance through the
usual run machinery — caps, receipts and metering apply unchanged.

### SDK and agents

`openvibe-sdk/speech` (`createSpeechClient`, also `client.speech` on the root client):
`transcribe`, `tts`, `captions`, `describe`, `translate`, plus the five MCP tool descriptors and
`mcpCall` dispatch by MCP name. OpenVibe.AI serves no `/mcp` endpoint yet, so `mcpCall` answers
from the same direct routes today; the descriptors are ready for a server that mounts them.
