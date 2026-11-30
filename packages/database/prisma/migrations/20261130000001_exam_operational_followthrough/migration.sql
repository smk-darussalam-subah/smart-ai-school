-- Existing calendar events, rosters and question snapshots retain their meaning.
ALTER TABLE "school"."academic_calendar"
  ADD COLUMN "kbm_suspended" BOOLEAN NOT NULL DEFAULT false,
  ADD CONSTRAINT "calendar_kbm_suspended_exam_check" CHECK (NOT "kbm_suspended" OR "type" = 'exam');

ALTER TABLE "academic"."exam_participants"
  ADD COLUMN "attendance_status" "academic"."AttendanceStatus",
  ADD COLUMN "attendance_revision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "attendance_recorded_at" TIMESTAMPTZ(3),
  ADD COLUMN "device_recovery" JSONB;

ALTER TABLE "academic"."exam_incidents"
  ADD COLUMN "student_id" UUID;

ALTER TABLE "academic"."exam_incidents"
  ADD CONSTRAINT "exam_incidents_session_id_student_id_fkey"
    FOREIGN KEY ("session_id", "student_id")
    REFERENCES "academic"."exam_participants" ("session_id", "student_id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "exam_incidents_session_id_student_id_created_at_idx"
  ON "academic"."exam_incidents" ("session_id", "student_id", "created_at");

ALTER TABLE "academic"."assessment_sessions" ADD COLUMN "weight_config" JSONB;
ALTER TABLE "academic"."exam_packages" ADD COLUMN "weight_config" JSONB;

ALTER TABLE "academic"."assessment_responses"
  ADD COLUMN "answered_count" INTEGER,
  ADD CONSTRAINT "assessment_responses_answered_count_check" CHECK ("answered_count" BETWEEN 0 AND 100);

