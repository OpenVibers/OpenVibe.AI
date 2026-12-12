-- phase: expand
-- The cap per task, summed over the task's attempts (12-12, plan item 17): Codes registers each attempt's run token budget
-- (PUT /api/v1/run-budgets/:jti) and may name the task it belongs to (task_ref, e.g. codes:<task id>). What a person's
-- yes has paid is then counted per task, not per attempt, so a retried task stops at the person's cap instead of starting
-- again from nothing. Expand only: rows without a task_ref count per run token, as before.
ALTER TABLE run_budgets ADD COLUMN IF NOT EXISTS task_ref text COLLATE "C";
ALTER TABLE spend_task_spend ADD COLUMN IF NOT EXISTS task_ref text COLLATE "C";
CREATE INDEX IF NOT EXISTS spend_task_spend_task ON spend_task_spend (task_ref, subject) WHERE task_ref IS NOT NULL;
