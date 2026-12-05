ALTER TABLE academic.report_reflections
  ADD COLUMN support_themes VARCHAR(32)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(32)[];

ALTER TABLE academic.report_reflections
  ADD CONSTRAINT report_reflection_support_themes_valid CHECK (
    cardinality(support_themes) <= 6
    AND support_themes <@ ARRAY['study','practice','confidence','accessibility','family','other']::VARCHAR(32)[]
    AND (kind = 'student' AND submitted_at IS NOT NULL OR cardinality(support_themes) = 0)
  );
