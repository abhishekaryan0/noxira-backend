-- CreateEnum
CREATE TYPE "EmailMailboxProvider" AS ENUM ('GMAIL', 'MICROSOFT', 'IMAP_SMTP');

-- CreateEnum
CREATE TYPE "EmailSendingProviderType" AS ENUM ('RESEND', 'SENDGRID', 'MAILGUN', 'AMAZON_SES', 'POSTMARK', 'CUSTOM_SMTP');

-- CreateEnum
CREATE TYPE "EmailDomainStatus" AS ENUM ('NOT_CONFIGURED', 'PENDING', 'VERIFIED', 'FAILED', 'NEEDS_ATTENTION');

-- CreateEnum
CREATE TYPE "EmailSuppressionReason" AS ENUM ('UNSUBSCRIBED', 'HARD_BOUNCE', 'SOFT_BOUNCE', 'SPAM_COMPLAINT', 'MANUAL');

-- CreateEnum
CREATE TYPE "EmailDeliveryEventType" AS ENUM ('QUEUED', 'SENT', 'DELIVERED', 'DEFERRED', 'BOUNCED', 'REJECTED', 'OPENED', 'CLICKED', 'UNSUBSCRIBED', 'COMPLAINED');

-- AlterEnum
ALTER TYPE "SocialChannelType" ADD VALUE 'EMAIL';

-- AlterTable
ALTER TABLE "broadcast_campaigns" ADD COLUMN     "email_from_address" TEXT,
ADD COLUMN     "email_html_content" TEXT,
ADD COLUMN     "email_preheader" TEXT,
ADD COLUMN     "email_reply_to" TEXT,
ADD COLUMN     "email_sender_name" TEXT,
ADD COLUMN     "email_subject" TEXT,
ADD COLUMN     "email_template_id" UUID,
ADD COLUMN     "sender_domain_id" UUID;

-- AlterTable
ALTER TABLE "chat_messages" ALTER COLUMN "status" SET DEFAULT 'SENDING';

-- AlterTable
ALTER TABLE "contacts" ADD COLUMN     "contact_source" TEXT,
ADD COLUMN     "email_bounce_status" TEXT,
ADD COLUMN     "email_consent" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "email_unsubscribed_at" TIMESTAMP(3),
ADD COLUMN     "last_email_activity_at" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "telegram_auth_attempts" ALTER COLUMN "id" DROP DEFAULT,
ALTER COLUMN "updated_at" DROP DEFAULT;

-- AlterTable
ALTER TABLE "telegram_webhook_updates" ALTER COLUMN "id" DROP DEFAULT;

-- CreateTable
CREATE TABLE "email_mailbox_states" (
    "id" UUID NOT NULL,
    "channel_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "provider" "EmailMailboxProvider" NOT NULL,
    "email_address" TEXT NOT NULL,
    "display_name" TEXT,
    "token_expires_at" TIMESTAMP(3),
    "scopes" TEXT[],
    "history_id" TEXT,
    "delta_link" TEXT,
    "imap_host" TEXT,
    "imap_port" INTEGER,
    "imap_encryption" TEXT,
    "smtp_host" TEXT,
    "smtp_port" INTEGER,
    "smtp_encryption" TEXT,
    "imap_last_uid" BIGINT,
    "sync_folder" TEXT NOT NULL DEFAULT 'INBOX',
    "send_enabled" BOOLEAN NOT NULL DEFAULT true,
    "receive_enabled" BOOLEAN NOT NULL DEFAULT true,
    "signature_html" TEXT,
    "watch_expiration" TIMESTAMP(3),
    "last_sync_attempt_at" TIMESTAMP(3),
    "last_successful_sync_at" TIMESTAMP(3),
    "last_sync_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_mailbox_states_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_message_metadata" (
    "id" UUID NOT NULL,
    "chat_message_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "channel_id" UUID NOT NULL,
    "direction" TEXT NOT NULL DEFAULT 'INBOUND',
    "from_address" TEXT NOT NULL,
    "from_name" TEXT,
    "to_addresses" TEXT[],
    "cc_addresses" TEXT[],
    "bcc_addresses" TEXT[],
    "reply_to_address" TEXT,
    "subject" TEXT NOT NULL,
    "html_body" TEXT,
    "text_body" TEXT,
    "rfc_message_id" TEXT,
    "in_reply_to" TEXT,
    "references_header" TEXT,
    "provider_thread_id" TEXT,
    "provider_message_id" TEXT,
    "folder" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_message_metadata_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_provider_configs" (
    "id" UUID NOT NULL,
    "provider" "EmailSendingProviderType" NOT NULL,
    "name" TEXT NOT NULL,
    "is_enabled" BOOLEAN NOT NULL DEFAULT false,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "priority" INTEGER NOT NULL DEFAULT 100,
    "encrypted_config" TEXT NOT NULL,
    "from_domain_default" TEXT,
    "daily_limit" INTEGER,
    "rate_limit_per_second" INTEGER NOT NULL DEFAULT 10,
    "health_status" "WebhookHealthStatus" NOT NULL DEFAULT 'HEALTHY',
    "last_checked_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_provider_configs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_sender_domains" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "provider_config_id" UUID,
    "domain" TEXT NOT NULL,
    "provider_domain_id" TEXT,
    "status" "EmailDomainStatus" NOT NULL DEFAULT 'PENDING',
    "spf_record" JSONB,
    "dkim_records" JSONB,
    "dmarc_record" JSONB,
    "return_path_record" JSONB,
    "verification_token" TEXT,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "last_verified_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_sender_domains_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_templates" (
    "id" UUID NOT NULL,
    "customer_id" UUID,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL DEFAULT 'Marketing',
    "subject" TEXT NOT NULL,
    "preheader" TEXT,
    "html_content" TEXT NOT NULL,
    "text_content" TEXT,
    "is_system" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_suppressions" (
    "id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "reason" "EmailSuppressionReason" NOT NULL,
    "source" TEXT,
    "details" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_suppressions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_campaign_recipients" (
    "id" UUID NOT NULL,
    "broadcast_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "contact_id" UUID,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "provider_message_id" TEXT,
    "error_message" TEXT,
    "sent_at" TIMESTAMP(3),
    "delivered_at" TIMESTAMP(3),
    "opened_at" TIMESTAMP(3),
    "clicked_at" TIMESTAMP(3),
    "bounced_at" TIMESTAMP(3),
    "unsubscribed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "email_campaign_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "email_delivery_events" (
    "id" UUID NOT NULL,
    "customer_id" UUID,
    "broadcast_id" UUID,
    "provider" TEXT NOT NULL,
    "provider_event_id" TEXT NOT NULL,
    "event_type" "EmailDeliveryEventType" NOT NULL,
    "recipient_email" TEXT NOT NULL,
    "provider_message_id" TEXT,
    "payload" JSONB,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_delivery_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "email_mailbox_states_channel_id_key" ON "email_mailbox_states"("channel_id");

-- CreateIndex
CREATE INDEX "email_mailbox_states_customer_id_email_address_idx" ON "email_mailbox_states"("customer_id", "email_address");

-- CreateIndex
CREATE INDEX "email_mailbox_states_provider_receive_enabled_idx" ON "email_mailbox_states"("provider", "receive_enabled");

-- CreateIndex
CREATE UNIQUE INDEX "email_message_metadata_chat_message_id_key" ON "email_message_metadata"("chat_message_id");

-- CreateIndex
CREATE INDEX "email_message_metadata_customer_id_conversation_id_idx" ON "email_message_metadata"("customer_id", "conversation_id");

-- CreateIndex
CREATE INDEX "email_message_metadata_channel_id_provider_thread_id_idx" ON "email_message_metadata"("channel_id", "provider_thread_id");

-- CreateIndex
CREATE INDEX "email_message_metadata_rfc_message_id_idx" ON "email_message_metadata"("rfc_message_id");

-- CreateIndex
CREATE INDEX "email_message_metadata_provider_message_id_idx" ON "email_message_metadata"("provider_message_id");

-- CreateIndex
CREATE INDEX "email_provider_configs_is_enabled_priority_idx" ON "email_provider_configs"("is_enabled", "priority");

-- CreateIndex
CREATE INDEX "email_sender_domains_customer_id_status_idx" ON "email_sender_domains"("customer_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "email_sender_domains_customer_id_domain_key" ON "email_sender_domains"("customer_id", "domain");

-- CreateIndex
CREATE INDEX "email_templates_customer_id_category_idx" ON "email_templates"("customer_id", "category");

-- CreateIndex
CREATE INDEX "email_suppressions_customer_id_reason_idx" ON "email_suppressions"("customer_id", "reason");

-- CreateIndex
CREATE UNIQUE INDEX "email_suppressions_customer_id_email_key" ON "email_suppressions"("customer_id", "email");

-- CreateIndex
CREATE INDEX "email_campaign_recipients_customer_id_broadcast_id_status_idx" ON "email_campaign_recipients"("customer_id", "broadcast_id", "status");

-- CreateIndex
CREATE INDEX "email_campaign_recipients_provider_message_id_idx" ON "email_campaign_recipients"("provider_message_id");

-- CreateIndex
CREATE UNIQUE INDEX "email_campaign_recipients_broadcast_id_email_key" ON "email_campaign_recipients"("broadcast_id", "email");

-- CreateIndex
CREATE UNIQUE INDEX "email_delivery_events_provider_event_id_key" ON "email_delivery_events"("provider_event_id");

-- CreateIndex
CREATE INDEX "email_delivery_events_customer_id_event_type_occurred_at_idx" ON "email_delivery_events"("customer_id", "event_type", "occurred_at");

-- CreateIndex
CREATE INDEX "email_delivery_events_broadcast_id_event_type_idx" ON "email_delivery_events"("broadcast_id", "event_type");

-- CreateIndex
CREATE INDEX "email_delivery_events_provider_message_id_idx" ON "email_delivery_events"("provider_message_id");

-- CreateIndex
CREATE INDEX "contacts_customer_id_email_idx" ON "contacts"("customer_id", "email");

-- AddForeignKey
ALTER TABLE "email_mailbox_states" ADD CONSTRAINT "email_mailbox_states_channel_id_fkey" FOREIGN KEY ("channel_id") REFERENCES "connected_channels"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_message_metadata" ADD CONSTRAINT "email_message_metadata_chat_message_id_fkey" FOREIGN KEY ("chat_message_id") REFERENCES "chat_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_sender_domains" ADD CONSTRAINT "email_sender_domains_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_sender_domains" ADD CONSTRAINT "email_sender_domains_provider_config_id_fkey" FOREIGN KEY ("provider_config_id") REFERENCES "email_provider_configs"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_templates" ADD CONSTRAINT "email_templates_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_suppressions" ADD CONSTRAINT "email_suppressions_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_campaign_recipients" ADD CONSTRAINT "email_campaign_recipients_broadcast_id_fkey" FOREIGN KEY ("broadcast_id") REFERENCES "broadcast_campaigns"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_campaign_recipients" ADD CONSTRAINT "email_campaign_recipients_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "email_delivery_events" ADD CONSTRAINT "email_delivery_events_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "customer_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
