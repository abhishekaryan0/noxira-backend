import type { Request } from "express";
import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";

export type TeamPermission =
  | "team.view"
  | "team.create"
  | "team.update"
  | "team.delete"
  | "team.invite"
  | "team.manage_members"
  | "team.manage_channels"
  | "conversation.assign"
  | "conversation.view_all"
  | "conversation.view_assigned"
  | "analytics.view_team"
  | "settings.manage";

const OWNER_PERMISSIONS: TeamPermission[] = [
  "team.view",
  "team.create",
  "team.update",
  "team.delete",
  "team.invite",
  "team.manage_members",
  "team.manage_channels",
  "conversation.assign",
  "conversation.view_all",
  "conversation.view_assigned",
  "analytics.view_team",
  "settings.manage",
];

const MANAGER_PERMISSIONS: TeamPermission[] = [
  "team.view",
  "team.create",
  "team.update",
  "team.invite",
  "team.manage_members",
  "conversation.assign",
  "conversation.view_all",
  "conversation.view_assigned",
  "analytics.view_team",
];

const AGENT_PERMISSIONS: TeamPermission[] = [
  "team.view",
  "conversation.view_assigned",
];

export async function resolveTeamActor(req: Request, customerId: string) {
  const user = req.user;
  if (!user) throw ApiError.unauthorized("Authentication required");

  // Platform Superadmin / Admin or Organization Owner (primary CLIENT account)
  if (user.role === "SUPER_ADMIN" || user.role === "ADMIN") {
    return {
      userId: user.id,
      userName: user.name,
      orgRole: "ADMIN" as const,
      permissions: OWNER_PERMISSIONS,
      memberId: null as string | null,
    };
  }

  const member = await prisma.teamMember.findFirst({
    where: {
      customerId,
      deletedAt: null,
      OR: [{ userId: user.id }, { email: user.email }],
    },
  });

  if (member) {
    if (member.accountStatus === "SUSPENDED") {
      throw ApiError.forbidden("Your team member account is suspended");
    }
    const basePermissions =
      member.role === "ADMIN"
        ? OWNER_PERMISSIONS
        : member.role === "MANAGER"
          ? MANAGER_PERMISSIONS
          : AGENT_PERMISSIONS;
    const customPerms = member.customPermissions || [];
    const extraTeamPerms: TeamPermission[] = [];
    if (
      member.role !== "AGENT" &&
      (customPerms.includes("teams.manage_channels") ||
        customPerms.includes("team.manage_channels") ||
        customPerms.includes("channels.assign_teams"))
    ) {
      extraTeamPerms.push("team.manage_channels");
    }
    const permissions = Array.from(new Set([...basePermissions, ...extraTeamPerms]));
    return {
      userId: user.id,
      userName: user.name,
      orgRole: member.role,
      permissions,
      memberId: member.id,
    };
  }

  // Primary organization owner (CLIENT role whose customerId matches)
  if (user.role === "CLIENT" && user.customerId === customerId) {
    return {
      userId: user.id,
      userName: user.name,
      orgRole: "ADMIN" as const,
      permissions: OWNER_PERMISSIONS,
      memberId: null as string | null,
    };
  }

  throw ApiError.forbidden("You do not belong to this organization");
}

export function assertTeamPermission(
  actor: Awaited<ReturnType<typeof resolveTeamActor>>,
  permission: TeamPermission,
) {
  if (!actor.permissions.includes(permission)) {
    throw ApiError.forbidden(`Missing required permission: ${permission}`);
  }
}
