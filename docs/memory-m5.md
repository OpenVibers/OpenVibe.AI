# Memory M5: services, sharing and the portable file

This is the fifth stage of the Memory plan (`../../OpenVibe_Memory_Plan_2026-10-30.md`). M1–M4 are the Link readers,
the store, the cloud imports, the write-back and the agent API. M5 adds three things to the same store:

- the memory-service adapters (mem0, Letta, Zep) with the person's own key;
- team sharing of a memory store, through `openvibe-sdk/share`;
- the one portable JSON file, with an export and an import that round-trip.

Nothing here changes how an item is sealed: `AI_MEMORY_KEY`, AES-256-GCM, the AAD `memory|<owner>|<id>|<scope>`, and
the same redaction on both ends.

## The memory services

| id | What it reads | Request |
|---|---|---|
| `mem0` | the user's memories on the mem0 Platform | `GET <base>/v1/memories/?page=&page_size=`, `Authorization: Token <key>` |
| `letta` | each agent's core-memory blocks and archival passages | `GET <base>/v1/agents/`, `/v1/agents/{id}/core-memory/blocks`, `/v1/agents/{id}/archival-memory`, `Authorization: Bearer <key>` |
| `zep` | each user's session memory | `GET <base>/users`, `/users/{id}/sessions`, `/users/{id}/sessions/{id}/memory`, `Authorization: Api-Key <key>`; the default base is `https://api.getzep.com/api/v2` |

The endpoints are documented by the services: [mem0](https://docs.mem0.ai/api-reference/memory/get-memories),
[Letta](https://docs.letta.com/api-reference/agents) and [Zep](https://help.getzep.com/api-reference). A self-hosted
Letta or Zep names its own `base_url`. It is judged on save and again at every sync: https only, port 443 or 8443,
no credentials in the URL, no IP literal, no internal name, and its DNS answer must be public. The transport uses
`openvibe-shared/egress`'s safe lookup inside the connection (`server/memory/services/transport.js`), follows no
redirect, caps an answer at 1 MB and times out at 15 s. A refused base never sees the person's key.

### The key

`PUT /api/v1/memory/services/:provider { key, base_url?, account? }` stores the key in
`memory_service_connections.key_enc`, sealed exactly like a BYO provider key (`server/credentials.js`):
AES-256-GCM with `AI_CREDENTIALS_KEY`, the envelope `v1:<iv>:<tag>:<body>`, the AAD
`memory-service|<subject>|<provider>`, so a row moved to another person or provider does not decrypt.

- The key is never returned. `GET /api/v1/memory/services` answers the last four characters (`hint`), the service's
  health, the last sync time and its count.
- The key is never put in a URL, a log line, an error, a span or an event. An adapter's refusal is a status and a
  fixed sentence; the tests assert that the key does not appear in the answer, the logs or the ciphertext.
- `PUT` tests the key by reading one page, and keeps the connection with `status: failing` and a short `last_error`
  when the service refuses it, so the person can fix the key or the address without losing the form.
- `DELETE` removes the row. The account deletion removes it too (`server/account-data.js`).

### Sync

`POST /api/v1/memory/services/:provider/sync` opens the key for one call, reads at most 1,000 records, drops an item
that is only a secret, and hands the rest to the store's own batch. The batch redacts each item again, seals it under
the person, and dedupes by its text MAC. A sync never overwrites an item: a note that says the same thing as one
already there is merged into that item, with the service added to its sources. The answer is counts only (`found`,
`imported`, `deduped`, `skipped`), never text.

A **reviewed sync** writes only what the person ticked in a discovery: `POST …/sync { "keep": [0, 3], "discovery_hash":
"…" }`, with the `index` of each ticked note and the source's `discovery_hash` from the same discovery.

- The sync reads the service again and hashes the notes a discovery would show (the first 200, redacted, in order).
  If that is not the hash the person saw, nothing is written: 409 `memory.discovery_changed`. Discover again, then
  choose.
- `keep` without the hash, the hash without `keep`, or an index that is not a whole number from 0 to 199 is refused with
  422 before the service is read. A malformed choice never falls back to syncing everything. An index past the notes
  shown is refused with 422 and writes nothing.
- The body must be one JSON object with no field but `keep` and `discovery_hash`. A list, or any other field, is
  refused with 422; a body that is not `application/json` (plain text, a form) with 415. Both come before the service is
  read, so a choice in the wrong shape never syncs every note.
- Sent twice, the second answer dedupes: the note is stored once. `keep: []` writes nothing.
- With no body, or `{}`, a sync writes every note, as before (OpenVibe.Codes' *Sync now* sends `{}`).
- A service disconnected while a sync reads it gets nothing more written, reviewed or not: 409
  `memory.service_disconnected`. Connected again with another key or host during the sync counts as disconnected:
  the notes came with the key the person took back, and the new connection is not marked as synced.

### Discovery

`GET /api/v1/memory/discover?sources=mem0,zep` shows what the named services hold before any sync. It is read-only and
opt-in per source:

- Only the services named in `sources` are read. Naming none is refused with 422 `memory.sources_required`, and an
  unknown name with 404, before any service is called. A connected service that is not named is not read.
- Nothing is written: no item, no sync time, and not the connection's health. A sync stays a separate, explicit step.
- Each source answers `found`, `new`, `same` (the store already holds that text), `skipped` (only a secret) and up to
  200 redacted notes, each with its `index` and `change`, and a `discovery_hash` of exactly those notes. A source that is not connected answers `not_connected`; one that fails
  answers `failed` with a fixed sentence. Neither stops the other sources.
- The person's own token only; a service token gets 403. The key is opened for the one read, as in a sync.

## Team sharing

`server/memory/sharing.js` wires `openvibe-sdk/share` with one resource per person: service `ai`, kind
`memory-store`, id the owner's `usr_…`. The store is `private` until its owner changes it; the four audiences are the
library's (`public`, `link`, `people`, `private`), and a team uses `people` with named members. The share settings and
the notes are separate: `GET /api/v1/memory/stores/:owner` calls `canView` first and returns only active notes; a
person who is not a member gets `memory.not_found` and never a count or a title.

- The uniform routes live at `/api/v1/memory-store/:id/share`; the owner's first GET registers the private row.
- `GET /api/v1/memory/shared` lists the stores shared with the person, with ids and access only.
- A read by a member is not an agent read and is not written to `memory_reads`; the read log is for agents.
- Network supplies the exact-name lookup and the notification push; Events receives the five `share.*` envelopes.
  When the deployment has no Network client secret or Events URL, the sharing routes answer 503
  `memory.sharing_unavailable` and the rest of the store keeps working.
- `openvibe-sdk/share` refuses a locked item that would be public. Memory does not use a content lock in M5.

Codes renders the sheet and the gate from openvibe-shared `4.123.0`'s markup (`[data-ov-share-sheet]`,
`[data-ov-share-gate]`); there is no inline script. Its `/api/v1/memory-store/...` routes are a thin proxy that
forwards the person's token, the method, the body and `If-Match` to AI, and keeps AI's `ETag` and
`Cache-Control: private, no-store`.

## The one portable file

`ai.memory-export@1` (Contracts) is the only file format:

```json
{
  "format": "openvibe.memory-export@1",
  "version": 1,
  "exported_at": "2026-11-07T09:30:00.000Z",
  "items": [
    {
      "text": "Prefers short answers.",
      "kind": "preference",
      "scope": "user",
      "source": "claude-code",
      "source_ref": { "path": ".claude/CLAUDE.md", "heading": "Style" },
      "status": "active",
      "confidence": 1,
      "seen_at": "2026-11-01T10:00:00.000Z",
      "created_at": "2026-10-30T10:00:00.000Z"
    }
  ]
}
```

- `GET /api/v1/memory/export[?scope=][&source=]` writes it, decrypted for the person's own token, at most 10,000
  items: everything, one project (`scope=project:<slug>`), one source, or one source in one project.
- `POST /api/v1/memory/import` reads the same document. It reads `format`, `version` and `items`; `exported_at` is
  informational. Each item is redacted again, a secret-only item is skipped, and a `conflict` item is imported as a
  suggestion because its pair did not travel. The store's own dedupe then merges a text that is already there.
- There is deliberately no `id`, `owner`, `merged_into`, `conflict_with` or profile. A file can be imported into
  another account without carrying anyone's identity, and a profile is derived from the notes and rebuilt.
- The round trip is proved in `test/memory-m5.test.js`: export A's store, import it as B, and compare text, kind,
  scope and source; importing the same file again changes nothing.
- The Link writes and reads the same file (`openvibe-link memory export|import`); Codes offers a download and an
  import form. The format is the contract, not either client.

### Review before it is written (plan item 240)

A file from another tool can disagree with what the person already keeps, so the write can be reviewed first:

1. `POST /api/v1/memory/import:preview` takes the same file and writes nothing. Each item comes back with its
   `index` and one `change`: `new`; `same` (that text is already in that scope); `conflict` (one source,
   `source_ref.path` and `source_ref.heading` would hold more than one text: the store holds a different one,
   shown in `existing` and every one in `stored`, or the file itself offers other texts for it, whose indexes are in
   `alternatives`); or `skip` (empty, or only a secret, whose text is not returned). The answer has `counts`, a
   `file_hash` and a `store_revision`. The comparison has no row cap: it reads every row of the file's scopes that
   holds one of the file's texts and every row whose own source said something at one of the file's places. The
   revision covers what the person is shown (each item's change, `existing`, `stored` with kind and status, and
   `alternatives`) and the current state of every row that depends on (id, scope, kind, text MAC, status, sources,
   place, links and last change).
2. `POST /api/v1/memory/import` with `keep: [indexes]`, that `file_hash` and that `store_revision` beside the
   file's own fields writes only the ticked items. Any one of the three makes the import a reviewed one, and then all
   three are required: a different file, or a `keep` without the hash, is refused with 409 `memory.file_changed`; a
   hash and revision without `keep` with 422; a store that moved since the preview (an item edited, re-kinded,
   deleted, merged or settled), or an approval sent by another account than the one that saw the preview, is refused
   with 409 `memory.store_changed`. Either way nothing is written, so what is
   written is what the person approved, against the store as it is. The answer adds `left` (not ticked) and
   `conflicts`. Its receipt is written in the same transaction (`memory_receipts`, counts only, kept seven days and then removed by the store's job): the
   same approval sent again after it committed (the answer was lost) gets it back with `replayed: true`, and nothing
   is written twice. A store that is back exactly where the approval saw it runs the approval again.
3. The whole file is written in one transaction, together with the conflict marks: a failure anywhere writes
   nothing, and the same request can be sent again with the same preview.
4. Kept items that conflict (with what the store holds for the same source, file and heading, or with each other)
   are marked as one conflict. None reaches an agent until the person settles it
   (`POST /api/v1/memory/items/:id/settle { keep }`): the kept item becomes active and every other item of that
   conflict is archived (`archived_ids`), so none is left marked against an item that was already settled. Both
   items must be marked `conflict` and belong to the same conflict when the settle runs (read in its transaction):
   a settle sent after the store moved is refused with 409 `memory.not_conflict` and changes no other conflict; the
   same settle sent again after it committed gets its receipt (`replayed: true`). Deleting an item of a conflict
   leaves the rest one conflict that can still be settled; a single item left becomes a suggestion. A profile of that
   scope is dropped when an item is marked.
5. The same text from two places is two provenances. A repeat at the same place (the same `source_ref`, or none on
   both sides) is found by a targeted lookup and adds its source; the same words at another place get a row of their
   own, archived into the text's note the way a merge leaves it. An agent still sees one note, an export by source
   writes each source's own place, and a later file from that place is compared with what was said there. The
   export writes the notes an agent sees before the archived rows, so the file imports back with the note active and
   the other place attached to it. Deleting the note (`DELETE /api/v1/memory/items/:id`) deletes those copies of its
   words with it.

Without `keep`, the import works as before (now in one transaction), so the Link's `memory import` is unchanged.

`GET /api/v1/memory/export?source=` takes the notes that source holds in its own words and writes them under that
source. A note that another source only reached through a merge is not attributed to it; the archived row that
keeps the source's own words is.

`DELETE /api/v1/memory/items` takes `source=`, `scope=` or both (naming neither is refused), so one project or one
tool's notes can be removed without touching the rest. A source is taken out of what it said, never out of what
another source said too: a note that another source also holds in its own words stays, with that source removed
(`unlinked`); only a note no other source holds is `deleted`; a note that was merged into a deleted one keeps its own
words and comes back (`restored`) in its own scope (a note whose winner was moved to another scope is not changed by
a delete that names that other scope; a delete that names no scope brings it back). The profile of every scope that changed is dropped in the same transaction.
Naming a note's own source (`PATCH source`) replaces its own source, so an export or delete by the old one no longer
finds it.

A profile is stored only if the notes it was built from are still the notes of that scope when it is written (checked
in the same serializable transaction): a build that started before a delete, edit or settle is done again from the
notes as they are now, and never puts a removed note back into the cache. The tests are in
`test/memory-portable-review.test.js` (the `matrix:` cases cover the revision, provenance, conflict, retry and cache
rules).

## Tests

- `test/memory-m5.test.js`: the three adapters against local stubs of their HTTP APIs (auth headers, pagination and
  mapping), the sealed key (no plaintext in the row, the answers or the logs), the portable round trip, and a shared
  store that only its members can read, with `Cache-Control: no-store` on every answer.
- `test/memory.test.js` and `test/account-data.test.js`: the M1–M4 rules still hold, the account export is unchanged
  (a service key is never exported), and the share tables are erased with the person.
