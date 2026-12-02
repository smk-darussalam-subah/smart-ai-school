CREATE TABLE "academic"."exam_room_patterns" (
    "id" UUID NOT NULL,
    "academic_year" VARCHAR(9) NOT NULL,
    "semester" INTEGER NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "name_key" VARCHAR(240) NOT NULL,
    "revision" INTEGER NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "exam_room_patterns_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "exam_room_patterns_semester_check" CHECK ("semester" IN (1,2)),
    CONSTRAINT "exam_room_patterns_revision_check" CHECK ("revision" >= 1)
);

CREATE UNIQUE INDEX "exam_room_patterns_academic_year_semester_name_key_key"
ON "academic"."exam_room_patterns"("academic_year", "semester", "name_key");

CREATE TABLE "academic"."exam_room_pattern_revisions" (
    "pattern_id" UUID NOT NULL,
    "revision" INTEGER NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "starts_on" DATE NOT NULL,
    "ends_on" DATE NOT NULL,
    "layout" JSONB NOT NULL,
    "created_by" VARCHAR(255) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "exam_room_pattern_revisions_pkey" PRIMARY KEY ("pattern_id", "revision"),
    CONSTRAINT "exam_room_pattern_revisions_revision_check" CHECK ("revision" >= 1),
    CONSTRAINT "exam_room_pattern_revisions_dates_check" CHECK ("starts_on" <= "ends_on"),
    CONSTRAINT "exam_room_pattern_revisions_pattern_id_fkey" FOREIGN KEY ("pattern_id")
      REFERENCES "academic"."exam_room_patterns"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

ALTER TABLE "academic"."exam_agendas"
  ADD COLUMN "room_pattern_id" UUID,
  ADD COLUMN "room_pattern_revision" INTEGER,
  ADD CONSTRAINT "exam_agendas_room_pattern_pair_check"
    CHECK (("room_pattern_id" IS NULL) = ("room_pattern_revision" IS NULL)),
  ADD CONSTRAINT "exam_agendas_room_pattern_id_room_pattern_revision_fkey"
    FOREIGN KEY ("room_pattern_id", "room_pattern_revision")
    REFERENCES "academic"."exam_room_pattern_revisions"("pattern_id","revision") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "exam_agendas_room_pattern_id_room_pattern_revision_idx"
ON "academic"."exam_agendas"("room_pattern_id", "room_pattern_revision");
