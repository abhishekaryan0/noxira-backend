import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { channelsService } from "../services/channels.service.js";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { ApiError } from "../utils/api-error.js";
import { sendSuccess } from "../utils/api-response.js";

function getUserTeamIds(req: Request): string[] {
  const set = new Set<string>(req.user?.teamIds || []);
  if (req.user?.teamId) set.add(req.user.teamId);
  return Array.from(set);
}

export const channelsController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(
        req,
        typeof req.query.customerId === "string" ? req.query.customerId : undefined,
      );
      const isRestrictedRole =
        req.user?.workspaceRole === "AGENT" ||
        (req.user?.workspaceRole === "MANAGER" && !req.user.permissions.includes("channels.view"));

      const page = req.query.page ? Math.max(1, parseInt(String(req.query.page), 10) || 1) : undefined;
      const limit = req.query.limit ? Math.min(100, Math.max(1, parseInt(String(req.query.limit), 10) || 20)) : undefined;

      const result = await channelsService.list(customerId, {
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        channelType: typeof req.query.channelType === "string" ? req.query.channelType : undefined,
        status: typeof req.query.status === "string" ? req.query.status : undefined,
        teamId: typeof req.query.teamId === "string" ? req.query.teamId : undefined,
        accessibleTeamIds: isRestrictedRole ? getUserTeamIds(req) : undefined,
        page,
        limit,
      });

      if (result && !Array.isArray(result) && "items" in result) {
        return sendSuccess(res, result.items, "Channels retrieved", 200, result.meta);
      }
      return sendSuccess(res, result, "Channels retrieved");
    } catch (err) {
      next(err);
    }
  },

  async listAccessible(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("customerId is required");

      const isOwnerOrAdmin =
        req.user?.workspaceRole === "CLIENT_OWNER" ||
        req.user?.workspaceRole === "SUPERADMIN" ||
        req.user?.permissions.includes("channels.view");

      if (isOwnerOrAdmin) {
        const all = await channelsService.list(customerId);
        return sendSuccess(res, all, "Accessible channels retrieved");
      }

      const teamIds = getUserTeamIds(req);
      const items = await channelsService.listAccessibleForTeams(customerId, teamIds);
      return sendSuccess(res, items, "Accessible channels retrieved");
    } catch (err) {
      next(err);
    }
  },

  async listBroadcastEligible(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("customerId is required");

      const isRestrictedRole =
        req.user?.workspaceRole === "AGENT" ||
        (req.user?.workspaceRole === "MANAGER" && !req.user.permissions.includes("channels.view"));

      const items = await channelsService.listBroadcastEligible(customerId, {
        accessibleTeamIds: isRestrictedRole ? getUserTeamIds(req) : undefined,
      });

      return sendSuccess(res, items, "Broadcast-eligible channels retrieved");
    } catch (err) {
      next(err);
    }
  },

  async connect(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          channelType: z.enum(["whatsapp", "messenger", "instagram", "telegram", "website_chat", "email"]),
          name: z.string().min(2).max(100),
          username: z.string().max(100).optional(),
          identifier: z.string().min(2).max(150),
          profileImage: z.string().url().optional().or(z.literal("")),
          credentials: z.record(z.unknown()).optional(),
          webhookUrl: z.string().url().optional().or(z.literal("")),
          autoReplyEnabled: z.boolean().optional(),
          routingStrategy: z.enum(["MANUAL", "ROUND_ROBIN", "BALANCED"]).optional(),
          teamIds: z.array(z.string().uuid()).optional(),
          defaultRoutingTeamId: z.string().uuid().nullable().optional(),
        })
        .parse(req.body);

      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");

      const channel = await channelsService.connect(customerId, {
        ...input,
        profileImage: input.profileImage || undefined,
        webhookUrl: input.webhookUrl || undefined,
        grantedByUserId: req.user?.id,
      });
      return sendSuccess(res, channel, "Channel connected", 201);
    } catch (err) {
      next(err);
    }
  },

  async updateMetadata(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const input = z
        .object({
          name: z.string().min(2).max(100).optional(),
          username: z.string().max(100).nullable().optional(),
          profileImage: z.string().url().nullable().optional().or(z.literal("")),
          autoReplyEnabled: z.boolean().optional(),
          routingStrategy: z.enum(["MANUAL", "ROUND_ROBIN", "BALANCED"]).optional(),
          webhookUrl: z.string().url().nullable().optional().or(z.literal("")),
        })
        .parse(req.body);
      const updated = await channelsService.updateMetadata(String(req.params.id), customerId, input);
      return sendSuccess(res, updated, "Channel metadata updated");
    } catch (err) {
      next(err);
    }
  },

  async reconnect(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const input = z
        .object({
          name: z.string().min(2).max(100).optional(),
          username: z.string().max(100).optional(),
          profileImage: z.string().url().optional().or(z.literal("")),
          credentials: z.record(z.unknown()).optional(),
        })
        .parse(req.body || {});
      const updated = await channelsService.reconnect(String(req.params.id), customerId, input);
      return sendSuccess(res, updated, "Channel reconnected");
    } catch (err) {
      next(err);
    }
  },

  async updateStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const { status } = z
        .object({
          status: z
            .string()
            .transform((v) => v.toUpperCase())
            .pipe(z.enum(["CONNECTED", "DISCONNECTED", "RECONNECT_REQUIRED", "SYNCING"])),
        })
        .parse(req.body);
      if (status === "DISCONNECTED" && !req.user?.permissions.includes("channels.disconnect") && req.user?.workspaceRole !== "CLIENT_OWNER" && req.user?.workspaceRole !== "SUPERADMIN") {
        throw ApiError.forbidden("You do not have permission to disconnect channels");
      }
      const updated = await channelsService.updateStatus(String(req.params.id), customerId, status);
      return sendSuccess(res, updated, "Channel status updated");
    } catch (err) {
      next(err);
    }
  },

  async getAssignedTeams(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const data = await channelsService.getAssignedTeams(String(req.params.id), customerId);
      return sendSuccess(res, data, "Channel team access retrieved");
    } catch (err) {
      next(err);
    }
  },

  async assignTeams(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const input = z
        .object({
          teamIds: z.array(z.string().uuid()),
          defaultRoutingTeamId: z.string().uuid().nullable().optional(),
          routingStrategy: z.enum(["MANUAL", "ROUND_ROBIN", "BALANCED"]).optional(),
        })
        .parse(req.body);
      const updated = await channelsService.assignTeams(String(req.params.id), customerId, {
        ...input,
        grantedByUserId: req.user?.id,
      });
      return sendSuccess(res, updated, "Channel team access updated");
    } catch (err) {
      next(err);
    }
  },

  async removeTeamAccess(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const updated = await channelsService.removeTeamAccess(
        String(req.params.id),
        String(req.params.teamId),
        customerId,
      );
      return sendSuccess(res, updated, "Team access removed from channel");
    } catch (err) {
      next(err);
    }
  },

  async setDefaultRoutingTeam(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const input = z
        .object({
          teamId: z.string().uuid().nullable(),
          routingStrategy: z.enum(["MANUAL", "ROUND_ROBIN", "BALANCED"]).optional(),
        })
        .parse(req.body);
      const updated = await channelsService.setDefaultRoutingTeam(
        String(req.params.id),
        input.teamId,
        customerId,
        input.routingStrategy,
        req.user?.id,
      );
      return sendSuccess(res, updated, "Default routing team updated");
    } catch (err) {
      next(err);
    }
  },

  async getWhatsAppProfile(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(
        req,
        typeof req.query.customerId === "string" ? req.query.customerId : undefined,
      );
      if (!customerId) return sendSuccess(res, null, "No WhatsApp profile");
      const profile = await channelsService.getWhatsAppProfile(customerId);
      return sendSuccess(res, profile, "WhatsApp profile retrieved");
    } catch (err) {
      next(err);
    }
  },

  async updateWhatsAppProfile(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          displayName: z.string().min(2),
          phoneNumber: z.string().min(8),
          wabaId: z.string().optional(),
          about: z.string().optional(),
          category: z.string().optional(),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const profile = await channelsService.upsertWhatsAppProfile(customerId, input);
      return sendSuccess(res, profile, "WhatsApp profile saved");
    } catch (err) {
      next(err);
    }
  },
};
