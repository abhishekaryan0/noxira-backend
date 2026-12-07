import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import { realtimeBus } from "../utils/realtime-bus.js";
import type { SavedReplyCategory, SocialChannelType, TeamMemberRole, TeamMemberStatus } from "@prisma/client";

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
      restrictedTeamIds?: string[];
      canViewTeam?: boolean;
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

    if (opts?.search) {
      const searchOr = [
        { customerName: { contains: opts.search, mode: "insensitive" } },
        { customerIdentifier: { contains: opts.search, mode: "insensitive" } },
        { lastMessage: { contains: opts.search, mode: "insensitive" } },
      ];
      if (where.OR) {
        where.AND = [...(where.AND || []), { OR: where.OR }, { OR: searchOr }];
        delete where.OR;
      } else {
        where.OR = searchOr;
      }
    }

    return prisma.conversation.findMany({
      where,
      include: {
        messages: { orderBy: { createdAt: "asc" } },
        internalNotes: { orderBy: { createdAt: "asc" } },
      },
      orderBy: { lastMessageTime: "desc" },
    });
  },

  async sendMessage(
    conversationId: string,
    customerId: string | undefined,
    data: { content: string; senderName: string; isInternalNote?: boolean; attachments?: unknown },
    scope?: string | InboxAccessScope,
  ) {
    const conv = await findScopedConversation(conversationId, customerId, scope);

    const created = await prisma.$transaction(async (tx) => {
      const msg = await tx.chatMessage.create({
        data: {
          conversationId,
          sender: "AGENT",
          senderName: data.senderName,
          content: data.content,
          status: "DELIVERED",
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

    if (!data.isInternalNote && conv.channelType === "WEBSITE_CHAT") {
      const activeSessions = await prisma.websiteWidgetSession.findMany({
        where: { conversationId, expiresAt: { gt: new Date() } },
        select: { id: true },
      });
      const payload = {
        sender: "agent",
        senderName: created.senderName,
        content: created.content,
        status: "delivered",
        attachments: created.attachments || [],
        timestamp: created.createdAt.toISOString(),
      };
      for (const s of activeSessions) {
        realtimeBus.emitWidgetSessionEvent(s.id, "message", payload);
      }
    }

    return created;
  },

  async updateStatus(
    conversationId: string,
    customerId: string | undefined,
    status: "OPEN" | "UNREAD" | "RESOLVED",
    scope?: string | InboxAccessScope,
  ) {
    await findScopedConversation(conversationId, customerId, scope);

    return prisma.conversation.update({
      where: { id: conversationId },
      data: { status, ...(status === "OPEN" ? { unreadCount: 0 } : {}) },
    });
  },

  async assignAgent(conversationId: string, customerId: string | undefined, agentId: string | null, agentName: string) {
    await findScopedConversation(conversationId, customerId);

    return prisma.conversation.update({
      where: { id: conversationId },
      data: { assignedToId: agentId || null, assignedToName: agentName },
    });
  },

  async updateTags(
    conversationId: string,
    customerId: string | undefined,
    tags: string[],
    scope?: string | InboxAccessScope,
  ) {
    await findScopedConversation(conversationId, customerId, scope);

    return prisma.conversation.update({
      where: { id: conversationId },
      data: { tags },
    });
  },

  async addInternalNote(
    conversationId: string,
    customerId: string | undefined,
    author: string,
    content: string,
    scope?: string | InboxAccessScope,
  ) {
    await findScopedConversation(conversationId, customerId, scope);

    return prisma.conversationInternalNote.create({
      data: { conversationId, author, content },
    });
  },

  /**
   * Idempotent social webhook ingestion + automatic team & agent routing
   */
  async ingestIncomingMessage(input: {
    channelType: SocialChannelType;
    providerAccountId: string;
    providerMessageId: string;
    senderIdentifier: string;
    senderName: string;
    content: string;
  }) {
    // 1. Idempotency check on providerMessageId
    const existingMsg = await prisma.chatMessage.findUnique({
      where: { providerMessageId: input.providerMessageId },
      include: { conversation: true },
    });
    if (existingMsg) {
      return { deduplicated: true, conversation: existingMsg.conversation, message: existingMsg };
    }

    // 2. Resolve connected account by (channelType, identifier) - never by display name
    const channel = await prisma.connectedChannel.findFirst({
      where: {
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

  async listSavedReplies(customerId?: string) {
    return prisma.savedReply.findMany({
      where: customerId ? { customerId } : {},
      orderBy: { createdAt: "desc" },
    });
  },

  async createSavedReply(customerId: string, data: { title: string; shortcut: string; content: string; category: string }) {
    const cleanShortcut = data.shortcut.startsWith("/") ? data.shortcut : `/${data.shortcut}`;
    return prisma.savedReply.create({
      data: {
        customerId,
        title: data.title.trim(),
        shortcut: cleanShortcut.trim(),
        content: data.content.trim(),
        category: data.category.toUpperCase() as SavedReplyCategory,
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
