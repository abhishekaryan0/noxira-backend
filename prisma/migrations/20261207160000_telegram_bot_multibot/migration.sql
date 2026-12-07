-- Telegram Bot (Multi-Bot) integration fields and idempotent webhook update tracking
ALTER TABLE "connected_channels"
  ADD COLUMN IF NOT EXISTS "connection_identifier" TEXT,
  ADD COLUMN IF NOT EXISTS "telegram_bot_id" TEXT,
  ADD COLUMN IF NOT EXISTS "telegram_bot_username" TEXT,
  ADD COLUMN IF NOT EXISTS "bot_display_name" TEXT,
  ADD COLUMN IF NOT EXISTS "encrypted_bot_token" TEXT,
  ADD COLUMN IF NOT EXISTS "encrypted_webhook_secret" TEXT,
  ADD COLUMN IF NOT EXISTS "last_webhook_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "webhook_pending_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "webhook_last_error_date" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "connected_channels_connection_identifier_key"
  ON "connected_channels"("connection_identifier");

CREATE INDEX IF NOT EXISTS "connected_channels_channel_type_telegram_bot_id_idx"
  ON "connected_channels"("channel_type", "telegram_bot_id");

CREATE TABLE IF NOT EXISTS "telegram_webhook_updates" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "channel_id" UUID NOT NULL,
  "update_id" BIGINT NOT NULL,
  "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "telegram_webhook_updates_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "telegram_webhook_updates_channel_id_update_id_key"
  ON "telegram_webhook_updates"("channel_id", "update_id");

CREATE INDEX IF NOT EXISTS "telegram_webhook_updates_processed_at_idx"
  ON "telegram_webhook_updates"("processed_at");
