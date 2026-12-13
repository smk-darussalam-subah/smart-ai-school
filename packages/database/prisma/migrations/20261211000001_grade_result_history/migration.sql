ALTER TABLE academic.grades
    ADD COLUMN request_id UUID,
    ADD COLUMN archived_at TIMESTAMPTZ(3),
    ADD COLUMN archived_by UUID,
    ADD COLUMN archive_reason VARCHAR(500);

CREATE UNIQUE INDEX grades_request_id_key ON academic.grades (request_id);

DROP INDEX academic.grades_single_term_exam_unique;
