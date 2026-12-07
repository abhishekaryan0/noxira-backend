import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { resolveTenantCustomerId } from "../../middleware/auth.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/api-response.js";
import { sendPaginated } from "../../utils/pagination.js";
import { assertTeamPermission, resolveTeamActor } from "./team.permissions.js";
import { teamService } from "./team.service.js";
import { channelsService } from "../../services/channels.service.js";

const inviteSchema = z.object({
  name: z.string().min(1).max(100),
  email: z.string().email().max(150),
  role: z.enum(["ADMIN", "MANAGER", "AGENT"]).default("AGENT"),
  teamId: z.string().uuid().optional().or(z.literal("")),
  maxActiveConversations: z.number().int().min(1).max(200).optional(),
  welcomeMessage: z.string().max(400).optional(),
});

const acceptInviteSchema = z.object({
  password: z.string().min(8).max(120),
  name: z.string().min(1).max(100).optional(),
});

function getTenantId(req: Request): string {
  const cid = resolveTenantCustomerId(
    req,
    typeof req.query.customerId === "string" ? req.query.customerId : undefined,
  );
  if (!cid) throw ApiError.badRequest("Customer context required");
  return cid;
}

function getFrontendOrigin(req: Request): string {
  return process.env.FRONTEND_URL || req.get("origin") || "https://app.noxira.in";
}

export const teamController = {
  async overview(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.view");
      const data = await teamService.getOverview(customerId, req.query as Record<string, unknown>);
      return sendSuccess(res, { ...data, actorPermissions: actor.permissions, actorRole: actor.orgRole }, "Team overview retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async listTeams(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.view");
      const data = await teamService.listTeams(customerId);
      return sendSuccess(res, data, "Teams retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async createTeam(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.create");
      const name = typeof req.body?.name === "string" ? req.body.name : "";
      if (!name.trim()) return next(ApiError.badRequest("Team name is required"));
      const data = await teamService.createTeam(customerId, actor.userId, {
        name,
        description: typeof req.body?.description === "string" ? req.body.description : undefined,
      });
      return sendSuccess(res, data, "Team created", 201);
    } catch (err) {
      return next(err);
    }
  },

  async updateTeam(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.update");
      const data = await teamService.updateTeam(customerId, actor.userId, String(req.params.id), req.body || {});
      return sendSuccess(res, data, "Team updated");
    } catch (err) {
      return next(err);
    }
  },

  async deleteTeam(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.delete");
      const data = await teamService.deleteTeam(customerId, actor.userId, String(req.params.id));
      return sendSuccess(res, data, "Team deleted");
    } catch (err) {
      return next(err);
    }
  },

  async listMembers(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.view");
      const result = await teamService.listMembers(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Team members retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async getMemberDetail(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.view");
      const data = await teamService.getMemberDetail(
        customerId,
        String(req.params.id),
        req.query as Record<string, unknown>,
      );
      return sendSuccess(res, data, "Member detail retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async updateMemberRole(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.manage_members");
      const role = String(req.body?.role || "").toUpperCase();
      if (!["ADMIN", "MANAGER", "AGENT"].includes(role)) {
        return next(ApiError.badRequest("Invalid role"));
      }
      const data = await teamService.updateMemberRole(
        customerId,
        actor.userId,
        actor.memberId,
        String(req.params.id),
        role as any,
      );
      return sendSuccess(res, data, "Member role updated");
    } catch (err) {
      return next(err);
    }
  },

  async updateMemberStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.manage_members");
      const status = String(req.body?.accountStatus || "").toUpperCase();
      if (!["ACTIVE", "SUSPENDED"].includes(status)) {
        return next(ApiError.badRequest("Invalid account status"));
      }
      const data = await teamService.updateMemberAccountStatus(
        customerId,
        actor.userId,
        actor.memberId,
        String(req.params.id),
        status as any,
      );
      return sendSuccess(res, data, "Account status updated");
    } catch (err) {
      return next(err);
    }
  },

  async updateMemberCapacity(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.manage_members");
      const maxActiveConversations = Number(req.body?.maxActiveConversations);
      if (!Number.isFinite(maxActiveConversations) || maxActiveConversations < 1) {
        return next(ApiError.badRequest("Valid capacity is required"));
      }
      const data = await teamService.updateMemberCapacity(
        customerId,
        actor.userId,
        String(req.params.id),
        {
          maxActiveConversations,
          capacityEnabled:
            typeof req.body?.capacityEnabled === "boolean" ? req.body.capacityEnabled : undefined,
        },
      );
      return sendSuccess(res, data, "Agent capacity updated");
    } catch (err) {
      return next(err);
    }
  },

  async updateMemberTeam(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.manage_members");
      const teamId = typeof req.body?.teamId === "string" && req.body.teamId ? req.body.teamId : null;
      const data = await teamService.updateMemberTeam(
        customerId,
        actor.userId,
        String(req.params.id),
        teamId,
      );
      return sendSuccess(res, data, "Team assignment updated");
    } catch (err) {
      return next(err);
    }
  },

  async removeMember(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.manage_members");
      const reassignTo =
        typeof req.body?.reassignToMemberId === "string" && req.body.reassignToMemberId
          ? req.body.reassignToMemberId
          : typeof req.query.reassignToMemberId === "string" && req.query.reassignToMemberId
            ? req.query.reassignToMemberId
            : undefined;
      const data = await teamService.removeMember(
        customerId,
        actor.userId,
        actor.userName,
        actor.memberId,
        String(req.params.id),
        reassignTo,
      );
      return sendSuccess(res, data, "Team member removed");
    } catch (err) {
      return next(err);
    }
  },

  async listInvitations(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.view");
      const data = await teamService.listInvitations(customerId);
      return sendSuccess(res, data, "Invitations retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async createInvitation(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.invite");
      const parsed = inviteSchema.safeParse({
        ...req.body,
        role: typeof req.body?.role === "string" ? req.body.role.toUpperCase() : "AGENT",
      });
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid invitation details", parsed.error.flatten()));
      }
      const data = await teamService.createInvitation(
        customerId,
        actor.userId,
        getFrontendOrigin(req),
        {
          ...parsed.data,
          teamId: parsed.data.teamId || undefined,
        },
      );
      return sendSuccess(res, data, "Invitation created", 201);
    } catch (err) {
      return next(err);
    }
  },

  async resendInvitation(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.invite");
      const data = await teamService.resendInvitation(
        customerId,
        actor.userId,
        getFrontendOrigin(req),
        String(req.params.id),
      );
      return sendSuccess(res, data, "Invitation resent");
    } catch (err) {
      return next(err);
    }
  },

  async revokeInvitation(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.invite");
      const data = await teamService.revokeInvitation(
        customerId,
        actor.userId,
        String(req.params.id),
      );
      return sendSuccess(res, data, "Invitation revoked");
    } catch (err) {
      return next(err);
    }
  },

  async verifyInvitationPublic(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await teamService.verifyInvitationToken(String(req.params.token));
      return sendSuccess(res, data, "Invitation verified");
    } catch (err) {
      return next(err);
    }
  },

  async acceptInvitationPublic(req: Request, res: Response, next: NextFunction) {
    try {
      const parsed = acceptInviteSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Password must be at least 8 characters", parsed.error.flatten()));
      }
      const data = await teamService.acceptInvitationToken(
        String(req.params.token),
        parsed.data.password,
        parsed.data.name,
      );
      return sendSuccess(res, data, "Invitation accepted");
    } catch (err) {
      return next(err);
    }
  },

  async updateAvailability(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      const targetMemberId = String(req.body?.memberId || actor.memberId || "");
      if (!targetMemberId) return next(ApiError.badRequest("memberId is required"));
      if (actor.memberId && actor.memberId !== targetMemberId) {
        assertTeamPermission(actor, "team.manage_members");
      }
      const status = String(req.body?.status || "").toUpperCase();
      if (!["ONLINE", "AWAY", "BUSY", "OFFLINE"].includes(status)) {
        return next(ApiError.badRequest("Invalid availability status"));
      }
      const data = await teamService.updateAvailability(
        customerId,
        actor.userId,
        targetMemberId,
        status as any,
      );
      return sendSuccess(res, data, "Availability updated");
    } catch (err) {
      return next(err);
    }
  },

  async heartbeat(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await teamService.heartbeat(customerId, req.user!.id, req.user!.email);
      return sendSuccess(res, data, "Presence heartbeat recorded");
    } catch (err) {
      return next(err);
    }
  },

  async assignConversation(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "conversation.assign");
      const conversationId = String(req.body?.conversationId || "");
      if (!conversationId) return next(ApiError.badRequest("conversationId is required"));
      const agentId = typeof req.body?.agentId === "string" && req.body.agentId ? req.body.agentId : null;
      const data = await teamService.assignConversation(customerId, actor.userId, actor.userName, {
        conversationId,
        agentId,
        reason: typeof req.body?.reason === "string" ? req.body.reason : undefined,
        allowOffline: Boolean(req.body?.allowOffline),
      });
      return sendSuccess(res, data, "Conversation assignment updated");
    } catch (err) {
      return next(err);
    }
  },

  async performance(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "analytics.view_team");
      const data = await teamService.getPerformance(customerId, req.query as Record<string, unknown>);
      return sendSuccess(res, data, "Team performance retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async myWorkspace(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await teamService.getAgentWorkspace(customerId, req.user!.teamMemberId);
      return sendSuccess(res, data, "Agent workspace retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async listTeamChannels(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.view");
      const data = await channelsService.listTeamChannels(String(req.params.teamId), customerId);
      return sendSuccess(res, data, "Team assigned channels retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async updateTeamChannels(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.manage_channels");
      const input = z
        .object({
          channelIds: z.array(z.string().uuid()),
          defaultForChannelIds: z.array(z.string().uuid()).optional(),
        })
        .parse(req.body);
      const data = await channelsService.updateTeamChannels(String(req.params.teamId), customerId, {
        ...input,
        grantedByUserId: actor.userId,
      });
      return sendSuccess(res, data, "Team assigned channels updated");
    } catch (err) {
      return next(err);
    }
  },

  async updateMemberTeams(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.manage_members");
      const { teamIds } = z.object({ teamIds: z.array(z.string().uuid()) }).parse(req.body);
      const data = await teamService.updateMemberTeams(customerId, actor.userId, String(req.params.id), teamIds);
      return sendSuccess(res, data, "Member teams updated");
    } catch (err) {
      return next(err);
    }
  },

  async updateMemberPermissions(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const actor = await resolveTeamActor(req, customerId);
      assertTeamPermission(actor, "team.manage_channels");
      const { customPermissions } = z.object({ customPermissions: z.array(z.string()) }).parse(req.body);
      const data = await teamService.updateMemberPermissions(
        customerId,
        actor.userId,
        String(req.params.id),
        customPermissions,
      );
      return sendSuccess(res, data, "Member permissions updated");
    } catch (err) {
      return next(err);
    }
  },
};
