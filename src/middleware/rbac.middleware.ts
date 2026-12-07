import type { NextFunction, Request, Response } from "express";
import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";

export type WorkspaceRole = "SUPERADMIN" | "CLIENT_OWNER" | "MANAGER" | "AGENT";

export type AppPermission =
  | "inbox.view_assigned"
  | "inbox.view_team"
  | "inbox.view_all"
  | "inbox.reply"
  | "inbox.assign"
  | "inbox.resolve"
  | "contacts.view"
  | "contacts.manage"
  | "campaigns.view"
  | "campaigns.manage"
  | "reports.view_own"
  | "reports.view_team"
  | "reports.view_organization"
  | "team.view"
  | "team.manage"
  | "organization.view"
  | "organization.manage"
  | "billing.view"
  | "billing.manage"
  | "integrations.view"
  | "integrations.manage"
  | "channels.view"
  | "channels.connect"
  | "channels.disconnect"
  | "channels.manage"
  | "channels.assign_teams"
  | "channels.view_assigned"
  | "teams.view"
  | "teams.manage"
  | "teams.manage_channels"
  | "widgets.manage"
  | "automation.view"
  | "automation.manage";

const CLIENT_OWNER_PERMISSIONS: AppPermission[] = [
  "inbox.view_assigned",
  "inbox.view_team",
  "inbox.view_all",
  "inbox.reply",
  "inbox.assign",
  "inbox.resolve",
  "contacts.view",
  "contacts.manage",
  "campaigns.view",
  "campaigns.manage",
  "reports.view_own",
  "reports.view_team",
  "reports.view_organization",
  "team.view",
  "team.manage",
  "teams.view",
  "teams.manage",
  "teams.manage_channels",
  "organization.view",
  "organization.manage",
  "billing.view",
  "billing.manage",
  "integrations.view",
  "integrations.manage",
  "channels.view",
  "channels.connect",
  "channels.disconnect",
  "channels.manage",
  "channels.assign_teams",
  "channels.view_assigned",
  "widgets.manage",
  "automation.view",
  "automation.manage",
];

const MANAGER_PERMISSIONS: AppPermission[] = [
  "inbox.view_assigned",
  "inbox.view_team",
  "inbox.reply",
  "inbox.assign",
  "inbox.resolve",
  "contacts.view",
  "reports.view_own",
  "reports.view_team",
  "team.view",
  "team.manage",
  "teams.view",
  "teams.manage",
  "channels.view_assigned",
];

const AGENT_PERMISSIONS: AppPermission[] = [
  "inbox.view_assigned",
  "inbox.view_team",
  "inbox.reply",
  "inbox.resolve",
  "reports.view_own",
  "channels.view_assigned",
];

export async function resolveUserWorkspaceContext(user: {
  id: string;
  email: string;
  role: "SUPER_ADMIN" | "ADMIN" | "CLIENT" | "AGENCY";
  customer?: { id: string; businessName?: string | null } | null;
}) {
  if (user.role === "SUPER_ADMIN" || user.role === "ADMIN") {
    return {
      workspaceRole: "SUPERADMIN" as WorkspaceRole,
      customerId: user.customer?.id,
      teamMemberId: undefined as string | undefined,
      teamId: undefined as string | undefined,
      teamIds: [] as string[],
      permissions: CLIENT_OWNER_PERMISSIONS,
    };
  }

  // Primary organization owner (direct CustomerProfile owner)
  if (user.customer?.id) {
    return {
      workspaceRole: "CLIENT_OWNER" as WorkspaceRole,
      customerId: user.customer.id,
      teamMemberId: undefined as string | undefined,
      teamId: undefined as string | undefined,
      teamIds: [] as string[],
      permissions: CLIENT_OWNER_PERMISSIONS,
    };
  }

  // Invited Team Member (Owner/Admin, Manager, or Agent)
  const membership = await prisma.teamMember.findFirst({
    where: {
      deletedAt: null,
      OR: [{ userId: user.id }, { email: user.email }],
    },
    include: {
      memberships: { select: { teamId: true } },
    },
    orderBy: { createdAt: "asc" },
  });

  if (!membership) {
    return {
      workspaceRole: "CLIENT_OWNER" as WorkspaceRole,
      customerId: undefined,
      teamMemberId: undefined,
      teamId: undefined,
      teamIds: [] as string[],
      permissions: [] as AppPermission[],
    };
  }

  if (membership.accountStatus === "SUSPENDED") {
    throw ApiError.forbidden("Your team member account is suspended. Contact your administrator.");
  }

  const teamIds = Array.from(
    new Set([
      ...(membership.teamId ? [membership.teamId] : []),
      ...membership.memberships.map((m) => m.teamId),
    ]),
  );

  const extraPerms = (membership.customPermissions || []) as AppPermission[];

  if (membership.role === "ADMIN") {
    return {
      workspaceRole: "CLIENT_OWNER" as WorkspaceRole,
      customerId: membership.customerId,
      teamMemberId: membership.id,
      teamId: membership.teamId ?? undefined,
      teamIds,
      permissions: Array.from(new Set([...CLIENT_OWNER_PERMISSIONS, ...extraPerms])),
    };
  }

  if (membership.role === "MANAGER") {
    return {
      workspaceRole: "MANAGER" as WorkspaceRole,
      customerId: membership.customerId,
      teamMemberId: membership.id,
      teamId: membership.teamId ?? undefined,
      teamIds,
      permissions: Array.from(new Set([...MANAGER_PERMISSIONS, ...extraPerms])),
    };
  }

  return {
    workspaceRole: "AGENT" as WorkspaceRole,
    customerId: membership.customerId,
    teamMemberId: membership.id,
    teamId: membership.teamId ?? undefined,
    teamIds,
    permissions: Array.from(new Set([...AGENT_PERMISSIONS, ...extraPerms])),
  };
}

export function requirePermissions(...required: AppPermission[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(ApiError.unauthorized("Authentication required"));
    }
    if (req.user.workspaceRole === "SUPERADMIN") {
      return next();
    }
    const granted = req.user.permissions || [];
    const hasAll = required.every((p) => granted.includes(p));
    if (!hasAll) {
      return next(ApiError.forbidden("You do not have permission to access this resource"));
    }
    return next();
  };
}

export function requireAnyPermission(...anyOf: AppPermission[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(ApiError.unauthorized("Authentication required"));
    }
    if (req.user.workspaceRole === "SUPERADMIN") {
      return next();
    }
    const granted = req.user.permissions || [];
    const hasOne = anyOf.some((p) => granted.includes(p));
    if (!hasOne) {
      return next(ApiError.forbidden("You do not have permission to access this resource"));
    }
    return next();
  };
}
