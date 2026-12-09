import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { campaignsService } from "../services/campaigns.service.js";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { ApiError } from "../utils/api-error.js";
import { sendSuccess } from "../utils/api-response.js";
import { sendPaginated } from "../utils/pagination.js";

export const campaignsController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(
        req,
        typeof req.query.customerId === "string" ? req.query.customerId : undefined,
      );
      const result = await campaignsService.list(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Campaigns retrieved");
    } catch (err) {
      next(err);
    }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          campaignName: z.string().min(2).max(120),
          channel: z.enum(["sms", "whatsapp"]),
          messageType: z.string().min(2),
          totalRecipients: z.coerce.number().int().positive(),
          cost: z.coerce.number().min(0),
          messageContent: z.string().min(1).max(2000),
          senderId: z.string().optional(),
          templateId: z.string().optional(),
          templateName: z.string().optional(),
          mediaUrl: z.string().optional(),
          status: z.enum(["completed", "scheduled", "draft"]).optional(),
          scheduledDate: z.string().optional(),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const campaign = await campaignsService.create(customerId, input);
      return sendSuccess(res, campaign, "Campaign created", 201);
    } catch (err) {
      next(err);
    }
  },

  async listBroadcasts(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await campaignsService.listBroadcasts(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Broadcast campaigns retrieved");
    } catch (err) {
      next(err);
    }
  },

  async createBroadcast(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          campaignName: z.string().min(2).max(120),
          description: z.string().optional(),
          channels: z.array(z.enum(["whatsapp", "messenger", "instagram", "telegram"])).optional().default([]),
          selectedChannelIds: z
            .array(z.string().uuid("Invalid channel connection ID"))
            .min(1, "Select at least one active connected channel"),
          audienceType: z.enum(["all", "filtered", "manual"]).default("all"),
          targetCount: z.coerce.number().int().min(0).default(0),
          excludedCount: z.coerce.number().int().min(0).optional(),
          audienceFilter: z.unknown().optional(),
          selectedContactIds: z.array(z.string()).optional(),
          messageContent: z.string().min(1).max(4000),
          fallbackValues: z.unknown().optional(),
          attachments: z.unknown().optional(),
          deliveryType: z.enum(["now", "scheduled"]).default("now"),
          scheduledTime: z.string().optional(),
          sendingSpeed: z.enum(["safe", "normal", "fast"]).optional(),
          batchIntervalSeconds: z.coerce.number().int().min(1).optional(),
          batchSize: z.coerce.number().int().min(1).optional(),
          respect24hWindow: z.boolean().optional(),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const actorTeamIds = Array.from(
        new Set([...(req.user?.teamIds || []), ...(req.user?.teamId ? [req.user.teamId] : [])]),
      );
      const item = await campaignsService.createBroadcast(customerId, input, {
        workspaceRole: req.user?.workspaceRole,
        permissions: req.user?.permissions || [],
        teamIds: actorTeamIds,
      });
      return sendSuccess(res, item, "Broadcast campaign created", 201);
    } catch (err) {
      next(err);
    }
  },

  async pauseBroadcast(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const updated = await campaignsService.updateBroadcastStatus(String(req.params.id), customerId, "PAUSED", "Broadcast Paused");
      return sendSuccess(res, updated, "Broadcast paused");
    } catch (err) {
      next(err);
    }
  },

  async resumeBroadcast(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const updated = await campaignsService.updateBroadcastStatus(String(req.params.id), customerId, "SENDING", "Broadcast Resumed");
      return sendSuccess(res, updated, "Broadcast resumed");
    } catch (err) {
      next(err);
    }
  },

  async deleteBroadcast(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await campaignsService.deleteBroadcast(String(req.params.id), customerId);
      return sendSuccess(res, result, "Broadcast deleted");
    } catch (err) {
      next(err);
    }
  },

  async listTemplates(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await campaignsService.listTemplates(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Templates retrieved");
    } catch (err) {
      next(err);
    }
  },

  async createTemplate(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          name: z.string().min(2).max(100),
          channel: z.enum(["sms", "whatsapp"]),
          category: z.string().min(2),
          language: z.string().optional(),
          content: z.string().min(1).max(2000),
          dltTemplateId: z.string().optional(),
          metaTemplateId: z.string().optional(),
          senderHeader: z.string().optional(),
          variables: z.array(z.string()).optional(),
          buttons: z.unknown().optional(),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      const item = await campaignsService.createTemplate(customerId, input);
      return sendSuccess(res, item, "Template created", 201);
    } catch (err) {
      next(err);
    }
  },

  async updateTemplateStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { approvalStatus } = z.object({ approvalStatus: z.enum(["approved", "pending", "rejected"]) }).parse(req.body);
      const updated = await campaignsService.updateTemplateStatus(String(req.params.id), approvalStatus);
      return sendSuccess(res, updated, "Template status updated");
    } catch (err) {
      next(err);
    }
  },

  async listHeaders(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await campaignsService.listHeaders(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Sender headers retrieved");
    } catch (err) {
      next(err);
    }
  },

  async createHeader(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          header: z.string().min(3).max(11),
          category: z.string().min(2),
          dltEntityId: z.string().optional(),
          dltOperator: z.string().min(2),
          description: z.string().optional(),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const item = await campaignsService.createHeader(customerId, input);
      return sendSuccess(res, item, "Sender header submitted", 201);
    } catch (err) {
      next(err);
    }
  },

  async updateHeaderStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { status } = z.object({ status: z.enum(["approved", "pending", "rejected"]) }).parse(req.body);
      const updated = await campaignsService.updateHeaderStatus(String(req.params.id), status);
      return sendSuccess(res, updated, "Sender header status updated");
    } catch (err) {
      next(err);
    }
  },
};
