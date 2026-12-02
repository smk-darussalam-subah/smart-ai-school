CREATE TABLE "academic"."exam_participant_print_identities" (
    "session_id" UUID NOT NULL,
    "student_id" UUID NOT NULL,
    "nis" VARCHAR(20) NOT NULL,
    "full_name" VARCHAR(255) NOT NULL,
    "class_name" TEXT NOT NULL,
    "participant_number" VARCHAR(64),
    "seat_label" VARCHAR(16),
    "original_room_slot_id" UUID NOT NULL,
    CONSTRAINT "exam_participant_print_identities_pkey" PRIMARY KEY ("session_id", "student_id"),
    CONSTRAINT "exam_participant_print_identities_session_id_student_id_fkey"
      FOREIGN KEY ("session_id", "student_id")
      REFERENCES "academic"."exam_participants"("session_id", "student_id") ON DELETE CASCADE ON UPDATE CASCADE
);
