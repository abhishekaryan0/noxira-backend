-- CreateTable
CREATE TABLE IF NOT EXISTS "app_notifications" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "recipient_user_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "entity_type" TEXT,
    "entity_id" TEXT,
    "dedupe_key" TEXT,
    "is_read" BOOLEAN NOT NULL DEFAULT false,
    "read_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "app_notifications_dedupe_key_key" ON "app_notifications"("dedupe_key");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "app_notifications_customer_id_recipient_user_id_is_read_cre_idx" ON "app_notifications"("customer_id", "recipient_user_id", "is_read", "created_at");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "app_notifications_recipient_user_id_created_at_idx" ON "app_notifications"("recipient_user_id", "created_at");

-- AddForeignKey
ALTER TABLE "app_notifications" ADD CONSTRAINT "app_notifications_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app_notifications" ADD CONSTRAINT "app_notifications_recipient_user_id_fkey" FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
