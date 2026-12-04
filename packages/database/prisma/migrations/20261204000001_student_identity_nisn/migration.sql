ALTER TABLE student.students
  ADD COLUMN nisn VARCHAR(10),
  ADD COLUMN nisn_revision INTEGER NOT NULL DEFAULT 0,
  ADD CONSTRAINT students_nisn_format CHECK (nisn IS NULL OR nisn ~ '^[0-9]{10}$'),
  ADD CONSTRAINT students_nisn_revision_nonnegative CHECK (nisn_revision >= 0);

CREATE UNIQUE INDEX students_nisn_key ON student.students(nisn);

CREATE TYPE student."StudentIdentityBatchStatus" AS ENUM ('pending', 'applied', 'rejected');

CREATE TABLE student.identity_batches (
  id UUID PRIMARY KEY,
  class_id UUID NOT NULL REFERENCES academic.classes(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  actor_id UUID NOT NULL,
  actor_role auth."UserRole" NOT NULL,
  reference VARCHAR(250) NOT NULL,
  changes JSONB NOT NULL,
  status student."StudentIdentityBatchStatus" NOT NULL DEFAULT 'pending',
  decided_by UUID,
  decision_note VARCHAR(250),
  decided_at TIMESTAMPTZ(3),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT identity_batches_decision CHECK (
    (status = 'pending' AND decided_by IS NULL AND decided_at IS NULL)
    OR
    (status IN ('applied', 'rejected') AND decided_by IS NOT NULL AND decided_at IS NOT NULL)
  )
);

CREATE INDEX identity_batches_class_id_status_created_at_idx ON student.identity_batches(class_id, status, created_at);
