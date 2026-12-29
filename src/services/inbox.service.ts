import { prisma } from "../config/prisma.js";
import { logger } from "../config/logger.js";
import { ApiError } from "../utils/api-error.js";
import { realtimeBus } from "../utils/realtime-bus.js";
import { telegramWorkerService } from "../modules/telegram/telegram-worker.service.js";
import { telegramBotService } from "../modules/telegram-bot/telegram-bot.service.js";
import { notificationService } from "../modules/notifications/notification.service.js";
import type { Prisma, SavedReplyCategory, SocialChannelType, TeamMemberRole, TeamMemberStatus } from "@prisma/client";

export interface InboxAccessScope {
  requiredAssigneeId?: string;
  restrictedTeamIds?: string[];
  canViewTeam?: boolean;
}

async function findScopedConversation(
  conversationId: string,
  customerId: string | undefined,
  scope?: string | InboxAccessScope,
) {
  const access: InboxAccessScope =
    typeof scope === "string" ? { requiredAssigneeId: scope } : scope || {};

  const conv = await prisma.conversation.findFirst({
    where: { id: conversationId, ...(customerId ? { customerId } : {}) },
    include: {
      channel: {
        select: {
          id: true,
          teamAccess: { select: { teamId: true } },
        },
      },
    },
  });
  if (!conv) throw ApiError.notFound("Conversation not found");

  if (access.restrictedTeamIds) {
    const channelTeamIds = conv.channel.teamAccess.map((ta) => ta.teamId);
    const hasChannelAccess = channelTeamIds.some((tid) => access.restrictedTeamIds!.includes(tid));
    if (!hasChannelAccess) {
      throw ApiError.forbidden("You no longer have team access to this channel");
    }

    if (access.requiredAssigneeId) {
      const isMine = conv.assignedToId === access.requiredAssigneeId;
      const inMyTeam = conv.assignedTeamId && access.restrictedTeamIds.includes(conv.assignedTeamId);
      const isAllowedByTeam = inMyTeam && (access.canViewTeam || conv.assignedToId === null);
      if (!isMine && !isAllowedByTeam) {
        throw ApiError.forbidden("You can only access conversations assigned to you or your team");
      }
    }
  } else if (access.requiredAssigneeId && conv.assignedToId !== access.requiredAssigneeId) {
    throw ApiError.forbidden("You can only access conversations assigned to you");
  }

  return conv;
}

export const inboxService = {
  async listConversations(
    customerId?: string,
    opts?: {
      channelType?: string;
      channelId?: string;
      teamId?: string;
      status?: string;
      search?: string;
      assignedToId?: string;
      unassignedOnly?: boolean;
      restrictedTeamIds?: string[];
      canViewTeam?: boolean;
      page?: number;
      limit?: number;
    },
  ) {
    const where: any = {};
    if (customerId) where.customerId = customerId;
    if (opts?.channelId && opts.channelId !== "all") {
      where.channelId = opts.channelId;
    }
    if (opts?.teamId && opts.teamId !== "all") {
      where.assignedTeamId = opts.teamId === "unassigned" ? null : opts.teamId;
    }
    if (opts?.channelType && opts.channelType !== "all") {
      where.channelType = opts.channelType.toUpperCase();
    }
    if (opts?.status && opts.status !== "all") {
      where.status = opts.status.toUpperCase();
    }

    if (opts?.restrictedTeamIds) {
      const safeTeamIds =
        opts.restrictedTeamIds.length > 0
          ? opts.restrictedTeamIds
          : ["00000000-0000-0000-0000-000000000000"];

      where.channel = {
        teamAccess: { some: { teamId: { in: safeTeamIds } } },
      };

      if (opts.assignedToId) {
        where.OR = [
          { assignedToId: opts.assignedToId },
          { assignedTeamId: { in: safeTeamIds }, assignedToId: null },
          ...(opts.canViewTeam ? [{ assignedTeamId: { in: safeTeamIds } }] : []),
        ];
      } else {
        where.AND = [
          {
            OR: [
              { channel: { teamAccess: { some: { teamId: { in: safeTeamIds } } } } },
              { assignedTeamId: { in: safeTeamIds } },
            ],
          },
        ];
      }
    } else if (opts?.assignedToId) {
      where.assignedToId = opts.assignedToId;
    }

    if (opts?.unassignedOnly) {
      where.assignedToId = null;
    }

    if (opts?.search) {
      const searchOr = [
        { customerName: { contains: opts.search, mode: "insensitive" } },
        { customerIdentifier: { contains: opts.search, mode: "insensitive" } },
        { customerEmail: { contains: opts.search, mode: "insensitive" } },
        { lastMessage: { contains: opts.search, mode: "insensitive" } },
      ];
      if (where.OR) {
        where.AND = [...(where.AND || []), { OR: where.OR }, { OR: searchOr }];
        delete where.OR;
      } else {
        where.OR = searchOr;
      }
    }

    const includeClause = {
      channel: {
        select: {
          id: true,
          name: true,
          channelType: true,
          connectionType: true,
          status: true,
          identifier: true,
        },
      },
      internalNotes: { orderBy: { createdAt: "asc" as const } },
    };

    if (opts?.page && opts?.limit) {
      const skip = (opts.page - 1) * opts.limit;
      const [total, items] = await Promise.all([
        prisma.conversation.count({ where }),
        prisma.conversation.findMany({
          where,
          include: includeClause,
          orderBy: { lastMessageTime: "desc" },
          skip,
          take: opts.limit,
        }),
      ]);
      return {
        items,
        meta: {
          total,
          page: opts.page,
          limit: opts.limit,
          totalPages: Math.max(1, Math.ceil(total / opts.limit)),
        },
      };
    }

    return prisma.conversation.findMany({
      where,
      include: {
        ...includeClause,
        messages: { orderBy: { createdAt: "asc" } },
      },
      orderBy: { lastMessageTime: "desc" },
    });
  },

  async getConversationDetails(
    conversationId: string,
    customerId: string | undefined,
    scope?: string | InboxAccessScope,
  ) {
    await findScopedConversation(conversationId, customerId, scope);
    const conv = await prisma.conversation.findUnique({
      where: { id: conversationId },
      include: {
        channel: {
          select: {
            id: true,
            name: true,
            channelType: true,
            connectionType: true,
            status: true,
            identifier: true,
          },
        },
        assignedTeam: { select: { id: true, name: true } },
        assignedTo: { select: { id: true, name: true, email: true, role: true } },
        internalNotes: { orderBy: { createdAt: "desc" } },
        assignmentHistory: { orderBy: { createdAt: "desc" }, take: 25 },
      },
    });
    if (!conv) throw ApiError.notFound("Conversation not found");
    return conv;
  },

  async markConversationRead(
    conversationId: string,
    customerId: string | undefined,
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);
    const updated = await prisma.conversation.update({
      where: { id: conversationId },
      data: {
        unreadCount: 0,
        ...(conv.status === "UNREAD" ? { status: "OPEN" } : {}),
      },
    });
    realtimeBus.emitInboxEvent(conv.customerId, "status", { conversationId, status: updated.status, unreadCount: 0 });
    return updated;
  },

  async listConversationMessages(
    conversationId: string,
    customerId: string | undefined,
    opts?: { page?: number; limit?: number },
    scope?: string | InboxAccessScope,
  ) {
    await findScopedConversation(conversationId, customerId, scope);

    const limit = Math.min(200, Math.max(1, opts?.limit || 100));
    const page = Math.max(1, opts?.page || 1);
    const skip = (page - 1) * limit;

    const [total, items] = await Promise.all([
      prisma.chatMessage.count({ where: { conversationId } }),
      prisma.chatMessage.findMany({
        where: { conversationId },
        include: { emailMetadata: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        skip,
        take: limit,
      }),
    ]);

    return {
      items,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  },

  async dispatchToChannelProvider(params: {
    channelId: string;
    channelType: SocialChannelType;
    customerIdentifier: string;
    content: string;
    attachments?: unknown;
  }): Promise<{ providerMessageId?: string; status: "SENT" | "DELIVERED" }> {
    const channel = await prisma.connectedChannel.findUnique({
      where: { id: params.channelId },
      select: { id: true, connectionType: true, status: true },
    });

    if (params.channelType === "TELEGRAM") {
      if (!channel) {
        throw ApiError.notFound("Originating Telegram channel connection was not found.");
      }
      if (channel.connectionType === "PERSONAL") {
        const sent = await telegramWorkerService.sendPersonalMessage({
          channelId: channel.id,
          recipientIdentifier: params.customerIdentifier,
          content: params.content,
        });
        return { providerMessageId: sent.providerMessageId, status: "SENT" };
      }
      if (channel.connectionType === "TELEGRAM_BOT") {
        const sent = await telegramBotService.sendBotReply({
          channelId: channel.id,
          chatId: params.customerIdentifier,
          content: params.content,
          attachments: Array.isArray(params.attachments) ? (params.attachments as any[]) : undefined,
        });
        return { providerMessageId: sent.providerMessageId, status: "SENT" };
      }
    }

    return { status: "SENT" };
  },

  async sendMessage(
    conversationId: string,
    customerId: string | undefined,
    data: {
      content: string;
      senderName: string;
      senderUserId?: string;
      clientMessageId?: string;
      isInternalNote?: boolean;
      attachments?: unknown;
      emailOptions?: {
        to?: string[];
        cc?: string[];
        bcc?: string[];
        subject?: string;
        htmlBody?: string;
        inReplyTo?: string;
        references?: string;
        fromChannelId?: string;
      };
    },
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);

    if (data.clientMessageId) {
      const existing = await prisma.chatMessage.findFirst({
        where: { conversationId, clientMessageId: data.clientMessageId },
      });
      if (existing && existing.status !== "FAILED") {
        return existing;
      }
    }

    const created = await prisma.$transaction(async (tx) => {
      const msg = await tx.chatMessage.create({
        data: {
          customerId: conv.customerId,
          conversationId,
          channelId: conv.channelId,
          senderUserId: data.senderUserId || null,
          clientMessageId: data.clientMessageId || null,
          sender: "AGENT",
          senderName: data.senderName,
          content: data.content,
          status: data.isInternalNote ? "SENT" : "SENDING",
          channelType: conv.channelType,
          isInternalNote: Boolean(data.isInternalNote),
          attachments: data.attachments ? (data.attachments as any) : undefined,
        },
      });

      if (!data.isInternalNote) {
        await tx.conversation.update({
          where: { id: conversationId },
          data: {
            lastMessage: data.content,
            lastMessageTime: new Date(),
            lastMessageSender: "AGENT",
            unreadCount: 0,
          },
        });
      }

      return msg;
    });

    if (data.isInternalNote) {
      return created;
    }

    if (conv.channelType === "EMAIL") {
      try {
        const { emailMailboxService } = await import("../modules/email/email-mailbox.service.js");
        const targetChannelId = data.emailOptions?.fromChannelId || conv.channelId;
        const latestMeta = await prisma.emailMessageMetadata.findFirst({
          where: { conversationId },
          orderBy: { createdAt: "desc" },
        });
        const convMeta = (conv.metadata || {}) as { subject?: string; providerThreadId?: string };
        const baseSubject = data.emailOptions?.subject?.trim() || latestMeta?.subject || convMeta.subject || "Customer Inquiry";
        const replySubject = /^re:/i.test(baseSubject) ? baseSubject : `Re: ${baseSubject}`;
        const toList =
          data.emailOptions?.to && data.emailOptions.to.length > 0
            ? data.emailOptions.to
            : [conv.customerEmail || conv.customerIdentifier];
        const inReplyTo = data.emailOptions?.inReplyTo || latestMeta?.rfcMessageId || undefined;
        const references =
          data.emailOptions?.references ||
          [latestMeta?.referencesHeader, latestMeta?.rfcMessageId].filter(Boolean).join(" ") ||
          undefined;

        const sentEmail = await emailMailboxService.sendMailboxEmail(conv.customerId, targetChannelId, {
          to: toList,
          cc: data.emailOptions?.cc,
          bcc: data.emailOptions?.bcc,
          subject: replySubject,
          html: data.emailOptions?.htmlBody || `<p>${data.content.replace(/\n/g, "<br/>")}</p>`,
          text: data.content,
          inReplyTo,
          references,
          threadId: latestMeta?.providerThreadId?.replace(/^gmail_thread:/, "") || undefined,
        });

        const mailbox = await prisma.emailMailboxState.findUnique({
          where: { channelId: targetChannelId },
          select: { emailAddress: true, displayName: true },
        });

        const sentMsg = await prisma.$transaction(async (tx) => {
          const updated = await tx.chatMessage.update({
            where: { id: created.id },
            data: {
              status: "SENT",
              providerMessageId: sentEmail.providerMessageId,
            },
          });
          await tx.emailMessageMetadata.create({
            data: {
              chatMessageId: updated.id,
              customerId: conv.customerId,
              conversationId,
              channelId: targetChannelId,
              direction: "OUTBOUND",
              fromAddress: mailbox?.emailAddress || conv.customerIdentifier,
              fromName: mailbox?.displayName || data.senderName,
              toAddresses: toList,
              ccAddresses: data.emailOptions?.cc || [],
              bccAddresses: data.emailOptions?.bcc || [],
              subject: replySubject,
              htmlBody: sentEmail.htmlBody,
              textBody: sentEmail.textBody,
              rfcMessageId: sentEmail.rfcMessageId,
              inReplyTo: inReplyTo || null,
              referencesHeader: references || null,
              providerThreadId: latestMeta?.providerThreadId || null,
              providerMessageId: sentEmail.providerMessageId,
            },
          });
          return updated;
        });

        const fullMsg = await prisma.chatMessage.findUnique({
          where: { id: sentMsg.id },
          include: { emailMetadata: true },
        });
        realtimeBus.emitInboxEvent(conv.customerId, "message", { conversationId, message: fullMsg || sentMsg });
        return fullMsg || sentMsg;
      } catch (err: any) {
        const failed = await prisma.chatMessage.update({
          where: { id: created.id },
          data: {
            status: "FAILED",
            errorReason: String(err?.message || "Email send failed").slice(0, 300),
          },
        });
        realtimeBus.emitInboxEvent(conv.customerId, "message", { conversationId, message: failed });
        return failed;
      }
    }

    if (conv.channelType === "WEBSITE_CHAT") {
      const activeSessions = await prisma.websiteWidgetSession.findMany({
        where: { conversationId, expiresAt: { gt: new Date() } },
        select: { id: true },
      });
      const delivered = await prisma.chatMessage.update({
        where: { id: created.id },
        data: { status: "DELIVERED" },
      });
      const payload = {
        sender: "agent",
        senderName: delivered.senderName,
        content: delivered.content,
        status: "delivered",
        attachments: delivered.attachments || [],
        timestamp: delivered.createdAt.toISOString(),
      };
      for (const s of activeSessions) {
        realtimeBus.emitWidgetSessionEvent(s.id, "message", payload);
      }
      realtimeBus.emitInboxEvent(conv.customerId, "message", { conversationId, message: delivered });
      return delivered;
    }

    try {
      const result = await this.dispatchToChannelProvider({
        channelId: conv.channelId,
        channelType: conv.channelType,
        customerIdentifier: conv.customerIdentifier,
        content: data.content,
        attachments: data.attachments,
      });

      const persisted = await prisma.chatMessage.update({
        where: { id: created.id },
        data: {
          status: result.status,
          providerMessageId: result.providerMessageId,
          errorReason: null,
        },
      });

      logger.info(
        {
          event: "inbox_message_sent",
          messageId: persisted.id,
          conversationId,
          customerId: conv.customerId,
          channelId: conv.channelId,
          channelType: conv.channelType,
          status: persisted.status,
        },
        "Outgoing message persisted and accepted by provider",
      );

      realtimeBus.emitInboxEvent(conv.customerId, "message", { conversationId, message: persisted });
      return persisted;
    } catch (err: any) {
      const errorReason = String(err?.message || "Provider failed to accept outgoing message").slice(0, 400);
      const failed = await prisma.chatMessage.update({
        where: { id: created.id },
        data: {
          status: "FAILED",
          errorReason,
        },
      });

      logger.error(
        {
          event: "inbox_message_send_failed",
          messageId: failed.id,
          conversationId,
          customerId: conv.customerId,
          channelId: conv.channelId,
          channelType: conv.channelType,
          errorReason,
        },
        "Outgoing message failed provider dispatch; preserved as FAILED",
      );

      realtimeBus.emitInboxEvent(conv.customerId, "message", { conversationId, message: failed });
      return failed;
    }
  },

  async retryMessage(
    conversationId: string,
    messageId: string,
    customerId: string | undefined,
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);
    const existing = await prisma.chatMessage.findFirst({
      where: { id: messageId, conversationId },
    });
    if (!existing) throw ApiError.notFound("Message not found");
    if (existing.status !== "FAILED") return existing;

    await prisma.chatMessage.update({
      where: { id: existing.id },
      data: { status: "SENDING", errorReason: null },
    });

    try {
      const result = await this.dispatchToChannelProvider({
        channelId: conv.channelId,
        channelType: conv.channelType,
        customerIdentifier: conv.customerIdentifier,
        content: existing.content,
        attachments: existing.attachments,
      });

      const updated = await prisma.chatMessage.update({
        where: { id: existing.id },
        data: {
          status: result.status,
          providerMessageId: result.providerMessageId,
          errorReason: null,
        },
      });
      realtimeBus.emitInboxEvent(conv.customerId, "message", { conversationId, message: updated });
      return updated;
    } catch (err: any) {
      const errorReason = String(err?.message || "Retry failed").slice(0, 400);
      const failed = await prisma.chatMessage.update({
        where: { id: existing.id },
        data: { status: "FAILED", errorReason },
      });
      realtimeBus.emitInboxEvent(conv.customerId, "message", { conversationId, message: failed });
      return failed;
    }
  },

  async updateStatus(
    conversationId: string,
    customerId: string | undefined,
    status: "OPEN" | "UNREAD" | "RESOLVED",
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);

    const updated = await prisma.conversation.update({
      where: { id: conversationId },
      data: { status, ...(status === "OPEN" ? { unreadCount: 0 } : {}) },
    });
    realtimeBus.emitInboxEvent(conv.customerId, "status", {
      conversationId,
      status: updated.status,
      unreadCount: updated.unreadCount,
    });
    return updated;
  },

  async assignAgent(
    conversationId: string,
    customerId: string | undefined,
    data: {
      agentId: string | null;
      agentName: string | null;
      teamId?: string | null;
      teamName?: string | null;
      assignedByName?: string;
    },
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);

    let resolvedAgentName = data.agentName || null;
    if (data.agentId) {
      const member = await prisma.teamMember.findFirst({
        where: { id: data.agentId, customerId: conv.customerId, deletedAt: null },
        select: { id: true, name: true },
      });
      if (!member) throw ApiError.badRequest("Selected agent does not belong to this workspace.");
      resolvedAgentName = member.name;
    }

    let resolvedTeamName = data.teamName;
    if (data.teamId) {
      const team = await prisma.team.findFirst({
        where: { id: data.teamId, customerId: conv.customerId },
        select: { id: true, name: true },
      });
      if (!team) throw ApiError.badRequest("Selected team does not belong to this workspace.");
      resolvedTeamName = team.name;
    }

    const updated = await prisma.$transaction(async (tx) => {
      const next = await tx.conversation.update({
        where: { id: conversationId },
        data: {
          assignedToId: data.agentId || null,
          assignedToName: resolvedAgentName,
          ...(data.teamId !== undefined
            ? {
                assignedTeamId: data.teamId || null,
                assignedTeamName: data.teamId ? resolvedTeamName || null : null,
              }
            : {}),
        },
      });

      await tx.conversationAssignmentHistory.create({
        data: {
          customerId: conv.customerId,
          conversationId,
          previousAssigneeId: conv.assignedToId,
          previousAssigneeName: conv.assignedToName,
          newAssigneeId: next.assignedToId,
          newAssigneeName: next.assignedToName,
          assignedByName: data.assignedByName || "Workspace User",
          reason: next.assignedToName
            ? `Assigned to ${next.assignedToName}${next.assignedTeamName ? ` (${next.assignedTeamName})` : ""}`
            : next.assignedTeamName
              ? `Assigned to team ${next.assignedTeamName}`
              : "Unassigned",
        },
      });

      return next;
    });

    realtimeBus.emitInboxEvent(conv.customerId, "assignment", {
      conversationId,
      assignedToId: updated.assignedToId,
      assignedToName: updated.assignedToName,
      assignedTeamId: updated.assignedTeamId,
      assignedTeamName: updated.assignedTeamName,
    });

    if (updated.assignedToId) {
      void prisma.teamMember
        .findUnique({ where: { id: updated.assignedToId }, select: { userId: true } })
        .then((tm) => {
          if (tm?.userId) {
            return notificationService.notifyUser({
              customerId: conv.customerId,
              recipientUserId: tm.userId,
              type: "ASSIGNMENT",
              title: "Conversation assigned to you",
              description: `${conv.customerName} (${conv.channelType}) was assigned to you.`,
              entityType: "conversation",
              entityId: conversationId,
            });
          }
          return null;
        })
        .catch(() => {});
    }

    return updated;
  },

  async updatePriority(
    conversationId: string,
    customerId: string | undefined,
    priority: "LOW" | "MEDIUM" | "HIGH",
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);
    const updated = await prisma.conversation.update({
      where: { id: conversationId },
      data: { priority },
    });
    realtimeBus.emitInboxEvent(conv.customerId, "conversation", { conversation: updated });
    return updated;
  },

  async updateContactDetails(
    conversationId: string,
    customerId: string | undefined,
    data: { customerName?: string; customerEmail?: string | null; customerCity?: string | null },
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);
    const updated = await prisma.$transaction(async (tx) => {
      const nextConv = await tx.conversation.update({
        where: { id: conversationId },
        data: {
          ...(data.customerName !== undefined ? { customerName: data.customerName } : {}),
          ...(data.customerEmail !== undefined ? { customerEmail: data.customerEmail } : {}),
          ...(data.customerCity !== undefined ? { customerCity: data.customerCity } : {}),
        },
      });

      await tx.contact.updateMany({
        where: {
          customerId: conv.customerId,
          mobile: conv.customerIdentifier,
        },
        data: {
          ...(data.customerName !== undefined ? { name: data.customerName } : {}),
          ...(data.customerEmail !== undefined ? { email: data.customerEmail } : {}),
          ...(data.customerCity !== undefined ? { city: data.customerCity } : {}),
        },
      });

      return nextConv;
    });

    realtimeBus.emitInboxEvent(conv.customerId, "conversation", { conversation: updated });
    return updated;
  },

  async updateTags(
    conversationId: string,
    customerId: string | undefined,
    tags: string[],
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);
    const deduped = Array.from(new Set(tags.map((t) => t.trim()).filter(Boolean)));
    const updated = await prisma.conversation.update({
      where: { id: conversationId },
      data: { tags: deduped },
    });
    realtimeBus.emitInboxEvent(conv.customerId, "tags", { conversationId, tags: deduped });
    return updated;
  },

  async addInternalNote(
    conversationId: string,
    customerId: string | undefined,
    author: string,
    content: string,
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);

    const note = await prisma.conversationInternalNote.create({
      data: { conversationId, author, content },
    });
    realtimeBus.emitInboxEvent(conv.customerId, "note", { conversationId, note });
    return note;
  },

  async updateInternalNote(
    conversationId: string,
    noteId: string,
    customerId: string | undefined,
    content: string,
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);
    const existing = await prisma.conversationInternalNote.findFirst({
      where: { id: noteId, conversationId },
    });
    if (!existing) throw ApiError.notFound("Internal note not found");
    const updated = await prisma.conversationInternalNote.update({
      where: { id: noteId },
      data: { content: content.trim() },
    });
    realtimeBus.emitInboxEvent(conv.customerId, "note", { conversationId, note: updated });
    return updated;
  },

  async deleteInternalNote(
    conversationId: string,
    noteId: string,
    customerId: string | undefined,
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);
    const existing = await prisma.conversationInternalNote.findFirst({
      where: { id: noteId, conversationId },
    });
    if (!existing) throw ApiError.notFound("Internal note not found");
    await prisma.conversationInternalNote.delete({ where: { id: noteId } });
    realtimeBus.emitInboxEvent(conv.customerId, "note", { conversationId, deletedNoteId: noteId });
    return { deleted: true };
  },

  /**
   * Idempotent social webhook ingestion + automatic team & agent routing
   */
  async ingestIncomingMessage(input: {
    channelId?: string;
    channelType: SocialChannelType;
    providerAccountId: string;
    providerMessageId: string;
    senderIdentifier: string;
    senderName: string;
    content: string;
    attachments?: unknown;
  }) {
    // 1. Idempotency check on providerMessageId
    const existingMsg = await prisma.chatMessage.findUnique({
      where: { providerMessageId: input.providerMessageId },
      include: { conversation: true },
    });
    if (existingMsg) {
      return { deduplicated: true, conversation: existingMsg.conversation, message: existingMsg };
    }

    // 2. Resolve connected account by exact channelId (when supplied) or (channelType, identifier)
    const channel = await prisma.connectedChannel.findFirst({
      where: input.channelId
        ? { id: input.channelId, status: { not: "DISCONNECTED" } }
        : {
            channelType: input.channelType,
            identifier: input.providerAccountId,
            status: { not: "DISCONNECTED" },
          },
      include: {
        teamAccess: {
          where: { isDefaultRoutingTeam: true },
          include: { team: { select: { id: true, name: true } } },
        },
      },
    });
    if (!channel) {
      throw ApiError.notFound(`No active connected ${input.channelType} account found for identifier "${input.providerAccountId}"`);
    }

    const customerId = channel.customerId;
    const defaultTeam = channel.teamAccess[0]?.team || null;
    const assignedTeamId = channel.defaultRoutingTeamId || defaultTeam?.id || null;
    const assignedTeamName = defaultTeam?.name || null;

    // 3. Look up existing conversation for (customerId, channelId, senderIdentifier)
    const existingConv = await prisma.conversation.findFirst({
      where: {
        customerId,
        channelId: channel.id,
        customerIdentifier: input.senderIdentifier,
        status: { in: ["OPEN", "UNREAD"] },
      },
      orderBy: { lastMessageTime: "desc" },
    });

    if (existingConv) {
      // Do NOT reassign existing conversation unnecessarily when customer sends another message
      const result = await prisma.$transaction(async (tx) => {
        const msg = await tx.chatMessage.create({
          data: {
            conversationId: existingConv.id,
            providerMessageId: input.providerMessageId,
            sender: "CUSTOMER",
            senderName: input.senderName,
            content: input.content,
            status: "DELIVERED",
            channelType: channel.channelType,
            attachments: input.attachments ? (input.attachments as any) : undefined,
          },
        });
        const conv = await tx.conversation.update({
          where: { id: existingConv.id },
          data: {
            lastMessage: input.content,
            lastMessageTime: new Date(),
            lastMessageSender: "CUSTOMER",
            unreadCount: { increment: 1 },
          },
        });
        return { conv, msg };
      });
      realtimeBus.emitInboxEvent(customerId, "message", { conversationId: existingConv.id, message: result.msg });

      if (result.conv.assignedToId) {
        void prisma.teamMember
          .findUnique({ where: { id: result.conv.assignedToId }, select: { userId: true } })
          .then((tm) => {
            if (tm?.userId) {
              return notificationService.notifyUser({
                customerId,
                recipientUserId: tm.userId,
                type: "NEW_MESSAGE",
                title: "New customer message",
                description: `New message from ${result.conv.customerName} on ${channel.name}.`,
                entityType: "conversation",
                entityId: result.conv.id,
                dedupeKey: `msg:${result.msg.id}`,
              });
            }
            return null;
          })
          .catch(() => {});
      } else {
        void notificationService.notifyWorkspaceOwner({
          customerId,
          type: "NEW_MESSAGE",
          title: "New customer message",
          description: `New message from ${result.conv.customerName} on ${channel.name}.`,
          entityType: "conversation",
          entityId: result.conv.id,
          dedupeKey: `msg:${result.msg.id}`,
        });
      }

      return { deduplicated: false, conversation: result.conv, message: result.msg };
    }

    // 4. New conversation: route to defaultRoutingTeamId and apply routingStrategy
    let assignedToId: string | null = null;
    let assignedToName: string | null = null;
    let nextCursor = channel.roundRobinCursor;

    if (assignedTeamId && channel.routingStrategy !== "MANUAL") {
      const teamMembers = await prisma.teamMember.findMany({
        where: {
          customerId,
          deletedAt: null,
          accountStatus: "ACTIVE",
          status: "ONLINE",
          OR: [{ teamId: assignedTeamId }, { memberships: { some: { teamId: assignedTeamId } } }],
        },
        orderBy: { createdAt: "asc" },
      });

      const eligible = teamMembers.filter(
        (m) => !m.capacityEnabled || m.activeChats < m.maxActiveConversations,
      );

      if (eligible.length > 0) {
        if (channel.routingStrategy === "ROUND_ROBIN") {
          const idx = channel.roundRobinCursor % eligible.length;
          const chosen = eligible[idx]!;
          assignedToId = chosen.id;
          assignedToName = chosen.name;
          nextCursor = channel.roundRobinCursor + 1;
        } else if (channel.routingStrategy === "BALANCED") {
          const sorted = [...eligible].sort((a, b) => a.activeChats - b.activeChats);
          const chosen = sorted[0]!;
          assignedToId = chosen.id;
          assignedToName = chosen.name;
        }
      }
    }

    const created = await prisma.$transaction(async (tx) => {
      const conv = await tx.conversation.create({
        data: {
          customerId,
          channelId: channel.id,
          channelType: channel.channelType,
          customerName: input.senderName,
          customerIdentifier: input.senderIdentifier,
          status: "UNREAD",
          assignedTeamId,
          assignedTeamName,
          assignedToId,
          assignedToName,
          lastMessage: input.content,
          lastMessageTime: new Date(),
          lastMessageSender: "CUSTOMER",
          unreadCount: 1,
        },
      });

      const msg = await tx.chatMessage.create({
        data: {
          conversationId: conv.id,
          providerMessageId: input.providerMessageId,
          sender: "CUSTOMER",
          senderName: input.senderName,
          content: input.content,
          status: "DELIVERED",
          channelType: channel.channelType,
          attachments: input.attachments ? (input.attachments as any) : undefined,
        },
      });

      await tx.connectedChannel.update({
        where: { id: channel.id },
        data: {
          totalConversations: { increment: 1 },
          unreadCount: { increment: 1 },
          lastSyncAt: new Date(),
          ...(nextCursor !== channel.roundRobinCursor ? { roundRobinCursor: nextCursor } : {}),
        },
      });

      if (assignedToId) {
        await tx.teamMember.update({
          where: { id: assignedToId },
          data: { activeChats: { increment: 1 } },
        });
        await tx.conversationAssignmentHistory.create({
          data: {
            customerId,
            conversationId: conv.id,
            newAssigneeId: assignedToId,
            newAssigneeName: assignedToName,
            assignedByName: "System Auto-Routing",
            reason: `${channel.routingStrategy} routing on ${channel.name}`,
          },
        });
      }

      return { conv, msg };
    }, { timeout: 20000, maxWait: 10000 });

    realtimeBus.emitInboxEvent(customerId, "conversation", { conversation: created.conv, message: created.msg });
    return { deduplicated: false, conversation: created.conv, message: created.msg };
  },

  async listSavedReplies(
    customerId?: string,
    opts?: {
      search?: string;
      category?: string;
      sortBy?: string;
      sortDir?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const where: Prisma.SavedReplyWhereInput = {};
    if (customerId) where.customerId = customerId;

    if (opts?.category && opts.category.toLowerCase() !== "all") {
      where.category = opts.category.toUpperCase() as SavedReplyCategory;
    }

    if (opts?.search?.trim()) {
      const q = opts.search.trim();
      where.OR = [
        { title: { contains: q, mode: "insensitive" } },
        { shortcut: { contains: q, mode: "insensitive" } },
        { content: { contains: q, mode: "insensitive" } },
      ];
    }

    const allowedSortFields = new Set(["updatedAt", "createdAt", "title", "shortcut", "category"]);
    const sortField = opts?.sortBy && allowedSortFields.has(opts.sortBy) ? opts.sortBy : "updatedAt";
    const sortDirection = opts?.sortDir === "asc" ? "asc" : "desc";
    const orderBy = { [sortField]: sortDirection } as Prisma.SavedReplyOrderByWithRelationInput;

    if (opts?.page && opts?.limit) {
      const skip = (opts.page - 1) * opts.limit;
      const [total, items] = await Promise.all([
        prisma.savedReply.count({ where }),
        prisma.savedReply.findMany({ where, orderBy, skip, take: opts.limit }),
      ]);
      return {
        items,
        meta: {
          total,
          page: opts.page,
          limit: opts.limit,
          totalPages: Math.max(1, Math.ceil(total / opts.limit)),
        },
      };
    }

    return prisma.savedReply.findMany({
      where,
      orderBy,
    });
  },

  async getSavedReply(id: string, customerId?: string) {
    const item = await prisma.savedReply.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!item) throw ApiError.notFound("Saved reply not found");
    return item;
  },

  async createSavedReply(customerId: string, data: { title: string; shortcut: string; content: string; category: string }) {
    const rawShortcut = data.shortcut.trim().replace(/\s+/g, "");
    const cleanShortcut = (rawShortcut.startsWith("/") ? rawShortcut : `/${rawShortcut}`).toLowerCase();
    if (cleanShortcut.length < 2) {
      throw ApiError.badRequest("Shortcut must contain at least 1 character after '/'.");
    }

    const duplicate = await prisma.savedReply.findFirst({
      where: { customerId, shortcut: { equals: cleanShortcut, mode: "insensitive" } },
    });
    if (duplicate) {
      throw ApiError.conflict(`Shortcut "${cleanShortcut}" is already in use in your workspace.`);
    }

    return prisma.savedReply.create({
      data: {
        customerId,
        title: data.title.trim(),
        shortcut: cleanShortcut,
        content: data.content.trim(),
        category: data.category.toUpperCase() as SavedReplyCategory,
      },
    });
  },

  async updateSavedReply(
    id: string,
    customerId: string,
    data: { title?: string; shortcut?: string; content?: string; category?: string },
  ) {
    const existing = await prisma.savedReply.findFirst({
      where: { id, customerId },
    });
    if (!existing) throw ApiError.notFound("Saved reply not found");

    let cleanShortcut: string | undefined;
    if (data.shortcut !== undefined) {
      const rawShortcut = data.shortcut.trim().replace(/\s+/g, "");
      cleanShortcut = (rawShortcut.startsWith("/") ? rawShortcut : `/${rawShortcut}`).toLowerCase();
      if (cleanShortcut.length < 2) {
        throw ApiError.badRequest("Shortcut must contain at least 1 character after '/'.");
      }

      const duplicate = await prisma.savedReply.findFirst({
        where: {
          customerId,
          id: { not: id },
          shortcut: { equals: cleanShortcut, mode: "insensitive" },
        },
      });
      if (duplicate) {
        throw ApiError.conflict(`Shortcut "${cleanShortcut}" is already in use in your workspace.`);
      }
    }

    return prisma.savedReply.update({
      where: { id },
      data: {
        ...(data.title !== undefined ? { title: data.title.trim() } : {}),
        ...(cleanShortcut !== undefined ? { shortcut: cleanShortcut } : {}),
        ...(data.content !== undefined ? { content: data.content.trim() } : {}),
        ...(data.category !== undefined ? { category: data.category.toUpperCase() as SavedReplyCategory } : {}),
      },
    });
  },

  async deleteSavedReply(id: string, customerId?: string) {
    const existing = await prisma.savedReply.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Saved reply not found");
    await prisma.savedReply.delete({ where: { id } });
    return { deleted: true };
  },

  async listTeamMembers(customerId?: string) {
    return prisma.teamMember.findMany({
      where: customerId ? { customerId } : {},
      orderBy: { createdAt: "desc" },
    });
  },

  async addTeamMember(customerId: string, data: { name: string; email: string; role: string; channels: string[] }) {
    const { entitlementService } = await import("../modules/billing/entitlement.service.js");
    await entitlementService.enforceLimit(customerId, "seats.max", 1);
    return prisma.teamMember.create({
      data: {
        customerId,
        name: data.name.trim(),
        email: data.email.trim().toLowerCase(),
        role: data.role.toUpperCase() as TeamMemberRole,
        status: "ONLINE",
        channels: data.channels.map((c) => c.toUpperCase() as SocialChannelType),
      },
    });
  },

  async updateTeamMemberStatus(id: string, customerId: string | undefined, status: string) {
    const existing = await prisma.teamMember.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Team member not found");

    return prisma.teamMember.update({
      where: { id },
      data: { status: status.toUpperCase() as TeamMemberStatus },
    });
  },
};
