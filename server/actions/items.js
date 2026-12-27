'use strict';

/**
 * AI's Action Center items (plan 2026-10-28 §3.10, common.action-item@1): runs made on one person's behalf
 * (on_behalf_of), mapped from the run's own status to the five Action Center buckets. bucketFor() is exported on its
 * own so its state table can be tested.
 */

const PUBLIC_ORIGIN = 'https://ai.openvibe.services';
const ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' });

const STATUS_BUCKET = Object.freeze({
    queued: 'running',
    running: 'running',
    waiting: 'waiting',   // reserved for a workflow that needs the person; AI has none today
    succeeded: 'done',
    cached: 'done',
    failed: 'failed',
    cancelled: 'failed',
});

function bucketFor(status) {
    return STATUS_BUCKET[status] || 'failed';
}

/**
 * What the person may do from the list (common.action-item@1.actions). The item opens the run receipt.
 * Retry goes through Network's authenticated delegate route and resumes this person's retained input.
 */
function actionsFor(bucket) {
    // A failed run can be run again; the authority that owns it does the work.
    return bucket === 'failed' ? ['open', 'retry'] : ['open'];
}

/** Plain text (no HTML or Markdown), single line, at most `max` characters. */
function plain(value, max = 400) {
    let s = value == null ? '' : String(value);
    s = s.replace(/```[\s\S]*?```/g, ' ').replace(/<\/?[^>]+>/g, ' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/&([a-zA-Z#0-9]+);/g, (m, k) => (Object.hasOwn(ENTITIES, k) ? ENTITIES[k] : m))
        .replace(/[`*_~]+/g, '').replace(/^[#>\s-]+/gm, '')
        .replace(/\s+/g, ' ').trim();
    if (s.length > max) s = `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
    return s;
}

/** The readable outcome a run's output carries, when it carries one. */
function summaryOf(output) {
    if (typeof output === 'string') return output;
    if (!output || typeof output !== 'object' || Array.isArray(output)) return '';
    for (const key of ['answer', 'text', 'summary', 'content']) if (typeof output[key] === 'string') return output[key];
    return '';
}

function runPage(id) {
    return `${PUBLIC_ORIGIN}/runs/${encodeURIComponent(id)}`;
}

const ERROR_WORDS = require('openvibe-contracts/manifests/ai-run-error-codes.v1.json').codes;
function safeError(error) {
    const code = String(error && error.code || 'unknown').slice(0, 80);
    const { words, next, action } = ERROR_WORDS[code] || ERROR_WORDS.unknown;
    return { code, words, next, action };
}

function toItem(run, workflow = null) {
    const bucket = bucketFor(run.status);
    const failure = run.error ? safeError(run.error) : null;
    const summary = failure ? failure.words : summaryOf(run.output);
    const duration = run.started_at && run.finished_at ? Math.max(0, Date.parse(run.finished_at) - Date.parse(run.started_at)) : null;
    return {
        service: 'ai',
        work_key: run.work_key || null,
        origin: 'person',
        actionable: run.status !== 'cancelled',
        id: run.id,
        kind: 'ai_run',
        title: plain((workflow && workflow.name) || (run.workflow && run.workflow.key) || run.id, 160) || run.id,
        summary: summary ? plain(summary, 400) : null,
        bucket,
        state: run.status,
        agent: run.provenance && run.provenance.model ? plain(run.provenance.model, 80) : null,
        cost_usd: run.usage && Number.isFinite(Number(run.usage.cost_usd)) ? Number(run.usage.cost_usd) : null,
        steps: null,   // AI keeps token/attempt counts, not tool-call steps
        error: failure ? failure.words : null,
        run_error: failure,
        skill: run.workflow && run.workflow.key || null,
        subject: null,
        model: run.provenance && run.provenance.model || null,
        maker: run.provenance && run.provenance.provider || null,
        duration_ms: Number.isFinite(duration) ? duration : null,
        step: bucket === 'running' ? 'Working on your request' : null,
        created_at: run.created_at,
        updated_at: run.finished_at || run.started_at || run.created_at,
        href: runPage(run.id),
        actions: actionsFor(bucket),
    };
}

module.exports = { PUBLIC_ORIGIN, bucketFor, actionsFor, plain, summaryOf, runPage, toItem, safeError };
