ALTER TABLE "academic"."assessment_sessions"
ADD COLUMN "correction_weight_revision" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "academic"."exam_agendas"
ADD COLUMN "revision" INTEGER NOT NULL DEFAULT 0;
