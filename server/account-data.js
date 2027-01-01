'use strict';
/**
 * Account export and deletion → AI (ADR-033; openvibe-sdk/account-data). What AI holds about a person:
 *
 * - their console and person sessions (Console sign-in and the AI chat), erased;
 * - the provider credentials they brought (server/credentials.js), including the keys they hold themselves (owner
 *   `self`, L36): the encrypted key, its hint, status and the budget, erased with them (the key itself is never
 *   exported, only its hint and health);
 * - their ai.me-preferences (server/person-preferences.js): how their runs route. Their own settings, so they go;
 * - their runs: the workflows AI ran for them (runs.on_behalf_of is their SubjectRef) and the requests, citations and
 *   private cache entries under them. Those are the person's own content, so they go with the account (ADR-033);
 * - their video analyses and transcripts of a Media object: exported only while Media still lets the run's viewer read
 *   it (asked just before each is written); one deleted or made private since keeps its steps, never its report;
 * - the free-allowance usage the allowance ledger counts (server/free-allowance.js) and the usage counters: kept,
 *   because the allowance and the spend must still reconcile across their period; their free speech lines
 *   (server/speech-free.js) are exported, and kept with no subject as the network's spend under its caps;
 * - their quota (their own limit) and the marker of what was last pushed to their modules: settings, they go;
 * - what runs as them in the background (search monitors and Find feeds, search batches, lists and research runs) and
 *   the Exchange webhooks those report to: their own work, exported and erased, so nothing is searched or sent as them;
 * - their batches: exported, and the rows kept for the loss budget; every prompt and answer is cleared, what still waits
 *   is cancelled (and let go in this process's memory), an answer that comes back later is never written onto them,
 *   and what the provider charged for it is still kept (server/batch/erased.js);
 * - a private GPU rent (own_endpoints): exported; on deletion it is stopped and its subject erased (0130 lets it be
 *   NULL), and the row stays for Billing to settle the seconds it ran;
 * - the route, template and workflow catalogues: the service's own, with created_by as the staff member's audit trail,
 *   and the audit log itself, which says what was done and by whom.
 *
 * Telemetry samples that name a person are covered by the SDK itself (telemetry.json, then subject NULL).
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');
const { removeOrphanFrames } = require('./video-analysis/store');
const { namesVideo } = require('./video-analysis/source');
const { eraseBatches } = require('./batch/erased');

const ledger = 'money records: the ledger must still balance and reconcile, and the books are kept as the billing policy requires';

// The runs AI made for the person: their SubjectRef sits in the JSON column on_behalf_of.
const PERSON_RUN = `on_behalf_of IS NOT NULL AND on_behalf_of::jsonb ->> 'type' = 'user' AND on_behalf_of::jsonb ->> 'id' = $1`;
const RUN_COLUMNS = 'id, workflow_key, workflow_version, template_key, template_version, route_key, status, model_key, provider_key, input, output, citations_count, error_code, error_detail, tokens_in, tokens_out, cost_usd, created_at, started_at, finished_at';

const TABLES = [
    { table: 'exchange_compat_presets', subject: 'owner', file: 'exchange-request-presets.json', columns: ['name', 'definition'], erase: 'delete' },
    { table: 'exchange_api_keys', subject: 'owner', file: 'exchange-keys.json', columns: ['id','name','prefix','monthly_cap_usd','allowed_models','created_at','revoked_at','expires_at'], erase: { keep: 'extraErase deletes key usage and cap rows before deleting keys' } },
    { table: 'exchange_key_requests', subject: 'owner', file: 'exchange-key-requests.json', columns: ['idempotency_key','request_hash','max_cost_usd'], erase: 'delete' },
    { table: 'exchange_supply_settings', subject: 'actor', file: null, erase: { keep: 'owner pricing decisions are the operator audit trail' } },
    // 12-11, "you start it, your Vibes pay": which services a person let spend their Vibes on AI, and the cap a run.
    { table: 'spend_consents', subject: 'subject', file: 'spend-consents.json', columns: ['service', 'task_cap_nano', 'created_at', 'updated_at'], order: 'service', erase: 'delete' },
    { table: 'spend_task_spend', subject: 'subject', file: 'spend-task-spend.json', columns: ['service', 'spent_nano', 'updated_at'], order: 'updated_at', erase: 'delete' },
    // 12-24: what a run the person's yes pays holds of their caps while it runs (server/spend-consents.js admit/settle).
    { table: 'spend_task_holds', subject: 'subject', file: 'spend-task-holds.json', columns: ['service', 'hold_nano', 'created_at'], order: 'created_at', erase: 'delete' },
    { table: 'console_sessions', subject: 'subject', file: 'console-sessions.json', columns: ['username', 'created_at', 'expires_at', 'revoked_at'], order: 'created_at' },
    { table: 'person_sessions', subject: 'subject', file: 'person-sessions.json', columns: ['username', 'display_name', 'created_at', 'expires_at', 'revoked_at'], order: 'created_at' },
    { table: 'subject_credentials', subject: 'subject', file: 'provider-credentials.json', order: 'updated_at',
        columns: ['owner', 'subject', 'provider', 'base_url', 'machine', 'key_hint', 'models', 'budget_usd_day', 'budget_tz', 'is_default', 'spend_key', 'status', 'checked_at', 'last_error', 'models_count', 'created_at', 'updated_at', 'last_used_at'] },
    // Session-cookie values are never exported; only the person's credential metadata and non-secret reader settings.
    { table: 'session_credentials', subject: 'subject', file: 'provider-session-credentials.json', order: 'created_at',
        columns: ['owner', 'subject', 'provider', 'label', 'created_at', 'last_used_at', 'expires_at', 'expired', 'settings_json'] },
    // L36 Y3: how the person's runs route (only_my_keys, free_first, the price ceiling and the defaults). Their own
    // settings, so they go with the account; the row holds no key.
    { table: 'ai_person_preferences', subject: 'subject', file: 'ai-preferences.json', columns: ['preferences', 'created_at', 'updated_at'], order: 'created_at' },
    // The person's saved model for each AI task (rich-content plan §1): their own setting, and the row holds a model
    // name and a source, never a key.
    { table: 'ai_task_choices', subject: 'subject', file: 'ai-task-choices.json', columns: ['task', 'choice', 'updated_at'], order: 'updated_at' },
    // L55 C3: the apps the person allowed to use their own key. Names only: no key, no hint, no material of any kind.
    { table: 'ai_key_grants', subject: 'subject', file: 'key-grants.json', columns: ['service', 'provider', 'created_at'], order: 'created_at' },
    // Memory M2a: the rows are deleted by owner here; the decrypted items are added by extraExport below. The text is
    // never exported sealed (it would be unreadable to the person) and the generic table export stays out of it.
    { table: 'memory_items', subject: 'owner', value: (usr) => `user:${usr}`, file: null, erase: 'delete' },
    { table: 'memory_profiles', subject: 'owner', value: (usr) => `user:${usr}`, file: null, erase: 'delete' },
    { table: 'memory_reads', subject: 'owner', value: (usr) => `user:${usr}`, file: null, erase: 'delete' },
    // The receipts of a reviewed import or a settled conflict: counts and ids for a retried request, never a text.
    { table: 'memory_receipts', subject: 'owner', value: (usr) => `user:${usr}`, file: null, erase: 'delete' },
    // The near pairs of notes the store's job found not to conflict: two ids and their times, never a text.
    { table: 'memory_pair_checks', subject: 'owner', value: (usr) => `user:${usr}`, file: null, erase: 'delete' },
    // Memory M3: import previews are drafts, never part of the person's export; they go with the account like the
    // notes they would become. The payload is sealed, and the row is never read by the account export.
    { table: 'memory_imports', subject: 'owner', value: (usr) => `user:${usr}`, file: null, erase: 'delete' },
    // Memory M5: a connected memory service's sealed key. It goes with the account and is never exported: the key is
    // not the person's data to read back, and its existence is shown on the Memory page instead.
    { table: 'memory_service_connections', subject: 'subject', file: null, erase: 'delete' },
    { table: 'free_allowance_usage', subject: 'subject', file: 'free-allowance.json', erase: { keep: ledger } },
    // D11 owner settings: the revisions are the service's configuration audit trail, kept like the catalogues.
    { table: 'config_snapshots', subject: 'created_by', file: null, erase: { keep: 'the configuration history is the service\'s; created_by is the operator audit trail' } },
    { table: 'routes', subject: 'created_by', file: null, erase: { keep: 'the route catalogue is the service\'s; created_by is the staff audit trail' } },
    { table: 'templates', subject: 'created_by', file: null, erase: { keep: 'the template catalogue is the service\'s; created_by is the staff audit trail' } },
    { table: 'workflows', subject: 'created_by', file: null, erase: { keep: 'the workflow catalogue is the service\'s; created_by is the staff audit trail' } },
    // Plan E5: the free allowance's daily counter (keyed `user:<subject>` or `device:<hash>`) and the accounts seen
    // on a device. Both are erased by extraErase below, which must see the device rows first to find the shared
    // counter; listing them here is what makes the guard (and the export count) know they exist.
    { table: 'abuse_daily_usage', subject: 'subject', value: (usr) => `user:${usr}`, file: null, erase: { keep: 'erased by extraErase after the device rows are read' } },
    { table: 'abuse_devices', subject: 'subject', file: null, erase: { keep: 'erased by extraErase after the shared counter is found' } },
    // A community endpoint (the design's SDK gap) is the person's own capacity: it goes in their export and is
    // removed when the account goes, so it stops receiving traffic too.
    { table: 'community_endpoint_offers', subject: 'owner_subject', file: 'community-endpoint-offers.json', order: 'created_at',
        columns: ['id', 'name', 'base_url', 'models', 'hours', 'concurrency', 'price_in', 'price_out', 'audience', 'group_id', 'created_at', 'updated_at'] },
    // What runs as the person in the background (owner_subject, their usr_ id; a project's prj_ rows are never theirs):
    // their search monitors and Find feeds, search batches, lists and research runs, and the Exchange webhooks those
    // and their usage report to. They are the person's own work, so they are exported and go with the account; the
    // runs, seen rows, things, items and deliveries under them go too (ON DELETE CASCADE), so nothing is searched or
    // sent as them afterwards. A webhook's signing secret and the key hold of a list or a research run never export.
    { table: 'search_monitors', subject: 'owner_subject', file: 'search-monitors.json', order: 'created_at', erase: 'delete',
        columns: ['id', 'name', 'search', 'feed', 'interval_s', 'max_cost_usd', 'status', 'next_run_at', 'last_run_at', 'last_error', 'runs', 'created_at', 'updated_at'] },
    { table: 'exchange_webhook_endpoints', subject: 'owner_subject', file: 'exchange-webhooks.json', order: 'created_at', erase: 'delete',
        columns: ['id', 'url', 'events', 'description', 'created_at', 'updated_at'] },
    { table: 'search_batches', subject: 'owner_subject', file: 'search-batches.json', order: 'created_at', erase: 'delete',
        columns: ['id', 'status', 'total', 'done_count', 'failed_count', 'cost_usd', 'max_cost_usd', 'created_at', 'updated_at', 'finished_at'] },
    { table: 'search_lists', subject: 'owner_subject', file: 'search-lists.json', order: 'created_at', erase: 'delete',
        columns: ['id', 'status', 'spec', 'candidates', 'verified', 'matched', 'cost_usd', 'max_cost_usd', 'error', 'created_at', 'updated_at', 'finished_at'] },
    { table: 'search_research', subject: 'owner_subject', file: 'search-research.json', order: 'created_at', erase: 'delete',
        columns: ['id', 'status', 'spec', 'output', 'rounds', 'cost_usd', 'max_cost_usd', 'error', 'created_at', 'updated_at', 'finished_at'] },
    // Your own endpoint (the Exchange remake, build order 7): a private GPU rent. It is the person's own
    // data while the account lives, so it goes in the export. On deletion the row is anonymized at once and
    // marked stopping, and the next reconciler pass gives the GPU back and lets Billing settle the seconds;
    // the money rows themselves are kept like the ledger.
    { table: 'own_endpoints', subject: 'subject', file: 'own-endpoints.json', order: 'created_at',
        columns: ['id', 'status', 'source', 'catalog_key', 'display_name', 'weights_repo', 'weights_file', 'lora_repo', 'lora_file',
            'idle_minutes', 'max_runtime_minutes', 'marketplace', 'price_per_hour', 'charged_nano', 'created_at', 'ready_at', 'stopped_at'],
        erase: { keep: 'the GPU rent and its Billing hold are money records; extraErase anonymizes them and stops the rent so Billing can settle' } },
    // Free speech (12-28, server/speech-free.js): each line read aloud for them, its characters and its estimate. The
    // network's own spend under its speech and provider caps, so on deletion the rows stay with no subject.
    { table: 'speech_free_holds', subject: 'subject', file: 'free-speech.json', columns: ['voice', 'day', 'chars', 'state', 'created_at'], order: 'created_at',
        erase: { keep: 'the network\'s spend under its speech and provider caps; extraErase removes the subject' } },
    // The person's own quota (server/quota.js): a limit that only means something while the account lives.
    { table: 'quotas', subject: 'scope_id', value: (usr) => `user:${usr}`, file: null },
    // What the person used, counted against their allowance: the spend ledger, kept.
    { table: 'usage_counters', subject: 'scope_id', value: (usr) => `user:${usr}`, file: null, erase: { keep: ledger } },
    // The audit trail of what was done (and by whom): kept, with the subject a tombstone.
    { table: 'audit_log', subject: 'actor', file: null, erase: { keep: 'the audit trail of what was done and by whom stays; the subject is a tombstone' } },
    // The marker of what was last pushed to the person's modules (server/user-modules.js): their own state.
    { table: 'ai_module_pushes', subject: 'subject_id', file: null },
    // What a person owns under owner_type 'user' (owner_id is then their usr_ id; an app's or a service's id never
    // is one): their saved Exchange presets, their deep dives and their video analyses. Their own content, like the
    // runs, so it is exported and goes with the account (ADR-033).
    { table: 'ai_presets', subject: 'owner_id', file: 'exchange-presets.json', columns: ['name', 'policy', 'created_at', 'updated_at'], order: 'name', erase: 'delete' },
    // Their batches are exported too, and the rows are kept: the owner's daily loss budget is the sum of what the
    // network absorbed on batch_items (server/batch/service.js), which go with the batch (ON DELETE CASCADE), so a
    // deletion would let the network absorb more than the budget that day. What the person asked and got back goes:
    // extraErase clears every prompt and answer, cancels what still waits and ends the provider-queue rows
    // (server/batch/erased.js). The runs that answered the prompts go with the runs above.
    { table: 'batches', subject: 'owner_id', file: 'batches.json', order: 'created_at',
        columns: ['id', 'project_id', 'status', 'items', 'discount', 'deadline_at', 'created_at', 'updated_at', 'finished_at'],
        erase: { keep: 'money records: the daily loss budget sums what the network absorbed on the batch\'s items; extraErase clears their prompts and answers' } },
    { table: 'deep_dives', subject: 'owner_id', file: 'deep-dives.json', order: 'created_at', erase: 'delete',
        columns: ['id', 'run_id', 'kind', 'status', 'question', 'depth', 'site_limit', 'price_usd', 'report', 'gaps', 'error_code', 'created_at', 'updated_at', 'finished_at'] },
    // A video analysis is exported by extraExport below (video-analyses.json), which asks Media about each video first.
    { table: 'video_analyses', subject: 'owner_id', file: null, erase: 'delete' },
    // The receipt of each answered request (server/exchange/receipts.js): what it cost and who paid, never the prompt
    // or the answer. The person reads theirs in the export; the row is a money record kept with the usage.
    { table: 'ai_receipts', subject: 'owner_id', file: 'receipts.json', columns: ['id', 'run_id', 'body', 'created_at'], order: 'created_at', erase: { keep: ledger } },
    // The owner settings (server/owner-config.js, server/choices, server/gpu/policy.js, the Setup page): the service's
    // own configuration, with updated_by as the operator audit trail, kept like the catalogues.
    ...['ai_category_defaults', 'ai_task_defaults', 'gpu_supply_policy', 'kind_spend_caps', 'owner_economy', 'owner_inference_rules',
        'owner_routing', 'provider_controls', 'provider_credits', 'provider_secrets', 'provider_spend_caps', 'task_kind_caps']
        .map((table) => ({ table, subject: 'updated_by', file: null, erase: { keep: 'the owner settings are the service\'s configuration; updated_by is the operator audit trail' } })),
];

const VIDEO_COLUMNS = 'id, run_id, status, media_id, depth, input, report, gaps, error_code, created_at, updated_at, finished_at';
// The runs whose output is what a Media object showed or said (server/runs.js MEDIA_VIEWER_WORKFLOWS).
const MEDIA_RUNS = new Set(['live.media.transcribe', 'video.analyze']);

/** A stored JSON input as an object ({} when it is none). */
function objectOf(input) {
    let v = input;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = null; } }
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}
/** The Media object a stored input names (or the row's own media_id column), or null. */
function mediaIdOf(input, column = null) {
    const id = objectOf(input).media_id != null ? objectOf(input).media_id : column;
    return id == null ? null : String(id);
}

/**
 * A video its person has since deleted or made private: the export asks Media now, as the run's verified viewer, just
 * before it writes each one, and leaves out what the video showed and said (the report, with its frames, transcript
 * and summary). Only Media's "no" withholds; a failure throws, so the export event is retried and never sent with an
 * analysis Media was not asked about.
 */
async function readableFor(check, id) {
    if (typeof check !== 'function') throw new Error('account-data: Media access cannot be checked here, so a Media analysis cannot be exported');
    return await check(id) === true;
}

/** The runs AI made for the person, with their input and their answer, and their video analyses. */
async function extraExport(db, subject, { rowLimit = 5000, runs = null } = {}) {
    const limit = Math.max(1, Number(rowLimit) || 5000);
    const own = await db.many(`SELECT ${RUN_COLUMNS} FROM runs WHERE ${PERSON_RUN} ORDER BY created_at DESC LIMIT 5000`, [subject]);
    // Every Media run is asked about, not only one whose stored input still names its object: history: false clears
    // the input, and runs.outputReadable finds the object (or, finding nothing to ask about, withholds the output).
    for (const run of own) {
        if (!MEDIA_RUNS.has(run.workflow_key)) continue;
        if (!await readableFor(runs && runs.outputReadable, run.id)) Object.assign(run, { output: null, withheld: true });
    }
    const usage = await db.many('SELECT u.day,u.model,u.tokens_in,u.tokens_out,u.cost_usd,u.status FROM exchange_key_usage u JOIN exchange_api_keys k ON k.id=u.key_id WHERE k.owner=$1 ORDER BY u.day DESC LIMIT 5000', [subject]);
    const videos = await db.many(`SELECT ${VIDEO_COLUMNS} FROM video_analyses WHERE owner_id = $1 ORDER BY created_at DESC, id DESC LIMIT ${limit + 1}`, [subject]);
    const cut = videos.length > limit;
    const analyses = [];
    for (const va of videos.slice(0, limit)) {
        const mediaId = mediaIdOf(va.input, va.media_id);
        let readable = true;
        // A video named by attachment or Media URL is asked about too: Media says whether it still serves it.
        if (mediaId != null || namesVideo(objectOf(va.input))) {
            const input = { ...objectOf(va.input), ...(mediaId != null ? { media_id: mediaId } : {}) };
            readable = await readableFor(runs && runs.videoAnalysisReadable && ((id) => runs.videoAnalysisReadable(id, input)), va.id);
        }
        analyses.push(readable ? { ...va, withheld: false } : { ...va, report: null, withheld: true });
    }
    return [
        ...(own.length ? [{ name: 'runs.json', content: own }] : []),
        { name: 'exchange-key-usage.json', content: usage },
        ...(analyses.length ? [{ name: 'video-analyses.json', content: analyses, ...(cut ? { truncated: true } : {}) }] : []),
    ];
}

/**
 * The person's runs go, with the rows that hang under them (the requests, the citations, the cached answers, the
 * advisor uses and video analyses), and the keyframes on disk of their video analyses.
 * runs: this process's run service, so a batch-class run of theirs that waits here for a provider answer is let go.
 */
async function extraErase(t, subjects, counts, { runs = null, videoDir = null, log = console } = {}) {
    for (const table of ['exchange_key_usage','exchange_key_months']) counts.add(counts.erased, table, await t.exec(`DELETE FROM ${table} WHERE key_id IN (SELECT id FROM exchange_api_keys WHERE owner = ANY($1::text[]))`, [subjects]));
    counts.add(counts.erased, 'exchange_api_keys', await t.exec('DELETE FROM exchange_api_keys WHERE owner = ANY($1::text[])', [subjects]));
    // A private GPU rent is stopped and anonymized now; its Billing hold and money stay until the reconciler
    // gives the instance back and settles the seconds (the table's erase is a keep for that reason). The subject
    // may be NULL since migration 0130; the reconciler stops such a rent as the service (server/gpu/endpoints.js).
    counts.add(counts.erased, 'own_endpoints', await t.exec(`UPDATE own_endpoints
        SET status = CASE WHEN status IN ('requested','starting','running','stopping') THEN 'stopping' ELSE status END,
            subject = NULL, display_name = 'deleted endpoint', weights_repo = NULL, weights_file = NULL,
            lora_repo = NULL, lora_file = NULL, url = NULL, updated_at = now()
        WHERE subject = ANY($1::text[])`, [subjects]));
    counts.add(counts.erased, 'speech_free_holds', await t.exec('UPDATE speech_free_holds SET subject = NULL WHERE subject = ANY($1::text[])', [subjects]));
    // Plan E5: the free-tier counters. A shared device counter is kept while another account still uses the device;
    // when this person was the last one, the device counter and its velocity bucket go too.
    const hashes = (await t.many('SELECT DISTINCT device_hash FROM abuse_devices WHERE subject = ANY($1::text[])', [subjects])).map((r) => r.device_hash);
    counts.add(counts.erased, 'abuse_devices', await t.exec('DELETE FROM abuse_devices WHERE subject = ANY($1::text[])', [subjects]));
    counts.add(counts.erased, 'abuse_daily_usage', await t.exec('DELETE FROM abuse_daily_usage WHERE subject = ANY($1::text[])', [subjects.map((s) => `user:${s}`)]));
    for (const hash of hashes) {
        const left = Number(await t.value('SELECT COUNT(*)::int FROM abuse_devices WHERE device_hash = $1', [hash])) || 0;
        if (left) continue;
        counts.add(counts.erased, 'abuse_daily_usage', await t.exec('DELETE FROM abuse_daily_usage WHERE subject = $1', [`device:${hash}`]));
        counts.add(counts.erased, 'abuse_velocity', await t.exec("DELETE FROM abuse_velocity WHERE kind = 'device' AND key_hash = $1", [hash]));
    }
    // Their runs are locked for the rest of the erase: a batch-class run's prompt is queued for the provider only while
    // its run is there (server/batch/batcher.js enqueueRun), so it is either queued before this looks at the queue, or
    // never.
    const ids = (await t.many(`SELECT id FROM runs WHERE on_behalf_of IS NOT NULL AND on_behalf_of::jsonb ->> 'type' = 'user' AND on_behalf_of::jsonb ->> 'id' = ANY($1::text[]) FOR UPDATE`, [subjects])).map((r) => r.id);
    // Memory M5: the store's share rows. The person's own store goes, their memberships and requests go, and a
    // transfer with them on either side goes. The append-only log stays as a tombstone, like every other audit row.
    const forms = subjects.map((s) => JSON.stringify({ type: 'user', id: s }));
    const members = await t.exec('DELETE FROM share_members WHERE subject = ANY($1::jsonb[])', [forms]);
    const requests = await t.exec('DELETE FROM share_access_requests WHERE subject = ANY($1::jsonb[])', [forms]);
    const owned = await t.exec("DELETE FROM shares WHERE service = 'ai' AND kind = 'memory-store' AND owner_subject = ANY($1::jsonb[])", [forms]);
    const transfers = await t.exec("DELETE FROM share_transfers WHERE service = 'ai' AND kind = 'memory-store' AND (from_subject = ANY($1::jsonb[]) OR to_subject = ANY($1::jsonb[]))", [forms]);
    if (Number(members) || Number(requests) || Number(owned) || Number(transfers)) {
        counts.add(counts.erased, 'share_rows', Number(members) + Number(requests) + Number(owned) + Number(transfers));
    }
    // Their batches stay as money records, without a prompt or an answer; what still waits is cancelled.
    await eraseBatches(t, subjects, ids, counts, { runs });
    if (ids.length) {
        counts.add(counts.erased, 'requests', await t.exec('DELETE FROM requests WHERE run_id = ANY($1::text[])', [ids]));
        counts.add(counts.erased, 'citations', await t.exec('DELETE FROM citations WHERE run_id = ANY($1::text[])', [ids]));
        counts.add(counts.erased, 'cache_entries', await t.exec('DELETE FROM cache_entries WHERE run_id = ANY($1::text[])', [ids]));
        // The advisor uses on their runs, and a video analysis of one of their runs that a service started for them
        // (owner_id may then name no one; the table map above already erased those owned by owner_id).
        counts.add(counts.erased, 'run_advisor_uses', await t.exec('DELETE FROM run_advisor_uses WHERE run_id = ANY($1::text[]) OR advice_run_id = ANY($1::text[])', [ids]));
        counts.add(counts.erased, 'video_analyses', await t.exec('DELETE FROM video_analyses WHERE run_id = ANY($1::text[])', [ids]));
        counts.add(counts.erased, 'runs', await t.exec('DELETE FROM runs WHERE id = ANY($1::text[])', [ids]));
    }
    // The keyframe JPEGs of every analysis erased above go from the work directory now (any other analysis whose row
    // is gone loses its folder too, so the folders are not counted as hers). The transaction sees its own deletes;
    // should it roll back, the erase is delivered again and the rows go then. A frame written by an analysis still
    // running for her lands in a folder with no row, which the next prune (runs.prune) removes.
    if (videoDir) await removeOrphanFrames(t, videoDir, log);
}

function create({ db, log = console, memory = null, runs = null, config = null } = {}) {
    const videoDir = config && config.videoAnalysis ? config.videoAnalysis.workDir : null;
    // Memory text is sealed; the person's own export gets it decrypted from the module that holds the key. Without the
    // key the rest of the account data still exports, and the memory file says it is unavailable (never any text).
    const exportAll = async (handle, subject, opts = {}) => {
        const files = await extraExport(handle, subject, { ...opts, runs });
        if (!memory) return files;
        try { files.push(...(await memory.exportFor(subject))); }
        catch (err) { log.warn(`[account-data] memory export unavailable: ${err.code || err.message}`); files.push({ name: 'memory-items.json', content: { unavailable: 'AI_MEMORY_KEY is not configured on this service' } }); }
        return files;
    };
    const eraseAll = (t, subjects, counts) => extraErase(t, subjects, counts, { runs, videoDir, log });
    return createAccountData({ db, service: 'ai', tables: TABLES, extraExport: exportAll, extraErase: eraseAll, log });
}

// The sharing system's own tables carry a person as a jsonb subject (a member, an access request), which the table
// map cannot express; they are erased in extraErase above, with the rest of the person's rows.
const EXEMPT = {
    share_members: 'the sharing system own member rows: the subject is a jsonb subject, so they are erased in extraErase',
    share_access_requests: 'the sharing system own access requests: the subject is a jsonb subject, so they are erased in extraErase',
    // Columns the SDK's guard reads as a person (openvibe-sdk 0.249.0 checks every person column of a table) that
    // name none here.
    'subject_credentials.owner': 'the project, app or `self` the key is stored under, never a person; the row goes with its subject',
    'session_credentials.owner': 'the project, app or `self` the cookie is stored under, never a person; the row goes with its subject',
    'templates.owner': 'the product that owns the prompt\'s meaning (ai, blog, chat, network), never a person',
    'community_endpoint_offers.created_by': 'the caller that registered the offer: its owner themselves or their project\'s app (server/api/seller.js), so the row goes with owner_subject',
    'citations.author': 'the byline of the cited source as published, never an OpenVibe account; a person\'s citations go with their runs in extraErase',
    'budget_credit_balances.account_id': 'the provider billing account (an OpenAI or Anthropic organisation from the config), never a person',
    'budget_credit_attempts.account_id': 'the provider billing account (an OpenAI or Anthropic organisation from the config), never a person',
};

module.exports = { create, TABLES, TOPICS, EXEMPT, extraExport, extraErase };
