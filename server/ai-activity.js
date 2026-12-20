'use strict';
/**
 * ai.activity producer (plan-ai-activity-1217, step 3): counts-only public AI work.
 *
 * OpenVibe.AI queues one ai.activity event (kind ai_run, site ai, actor null) only for a
 * succeeded, non-synthetic run of a workflow that writes public OpenVibe content and whose
 * caller is the first-party service that owns it. Private work (direct chat, transcription,
 * drafts, personal summaries and any other workflow) never emits, even as a count. The
 * payload carries no prompt, output, model or run metadata: counts only, at the UTC minute.
 */
const SITE = 'ai';
const KIND = 'ai_run';

// Public-output workflows only, with the first-party callers allowed to request them.
// Every one of these writes a page or chrome the public can read: Live's public channel
// description, The Rundown's pages and today card, the home hero copy and Star of OpenVibe,
// and Network's shared footer copy.
const PUBLIC_WORKFLOWS = Object.freeze({
    'live.streamer.overview': Object.freeze(['live']),
    'live.rundown.segment': Object.freeze(['live']),
    'live.rundown.episode': Object.freeze(['live']),
    'live.rundown.topic': Object.freeze(['live']),
    'live.rundown.today': Object.freeze(['live']),
    'live.hero.slogans': Object.freeze(['live']),
    'live.home.star': Object.freeze(['live']),
    'network.site_copy': Object.freeze(['live', 'network']),
});

/** UTC timestamp rounded down to the minute, as the ai.activity contract requires; null when invalid. */
function minuteFloor(value) {
    const d = value instanceof Date ? new Date(value.getTime()) : new Date(value);
    if (!Number.isFinite(d.getTime())) return null;
    d.setUTCSeconds(0, 0);
    return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The ai.activity envelope for a runs row, or null when the run is not verified public work. */
function publicActivityEnvelope(row) {
    if (!row || row.status !== 'succeeded' || row.synthetic) return null;
    const id = row.id == null ? '' : String(row.id);
    if (!id) return null;
    const callers = PUBLIC_WORKFLOWS[row.workflow_key];
    if (!callers || row.requester_type !== 'service' || !callers.includes(row.requester_id)) return null;
    const rawAt = row.finished_at || row.created_at;
    const at = rawAt ? minuteFloor(rawAt) : null;
    if (!at) return null;
    return {
        event_type: 'ai.activity',
        actor: { type: 'service', id: 'ai' },
        subject: { type: 'run', id },
        visibility: 'internal',
        priority: 'low',
        payload: { kind: KIND, site: SITE, at, counts: { actions: 1 }, actor: null },
    };
}

module.exports = { SITE, KIND, PUBLIC_WORKFLOWS, minuteFloor, publicActivityEnvelope };
