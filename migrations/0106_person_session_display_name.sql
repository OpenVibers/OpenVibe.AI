-- phase: expand
-- The signed-in label from the same verified token as subject. No handle-based
-- backfill: older sessions keep their existing @username until next sign-in.
ALTER TABLE person_sessions ADD COLUMN IF NOT EXISTS display_name text;
