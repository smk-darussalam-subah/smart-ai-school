CREATE TYPE "academic"."ExamFollowUpChoice" AS ENUM ('absence', 'remedial', 'improvement');

CREATE TABLE "academic"."exam_follow_ups" (
  "session_id" UUID NOT NULL,
  "student_id" UUID NOT NULL,
  "choice" "academic"."ExamFollowUpChoice" NOT NULL,
  "note" VARCHAR(500),
  "teacher_user_id" UUID NOT NULL,
  "evidence_version" CHAR(64) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "exam_follow_ups_pkey" PRIMARY KEY ("session_id", "student_id"),
  CONSTRAINT "exam_follow_ups_participant_fkey" FOREIGN KEY ("session_id", "student_id")
    REFERENCES "academic"."exam_participants" ("session_id", "student_id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "exam_follow_ups_choice_created_at_idx"
  ON "academic"."exam_follow_ups" ("choice", "created_at");
