import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../../config/prisma.js";
import { resolveTenantCustomerId } from "../../middleware/auth.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/api-response.js";
import { telegramAuthService } from "./telegram-auth.service.js";
import { telegramWorkerService } from "./telegram-worker.service.js";

const startSchema = z.object({
  phoneNumber: z.string().min(6, "Phone number is required").max(30),
});

const verifyCodeSchema = z.object({
  attemptId: z.string().uuid("Valid attemptId is required"),
  code: z.string().min(4).max(12),
});

const verifyPasswordSchema = z.object({
  attemptId: z.string().uuid("Valid attemptId is required"),
  password: z.string().min(1, "Password is required").max(256),
});

export const telegramController = {
  async startAuth(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const { phoneNumber } = startSchema.parse(req.body);
      const result = await telegramAuthService.startAuth(customerId, req.user!.id, phoneNumber);
      return sendSuccess(res, result, "Telegram verification code sent");
    } catch (err) {
      next(err);
    }
  },

  async verifyCode(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const { attemptId, code } = verifyCodeSchema.parse(req.body);
      const result = await telegramAuthService.verifyCode(customerId, req.user!.id, attemptId, code);
      return sendSuccess(res, result, "Telegram verification processed");
    } catch (err) {
      next(err);
    }
  },

  async verifyPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const { attemptId, password } = verifyPasswordSchema.parse(req.body);
      const result = await telegramAuthService.verifyPassword(customerId, req.user!.id, attemptId, password);
      return sendSuccess(res, result, "Telegram personal account connected");
    } catch (err) {
      next(err);
    }
  },

  async syncChannel(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const channelId = String(req.params.id);

      const channel = await prisma.connectedChannel.findFirst({
        where: {
          id: channelId,
          customerId,
          channelType: "TELEGRAM",
          connectionType: "PERSONAL",
        },
        select: { id: true },
      });

      if (!channel) {
        throw ApiError.notFound("Telegram personal channel not found.");
      }

      if (!telegramWorkerService.isChannelActive(channelId)) {
        await telegramWorkerService.attachChannelClient(channelId);
      }

      const result = await telegramWorkerService.syncRecentDialogs(channelId);
      return sendSuccess(res, result, "Telegram chats synced");
    } catch (err) {
      next(err);
    }
  },

  async disconnectChannel(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace context is required");
      const channelId = String(req.params.id);
      const revokeRemote = Boolean(req.body?.revokeRemote ?? true);

      const channel = await prisma.connectedChannel.findFirst({
        where: {
          id: channelId,
          customerId,
          channelType: "TELEGRAM",
          connectionType: "PERSONAL",
        },
        select: { id: true },
      });

      if (!channel) {
        throw ApiError.notFound("Telegram personal channel not found.");
      }

      await telegramWorkerService.disconnectChannel(channelId, revokeRemote);
      return sendSuccess(res, { id: channelId, status: "DISCONNECTED" }, "Telegram personal account disconnected");
    } catch (err) {
      next(err);
    }
  },
};
