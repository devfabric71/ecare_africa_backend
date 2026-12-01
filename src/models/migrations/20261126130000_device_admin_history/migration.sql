CREATE TABLE "device_admin_operations" (
  "id" BIGSERIAL NOT NULL,
  "device_uid" VARCHAR(100) NOT NULL,
  "operation" VARCHAR(40) NOT NULL,
  "from_school_id" BIGINT,
  "to_school_id" BIGINT,
  "platform_user_id" BIGINT,
  "details" JSONB,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "device_admin_operations_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "device_admin_operations_device_uid_created_at_idx" ON "device_admin_operations"("device_uid", "created_at");
CREATE INDEX "device_admin_operations_from_school_id_created_at_idx" ON "device_admin_operations"("from_school_id", "created_at");
CREATE INDEX "device_admin_operations_to_school_id_created_at_idx" ON "device_admin_operations"("to_school_id", "created_at");
