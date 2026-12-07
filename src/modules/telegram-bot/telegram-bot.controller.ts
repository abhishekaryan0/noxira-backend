import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { resolveTenantCustomerId } from "../../middleware/auth.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/api-response.js";
import { telegramBotService } from "./telegram-bot.service.js";

const inspectSchema = z.object({
  token: z.string().min(20, "BotFather token is required").max(200),
});

const connectSchema = z.object({
  token: z.string().min(20, "BotFather token is required").max(200),
  internalName: z.string().max(100).optional(),
  confirmReplaceWebhook: z.boolean().optional(),
  teamIds: z.array(z.string().uuid()).optional(),
  defaultRoutingTeamId: z.string().uuid().nullable().optional(),
  routingStrategy: z.enum(["MANUAL", "ROUND_ROBIN", "BALANCED"]).optional(),
});

const renameSchema = z.object({
  internalName: z.string().min(1, "Name is required").max(100),
});

function getRequestOrigin(req: Request): string {
  const proto = req.header("x-forwarded-proto") || req.protocol;
  const host = req.header("x-forwarded-host") || req.get("host") || "";
  return host ? `${proto}://${host}` : "";
}

export const telegramBotController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const bots = await telegramBotService.listBots(customerId);
      return sendSuccess(res, bots, "Telegram bots retrieved");
    } catch (err) {
      next(err);
    }
  },

  async inspect(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const { token } = inspectSchema.parse(req.body);
      const result = await telegramBotService.inspectToken(customerId, token);
      return sendSuccess(res, result, "Telegram bot token verified");
    } catch (err) {
      next(err);
    }
  },

  async connect(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const data = connectSchema.parse(req.body);
      const channel = await telegramBotService.connectBot(customerId, req.user!.id, {
        ...data,
        fallbackOrigin: getRequestOrigin(req),
      });
      return sendSuccess(res, channel, "Telegram bot connected", 201);
    } catch (err) {
      next(err);
    }
  },

  async rename(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const { internalName } = renameSchema.parse(req.body);
      const channel = await telegramBotService.renameBot(customerId, String(req.params.id), internalName);
      return sendSuccess(res, channel, "Telegram bot renamed");
    } catch (err) {
      next(err);
    }
  },

  async health(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const result = await telegramBotService.refreshWebhookHealth(customerId, String(req.params.id));
      return sendSuccess(res, result, "Telegram bot webhook health checked");
    } catch (err) {
      next(err);
    }
  },

  async reconnect(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const channel = await telegramBotService.reconnectWebhook(
        customerId,
        String(req.params.id),
        getRequestOrigin(req),
      );
      return sendSuccess(res, channel, "Telegram bot webhook reconnected");
    } catch (err) {
      next(err);
    }
  },

  async disconnect(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const channel = await telegramBotService.disconnectBot(customerId, String(req.params.id));
      return sendSuccess(res, channel, "Telegram bot disconnected");
    } catch (err) {
      next(err);
    }
  },

  async adminList(_req: Request, res: Response, next: NextFunction) {
    try {
      const bots = await telegramBotService.listAdminBots();
      return sendSuccess(res, bots, "Admin Telegram bots retrieved");
    } catch (err) {
      next(err);
    }
  },
};
