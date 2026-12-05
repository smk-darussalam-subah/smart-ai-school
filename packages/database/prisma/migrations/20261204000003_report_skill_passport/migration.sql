-- CreateTable
CREATE TABLE "academic"."report_skill_plans" (
    "class_id" UUID NOT NULL,
    "academic_year" VARCHAR(9) NOT NULL,
    "semester" INTEGER NOT NULL,
    "profile" VARCHAR(3) NOT NULL,
    "competencies" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_skill_plans_pkey" PRIMARY KEY ("class_id","academic_year","semester")
);

-- CreateTable
CREATE TABLE "academic"."report_skill_observations" (
    "student_id" UUID NOT NULL,
    "class_id" UUID NOT NULL,
    "academic_year" VARCHAR(9) NOT NULL,
    "semester" INTEGER NOT NULL,
    "evidence_key" VARCHAR(80) NOT NULL,
    "score" DECIMAL(10,3) NOT NULL,
    "maximum" DECIMAL(10,3) NOT NULL,
    "source" VARCHAR(200) NOT NULL,
    "updated_by" UUID NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "report_skill_observations_pkey" PRIMARY KEY ("student_id","class_id","academic_year","semester","evidence_key")
);

-- CreateIndex
CREATE INDEX "report_skill_observations_class_id_academic_year_semester_idx" ON "academic"."report_skill_observations"("class_id", "academic_year", "semester");

