-- Reliable messaging persistence lifecycle, idempotency, and audit indexes
ALTER TYPE "ChatDeliveryStatus" ADD VALUE IF NOT EXISTS 'QUEUED';
ALTER TYPE "ChatDeliveryStatus" ADD VALUE IF NOT EXISTS 'SENDING';

ALTER TABLE "chat_messages"
  ADD COLUMN IF NOT EXISTS "customer_id" UUID,
  ADD COLUMN IF NOT EXISTS "channel_id" UUID,
  ADD COLUMN IF NOT EXISTS "sender_user_id" UUID,
  ADD COLUMN IF NOT EXISTS "client_message_id" TEXT,
  ADD COLUMN IF NOT EXISTS "error_reason" TEXT,
  ADD COLUMN IF NOT EXISTS "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE UNIQUE INDEX IF NOT EXISTS "chat_messages_conversation_id_client_message_id_key"
  ON "chat_messages"("conversation_id", "client_message_id");

CREATE INDEX IF NOT EXISTS "chat_messages_customer_id_created_at_idx"
  ON "chat_messages"("customer_id", "created_at");
