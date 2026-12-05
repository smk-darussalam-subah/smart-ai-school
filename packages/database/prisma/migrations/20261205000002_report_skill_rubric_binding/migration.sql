ALTER TABLE academic.report_skill_plans
    ADD COLUMN rubric_revisions JSONB NOT NULL DEFAULT '{}'::JSONB;

ALTER TABLE academic.report_skill_observations
    ADD COLUMN rubric_revision INTEGER CHECK (rubric_revision > 0);
