'use strict';

const { randomUUID } = require('node:crypto');

const SHADOW_WORKFLOW = 'live.rundown.topic';
const STATEMENT_BUDGET_MS = 75;

function shadowWorkflowMatches(wf) {
    const step = wf.steps?.[0];
    return wf.key === SHADOW_WORKFLOW && wf.namespace === 'live' && wf.status === 'active'
        && Array.isArray(wf.steps) && wf.steps.length === 1 && step?.kind === 'llm' && step.operation === 'generate'
        && step.template === SHADOW_WORKFLOW;
}

/** Optional, local-only registry. A missing link is unknown, never an authorization or a budget result. */
function createShadowLineage({ db }) {
    async function record(runId, retryOf) {
        if (db.inTransaction() !== true) return; // Must share the outer run insert's commit.
        try {
            await db.tx(async sp => {
                // Limit optional storage waits without relaxing the enclosing transaction's shorter timeout.
                const prior = Number(await sp.value("SELECT setting FROM pg_settings WHERE name='statement_timeout'"));
                if (!Number.isSafeInteger(prior) || prior < 0) return;
                const limit = Math.min(prior || STATEMENT_BUDGET_MS, STATEMENT_BUDGET_MS);
                if (prior !== limit) await sp.query("SELECT set_config('statement_timeout', $1, true)", [String(limit)]);
                await sp.prepare(`INSERT INTO budget_shadow_run_lineage (run_id, operation_id)
                    SELECT child.id, CASE WHEN child.retry_of IS NULL THEN CAST(? AS uuid) ELSE link.operation_id END
                    FROM runs child
                    LEFT JOIN runs parent ON parent.id = child.retry_of
                        AND parent.requester_type = child.requester_type AND parent.requester_id = child.requester_id
                        AND parent.source_service = child.source_service AND parent.on_behalf_of IS NULL
                        AND parent.workflow_key = child.workflow_key AND parent.workflow_version = child.workflow_version
                    LEFT JOIN budget_shadow_run_lineage link ON link.run_id = parent.id
                    WHERE child.id = ? AND child.status = 'queued' AND child.workflow_key = ?
                        AND child.requester_type = 'service' AND child.requester_id = 'live'
                        AND child.source_service = 'live' AND child.on_behalf_of IS NULL
                        AND (child.retry_of IS NULL OR link.operation_id IS NOT NULL)
                    ON CONFLICT (run_id) DO NOTHING`).run(retryOf === null ? randomUUID() : null, runId, SHADOW_WORKFLOW);
                if (prior !== limit) await sp.query("SELECT set_config('statement_timeout', $1, true)", [String(prior)]);
            });
        } catch {
            // The SDK rolls optional writes and settings back to the savepoint.
            // Never log the request, block its existing dispatch, or manufacture a lineage.
        }
    }
    return { record };
}

module.exports = { createShadowLineage, shadowWorkflowMatches, SHADOW_WORKFLOW };
