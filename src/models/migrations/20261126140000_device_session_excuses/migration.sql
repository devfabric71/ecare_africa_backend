ALTER TABLE "device_sessions"
  ADD COLUMN IF NOT EXISTS "allow_excuses" BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS "device_attendance_excuses" (
  "id" BIGSERIAL NOT NULL,
  "school_id" BIGINT NOT NULL,
  "device_id" BIGINT NOT NULL,
  "session_id" BIGINT NOT NULL,
  "student_id" BIGINT NOT NULL,
  "attendance_date" DATE NOT NULL,
  "reason" VARCHAR(500) NOT NULL,
  "created_by" BIGINT,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "device_attendance_excuses_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "device_attendance_excuses_session_id_student_id_attendance_date_key" ON "device_attendance_excuses"("session_id", "student_id", "attendance_date");
CREATE INDEX IF NOT EXISTS "device_attendance_excuses_school_id_attendance_date_idx" ON "device_attendance_excuses"("school_id", "attendance_date");
CREATE INDEX IF NOT EXISTS "device_attendance_excuses_device_id_attendance_date_idx" ON "device_attendance_excuses"("device_id", "attendance_date");
