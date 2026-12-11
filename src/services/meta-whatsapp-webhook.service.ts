import crypto from "crypto";
import { ChatDeliveryStatus } from "@prisma/client";
import { prisma } from "../config/prisma.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { inboxService } from "./inbox.service.js";
import { realtimeBus } from "../utils/realtime-bus.js";

export interface MetaWebhookPayload {
  object?: string;
  entry?: Array<{
    id?: string;
    changes?: Array<{
      field?: string;
      value?: {
        messaging_product?: string;
        metadata?: {
          display_phone_number?: string;
          phone_number_id?: string;
        };
        contacts?: Array<{
          wa_id?: string;
          profile?: { name?: string };
        }>;
        messages?: Array<Record<string, any>>;
        statuses?: Array<{
          id?: string;
          status?: string;
          timestamp?: string;
          recipient_id?: string;
          errors?: Array<{
            code?: number;
            title?: string;
            message?: string;
            error_data?: { details?: string };
          }>;
        }>;
      };
    }>;
  }>;
}

const STATUS_RANK: Record<ChatDeliveryStatus, number> = {
  QUEUED: 1,
  SENDING: 2,
  SENT: 3,
  DELIVERED: 4,
  READ: 5,
  FAILED: 3,
};

function safeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function normalizeDigits(value?: string | null): string {
  return String(value || "").replace(/\D/g, "");
}

function parseMetaMessage(msg: Record<string, any>): { content: string; attachments?: Record<string, unknown> } {
  const type = String(msg.type || "text").toLowerCase();
  const contextReplyId = msg.context?.id ? String(msg.context.id) : undefined;
  const metaExtra: Record<string, unknown> = {
    source: "meta_whatsapp_cloud_api",
    messageType: type,
    ...(msg.timestamp ? { providerTimestamp: String(msg.timestamp) } : {}),
    ...(contextReplyId ? { replyToProviderMessageId: contextReplyId } : {}),
  };

  switch (type) {
    case "text": {
      const body = String(msg.text?.body || "").trim();
      return {
        content: body || "[Empty message]",
        attachments: contextReplyId ? { ...metaExtra } : undefined,
      };
    }
    case "image": {
      const caption = msg.image?.caption ? String(msg.image.caption).trim() : "";
      return {
        content: caption ? `[Image] ${caption}` : "[Image]",
        attachments: {
          ...metaExtra,
          media: {
            type: "image",
            id: msg.image?.id,
            mimeType: msg.image?.mime_type,
            sha256: msg.image?.sha256,
            caption: caption || undefined,
          },
        },
      };
    }
    case "document": {
      const filename = msg.document?.filename ? String(msg.document.filename) : "file";
      const caption = msg.document?.caption ? String(msg.document.caption).trim() : "";
      return {
        content: caption ? `[Document: ${filename}] ${caption}` : `[Document: ${filename}]`,
        attachments: {
          ...metaExtra,
          media: {
            type: "document",
            id: msg.document?.id,
            mimeType: msg.document?.mime_type,
            filename,
            sha256: msg.document?.sha256,
            caption: caption || undefined,
          },
        },
      };
    }
    case "video": {
      const caption = msg.video?.caption ? String(msg.video.caption).trim() : "";
      return {
        content: caption ? `[Video] ${caption}` : "[Video]",
        attachments: {
          ...metaExtra,
          media: {
            type: "video",
            id: msg.video?.id,
            mimeType: msg.video?.mime_type,
            sha256: msg.video?.sha256,
            caption: caption || undefined,
          },
        },
      };
    }
    case "audio": {
      const isVoice = Boolean(msg.audio?.voice);
      return {
        content: isVoice ? "[Voice Note]" : "[Audio]",
        attachments: {
          ...metaExtra,
          media: {
            type: "audio",
            id: msg.audio?.id,
            mimeType: msg.audio?.mime_type,
            voice: isVoice,
          },
        },
      };
    }
    case "location": {
      const loc = msg.location || {};
      const label = loc.name || loc.address || `${loc.latitude ?? ""}, ${loc.longitude ?? ""}`.trim();
      return {
        content: label ? `[Location: ${label}]` : "[Location]",
        attachments: {
          ...metaExtra,
          location: {
            latitude: loc.latitude,
            longitude: loc.longitude,
            name: loc.name,
            address: loc.address,
          },
        },
      };
    }
    case "contacts": {
      const list = Array.isArray(msg.contacts) ? msg.contacts : [];
      const names = list
        .map((c: any) => c?.name?.formatted_name || c?.name?.first_name || "Contact")
        .filter(Boolean)
        .join(", ");
      return {
        content: names ? `[Contact: ${names}]` : "[Shared Contact]",
        attachments: {
          ...metaExtra,
          contacts: list,
        },
      };
    }
    case "interactive": {
      const interactive = msg.interactive || {};
      const replyTitle =
        interactive.button_reply?.title ||
        interactive.list_reply?.title ||
        interactive.nfm_reply?.body ||
        "[Interactive Reply]";
      return {
        content: String(replyTitle),
        attachments: {
          ...metaExtra,
          interactive,
        },
      };
    }
    case "button": {
      return {
        content: String(msg.button?.text || "[Quick Reply]"),
        attachments: { ...metaExtra, button: msg.button },
      };
    }
    case "reaction": {
      const emoji = msg.reaction?.emoji ? String(msg.reaction.emoji) : "";
      return {
        content: emoji ? `[Reaction: ${emoji}]` : "[Reaction removed]",
        attachments: { ...metaExtra, reaction: msg.reaction },
      };
    }
    default:
      return {
        content: `[Unsupported message type: ${type}]`,
        attachments: metaExtra,
      };
  }
}

function mapMetaStatus(status?: string): ChatDeliveryStatus | null {
  switch (String(status || "").toLowerCase()) {
    case "sent":
      return "SENT";
    case "delivered":
      return "DELIVERED";
    case "read":
      return "READ";
    case "failed":
      return "FAILED";
    default:
      return null;
  }
}

export const metaWhatsappWebhookService = {
  verifyWebhookChallenge(mode?: string, verifyToken?: string, challenge?: string): { valid: boolean; challenge: string } {
    const expectedToken = env.META_WHATSAPP_VERIFY_TOKEN;
    if (!expectedToken) {
      logger.warn({ event: "meta_whatsapp_verify_failed", reason: "verify_token_not_configured" });
      return { valid: false, challenge: "" };
    }

    if (mode !== "subscribe" || !verifyToken || !challenge) {
      logger.warn({ event: "meta_whatsapp_verify_failed", reason: "invalid_query_params", mode: mode || null });
      return { valid: false, challenge: "" };
    }

    const matches = safeEqualUtf8(verifyToken, expectedToken);
    if (!matches) {
      logger.warn({ event: "meta_whatsapp_verify_failed", reason: "token_mismatch" });
      return { valid: false, challenge: "" };
    }

    logger.info({ event: "meta_whatsapp_verify_success" });
    return { valid: true, challenge };
  },

  verifyMetaSignature(rawBody: string | undefined, signatureHeader: string | undefined): { valid: boolean; reason?: string } {
    const appSecret = env.META_APP_SECRET;
    if (!appSecret) {
      if (env.NODE_ENV === "production") {
        logger.error({ event: "meta_whatsapp_signature_error", reason: "app_secret_missing_in_production" });
        return { valid: false, reason: "app_secret_not_configured" };
      }
      if (signatureHeader) {
        logger.warn({ event: "meta_whatsapp_signature_failed", reason: "signature_provided_without_app_secret" });
        return { valid: false, reason: "app_secret_not_configured" };
      }
      return { valid: true };
    }

    if (!rawBody || !signatureHeader || !signatureHeader.startsWith("sha256=")) {
      logger.warn({ event: "meta_whatsapp_signature_failed", reason: "missing_or_malformed_signature" });
      return { valid: false, reason: "invalid_signature" };
    }

    const expectedSig =
      "sha256=" + crypto.createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");

    if (!safeEqualUtf8(signatureHeader, expectedSig)) {
      logger.warn({ event: "meta_whatsapp_signature_failed", reason: "signature_mismatch" });
      return { valid: false, reason: "invalid_signature" };
    }

    return { valid: true };
  },

  async resolveWhatsAppChannel(phoneNumberId?: string, displayPhoneNumber?: string) {
    if (!phoneNumberId && !displayPhoneNumber) return null;

    if (phoneNumberId) {
      const byId = await prisma.connectedChannel.findFirst({
        where: {
          channelType: "WHATSAPP",
          status: { not: "DISCONNECTED" },
          OR: [{ identifier: phoneNumberId }, { connectionIdentifier: phoneNumberId }],
        },
      });
      if (byId) return byId;
    }

    const normalizedDisplay = normalizeDigits(displayPhoneNumber);
    if (normalizedDisplay) {
      const candidates = await prisma.connectedChannel.findMany({
        where: {
          channelType: "WHATSAPP",
          status: { not: "DISCONNECTED" },
        },
      });
      const matched = candidates.filter((c) => normalizeDigits(c.identifier) === normalizedDisplay);
      if (matched.length === 1) return matched[0];
    }

    return null;
  },

  async recordWebhookEventOnce(eventId: string, payload: unknown): Promise<boolean> {
    try {
      await prisma.webhookEvent.create({
        data: {
          provider: "META_WHATSAPP",
          eventId,
          payload: payload as any,
          status: "PROCESSED",
          processedAt: new Date(),
        },
      });
      return true;
    } catch (err: any) {
      if (err?.code === "P2002") {
        return false;
      }
      throw err;
    }
  },

  async processWebhookPayload(payload: MetaWebhookPayload) {
    const summary = {
      messagesProcessed: 0,
      messagesDeduplicated: 0,
      statusesProcessed: 0,
      statusesDeduplicated: 0,
      unknownAccounts: 0,
      errors: 0,
    };

    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change?.value;
        if (!value) continue;

        const phoneNumberId = value.metadata?.phone_number_id;
        const displayPhoneNumber = value.metadata?.display_phone_number;
        const channel = await this.resolveWhatsAppChannel(phoneNumberId, displayPhoneNumber);

        if (!channel) {
          summary.unknownAccounts++;
          logger.warn({
            event: "meta_whatsapp_unknown_account",
            phoneNumberId: phoneNumberId || null,
            wabaId: entry.id || null,
          });
          continue;
        }

        await prisma.connectedChannel
          .update({
            where: { id: channel.id },
            data: {
              lastWebhookAt: new Date(),
              webhookStatus: "HEALTHY",
            },
          })
          .catch(() => {});

        const contactsMap = new Map<string, string>();
        for (const c of value.contacts || []) {
          if (c.wa_id && c.profile?.name) {
            contactsMap.set(c.wa_id, c.profile.name);
          }
        }

        // 1. Incoming messages
        for (const msg of value.messages || []) {
          const providerMessageId = String(msg.id || "");
          const senderIdentifier = String(msg.from || "");
          if (!providerMessageId || !senderIdentifier) continue;

          try {
            const parsed = parseMetaMessage(msg);
            const senderName = contactsMap.get(senderIdentifier) || senderIdentifier;

            const result = await inboxService.ingestIncomingMessage({
              channelId: channel.id,
              channelType: "WHATSAPP",
              providerAccountId: phoneNumberId || channel.identifier,
              providerMessageId,
              senderIdentifier,
              senderName,
              content: parsed.content,
              attachments: parsed.attachments,
            });

            if (result.deduplicated) {
              summary.messagesDeduplicated++;
              logger.info({
                event: "meta_whatsapp_duplicate_message",
                channelId: channel.id,
                providerMessageId,
              });
            } else {
              summary.messagesProcessed++;
              await this.recordWebhookEventOnce(`msg:${providerMessageId}`, {
                wabaId: entry.id,
                phoneNumberId,
                providerMessageId,
                type: msg.type || "text",
              }).catch(() => {});
              logger.info({
                event: "meta_whatsapp_message_processed",
                customerId: channel.customerId,
                channelId: channel.id,
                providerMessageId,
                messageType: msg.type || "text",
              });
            }
          } catch (err: any) {
            summary.errors++;
            logger.error({
              event: "meta_whatsapp_message_error",
              channelId: channel.id,
              providerMessageId,
              error: err?.message || "Unknown error",
            });
          }
        }

        // 2. Delivery & read status updates
        for (const st of value.statuses || []) {
          const providerMessageId = String(st.id || "");
          const nextStatus = mapMetaStatus(st.status);
          if (!providerMessageId || !nextStatus) continue;

          const dedupeKey = `status:${providerMessageId}:${nextStatus}:${st.timestamp || ""}`;
          try {
            const isNew = await this.recordWebhookEventOnce(dedupeKey, {
              wabaId: entry.id,
              phoneNumberId,
              providerMessageId,
              status: nextStatus,
            });

            if (!isNew) {
              summary.statusesDeduplicated++;
              logger.info({
                event: "meta_whatsapp_duplicate_status",
                channelId: channel.id,
                providerMessageId,
                status: nextStatus,
              });
              continue;
            }

            const existingMessage = await prisma.chatMessage.findFirst({
              where: {
                providerMessageId,
                conversation: {
                  customerId: channel.customerId,
                },
              },
              select: {
                id: true,
                conversationId: true,
                status: true,
                errorReason: true,
              },
            });

            if (!existingMessage) {
              logger.info({
                event: "meta_whatsapp_status_message_not_found",
                customerId: channel.customerId,
                providerMessageId,
                status: nextStatus,
              });
              continue;
            }

            const currentRank = STATUS_RANK[existingMessage.status] || 0;
            const nextRank = STATUS_RANK[nextStatus] || 0;
            const shouldUpdateStatus = nextStatus === "FAILED" || nextRank >= currentRank;

            if (!shouldUpdateStatus) {
              continue;
            }

            const errorReason =
              nextStatus === "FAILED"
                ? String(
                    st.errors?.[0]?.error_data?.details ||
                      st.errors?.[0]?.title ||
                      st.errors?.[0]?.message ||
                      "Message delivery failed",
                  ).slice(0, 300)
                : null;

            const updated = await prisma.chatMessage.update({
              where: { id: existingMessage.id },
              data: {
                status: nextStatus,
                errorReason: nextStatus === "FAILED" ? errorReason : existingMessage.errorReason,
              },
            });

            realtimeBus.emitInboxEvent(channel.customerId, "message_status", {
              conversationId: existingMessage.conversationId,
              messageId: updated.id,
              providerMessageId,
              status: updated.status,
              errorReason: updated.errorReason,
            });

            summary.statusesProcessed++;
            logger.info({
              event: "meta_whatsapp_status_processed",
              customerId: channel.customerId,
              channelId: channel.id,
              providerMessageId,
              status: nextStatus,
            });
          } catch (err: any) {
            summary.errors++;
            logger.error({
              event: "meta_whatsapp_status_error",
              channelId: channel.id,
              providerMessageId,
              error: err?.message || "Unknown error",
            });
          }
        }
      }
    }

    return summary;
  },
};
