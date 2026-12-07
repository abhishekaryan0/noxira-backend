import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { switchingService } from "../services/switching.service.js";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { ApiError } from "../utils/api-error.js";
import { sendSuccess } from "../utils/api-response.js";
import { sendPaginated } from "../utils/pagination.js";

export const switchingController = {
  async listSuppliers(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await switchingService.listSuppliers(req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Suppliers retrieved");
    } catch (err) {
      next(err);
    }
  },

  async createSupplier(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          name: z.string().min(2),
          channel: z.enum(["sms", "whatsapp", "both"]),
          costPerMessage: z.coerce.number().positive(),
          apiEndpoint: z.string().url(),
          apiKey: z.string().optional(),
          tps: z.coerce.number().int().positive().optional(),
        })
        .parse(req.body);
      const item = await switchingService.createSupplier(input);
      return sendSuccess(res, item, "Supplier created", 201);
    } catch (err) {
      next(err);
    }
  },

  async listRoutingRules(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await switchingService.listRoutingRules(req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Routing rules retrieved");
    } catch (err) {
      next(err);
    }
  },

  async createRoutingRule(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          name: z.string().min(2),
          channel: z.enum(["sms", "whatsapp"]),
          messageType: z.string().min(2),
          primarySupplier: z.string().min(2),
          fallbackSupplier: z.string().min(2),
          priority: z.coerce.number().int().min(1).max(10).optional(),
          ratePerMsg: z.coerce.number().nonnegative().optional(),
          status: z.enum(["active", "inactive"]).optional(),
          condition: z.string().optional(),
        })
        .parse(req.body);
      const item = await switchingService.createRoutingRule(input);
      return sendSuccess(res, item, "Routing rule created", 201);
    } catch (err) {
      next(err);
    }
  },

  async updateRoutingRule(req: Request, res: Response, next: NextFunction) {
    try {
      const updated = await switchingService.updateRoutingRule(String(req.params.id), req.body);
      return sendSuccess(res, updated, "Routing rule updated");
    } catch (err) {
      next(err);
    }
  },

  async deleteRoutingRule(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await switchingService.deleteRoutingRule(String(req.params.id));
      return sendSuccess(res, result, "Routing rule deleted");
    } catch (err) {
      next(err);
    }
  },

  async listTickets(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await switchingService.listTickets(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Tickets retrieved");
    } catch (err) {
      next(err);
    }
  },

  async createTicket(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          subject: z.string().min(2).max(150),
          category: z.string().min(2),
          priority: z.enum(["low", "medium", "high", "critical"]).optional(),
          message: z.string().min(1).max(2000),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const ticket = await switchingService.createTicket(customerId, input);
      return sendSuccess(res, ticket, "Ticket created", 201);
    } catch (err) {
      next(err);
    }
  },

  async replyTicket(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const isAdmin = req.user!.role === "SUPER_ADMIN" || req.user!.role === "ADMIN";
      const input = z
        .object({
          message: z.string().min(1).max(2000),
          status: z.enum(["open", "in_progress", "resolved", "closed"]).optional(),
        })
        .parse(req.body);
      const updated = await switchingService.replyTicket(String(req.params.id), customerId, {
        sender: isAdmin ? "support" : "customer",
        senderName: req.user!.name,
        message: input.message,
        status: input.status,
      });
      return sendSuccess(res, updated, "Ticket updated");
    } catch (err) {
      next(err);
    }
  },

  async handleDlrWebhook(req: Request, res: Response, next: NextFunction) {
    try {
      const provider = String(req.params.provider || "generic");
      const eventId = String(req.body?.eventId || req.body?.messageId || `${provider}-${Date.now()}`);
      const result = await switchingService.processDlrWebhook(provider, eventId, req.body || {});
      return sendSuccess(res, result, "Webhook processed");
    } catch (err) {
      next(err);
    }
  },

  async getAuditLogs(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await switchingService.getAuditLogs(req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Audit logs retrieved");
    } catch (err) {
      next(err);
    }
  },

  async getSettings(_req: Request, res: Response, next: NextFunction) {
    try {
      const items = await switchingService.getSettings();
      return sendSuccess(res, items, "Settings retrieved");
    } catch (err) {
      next(err);
    }
  },

  async updateSetting(req: Request, res: Response, next: NextFunction) {
    try {
      const { key, value } = z.object({ key: z.string().min(1), value: z.unknown() }).parse(req.body);
      const item = await switchingService.upsertSetting(key, value);
      return sendSuccess(res, item, "Setting saved");
    } catch (err) {
      next(err);
    }
  },
};
