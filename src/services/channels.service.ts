import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import { encryptSecret } from "../utils/crypto.js";
import { entitlementService } from "../modules/billing/entitlement.service.js";
import type { Prisma, RoutingStrategy, SocialChannelType } from "@prisma/client";

export function sanitizeChannel<
  T extends {
    encryptedCredentials?: string | null;
    encryptedSession?: string | null;
    encryptedBotToken?: string | null;
    encryptedWebhookSecret?: string | null;
    teamAccess?: Array<{ teamId: string; isDefaultRoutingTeam: boolean; team: { id: string; name: string } }>;
  },
>(channel: T) {
  const {
    encryptedCredentials: _omit,
    encryptedSession: _omitSession,
    encryptedBotToken: _omitBotToken,
    encryptedWebhookSecret: _omitWebhookSecret,
    teamAccess,
    ...rest
  } = channel;
  const assignedTeams = (teamAccess || []).map((ta) => ({
    id: ta.team.id,
    name: ta.team.name,
    isDefaultRoutingTeam: ta.isDefaultRoutingTeam,
  }));
  const defaultTeam = assignedTeams.find((t) => t.isDefaultRoutingTeam) || null;
  return {
    ...rest,
    hasCredentials: Boolean(_omit || _omitSession || _omitBotToken),
    assignedTeams,
    defaultRoutingTeamName: defaultTeam?.name || null,
  };
}

export const channelsService = {
  sanitizeChannel,
  async list(
    customerId?: string,
    opts?: {
      search?: string;
      channelType?: string;
      status?: string;
      teamId?: string;
      accessibleTeamIds?: string[];
      page?: number;
      limit?: number;
    },
  ) {
    const where: Prisma.ConnectedChannelWhereInput = {};
    if (customerId) where.customerId = customerId;

    if (opts?.channelType && opts.channelType !== "all") {
      where.channelType = opts.channelType.toUpperCase() as SocialChannelType;
    }

    if (opts?.status && opts.status !== "all") {
      where.status = opts.status.toUpperCase() as any;
    }

    if (opts?.search?.trim()) {
      const q = opts.search.trim();
      where.OR = [
        { name: { contains: q, mode: "insensitive" } },
        { username: { contains: q, mode: "insensitive" } },
        { identifier: { contains: q, mode: "insensitive" } },
      ];
    }

    if (opts?.accessibleTeamIds) {
      where.teamAccess = {
        some: {
          teamId: { in: opts.accessibleTeamIds.length > 0 ? opts.accessibleTeamIds : ["00000000-0000-0000-0000-000000000000"] },
        },
      };
    } else if (opts?.teamId && opts.teamId !== "all") {
      if (opts.teamId === "unassigned") {
        where.teamAccess = { none: {} };
      } else {
        where.teamAccess = { some: { teamId: opts.teamId } };
      }
    }

    const includeClause = {
      teamAccess: {
        include: {
          team: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: "asc" as const },
      },
    };

    if (opts?.page && opts?.limit) {
      const skip = (opts.page - 1) * opts.limit;
      const [total, items] = await Promise.all([
        prisma.connectedChannel.count({ where }),
        prisma.connectedChannel.findMany({
          where,
          include: includeClause,
          orderBy: { createdAt: "desc" },
          skip,
          take: opts.limit,
        }),
      ]);
      return {
        items: items.map(sanitizeChannel),
        meta: {
          total,
          page: opts.page,
          limit: opts.limit,
          totalPages: Math.max(1, Math.ceil(total / opts.limit)),
        },
      };
    }

    const items = await prisma.connectedChannel.findMany({
      where,
      include: includeClause,
      orderBy: { createdAt: "desc" },
    });
    return items.map(sanitizeChannel);
  },

  async listAccessibleForTeams(customerId: string, teamIds: string[]) {
    if (teamIds.length === 0) return [];
    const items = await prisma.connectedChannel.findMany({
      where: {
        customerId,
        teamAccess: { some: { teamId: { in: teamIds } } },
      },
      include: {
        teamAccess: {
          where: { teamId: { in: teamIds } },
          include: { team: { select: { id: true, name: true } } },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    return items.map(sanitizeChannel);
  },

  async listBroadcastEligible(
    customerId: string,
    opts?: {
      accessibleTeamIds?: string[];
    },
  ) {
    const where: Prisma.ConnectedChannelWhereInput = {
      customerId,
      status: "CONNECTED",
      disconnectedAt: null,
      channelType: { in: ["WHATSAPP", "INSTAGRAM", "MESSENGER", "TELEGRAM"] },
    };

    if (opts?.accessibleTeamIds) {
      where.teamAccess = {
        some: {
          teamId: {
            in:
              opts.accessibleTeamIds.length > 0
                ? opts.accessibleTeamIds
                : ["00000000-0000-0000-0000-000000000000"],
          },
        },
      };
    }

    const items = await prisma.connectedChannel.findMany({
      where,
      include: {
        teamAccess: {
          include: { team: { select: { id: true, name: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    // Filter out Telegram personal accounts missing an active encrypted session
    const eligible = items.filter((ch) => {
      if (ch.channelType === "TELEGRAM" && ch.connectionType === "PERSONAL") {
        return Boolean(ch.encryptedSession);
      }
      return true;
    });

    return eligible.map(sanitizeChannel);
  },

  async connect(
    customerId: string,
    data: {
      channelType: string;
      name: string;
      username?: string;
      identifier: string;
      profileImage?: string;
      credentials?: Record<string, unknown>;
      webhookUrl?: string;
      autoReplyEnabled?: boolean;
      routingStrategy?: RoutingStrategy;
      teamIds?: string[];
      defaultRoutingTeamId?: string | null;
      grantedByUserId?: string;
    },
  ) {
    const typeUpper = data.channelType.toUpperCase() as SocialChannelType;
    const cleanIdentifier = data.identifier.trim();

    // Enforce channel feature access and per-platform connected account limit
    const channelKeyMap: Record<string, { feature: string; limit: string }> = {
      MESSENGER: { feature: "channels.facebook", limit: "channels.facebook.max" },
      INSTAGRAM: { feature: "channels.instagram", limit: "channels.instagram.max" },
      WHATSAPP: { feature: "channels.whatsapp", limit: "channels.whatsapp.max" },
      TELEGRAM: { feature: "channels.telegram", limit: "channels.telegram.max" },
      WEBSITE_CHAT: { feature: "channels.website_widget", limit: "widgets.max" },
      EMAIL: { feature: "channels.email", limit: "channels.email.max" },
    };
    const entKeys = channelKeyMap[typeUpper];
    if (entKeys) {
      await entitlementService.requireFeature(customerId, entKeys.feature);
      await entitlementService.enforceLimit(customerId, entKeys.limit, 1);
    }

    // Prevent duplicate identical provider account ID within the same organization
    const duplicate = await prisma.connectedChannel.findFirst({
      where: {
        customerId,
        channelType: typeUpper,
        identifier: cleanIdentifier,
      },
    });
    if (duplicate) {
      throw ApiError.conflict(
        `Account "${cleanIdentifier}" is already connected on ${typeUpper}. Use Reconnect to reauthorize it.`,
      );
    }

    const encryptedCredentials = data.credentials ? encryptSecret(JSON.stringify(data.credentials)) : null;

    const created = await prisma.$transaction(async (tx) => {
      const channel = await tx.connectedChannel.create({
        data: {
          customerId,
          channelType: typeUpper,
          name: data.name.trim(),
          username: data.username?.trim() || null,
          identifier: cleanIdentifier,
          profileImage: data.profileImage?.trim() || null,
          status: "CONNECTED",
          encryptedCredentials,
          webhookUrl: data.webhookUrl || null,
          webhookStatus: "HEALTHY",
          autoReplyEnabled: data.autoReplyEnabled ?? false,
          routingStrategy: data.routingStrategy || "MANUAL",
          defaultRoutingTeamId: null,
        },
      });

      if (data.teamIds && data.teamIds.length > 0) {
        const validTeams = await tx.team.findMany({
          where: { id: { in: data.teamIds }, customerId, deletedAt: null },
          select: { id: true },
        });
        const validIds = validTeams.map((t) => t.id);
        const defaultId =
          data.defaultRoutingTeamId && validIds.includes(data.defaultRoutingTeamId)
            ? data.defaultRoutingTeamId
            : validIds[0] || null;

        for (const tid of validIds) {
          await tx.channelTeamAccess.create({
            data: {
              customerId,
              channelConnectionId: channel.id,
              teamId: tid,
              isDefaultRoutingTeam: tid === defaultId,
              grantedByUserId: data.grantedByUserId,
            },
          });
        }

        if (defaultId) {
          await tx.connectedChannel.update({
            where: { id: channel.id },
            data: { defaultRoutingTeamId: defaultId },
          });
        }
      }

      return tx.connectedChannel.findUniqueOrThrow({
        where: { id: channel.id },
        include: {
          teamAccess: { include: { team: { select: { id: true, name: true } } } },
        },
      });
    }, { timeout: 20000, maxWait: 10000 });

    return sanitizeChannel(created);
  },

  async updateMetadata(
    id: string,
    customerId: string | undefined,
    data: {
      name?: string;
      username?: string | null;
      profileImage?: string | null;
      autoReplyEnabled?: boolean;
      routingStrategy?: RoutingStrategy;
      webhookUrl?: string | null;
    },
  ) {
    const existing = await prisma.connectedChannel.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Channel not found");

    const updated = await prisma.connectedChannel.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name.trim() } : {}),
        ...(data.username !== undefined ? { username: data.username?.trim() || null } : {}),
        ...(data.profileImage !== undefined ? { profileImage: data.profileImage?.trim() || null } : {}),
        ...(data.autoReplyEnabled !== undefined ? { autoReplyEnabled: data.autoReplyEnabled } : {}),
        ...(data.routingStrategy !== undefined ? { routingStrategy: data.routingStrategy } : {}),
        ...(data.webhookUrl !== undefined ? { webhookUrl: data.webhookUrl || null } : {}),
      },
      include: {
        teamAccess: { include: { team: { select: { id: true, name: true } } } },
      },
    });
    return sanitizeChannel(updated);
  },

  async reconnect(
    id: string,
    customerId: string | undefined,
    data?: { credentials?: Record<string, unknown>; name?: string; username?: string; profileImage?: string },
  ) {
    const existing = await prisma.connectedChannel.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Channel not found");

    const updated = await prisma.connectedChannel.update({
      where: { id },
      data: {
        status: "CONNECTED",
        webhookStatus: "HEALTHY",
        lastSyncAt: new Date(),
        ...(data?.name ? { name: data.name.trim() } : {}),
        ...(data?.username ? { username: data.username.trim() } : {}),
        ...(data?.profileImage ? { profileImage: data.profileImage.trim() } : {}),
        ...(data?.credentials ? { encryptedCredentials: encryptSecret(JSON.stringify(data.credentials)) } : {}),
      },
      include: {
        teamAccess: { include: { team: { select: { id: true, name: true } } } },
      },
    });
    return sanitizeChannel(updated);
  },

  async updateStatus(
    id: string,
    customerId: string | undefined,
    status: "CONNECTED" | "DISCONNECTED" | "RECONNECT_REQUIRED" | "SYNCING",
  ) {
    const existing = await prisma.connectedChannel.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Channel not found");

    if (existing.channelType === "TELEGRAM" && existing.connectionType === "PERSONAL" && status === "DISCONNECTED") {
      const { telegramWorkerService } = await import("../modules/telegram/telegram-worker.service.js");
      await telegramWorkerService.disconnectChannel(id, true);
      const reloaded = await prisma.connectedChannel.findUnique({
        where: { id },
        include: {
          teamAccess: { include: { team: { select: { id: true, name: true } } } },
        },
      });
      return sanitizeChannel(reloaded!);
    }

    if (existing.channelType === "TELEGRAM" && existing.connectionType === "TELEGRAM_BOT" && status === "DISCONNECTED") {
      const { telegramBotService } = await import("../modules/telegram-bot/telegram-bot.service.js");
      return telegramBotService.disconnectBot(existing.customerId, id);
    }

    const updated = await prisma.connectedChannel.update({
      where: { id },
      data: { status, lastSyncAt: new Date() },
      include: {
        teamAccess: { include: { team: { select: { id: true, name: true } } } },
      },
    });
    return sanitizeChannel(updated);
  },

  async getAssignedTeams(channelId: string, customerId: string) {
    const channel = await prisma.connectedChannel.findFirst({
      where: { id: channelId, customerId },
      include: {
        teamAccess: {
          include: { team: { select: { id: true, name: true, status: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
    });
    if (!channel) throw ApiError.notFound("Channel not found");

    return {
      channelId: channel.id,
      defaultRoutingTeamId: channel.defaultRoutingTeamId,
      routingStrategy: channel.routingStrategy,
      teams: channel.teamAccess.map((ta) => ({
        id: ta.id,
        teamId: ta.teamId,
        teamName: ta.team.name,
        teamStatus: ta.team.status,
        isDefaultRoutingTeam: ta.isDefaultRoutingTeam,
        grantedAt: ta.createdAt,
      })),
    };
  },

  async assignTeams(
    channelId: string,
    customerId: string,
    opts: {
      teamIds: string[];
      defaultRoutingTeamId?: string | null;
      routingStrategy?: RoutingStrategy;
      grantedByUserId?: string;
    },
  ) {
    const uniqueTeamIds = Array.from(new Set(opts.teamIds));

    return prisma.$transaction(async (tx) => {
      const channel = await tx.connectedChannel.findFirst({
        where: { id: channelId, customerId },
      });
      if (!channel) throw ApiError.notFound("Channel not found");

      if (uniqueTeamIds.length > 0) {
        const validTeams = await tx.team.findMany({
          where: { id: { in: uniqueTeamIds }, customerId, deletedAt: null },
          select: { id: true },
        });
        if (validTeams.length !== uniqueTeamIds.length) {
          throw ApiError.badRequest("One or more selected teams do not belong to your organization");
        }
      }

      if (opts.defaultRoutingTeamId && !uniqueTeamIds.includes(opts.defaultRoutingTeamId)) {
        throw ApiError.badRequest("Default routing team must be one of the assigned teams");
      }

      const resolvedDefaultTeamId =
        opts.defaultRoutingTeamId !== undefined
          ? opts.defaultRoutingTeamId
          : channel.defaultRoutingTeamId && uniqueTeamIds.includes(channel.defaultRoutingTeamId)
            ? channel.defaultRoutingTeamId
            : null;

      // Remove teams no longer in list
      await tx.channelTeamAccess.deleteMany({
        where: {
          channelConnectionId: channelId,
          customerId,
          ...(uniqueTeamIds.length > 0 ? { teamId: { notIn: uniqueTeamIds } } : {}),
        },
      });

      // Upsert remaining teams
      for (const tid of uniqueTeamIds) {
        await tx.channelTeamAccess.upsert({
          where: {
            channelConnectionId_teamId: {
              channelConnectionId: channelId,
              teamId: tid,
            },
          },
          update: {
            isDefaultRoutingTeam: tid === resolvedDefaultTeamId,
          },
          create: {
            customerId,
            channelConnectionId: channelId,
            teamId: tid,
            isDefaultRoutingTeam: tid === resolvedDefaultTeamId,
            grantedByUserId: opts.grantedByUserId,
          },
        });
      }

      const updated = await tx.connectedChannel.update({
        where: { id: channelId },
        data: {
          defaultRoutingTeamId: resolvedDefaultTeamId,
          ...(opts.routingStrategy ? { routingStrategy: opts.routingStrategy } : {}),
        },
        include: {
          teamAccess: { include: { team: { select: { id: true, name: true } } } },
        },
      });

      return sanitizeChannel(updated);
    }, { timeout: 20000, maxWait: 10000 });
  },

  async removeTeamAccess(channelId: string, teamId: string, customerId: string) {
    return prisma.$transaction(async (tx) => {
      const channel = await tx.connectedChannel.findFirst({
        where: { id: channelId, customerId },
      });
      if (!channel) throw ApiError.notFound("Channel not found");

      await tx.channelTeamAccess.deleteMany({
        where: { channelConnectionId: channelId, teamId, customerId },
      });

      const clearDefault = channel.defaultRoutingTeamId === teamId;
      const updated = await tx.connectedChannel.update({
        where: { id: channelId },
        data: clearDefault ? { defaultRoutingTeamId: null } : {},
        include: {
          teamAccess: { include: { team: { select: { id: true, name: true } } } },
        },
      });
      return sanitizeChannel(updated);
    }, { timeout: 20000, maxWait: 10000 });
  },

  async setDefaultRoutingTeam(
    channelId: string,
    teamId: string | null,
    customerId: string,
    routingStrategy?: RoutingStrategy,
    grantedByUserId?: string,
  ) {
    return prisma.$transaction(async (tx) => {
      const channel = await tx.connectedChannel.findFirst({
        where: { id: channelId, customerId },
      });
      if (!channel) throw ApiError.notFound("Channel not found");

      if (teamId) {
        const team = await tx.team.findFirst({
          where: { id: teamId, customerId, deletedAt: null },
        });
        if (!team) throw ApiError.badRequest("Team not found in this organization");

        await tx.channelTeamAccess.updateMany({
          where: { channelConnectionId: channelId, customerId },
          data: { isDefaultRoutingTeam: false },
        });

        await tx.channelTeamAccess.upsert({
          where: {
            channelConnectionId_teamId: { channelConnectionId: channelId, teamId },
          },
          update: { isDefaultRoutingTeam: true },
          create: {
            customerId,
            channelConnectionId: channelId,
            teamId,
            isDefaultRoutingTeam: true,
            grantedByUserId,
          },
        });
      } else {
        await tx.channelTeamAccess.updateMany({
          where: { channelConnectionId: channelId, customerId },
          data: { isDefaultRoutingTeam: false },
        });
      }

      const updated = await tx.connectedChannel.update({
        where: { id: channelId },
        data: {
          defaultRoutingTeamId: teamId,
          ...(routingStrategy ? { routingStrategy } : {}),
        },
        include: {
          teamAccess: { include: { team: { select: { id: true, name: true } } } },
        },
      });
      return sanitizeChannel(updated);
    }, { timeout: 20000, maxWait: 10000 });
  },

  async listTeamChannels(teamId: string, customerId: string) {
    const team = await prisma.team.findFirst({
      where: { id: teamId, customerId, deletedAt: null },
    });
    if (!team) throw ApiError.notFound("Team not found");

    const accessRows = await prisma.channelTeamAccess.findMany({
      where: { teamId, customerId },
      include: {
        channelConnection: {
          include: {
            teamAccess: { include: { team: { select: { id: true, name: true } } } },
          },
        },
      },
      orderBy: { createdAt: "asc" },
    });

    return accessRows.map((row) => ({
      ...sanitizeChannel(row.channelConnection),
      isDefaultRoutingTeam: row.isDefaultRoutingTeam,
      grantedAt: row.createdAt,
    }));
  },

  async updateTeamChannels(
    teamId: string,
    customerId: string,
    opts: { channelIds: string[]; defaultForChannelIds?: string[]; grantedByUserId?: string },
  ) {
    const uniqueChannelIds = Array.from(new Set(opts.channelIds));
    const defaultSet = new Set(opts.defaultForChannelIds || []);

    return prisma.$transaction(async (tx) => {
      const team = await tx.team.findFirst({
        where: { id: teamId, customerId, deletedAt: null },
      });
      if (!team) throw ApiError.notFound("Team not found");

      if (uniqueChannelIds.length > 0) {
        const validChannels = await tx.connectedChannel.findMany({
          where: { id: { in: uniqueChannelIds }, customerId },
          select: { id: true },
        });
        if (validChannels.length !== uniqueChannelIds.length) {
          throw ApiError.badRequest("One or more channels do not belong to your organization");
        }
      }

      // Find channels where this team was previously default but is being removed
      const removedDefaults = await tx.channelTeamAccess.findMany({
        where: {
          teamId,
          customerId,
          isDefaultRoutingTeam: true,
          ...(uniqueChannelIds.length > 0 ? { channelConnectionId: { notIn: uniqueChannelIds } } : {}),
        },
        select: { channelConnectionId: true },
      });

      await tx.channelTeamAccess.deleteMany({
        where: {
          teamId,
          customerId,
          ...(uniqueChannelIds.length > 0 ? { channelConnectionId: { notIn: uniqueChannelIds } } : {}),
        },
      });

      for (const r of removedDefaults) {
        await tx.connectedChannel.update({
          where: { id: r.channelConnectionId },
          data: { defaultRoutingTeamId: null },
        });
      }

      for (const cid of uniqueChannelIds) {
        const makeDefault = defaultSet.has(cid);
        if (makeDefault) {
          await tx.channelTeamAccess.updateMany({
            where: { channelConnectionId: cid, customerId },
            data: { isDefaultRoutingTeam: false },
          });
          await tx.connectedChannel.update({
            where: { id: cid },
            data: { defaultRoutingTeamId: teamId },
          });
        }

        await tx.channelTeamAccess.upsert({
          where: {
            channelConnectionId_teamId: { channelConnectionId: cid, teamId },
          },
          update: makeDefault ? { isDefaultRoutingTeam: true } : {},
          create: {
            customerId,
            channelConnectionId: cid,
            teamId,
            isDefaultRoutingTeam: makeDefault,
            grantedByUserId: opts.grantedByUserId,
          },
        });
      }

      const accessRows = await tx.channelTeamAccess.findMany({
        where: { teamId, customerId },
        include: {
          channelConnection: {
            include: { teamAccess: { include: { team: { select: { id: true, name: true } } } } },
          },
        },
      });
      return accessRows.map((row) => ({
        ...sanitizeChannel(row.channelConnection),
        isDefaultRoutingTeam: row.isDefaultRoutingTeam,
      }));
    }, { timeout: 20000, maxWait: 10000 });
  },

  async getWhatsAppProfile(customerId: string) {
    return prisma.whatsAppProfile.findUnique({ where: { customerId } });
  },

  async upsertWhatsAppProfile(
    customerId: string,
    data: {
      displayName: string;
      phoneNumber: string;
      wabaId?: string;
      about?: string;
      category?: string;
    },
  ) {
    return prisma.whatsAppProfile.upsert({
      where: { customerId },
      update: {
        displayName: data.displayName,
        phoneNumber: data.phoneNumber,
        about: data.about,
        category: data.category,
      },
      create: {
        customerId,
        displayName: data.displayName,
        phoneNumber: data.phoneNumber,
        wabaId: data.wabaId || `WABA-${Date.now()}`,
        about: data.about,
        category: data.category,
      },
    });
  },
};
