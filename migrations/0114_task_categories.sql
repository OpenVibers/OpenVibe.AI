-- phase: expand
ALTER TABLE ai_tasks ADD COLUMN category text;
ALTER TABLE ai_tasks ADD COLUMN tags jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE ai_category_defaults (
    category text PRIMARY KEY,
    model text NOT NULL,
    quality text NOT NULL CHECK (quality IN ('low', 'medium', 'high', 'max')),
    updated_by text NOT NULL,
    updated_at text NOT NULL
);
