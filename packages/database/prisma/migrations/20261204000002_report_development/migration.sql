-- AlterTable
ALTER TABLE "academic"."report_cards" ADD COLUMN     "reflection_version" VARCHAR(32);

-- CreateTable
CREATE TABLE "academic"."report_semester_policies" (
    "academic_year" VARCHAR(9) NOT NULL,
    "semester" INTEGER NOT NULL,
    "reflection_version" VARCHAR(32),
    "review_due_at" TIMESTAMP(3),
    "publish_at" TIMESTAMP(3),
    "signing_place" VARCHAR(120),
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_semester_policies_pkey" PRIMARY KEY ("academic_year","semester")
);

-- CreateTable
CREATE TABLE "academic"."report_reflections" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "report_id" UUID NOT NULL,
    "author_id" UUID NOT NULL,
    "kind" VARCHAR(12) NOT NULL,
    "instrument_version" VARCHAR(32) NOT NULL,
    "answers" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "submitted_at" TIMESTAMP(3),
    "exempted_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_reflections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "academic"."report_publications" (
    "report_id" UUID NOT NULL,
    "approved_by" UUID NOT NULL,
    "approved_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "policy_revision" INTEGER NOT NULL,
    "expected_version" TIMESTAMP(3) NOT NULL,
    "release_at" TIMESTAMP(3) NOT NULL,
    "completed_at" TIMESTAMP(3),
    "blocked_at" TIMESTAMP(3),
    "blocked_reason" VARCHAR(250),

    CONSTRAINT "report_publications_pkey" PRIMARY KEY ("report_id")
);

-- CreateTable
CREATE TABLE "academic"."report_cocurricular_results" (
    "student_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "academic_year" VARCHAR(9) NOT NULL,
    "semester" INTEGER NOT NULL,
    "score" DECIMAL(5,2) NOT NULL,
    "description" TEXT,
    "source" VARCHAR(200) NOT NULL,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_cocurricular_results_pkey" PRIMARY KEY ("student_id","class_id","academic_year","semester")
);

-- CreateIndex
CREATE INDEX "report_reflections_report_id_kind_submitted_at_idx" ON "academic"."report_reflections"("report_id", "kind", "submitted_at");

-- CreateIndex
CREATE UNIQUE INDEX "report_reflections_report_id_author_id_kind_instrument_vers_key" ON "academic"."report_reflections"("report_id", "author_id", "kind", "instrument_version");

-- CreateIndex
CREATE INDEX "report_publications_completed_at_blocked_at_release_at_idx" ON "academic"."report_publications"("completed_at", "blocked_at", "release_at");

-- CreateIndex
CREATE INDEX "report_cocurricular_results_class_id_academic_year_semester_idx" ON "academic"."report_cocurricular_results"("class_id", "academic_year", "semester");

-- AddForeignKey
ALTER TABLE "academic"."report_reflections" ADD CONSTRAINT "report_reflections_report_id_fkey" FOREIGN KEY ("report_id") REFERENCES "academic"."report_cards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "academic"."report_reflections" ADD CONSTRAINT "report_reflections_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "auth"."users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "academic"."report_publications" ADD CONSTRAINT "report_publications_report_id_fkey" FOREIGN KEY ("report_id") REFERENCES "academic"."report_cards"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE academic.report_semester_policies
  ADD CONSTRAINT report_semester_policies_valid_period CHECK (semester IN (1, 2) AND revision > 0);
ALTER TABLE academic.report_reflections
  ADD CONSTRAINT report_reflections_valid_kind CHECK (kind IN ('student', 'parent') AND revision > 0);
ALTER TABLE academic.report_cocurricular_results
  ADD CONSTRAINT report_cocurricular_results_valid CHECK (semester IN (1, 2) AND score >= 0 AND score <= 100);

INSERT INTO auth.permissions (code, description, module) VALUES
  ('report.reflection.student.read', 'Membaca kiriman refleksi siswa sesuai penugasan', 'academic'),
  ('report.reflection.parent.read', 'Membaca kiriman refleksi orang tua sesuai penugasan', 'academic')
ON CONFLICT (code) DO NOTHING;

INSERT INTO auth.role_permissions (role, permission_id)
SELECT 'GURU'::auth."UserRole", p.id FROM auth.permissions p
WHERE p.code = 'report.reflection.parent.read'
ON CONFLICT DO NOTHING;

INSERT INTO school.position_permissions (position_id, permission_id)
SELECT position.id, permission.id
FROM school.positions position CROSS JOIN auth.permissions permission
WHERE
  (position.code IN ('KEPALA_SEKOLAH', 'GURU_BK') AND
    permission.code IN ('report.reflection.student.read', 'report.reflection.parent.read'))
  OR (position.code = 'WAKA_HUMAS' AND permission.code = 'report.reflection.parent.read')
ON CONFLICT DO NOTHING;

