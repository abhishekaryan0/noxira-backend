import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { prisma } from "../../../config/prisma.js";
import { ApiError } from "../../../utils/api-error.js";
import { realtimeBus } from "../../../utils/realtime-bus.js";
import type { WidgetConfig } from "../validators/widget.validators.js";
import { evaluateBusinessHours } from "./widget-config.service.js";
import type { widgetSessionService } from "./widget-session.service.js";

type ValidSession = Awaited<ReturnType<typeof widgetSessionService.requireValidSession>>;

const UPLOAD_ROOT = path.resolve(process.cwd(), "uploads", "widgets");
const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
]);
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5MB

async function ensureWebsiteChatChannel(customerId: string) {
  let channel = await prisma.connectedChannel.findFirst({
    where: { customerId, channelType: "WEBSITE_CHAT" },
  });
  if (!channel) {
    channel = await prisma.connectedChannel.create({
      data: {
        customerId,
        channelType: "WEBSITE_CHAT",
        name: "Website Live Chat",
        identifier: "website-widget",
        status: "CONNECTED",
        webhookStatus: "HEALTHY",
      },
    });
  }
  return channel;
}

async function resolveAssignee(customerId: string, config: WidgetConfig) {
  if (config.routing.defaultAgentId) {
    const member = await prisma.teamMember.findFirst({
      where: { id: config.routing.defaultAgentId, customerId },
    });
    if (member) {
      return { assignedToId: member.id, assignedToName: member.name };
    }
  }

  if (config.routing.autoAssign && config.routing.roundRobin) {
    const members = await prisma.teamMember.findMany({
      where: { customerId },
      orderBy: [{ activeChats: "asc" }, { createdAt: "asc" }],
      take: 1,
    });
    if (members[0]) {
      return { assignedToId: members[0].id, assignedToName: members[0].name };
    }
  }

  return { assignedToId: null, assignedToName: null };
}

export const widgetMessageService = {
  async getConversationMessages(session: ValidSession) {
    if (!session.conversationId) {
      return { conversation: null, messages: [] };
    }

    const config = session.widget.publishedConfig as unknown as WidgetConfig;
    if (!config.behavior.showHistoryForReturning) {
      return { conversation: null, messages: [] };
    }

    const conv = await prisma.conversation.findFirst({
      where: {
        id: session.conversationId,
        customerId: session.widget.customerId,
        websiteWidgetId: session.widget.id,
      },
      include: {
        messages: {
          where: { isInternalNote: false },
          orderBy: { createdAt: "asc" },
        },
      },
    });

    if (!conv) {
      return { conversation: null, messages: [] };
    }

    return {
      conversation: {
        status: conv.status.toLowerCase(),
        assignedToName: conv.assignedToName,
        createdAt: conv.createdAt.toISOString(),
      },
      messages: conv.messages.map((m) => ({
        sender: m.sender.toLowerCase(),
        senderName: m.senderName,
        content: m.content,
        status: m.status.toLowerCase(),
        attachments: m.attachments || [],
        timestamp: m.createdAt.toISOString(),
      })),
    };
  },

  async sendVisitorMessage(
    session: ValidSession,
    input: {
      content: string;
      clientMessageId?: string;
      attachmentIds?: string[];
      pageUrl?: string;
      referrerUrl?: string;
      startNewConversation?: boolean;
    },
  ) {
    const widget = session.widget;
    const config = widget.publishedConfig as unknown as WidgetConfig;
    const availability = evaluateBusinessHours(config);

    if (!availability.isOnline && !config.offline.allowStartConversation) {
      throw ApiError.forbidden("Live chat is currently offline");
    }

    if (
      !availability.isOnline &&
      config.offline.requireContactForFollowUp &&
      !session.visitor.email &&
      !session.visitor.phone
    ) {
      throw ApiError.badRequest("Please provide your email or phone number so we can follow up");
    }

    // Deduplication / idempotency check
    const providerMessageId = input.clientMessageId
      ? `wmsg:${session.id}:${input.clientMessageId}`
      : undefined;

    if (providerMessageId) {
      const existingMsg = await prisma.chatMessage.findUnique({
        where: { providerMessageId },
      });
      if (existingMsg) {
        return {
          deduplicated: true,
          message: {
            sender: existingMsg.sender.toLowerCase(),
            senderName: existingMsg.senderName,
            content: existingMsg.content,
            status: existingMsg.status.toLowerCase(),
            attachments: existingMsg.attachments || [],
            timestamp: existingMsg.createdAt.toISOString(),
          },
        };
      }
    }

    // Validate attachments belong to this widget
    let attachmentPayload: Array<{ name: string; mimeType: string; sizeBytes: number; url: string }> = [];
    if (input.attachmentIds?.length) {
      if (!config.behavior.allowAttachments) {
        throw ApiError.forbidden("File attachments are disabled on this widget");
      }
      const files = await prisma.websiteWidgetAttachment.findMany({
        where: { id: { in: input.attachmentIds }, widgetId: widget.id },
      });
      attachmentPayload = files.map((f) => ({
        name: f.fileName,
        mimeType: f.mimeType,
        sizeBytes: f.sizeBytes,
        url: `/api/v1/public/widgets/${widget.publicKey}/attachments/${f.id}`,
      }));
    }

    const now = new Date();
    const visitorName =
      session.visitor.name || session.visitor.email || session.visitor.phone || "Website Visitor";
    const customerIdentifier =
      session.visitor.phone || session.visitor.email || `visitor:${session.visitor.id.slice(0, 8)}`;

    let conversation =
      session.conversationId && !input.startNewConversation
        ? await prisma.conversation.findFirst({
            where: {
              id: session.conversationId,
              customerId: widget.customerId,
              websiteWidgetId: widget.id,
            },
          })
        : null;

    if (conversation && conversation.status === "RESOLVED" && !config.behavior.allowReopen) {
      conversation = null;
    }

    const preChannel = !conversation ? await ensureWebsiteChatChannel(widget.customerId) : null;
    const preAssignee = !conversation ? await resolveAssignee(widget.customerId, config) : null;

    const result = await prisma.$transaction(
      async (tx) => {
        if (!conversation) {
          conversation = await tx.conversation.create({
            data: {
              customerId: widget.customerId,
              channelId: preChannel!.id,
              channelType: "WEBSITE_CHAT",
              websiteWidgetId: widget.id,
              customerName: visitorName,
              customerIdentifier,
              customerEmail: session.visitor.email,
              status: "UNREAD",
              priority: "MEDIUM",
              assignedToId: preAssignee!.assignedToId,
              assignedToName: preAssignee!.assignedToName,
              tags: availability.isOnline ? ["website-chat"] : ["website-chat", "offline"],
              lastMessage: input.content,
              lastMessageTime: now,
              lastMessageSender: "CUSTOMER",
              unreadCount: 1,
              metadata: {
                source: "website_widget",
                widgetName: widget.name,
                pageUrl: input.pageUrl || session.visitor.lastPageUrl,
                referrerUrl: input.referrerUrl || session.visitor.lastReferrerUrl,
                userAgent: session.visitor.userAgent,
                customFields: session.visitor.customFields || {},
                offlineSubmission: !availability.isOnline,
              },
            },
          });

          await tx.websiteWidgetSession.update({
            where: { id: session.id },
            data: { conversationId: conversation.id },
          });
        } else {
          conversation = await tx.conversation.update({
            where: { id: conversation.id },
            data: {
              status: conversation.status === "RESOLVED" ? "OPEN" : "UNREAD",
              lastMessage: input.content,
              lastMessageTime: now,
              lastMessageSender: "CUSTOMER",
              unreadCount: { increment: 1 },
            },
          });
        }

        const msg = await tx.chatMessage.create({
          data: {
            conversationId: conversation.id,
            providerMessageId,
            sender: "CUSTOMER",
            senderName: visitorName,
            content: input.content,
            status: "DELIVERED",
            channelType: "WEBSITE_CHAT",
            isInternalNote: false,
            attachments: attachmentPayload.length ? (attachmentPayload as any) : undefined,
          },
        });

        return { conversation, msg };
      },
      { timeout: 15000 },
    );

    await Promise.all([
      prisma.websiteWidget.update({
        where: { id: widget.id },
        data: { lastActivityAt: now },
      }),
      prisma.websiteWidgetEvent.create({
        data: {
          widgetId: widget.id,
          visitorId: session.visitor.id,
          eventType: availability.isOnline ? "VISITOR_MESSAGE" : "OFFLINE_MESSAGE_SUBMITTED",
          metadata: { pageUrl: input.pageUrl || session.visitor.lastPageUrl },
        },
      }),
    ]);

    const formattedMsg = {
      sender: "customer",
      senderName: visitorName,
      content: result.msg.content,
      status: "delivered",
      attachments: attachmentPayload,
      timestamp: result.msg.createdAt.toISOString(),
    };

    realtimeBus.emitInboxEvent(widget.customerId, "inbox_message", {
      conversationId: result.conversation.id,
      channelType: "website_chat",
      message: formattedMsg,
    });

    realtimeBus.emitWidgetSessionEvent(session.id, "message", formattedMsg);

    return {
      deduplicated: false,
      isOffline: !availability.isOnline,
      message: formattedMsg,
    };
  },

  async saveAttachment(
    session: ValidSession,
    file: { originalname: string; mimetype: string; size: number; buffer: Buffer },
  ) {
    const config = session.widget.publishedConfig as unknown as WidgetConfig;
    if (!config.behavior.allowAttachments) {
      throw ApiError.forbidden("Attachments are disabled on this widget");
    }
    if (!ALLOWED_MIME_TYPES.has(file.mimetype)) {
      throw ApiError.badRequest("Unsupported file type");
    }
    if (file.size > MAX_FILE_BYTES) {
      throw ApiError.badRequest("File exceeds 5MB limit");
    }

    const widgetDir = path.join(UPLOAD_ROOT, session.widget.id);
    fs.mkdirSync(widgetDir, { recursive: true });
    const safeExt = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, "").slice(0, 10);
    const storageKey = `${crypto.randomUUID()}${safeExt}`;
    fs.writeFileSync(path.join(widgetDir, storageKey), file.buffer);

    const record = await prisma.websiteWidgetAttachment.create({
      data: {
        widgetId: session.widget.id,
        conversationId: session.conversationId,
        fileName: file.originalname.slice(0, 120),
        mimeType: file.mimetype,
        sizeBytes: file.size,
        storageKey,
      },
    });

    return {
      id: record.id,
      name: record.fileName,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      url: `/api/v1/public/widgets/${session.widget.publicKey}/attachments/${record.id}`,
    };
  },

  async getAttachmentFile(publicKey: string, attachmentId: string, session: ValidSession) {
    const record = await prisma.websiteWidgetAttachment.findFirst({
      where: {
        id: attachmentId,
        widgetId: session.widget.id,
        widget: { publicKey },
      },
    });
    if (!record) throw ApiError.notFound("Attachment not found");
    const fullPath = path.join(UPLOAD_ROOT, session.widget.id, record.storageKey);
    if (!fs.existsSync(fullPath)) throw ApiError.notFound("File not found on storage");
    return { record, fullPath };
  },
};
