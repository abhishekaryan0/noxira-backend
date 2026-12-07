-- Telegram Personal Account (MTProto) integration fields and ephemeral auth attempts
ALTER TABLE "connected_channels"
  ADD COLUMN IF NOT EXISTS "connection_type" TEXT NOT NULL DEFAULT 'DEFAULT',
  ADD COLUMN IF NOT EXISTS "telegram_user_id" TEXT,
  ADD COLUMN IF NOT EXISTS "telegram_username" TEXT,
  ADD COLUMN IF NOT EXISTS "encrypted_session" TEXT,
  ADD COLUMN IF NOT EXISTS "session_encryption_version" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "sync_status" TEXT,
  ADD COLUMN IF NOT EXISTS "last_error" TEXT,
  ADD COLUMN IF NOT EXISTS "disconnected_at" TIMESTAMP(3);

CREATE INDEX IF NOT EXISTS "connected_channels_channel_type_telegram_user_id_idx"
  ON "connected_channels"("channel_type", "telegram_user_id");

CREATE TABLE IF NOT EXISTS "telegram_auth_attempts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "customer_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "phone_masked" TEXT NOT NULL,
  "phone_hash" TEXT NOT NULL,
  "encrypted_auth_state" TEXT NOT NULL,
  "state" TEXT NOT NULL DEFAULT 'CODE_SENT',
  "password_hint" TEXT,
  "attempts_count" INTEGER NOT NULL DEFAULT 0,
  "expires_at" TIMESTAMP(3) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "telegram_auth_attempts_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "telegram_auth_attempts_customer_id_state_idx"
  ON "telegram_auth_attempts"("customer_id", "state");

CREATE INDEX IF NOT EXISTS "telegram_auth_attempts_expires_at_idx"
  ON "telegram_auth_attempts"("expires_at");
