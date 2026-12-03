-- One parent SMS per student, per attendance session, per local day.
CREATE TABLE IF NOT EXISTS "attendance_session_sms" (
  "id" BIGSERIAL NOT NULL,
  "school_id" BIGINT NOT NULL,
  "student_id" BIGINT NOT NULL,
  "session_key" VARCHAR(255) NOT NULL,
  "attendance_date" DATE NOT NULL,
  "log_id" TEXT,
  "status" VARCHAR(20) NOT NULL DEFAULT 'sending',
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "attendance_session_sms_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "attendance_session_sms_dedupe_key" ON "attendance_session_sms"("school_id", "student_id", "session_key", "attendance_date");
CREATE INDEX IF NOT EXISTS "attendance_session_sms_school_id_attendance_date_idx" ON "attendance_session_sms"("school_id", "attendance_date");
