import crypto from "node:crypto";
import bcrypt from "bcrypt";
import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { buildPaginationMeta, parseTableQuery } from "../../utils/pagination.js";
import { realtimeBus } from "../../utils/realtime-bus.js";
import { resolveReportDateRange } from "../../services/reports.service.js";
import { entitlementService } from "../billing/entitlement.service.js";
import type {
  AccountStatus,
  SocialChannelType,
  TeamMemberRole,
  TeamMemberStatus,
} from "@prisma/client";

const INVITE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_HEARTBEAT_MS = 2 * 60 * 1000;

const MEMBER_SORT_FIELDS = [
  "name",
  "email",
  "role",
  "status",
  "accountStatus",
  "activeChats",
  "maxActiveConversations",
  "lastSeenAt",
  "createdAt",
] as const;

function hashInviteToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function getEffectivePresence(member: {
  status: TeamMemberStatus;
  accountStatus: AccountStatus;
  lastHeartbeatAt: Date | null;
}): string {
  if (member.accountStatus === "SUSPENDED") return "offline";
  if (
    member.status !== "OFFLINE" &&
    member.lastHeartbeatAt &&
    Date.now() - member.lastHeartbeatAt.getTime() > STALE_HEARTBEAT_MS
  ) {
    return "offline";
  }
  return member.status.toLowerCase();
}

async function computeSlaMetrics(
  customerId: string,
  from: Date,
  to: Date,
  assignedToId?: string,
) {
  const conversations = await prisma.conversation.findMany({
    where: {
      customerId,
      lastMessageTime: { gte: from, lte: to },
      ...(assignedToId ? { assignedToId } : {}),
    },
    select: {
      id: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      messages: {
        where: { isInternalNote: false },
        select: { sender: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  let firstResponseTotalMs = 0;
  let firstResponseCount = 0;
  let resolutionTotalMs = 0;
  let resolutionCount = 0;
  let unanswered = 0;
  let missedTargets = 0;
  const SLA_TARGET_MS = 15 * 60 * 1000; // 15 minutes target

  for (const conv of conversations) {
    const firstCust = conv.messages.find((m) => m.sender === "CUSTOMER");
    if (firstCust) {
      const firstHumanAgent = conv.messages.find(
        (m) => m.sender === "AGENT" && m.createdAt.getTime() >= firstCust.createdAt.getTime(),
      );
      if (firstHumanAgent) {
        const diff = firstHumanAgent.createdAt.getTime() - firstCust.createdAt.getTime();
        firstResponseTotalMs += diff;
        firstResponseCount++;
        if (diff > SLA_TARGET_MS) missedTargets++;
      } else {
        unanswered++;
      }
    }
    if (conv.status === "RESOLVED") {
      resolutionTotalMs += Math.max(0, conv.updatedAt.getTime() - conv.createdAt.getTime());
      resolutionCount++;
    }
  }

  return {
    totalHandled: conversations.length,
    open: conversations.filter((c) => c.status === "OPEN").length,
    pending: conversations.filter((c) => c.status === "UNREAD").length,
    resolved: conversations.filter((c) => c.status === "RESOLVED").length,
    unanswered,
    missedTargets,
    avgFirstResponseSeconds:
      firstResponseCount > 0 ? Math.round(firstResponseTotalMs / firstResponseCount / 1000) : null,
    avgResolutionSeconds:
      resolutionCount > 0 ? Math.round(resolutionTotalMs / resolutionCount / 1000) : null,
  };
}

export const teamService = {
  async getOverview(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);

    const [members, activeConvCounts, unassignedCount, curSla, prevSla] = await Promise.all([
      prisma.teamMember.findMany({
        where: { customerId, deletedAt: null },
        select: {
          id: true,
          status: true,
          accountStatus: true,
          lastHeartbeatAt: true,
          teamId: true,
        },
      }),
      prisma.conversation.groupBy({
        by: ["status"],
        where: { customerId, status: { in: ["OPEN", "UNREAD"] } },
        _count: { id: true },
      }),
      prisma.conversation.count({
        where: { customerId, assignedToId: null, status: { in: ["OPEN", "UNREAD"] } },
      }),
      computeSlaMetrics(customerId, range.from, range.to),
      computeSlaMetrics(customerId, range.prevFrom, range.prevTo),
    ]);

    const activeAgents = members.filter((m) => m.accountStatus === "ACTIVE");
    const onlineNow = activeAgents.filter((m) => {
      const eff = getEffectivePresence(m);
      return eff === "online" || eff === "busy";
    }).length;
    const acceptingConversations = activeAgents.filter(
      (m) => getEffectivePresence(m) === "online",
    ).length;

    const openChats = activeConvCounts.find((g) => g.status === "OPEN")?._count.id ?? 0;
    const pendingChats = activeConvCounts.find((g) => g.status === "UNREAD")?._count.id ?? 0;

    const prevAvg = prevSla.avgFirstResponseSeconds;
    const curAvg = curSla.avgFirstResponseSeconds;
    const slaChangePct =
      curAvg !== null && prevAvg !== null && prevAvg > 0
        ? Number((((curAvg - prevAvg) / prevAvg) * 100).toFixed(1))
        : null;

    return {
      dateRange: {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      },
      totalAgents: members.length,
      activeAgents: activeAgents.length,
      assignedToTeams: members.filter((m) => Boolean(m.teamId)).length,
      onlineNow,
      acceptingConversations,
      liveActiveChats: openChats + pendingChats,
      openConversations: openChats,
      pendingConversations: pendingChats,
      unassignedConversations: unassignedCount,
      avgFirstResponseSeconds: curAvg,
      slaChangePct,
    };
  },

  async listTeams(customerId: string) {
    const [teams, teamConvCounts, unassignedConvCounts] = await Promise.all([
      prisma.team.findMany({
        where: { customerId, deletedAt: null },
        include: {
          _count: { select: { members: { where: { deletedAt: null } } } },
          members: {
            where: { deletedAt: null },
            select: { id: true, name: true, email: true, role: true, status: true, accountStatus: true, lastHeartbeatAt: true },
          },
          channelAccess: {
            include: {
              channelConnection: {
                select: { id: true, name: true, channelType: true, identifier: true, status: true },
              },
            },
            orderBy: { createdAt: "asc" },
          },
        },
        orderBy: { createdAt: "asc" },
      }),
      prisma.conversation.groupBy({
        by: ["assignedTeamId"],
        where: { customerId, status: { in: ["OPEN", "UNREAD"] }, assignedTeamId: { not: null } },
        _count: { _all: true },
      }),
      prisma.conversation.groupBy({
        by: ["assignedTeamId"],
        where: { customerId, status: { in: ["OPEN", "UNREAD"] }, assignedTeamId: { not: null }, assignedToId: null },
        _count: { _all: true },
      }),
    ]);

    const activeMap = new Map(teamConvCounts.map((c) => [c.assignedTeamId!, c._count._all]));
    const unassignedMap = new Map(unassignedConvCounts.map((c) => [c.assignedTeamId!, c._count._all]));

    return teams.map((t) => {
      const managers = t.members.filter((m) => m.role === "MANAGER");
      const onlineCount = t.members.filter((m) => getEffectivePresence(m) === "online").length;
      return {
        id: t.id,
        name: t.name,
        description: t.description || "",
        status: t.status.toLowerCase(),
        memberCount: t._count.members,
        onlineMembersCount: onlineCount,
        managers: managers.map((m) => ({ id: m.id, name: m.name, email: m.email })),
        assignedChannels: t.channelAccess.map((ca) => ({
          id: ca.channelConnection.id,
          name: ca.channelConnection.name,
          channelType: ca.channelConnection.channelType.toLowerCase(),
          identifier: ca.channelConnection.identifier,
          status: ca.channelConnection.status.toLowerCase(),
          isDefaultRoutingTeam: ca.isDefaultRoutingTeam,
        })),
        activeConversations: activeMap.get(t.id) || 0,
        unassignedConversations: unassignedMap.get(t.id) || 0,
        createdAt: t.createdAt.toISOString(),
      };
    });
  },

  async createTeam(
    customerId: string,
    actorUserId: string,
    input: { name: string; description?: string },
  ) {
    const name = input.name.trim();
    const existing = await prisma.team.findFirst({
      where: { customerId, name: { equals: name, mode: "insensitive" }, deletedAt: null },
    });
    if (existing) throw ApiError.conflict(`Team "${name}" already exists`);

    const team = await prisma.team.create({
      data: {
        customerId,
        name,
        description: input.description?.trim() || null,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_CREATED",
        resource: "Team",
        resourceId: team.id,
        details: JSON.stringify({ name }),
      },
    });

    return {
      id: team.id,
      name: team.name,
      description: team.description || "",
      status: team.status.toLowerCase(),
      memberCount: 0,
      createdAt: team.createdAt.toISOString(),
    };
  },

  async updateTeam(
    customerId: string,
    actorUserId: string,
    teamId: string,
    input: { name?: string; description?: string; status?: "ACTIVE" | "SUSPENDED" },
  ) {
    const team = await prisma.team.findFirst({
      where: { id: teamId, customerId, deletedAt: null },
    });
    if (!team) throw ApiError.notFound("Team not found");

    const updated = await prisma.team.update({
      where: { id: teamId },
      data: {
        ...(input.name?.trim() ? { name: input.name.trim() } : {}),
        ...(input.description !== undefined ? { description: input.description.trim() || null } : {}),
        ...(input.status ? { status: input.status } : {}),
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_UPDATED",
        resource: "Team",
        resourceId: teamId,
      },
    });

    return updated;
  },

  async deleteTeam(customerId: string, actorUserId: string, teamId: string) {
    const team = await prisma.team.findFirst({
      where: { id: teamId, customerId, deletedAt: null },
    });
    if (!team) throw ApiError.notFound("Team not found");

    await prisma.$transaction([
      prisma.teamMember.updateMany({ where: { teamId, customerId }, data: { teamId: null } }),
      prisma.team.update({ where: { id: teamId }, data: { deletedAt: new Date() } }),
    ]);

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_DELETED",
        resource: "Team",
        resourceId: teamId,
      },
    });

    return { deleted: true };
  },

  async listMembers(customerId: string, query: Record<string, unknown>) {
    const pq = parseTableQuery(query, MEMBER_SORT_FIELDS, "createdAt", "desc");
    const where: any = { customerId, deletedAt: null };

    const role = typeof query.role === "string" ? query.role.toUpperCase() : "";
    if (role && ["ADMIN", "MANAGER", "AGENT"].includes(role)) {
      where.role = role;
    }

    const accountStatus =
      typeof query.accountStatus === "string" ? query.accountStatus.toUpperCase() : "";
    if (accountStatus && ["ACTIVE", "SUSPENDED"].includes(accountStatus)) {
      where.accountStatus = accountStatus;
    }

    const presence = typeof query.status === "string" ? query.status.toUpperCase() : "";
    if (presence && ["ONLINE", "AWAY", "BUSY", "OFFLINE"].includes(presence)) {
      where.status = presence;
    }

    const teamId = typeof query.teamId === "string" ? query.teamId : "";
    if (teamId && teamId !== "all") {
      where.teamId = teamId === "unassigned" ? null : teamId;
    }

    if (pq.search) {
      where.OR = [
        { name: { contains: pq.search, mode: "insensitive" } },
        { email: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [totalRecords, rows, activeConvCounts] = await Promise.all([
      prisma.teamMember.count({ where }),
      prisma.teamMember.findMany({
        where,
        include: { team: { select: { id: true, name: true } } },
        orderBy: [{ [pq.sortBy]: pq.sortOrder }, { id: "asc" }],
        skip: pq.skip,
        take: pq.limit,
      }),
      prisma.conversation.groupBy({
        by: ["assignedToId"],
        where: { customerId, assignedToId: { not: null }, status: { in: ["OPEN", "UNREAD"] } },
        _count: { id: true },
      }),
    ]);

    const activeCountMap = new Map<string, number>();
    for (const c of activeConvCounts) {
      if (c.assignedToId) activeCountMap.set(c.assignedToId, c._count.id);
    }

    const items = rows.map((m) => {
      const assignedActive = activeCountMap.get(m.id) ?? 0;
      const maxCap = m.maxActiveConversations || 10;
      const workloadPct = Math.min(100, Math.round((assignedActive / maxCap) * 100));
      return {
        id: m.id,
        name: m.name,
        email: m.email,
        avatar: m.avatar,
        role: m.role.toLowerCase(),
        teamId: m.teamId,
        teamName: m.team?.name || "Unassigned",
        status: getEffectivePresence(m),
        accountStatus: m.accountStatus.toLowerCase(),
        assignedActiveConversations: assignedActive,
        maxActiveConversations: maxCap,
        remainingCapacity: Math.max(0, maxCap - assignedActive),
        capacityEnabled: m.capacityEnabled,
        workloadPct,
        channels: m.channels.map((c) => c.toLowerCase()),
        lastSeenAt: m.lastSeenAt?.toISOString() || m.updatedAt.toISOString(),
        createdAt: m.createdAt.toISOString(),
      };
    });

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async getMemberDetail(customerId: string, memberId: string, query: Record<string, unknown>) {
    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
      include: { team: { select: { id: true, name: true } } },
    });
    if (!member) throw ApiError.notFound("Team member not found");

    const range = resolveReportDateRange(query);

    const [sla, activeCount, history] = await Promise.all([
      computeSlaMetrics(customerId, range.from, range.to, member.id),
      prisma.conversation.count({
        where: { customerId, assignedToId: member.id, status: { in: ["OPEN", "UNREAD"] } },
      }),
      prisma.conversationAssignmentHistory.findMany({
        where: {
          customerId,
          OR: [{ newAssigneeId: member.id }, { previousAssigneeId: member.id }],
        },
        include: {
          conversation: { select: { customerName: true, channelType: true, status: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 15,
      }),
    ]);

    return {
      member: {
        id: member.id,
        name: member.name,
        email: member.email,
        avatar: member.avatar,
        role: member.role.toLowerCase(),
        teamId: member.teamId,
        teamName: member.team?.name || "Unassigned",
        status: getEffectivePresence(member),
        accountStatus: member.accountStatus.toLowerCase(),
        assignedActiveConversations: activeCount,
        maxActiveConversations: member.maxActiveConversations,
        remainingCapacity: Math.max(0, member.maxActiveConversations - activeCount),
        capacityEnabled: member.capacityEnabled,
        channels: member.channels.map((c) => c.toLowerCase()),
        lastSeenAt: member.lastSeenAt?.toISOString() || member.updatedAt.toISOString(),
        createdAt: member.createdAt.toISOString(),
      },
      performance: sla,
      assignmentHistory: history.map((h) => ({
        customerName: h.conversation.customerName,
        channelType: h.conversation.channelType.toLowerCase(),
        previousAssigneeName: h.previousAssigneeName || "Unassigned",
        newAssigneeName: h.newAssigneeName || "Unassigned",
        assignedByName: h.assignedByName || "System",
        reason: h.reason || "",
        createdAt: h.createdAt.toISOString(),
      })),
    };
  },

  async updateMemberRole(
    customerId: string,
    actorUserId: string,
    actorMemberId: string | null,
    memberId: string,
    role: TeamMemberRole,
  ) {
    if (actorMemberId && actorMemberId === memberId) {
      throw ApiError.forbidden("You cannot change your own organization role");
    }
    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
    });
    if (!member) throw ApiError.notFound("Team member not found");

    const updated = await prisma.teamMember.update({
      where: { id: memberId },
      data: { role },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_MEMBER_ROLE_UPDATED",
        resource: "TeamMember",
        resourceId: memberId,
        details: JSON.stringify({ previousRole: member.role, newRole: role }),
      },
    });

    return { id: updated.id, role: updated.role.toLowerCase() };
  },

  async updateMemberAccountStatus(
    customerId: string,
    actorUserId: string,
    actorMemberId: string | null,
    memberId: string,
    accountStatus: "ACTIVE" | "SUSPENDED",
  ) {
    if (actorMemberId && actorMemberId === memberId && accountStatus === "SUSPENDED") {
      throw ApiError.forbidden("You cannot suspend your own account");
    }
    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
    });
    if (!member) throw ApiError.notFound("Team member not found");

    const updated = await prisma.teamMember.update({
      where: { id: memberId },
      data: {
        accountStatus,
        ...(accountStatus === "SUSPENDED" ? { status: "OFFLINE" } : {}),
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: accountStatus === "SUSPENDED" ? "TEAM_MEMBER_SUSPENDED" : "TEAM_MEMBER_REACTIVATED",
        resource: "TeamMember",
        resourceId: memberId,
      },
    });

    return { id: updated.id, accountStatus: updated.accountStatus.toLowerCase() };
  },

  async updateMemberCapacity(
    customerId: string,
    actorUserId: string,
    memberId: string,
    input: { maxActiveConversations: number; capacityEnabled?: boolean },
  ) {
    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
    });
    if (!member) throw ApiError.notFound("Team member not found");

    const updated = await prisma.teamMember.update({
      where: { id: memberId },
      data: {
        maxActiveConversations: Math.max(1, Math.min(200, input.maxActiveConversations)),
        ...(typeof input.capacityEnabled === "boolean"
          ? { capacityEnabled: input.capacityEnabled }
          : {}),
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_MEMBER_CAPACITY_UPDATED",
        resource: "TeamMember",
        resourceId: memberId,
        details: JSON.stringify(input),
      },
    });

    return {
      id: updated.id,
      maxActiveConversations: updated.maxActiveConversations,
      capacityEnabled: updated.capacityEnabled,
    };
  },

  async updateMemberTeam(
    customerId: string,
    actorUserId: string,
    memberId: string,
    teamId: string | null,
  ) {
    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
    });
    if (!member) throw ApiError.notFound("Team member not found");

    if (teamId) {
      const team = await prisma.team.findFirst({
        where: { id: teamId, customerId, deletedAt: null },
      });
      if (!team) throw ApiError.notFound("Target team not found");
    }

    const updated = await prisma.$transaction(async (tx) => {
      const m = await tx.teamMember.update({
        where: { id: memberId },
        data: { teamId },
      });
      if (teamId) {
        await tx.teamMembership.upsert({
          where: { teamId_teamMemberId: { teamId, teamMemberId: memberId } },
          update: {},
          create: { customerId, teamId, teamMemberId: memberId },
        });
      }
      return m;
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_MEMBER_TEAM_CHANGED",
        resource: "TeamMember",
        resourceId: memberId,
        details: JSON.stringify({ teamId }),
      },
    });

    return { id: updated.id, teamId: updated.teamId };
  },

  async updateMemberTeams(
    customerId: string,
    actorUserId: string,
    memberId: string,
    teamIds: string[],
  ) {
    const uniqueTeamIds = Array.from(new Set(teamIds));
    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
    });
    if (!member) throw ApiError.notFound("Team member not found");

    if (uniqueTeamIds.length > 0) {
      const valid = await prisma.team.findMany({
        where: { id: { in: uniqueTeamIds }, customerId, deletedAt: null },
        select: { id: true },
      });
      if (valid.length !== uniqueTeamIds.length) {
        throw ApiError.badRequest("One or more teams not found");
      }
    }

    const primaryTeamId = uniqueTeamIds[0] || null;
    await prisma.$transaction(async (tx) => {
      await tx.teamMembership.deleteMany({
        where: {
          customerId,
          teamMemberId: memberId,
          ...(uniqueTeamIds.length > 0 ? { teamId: { notIn: uniqueTeamIds } } : {}),
        },
      });
      for (const tid of uniqueTeamIds) {
        await tx.teamMembership.upsert({
          where: { teamId_teamMemberId: { teamId: tid, teamMemberId: memberId } },
          update: {},
          create: { customerId, teamId: tid, teamMemberId: memberId },
        });
      }
      await tx.teamMember.update({
        where: { id: memberId },
        data: { teamId: primaryTeamId },
      });
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_MEMBER_TEAMS_UPDATED",
        resource: "TeamMember",
        resourceId: memberId,
        details: JSON.stringify({ teamIds: uniqueTeamIds }),
      },
    });

    return { id: memberId, teamId: primaryTeamId, teamIds: uniqueTeamIds };
  },

  async updateMemberPermissions(
    customerId: string,
    actorUserId: string,
    memberId: string,
    customPermissions: string[],
  ) {
    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
    });
    if (!member) throw ApiError.notFound("Team member not found");

    const updated = await prisma.teamMember.update({
      where: { id: memberId },
      data: { customPermissions },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_MEMBER_PERMISSIONS_UPDATED",
        resource: "TeamMember",
        resourceId: memberId,
        details: JSON.stringify({ customPermissions }),
      },
    });

    return { id: updated.id, customPermissions: updated.customPermissions };
  },

  async removeMember(
    customerId: string,
    actorUserId: string,
    actorUserName: string,
    actorMemberId: string | null,
    memberId: string,
    reassignToMemberId?: string,
  ) {
    if (actorMemberId && actorMemberId === memberId) {
      throw ApiError.forbidden("You cannot remove yourself from the team");
    }

    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
    });
    if (!member) throw ApiError.notFound("Team member not found");

    let targetMember: { id: string; name: string } | null = null;
    if (reassignToMemberId) {
      if (reassignToMemberId === memberId) {
        throw ApiError.badRequest("Cannot reassign conversations to the member being removed");
      }
      targetMember = await prisma.teamMember.findFirst({
        where: {
          id: reassignToMemberId,
          customerId,
          deletedAt: null,
          accountStatus: "ACTIVE",
        },
        select: { id: true, name: true },
      });
      if (!targetMember) throw ApiError.notFound("Reassignment target agent not found or suspended");
    }

    await prisma.$transaction(
      async (tx) => {
        const activeConvs = await tx.conversation.findMany({
          where: { customerId, assignedToId: memberId, status: { in: ["OPEN", "UNREAD"] } },
          select: { id: true },
        });

        if (activeConvs.length > 0) {
          await tx.conversation.updateMany({
            where: { id: { in: activeConvs.map((c) => c.id) } },
            data: {
              assignedToId: targetMember?.id || null,
              assignedToName: targetMember?.name || null,
            },
          });

          await tx.conversationAssignmentHistory.createMany({
            data: activeConvs.map((c) => ({
              customerId,
              conversationId: c.id,
              previousAssigneeId: member.id,
              previousAssigneeName: member.name,
              newAssigneeId: targetMember?.id || null,
              newAssigneeName: targetMember?.name || null,
              assignedById: actorUserId,
              assignedByName: actorUserName,
              reason: targetMember ? "Reassigned upon member removal" : "Unassigned upon member removal",
            })),
          });
        }

        await tx.teamMember.update({
          where: { id: memberId },
          data: { deletedAt: new Date(), status: "OFFLINE", accountStatus: "SUSPENDED" },
        });
      },
      { timeout: 15000 },
    );

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_MEMBER_REMOVED",
        resource: "TeamMember",
        resourceId: memberId,
        details: JSON.stringify({ email: member.email, reassignToMemberId: reassignToMemberId || null }),
      },
    });

    return { removed: true };
  },

  async listInvitations(customerId: string) {
    const now = new Date();
    await prisma.teamInvitation.updateMany({
      where: { customerId, status: "PENDING", expiresAt: { lte: now } },
      data: { status: "EXPIRED" },
    });

    const invitations = await prisma.teamInvitation.findMany({
      where: { customerId },
      include: { team: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    });

    return invitations.map((inv) => ({
      id: inv.id,
      name: inv.name,
      email: inv.email,
      invitedRole: inv.invitedRole.toLowerCase(),
      teamName: inv.team?.name || "Unassigned",
      maxActiveConversations: inv.maxActiveConversations,
      status: inv.status.toLowerCase(),
      deliveryStatus: inv.deliveryStatus.toLowerCase(),
      expiresAt: inv.expiresAt.toISOString(),
      acceptedAt: inv.acceptedAt?.toISOString() || null,
      createdAt: inv.createdAt.toISOString(),
    }));
  },

  async createInvitation(
    customerId: string,
    actorUserId: string,
    frontendOrigin: string,
    input: {
      name: string;
      email: string;
      role: TeamMemberRole;
      teamId?: string;
      maxActiveConversations?: number;
      welcomeMessage?: string;
    },
  ) {
    const email = input.email.trim().toLowerCase();

    // Enforce workspace team seat limit from subscription entitlement engine
    await entitlementService.enforceLimit(customerId, "seats.max", 1);

    const existingMember = await prisma.teamMember.findFirst({
      where: { customerId, email, deletedAt: null },
    });
    if (existingMember) {
      throw ApiError.conflict(`"${email}" is already a member of this organization`);
    }

    const existingPending = await prisma.teamInvitation.findFirst({
      where: { customerId, email, status: "PENDING", expiresAt: { gt: new Date() } },
    });
    if (existingPending) {
      throw ApiError.conflict(`A pending invitation already exists for "${email}"`);
    }

    if (input.teamId) {
      const team = await prisma.team.findFirst({
        where: { id: input.teamId, customerId, deletedAt: null },
      });
      if (!team) throw ApiError.notFound("Selected team not found");
    }

    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashInviteToken(rawToken);
    const expiresAt = new Date(Date.now() + INVITE_EXPIRY_MS);
    const emailConfigured = Boolean(process.env.SMTP_HOST);
    const deliveryStatus = emailConfigured ? "SENT" : "PENDING_DELIVERY";

    const invitation = await prisma.teamInvitation.create({
      data: {
        customerId,
        teamId: input.teamId || null,
        name: input.name.trim(),
        email,
        invitedRole: input.role,
        maxActiveConversations: input.maxActiveConversations ?? 10,
        welcomeMessage: input.welcomeMessage?.trim() || null,
        tokenHash,
        status: "PENDING",
        deliveryStatus,
        expiresAt,
        invitedById: actorUserId,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_INVITATION_CREATED",
        resource: "TeamInvitation",
        resourceId: invitation.id,
        details: JSON.stringify({ email, invitedRole: input.role, deliveryStatus }),
      },
    });

    return {
      invitation: {
        id: invitation.id,
        name: invitation.name,
        email: invitation.email,
        invitedRole: invitation.invitedRole.toLowerCase(),
        status: invitation.status.toLowerCase(),
        deliveryStatus: invitation.deliveryStatus.toLowerCase(),
        expiresAt: invitation.expiresAt.toISOString(),
        createdAt: invitation.createdAt.toISOString(),
      },
      inviteUrl: `${frontendOrigin.replace(/\/+$/, "")}/invite/${rawToken}`,
    };
  },

  async resendInvitation(
    customerId: string,
    actorUserId: string,
    frontendOrigin: string,
    invitationId: string,
  ) {
    const existing = await prisma.teamInvitation.findFirst({
      where: { id: invitationId, customerId },
    });
    if (!existing) throw ApiError.notFound("Invitation not found");
    if (existing.status === "ACCEPTED") {
      throw ApiError.badRequest("Invitation has already been accepted");
    }
    if (existing.status === "REVOKED") {
      throw ApiError.badRequest("Revoked invitations cannot be resent. Create a new invitation.");
    }

    const rawToken = crypto.randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + INVITE_EXPIRY_MS);
    const deliveryStatus = process.env.SMTP_HOST ? "SENT" : "PENDING_DELIVERY";

    const updated = await prisma.teamInvitation.update({
      where: { id: invitationId },
      data: {
        tokenHash: hashInviteToken(rawToken),
        status: "PENDING",
        deliveryStatus,
        expiresAt,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_INVITATION_RESENT",
        resource: "TeamInvitation",
        resourceId: invitationId,
      },
    });

    return {
      id: updated.id,
      status: updated.status.toLowerCase(),
      deliveryStatus: updated.deliveryStatus.toLowerCase(),
      expiresAt: updated.expiresAt.toISOString(),
      inviteUrl: `${frontendOrigin.replace(/\/+$/, "")}/invite/${rawToken}`,
    };
  },

  async revokeInvitation(customerId: string, actorUserId: string, invitationId: string) {
    const existing = await prisma.teamInvitation.findFirst({
      where: { id: invitationId, customerId },
    });
    if (!existing) throw ApiError.notFound("Invitation not found");
    if (existing.status === "ACCEPTED") {
      throw ApiError.badRequest("Cannot revoke an already accepted invitation");
    }

    await prisma.teamInvitation.update({
      where: { id: invitationId },
      data: { status: "REVOKED" },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "TEAM_INVITATION_REVOKED",
        resource: "TeamInvitation",
        resourceId: invitationId,
      },
    });

    return { revoked: true };
  },

  async verifyInvitationToken(rawToken: string) {
    const tokenHash = hashInviteToken(rawToken);
    const inv = await prisma.teamInvitation.findUnique({
      where: { tokenHash },
      include: {
        customer: { select: { businessName: true } },
        team: { select: { name: true } },
      },
    });
    if (!inv) throw ApiError.notFound("Invitation link is invalid");
    if (inv.status === "REVOKED") throw ApiError.forbidden("This invitation has been revoked");
    if (inv.status === "ACCEPTED") throw ApiError.badRequest("This invitation has already been accepted");
    if (inv.expiresAt.getTime() <= Date.now()) {
      await prisma.teamInvitation.update({ where: { id: inv.id }, data: { status: "EXPIRED" } });
      throw ApiError.badRequest("This invitation has expired");
    }

    return {
      name: inv.name,
      email: inv.email,
      invitedRole: inv.invitedRole.toLowerCase(),
      organizationName: inv.customer.businessName,
      teamName: inv.team?.name || null,
      welcomeMessage: inv.welcomeMessage || null,
      expiresAt: inv.expiresAt.toISOString(),
    };
  },

  async acceptInvitationToken(rawToken: string, password: string, fullName?: string) {
    const tokenHash = hashInviteToken(rawToken);
    const inv = await prisma.teamInvitation.findUnique({
      where: { tokenHash },
    });
    if (!inv) throw ApiError.notFound("Invitation link is invalid");
    if (inv.status === "REVOKED") throw ApiError.forbidden("This invitation has been revoked");
    if (inv.status === "ACCEPTED") throw ApiError.badRequest("This invitation has already been accepted");
    if (inv.expiresAt.getTime() <= Date.now()) {
      await prisma.teamInvitation.update({ where: { id: inv.id }, data: { status: "EXPIRED" } });
      throw ApiError.badRequest("This invitation has expired");
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const displayName = fullName?.trim() || inv.name;

    await prisma.$transaction(
      async (tx) => {
        let user = await tx.user.findUnique({ where: { email: inv.email } });
        if (!user) {
          user = await tx.user.create({
            data: {
              email: inv.email,
              name: displayName,
              passwordHash,
              role: "CLIENT",
              status: "ACTIVE",
            },
          });
        }

        const existingMember = await tx.teamMember.findFirst({
          where: { customerId: inv.customerId, email: inv.email },
        });

        if (existingMember) {
          await tx.teamMember.update({
            where: { id: existingMember.id },
            data: {
              userId: user.id,
              name: displayName,
              role: inv.invitedRole,
              teamId: inv.teamId,
              maxActiveConversations: inv.maxActiveConversations,
              accountStatus: "ACTIVE",
              deletedAt: null,
            },
          });
        } else {
          await tx.teamMember.create({
            data: {
              customerId: inv.customerId,
              userId: user.id,
              teamId: inv.teamId,
              name: displayName,
              email: inv.email,
              role: inv.invitedRole,
              status: "OFFLINE",
              accountStatus: "ACTIVE",
              maxActiveConversations: inv.maxActiveConversations,
              channels: ["WHATSAPP", "WEBSITE_CHAT"] as SocialChannelType[],
            },
          });
        }

        await tx.teamInvitation.update({
          where: { id: inv.id },
          data: { status: "ACCEPTED", acceptedAt: new Date() },
        });

        await tx.auditLog.create({
          data: {
            userId: user.id,
            customerId: inv.customerId,
            action: "TEAM_INVITATION_ACCEPTED",
            resource: "TeamInvitation",
            resourceId: inv.id,
            details: JSON.stringify({ email: inv.email, role: inv.invitedRole }),
          },
        });
      },
      { timeout: 15000 },
    );

    return { accepted: true, email: inv.email };
  },

  async updateAvailability(
    customerId: string,
    actorUserId: string,
    memberId: string,
    status: TeamMemberStatus,
  ) {
    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
    });
    if (!member) throw ApiError.notFound("Team member not found");
    if (member.accountStatus === "SUSPENDED" && status !== "OFFLINE") {
      throw ApiError.forbidden("Suspended accounts cannot go online");
    }

    const now = new Date();
    const updated = await prisma.teamMember.update({
      where: { id: memberId },
      data: {
        status,
        lastSeenAt: now,
        lastHeartbeatAt: status === "OFFLINE" ? null : now,
      },
    });

    realtimeBus.emitInboxEvent(customerId, "presence_update", {
      memberId: updated.id,
      status: updated.status.toLowerCase(),
      lastSeenAt: now.toISOString(),
    });

    return {
      id: updated.id,
      status: updated.status.toLowerCase(),
      lastSeenAt: now.toISOString(),
    };
  },

  async heartbeat(customerId: string, userId: string, email?: string) {
    const member = await prisma.teamMember.findFirst({
      where: {
        customerId,
        deletedAt: null,
        accountStatus: "ACTIVE",
        OR: [{ userId }, ...(email ? [{ email }] : [])],
      },
    });
    if (!member) return { ok: true, tracked: false };

    const now = new Date();
    await prisma.teamMember.update({
      where: { id: member.id },
      data: {
        lastSeenAt: now,
        lastHeartbeatAt: now,
        ...(member.status === "OFFLINE" ? { status: "ONLINE" } : {}),
      },
    });

    return { ok: true, tracked: true, status: member.status === "OFFLINE" ? "online" : member.status.toLowerCase() };
  },

  async assignConversation(
    customerId: string,
    actorUserId: string,
    actorUserName: string,
    input: {
      conversationId: string;
      agentId: string | null;
      reason?: string;
      allowOffline?: boolean;
    },
  ) {
    const result = await prisma.$transaction(
      async (tx) => {
        const conv = await tx.conversation.findFirst({
          where: { id: input.conversationId, customerId },
        });
        if (!conv) throw ApiError.notFound("Conversation not found");

        let nextAgent: { id: string; name: string } | null = null;

        if (input.agentId) {
          const agent = await tx.teamMember.findFirst({
            where: { id: input.agentId, customerId, deletedAt: null },
          });
          if (!agent) {
            throw ApiError.notFound("Target agent not found in your organization");
          }
          if (agent.accountStatus === "SUSPENDED") {
            throw ApiError.forbidden("Cannot assign conversations to a suspended agent");
          }
          const effPresence = getEffectivePresence(agent);
          if (!input.allowOffline && effPresence === "offline") {
            throw ApiError.badRequest("Agent is currently offline");
          }
          if (agent.capacityEnabled && conv.assignedToId !== agent.id) {
            const currentActive = await tx.conversation.count({
              where: {
                customerId,
                assignedToId: agent.id,
                status: { in: ["OPEN", "UNREAD"] },
              },
            });
            if (currentActive >= agent.maxActiveConversations) {
              throw ApiError.conflict(
                `${agent.name} has reached maximum capacity (${currentActive}/${agent.maxActiveConversations})`,
              );
            }
          }
          nextAgent = { id: agent.id, name: agent.name };
        }

        const updated = await tx.conversation.update({
          where: { id: conv.id },
          data: {
            assignedToId: nextAgent?.id || null,
            assignedToName: nextAgent?.name || null,
          },
        });

        await tx.conversationAssignmentHistory.create({
          data: {
            customerId,
            conversationId: conv.id,
            previousAssigneeId: conv.assignedToId,
            previousAssigneeName: conv.assignedToName,
            newAssigneeId: nextAgent?.id || null,
            newAssigneeName: nextAgent?.name || null,
            assignedById: actorUserId,
            assignedByName: actorUserName,
            reason: input.reason?.trim() || null,
          },
        });

        return updated;
      },
      { timeout: 15000 },
    );

    realtimeBus.emitInboxEvent(customerId, "conversation_assigned", {
      conversationId: result.id,
      assignedToId: result.assignedToId,
      assignedToName: result.assignedToName,
    });

    return result;
  },

  async getPerformance(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);
    const [members, conversations] = await Promise.all([
      prisma.teamMember.findMany({
        where: { customerId, deletedAt: null },
        select: { id: true, name: true, email: true, role: true, maxActiveConversations: true },
      }),
      prisma.conversation.findMany({
        where: {
          customerId,
          lastMessageTime: { gte: range.from, lte: range.to },
          assignedToId: { not: null },
        },
        select: {
          id: true,
          assignedToId: true,
          status: true,
          createdAt: true,
          updatedAt: true,
          messages: {
            where: { isInternalNote: false },
            select: { sender: true, createdAt: true },
            orderBy: { createdAt: "asc" },
          },
        },
      }),
    ]);

    const SLA_TARGET_MS = 15 * 60 * 1000;
    const byAssignee = new Map<string, typeof conversations>();
    for (const conv of conversations) {
      if (!conv.assignedToId) continue;
      const list = byAssignee.get(conv.assignedToId) || [];
      list.push(conv);
      byAssignee.set(conv.assignedToId, list);
    }

    const rows = members.map((m) => {
      const memberConvs = byAssignee.get(m.id) || [];
      let firstResponseTotalMs = 0;
      let firstResponseCount = 0;
      let resolutionTotalMs = 0;
      let resolutionCount = 0;
      let unanswered = 0;
      let missedTargets = 0;
      let open = 0;
      let pending = 0;
      let resolved = 0;

      for (const conv of memberConvs) {
        if (conv.status === "OPEN") open++;
        else if (conv.status === "UNREAD") pending++;
        else if (conv.status === "RESOLVED") {
          resolved++;
          resolutionTotalMs += Math.max(0, conv.updatedAt.getTime() - conv.createdAt.getTime());
          resolutionCount++;
        }

        const firstCust = conv.messages.find((msg) => msg.sender === "CUSTOMER");
        if (firstCust) {
          const firstHumanAgent = conv.messages.find(
            (msg) => msg.sender === "AGENT" && msg.createdAt.getTime() >= firstCust.createdAt.getTime(),
          );
          if (firstHumanAgent) {
            const diff = firstHumanAgent.createdAt.getTime() - firstCust.createdAt.getTime();
            firstResponseTotalMs += diff;
            firstResponseCount++;
            if (diff > SLA_TARGET_MS) missedTargets++;
          } else {
            unanswered++;
          }
        }
      }

      return {
        id: m.id,
        name: m.name,
        email: m.email,
        role: m.role.toLowerCase(),
        maxActiveConversations: m.maxActiveConversations,
        totalHandled: memberConvs.length,
        open,
        pending,
        resolved,
        unanswered,
        missedTargets,
        avgFirstResponseSeconds:
          firstResponseCount > 0 ? Math.round(firstResponseTotalMs / firstResponseCount / 1000) : null,
        avgResolutionSeconds:
          resolutionCount > 0 ? Math.round(resolutionTotalMs / resolutionCount / 1000) : null,
      };
    });

    return {
      dateRange: { from: range.from.toISOString(), to: range.to.toISOString() },
      items: rows,
    };
  },

  async getAgentWorkspace(customerId: string, memberId?: string) {
    if (!memberId) {
      return {
        availability: "offline",
        metrics: {
          myActiveConversations: 0,
          unreadConversations: 0,
          waitingForMyReply: 0,
          resolvedToday: 0,
        },
        assignedConversations: [],
      };
    }

    const member = await prisma.teamMember.findFirst({
      where: { id: memberId, customerId, deletedAt: null },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        teamId: true,
        status: true,
        accountStatus: true,
        lastHeartbeatAt: true,
        maxActiveConversations: true,
        customer: {
          select: {
            businessName: true,
            businessCategory: true,
            accountStatus: true,
          },
        },
        team: {
          select: {
            id: true,
            name: true,
          },
        },
        memberships: {
          select: {
            teamId: true,
            team: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!member) throw ApiError.notFound("Agent profile not found");

    const memberTeamIds = Array.from(
      new Set([
        ...(member.teamId ? [member.teamId] : []),
        ...member.memberships.map((m) => m.teamId),
      ]),
    );

    const accessibleChannels =
      member.role === "ADMIN"
        ? await prisma.connectedChannel.findMany({
            where: { customerId },
            select: {
              id: true,
              name: true,
              username: true,
              identifier: true,
              channelType: true,
              status: true,
              profileImage: true,
            },
            orderBy: { createdAt: "desc" },
          })
        : memberTeamIds.length > 0
        ? await prisma.connectedChannel.findMany({
            where: {
              customerId,
              teamAccess: { some: { teamId: { in: memberTeamIds } } },
            },
            select: {
              id: true,
              name: true,
              username: true,
              identifier: true,
              channelType: true,
              status: true,
              profileImage: true,
            },
            orderBy: { createdAt: "desc" },
          })
        : [];

    const accessibleChannelIds = accessibleChannels.map((c) => c.id);

    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const channelScopeWhere =
      member.role === "ADMIN"
        ? {}
        : accessibleChannelIds.length > 0
        ? { channelId: { in: accessibleChannelIds } }
        : { channelId: "__none__" };

    const [assignedConvs, teamConvs, resolvedToday] = await Promise.all([
      prisma.conversation.findMany({
        where: {
          customerId,
          assignedToId: member.id,
          status: { in: ["OPEN", "UNREAD"] },
          ...channelScopeWhere,
        },
        orderBy: { lastMessageTime: "desc" },
        take: 25,
      }),
      memberTeamIds.length > 0
        ? prisma.conversation.findMany({
            where: {
              customerId,
              status: { in: ["OPEN", "UNREAD"] },
              ...channelScopeWhere,
              OR: [
                { assignedTeamId: { in: memberTeamIds } },
                { assignedTeamId: null, assignedToId: null },
              ],
            },
            orderBy: { lastMessageTime: "desc" },
            take: 25,
          })
        : Promise.resolve([]),
      prisma.conversation.count({
        where: {
          customerId,
          assignedToId: member.id,
          status: "RESOLVED",
          updatedAt: { gte: startOfToday },
          ...channelScopeWhere,
        },
      }),
    ]);

    const unreadConversations = assignedConvs.filter(
      (c) => c.status === "UNREAD" || c.unreadCount > 0,
    ).length;
    const waitingForMyReply = assignedConvs.filter(
      (c) => c.lastMessageSender === "CUSTOMER",
    ).length;

    return {
      availability: getEffectivePresence(member),
      maxActiveConversations: member.maxActiveConversations,
      memberRole: member.role,
      organization: {
        name: member.customer.businessName,
        industry: member.customer.businessCategory,
        status: member.customer.accountStatus,
        teamName: member.team?.name ?? null,
      },
      metrics: {
        myActiveConversations: assignedConvs.length,
        unreadConversations,
        waitingForMyReply,
        resolvedToday,
      },
      assignedConversations: assignedConvs.map((c) => ({
        id: c.id,
        customerName: c.customerName,
        customerIdentifier: c.customerIdentifier,
        channelId: c.channelId,
        channelType: c.channelType.toLowerCase(),
        status: c.status.toLowerCase(),
        lastMessage: c.lastMessage,
        lastMessageTime: c.lastMessageTime.toISOString(),
        lastMessageSender: c.lastMessageSender.toLowerCase(),
        unreadCount: c.unreadCount,
        assignedTeamId: c.assignedTeamId ?? null,
        assignedTeamName: c.assignedTeamName ?? null,
      })),
      teamConversations: teamConvs.map((c) => ({
        id: c.id,
        customerName: c.customerName,
        customerIdentifier: c.customerIdentifier,
        channelId: c.channelId,
        channelType: c.channelType.toLowerCase(),
        status: c.status.toLowerCase(),
        lastMessage: c.lastMessage,
        lastMessageTime: c.lastMessageTime.toISOString(),
        lastMessageSender: c.lastMessageSender.toLowerCase(),
        unreadCount: c.unreadCount,
        assignedToId: c.assignedToId ?? null,
        assignedToName: c.assignedToName ?? null,
        assignedTeamId: c.assignedTeamId ?? null,
        assignedTeamName: c.assignedTeamName ?? null,
      })),
      accessibleChannels: accessibleChannels.map((ch) => ({
        id: ch.id,
        name: ch.name,
        username: ch.username,
        identifier: ch.identifier,
        channelType: ch.channelType.toLowerCase(),
        status: ch.status.toLowerCase(),
        profileImage: ch.profileImage,
      })),
    };
  },
};
