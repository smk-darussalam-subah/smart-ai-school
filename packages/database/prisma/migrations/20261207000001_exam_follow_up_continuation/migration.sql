ALTER TYPE "academic"."ExamFollowUpChoice" ADD VALUE 'continuation';

ALTER TABLE "academic"."exam_follow_ups"
  ADD COLUMN "package_id" UUID,
  ADD CONSTRAINT "exam_follow_ups_package_id_fkey"
    FOREIGN KEY ("package_id") REFERENCES "academic"."exam_packages" ("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "academic"."exam_participants"
  ADD COLUMN "source_evidence_version" CHAR(64),
  ADD COLUMN "continuation_snapshot" JSONB;

