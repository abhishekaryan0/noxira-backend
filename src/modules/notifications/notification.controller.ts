import type { NextFunction, Request, Response } from "express";
import { resolveTenantCustomerId } from "../../middleware/auth.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/api-response.js";
import { notificationService } from "./notification.service.js";
import { realtimeBus } from "../../utils/realtime-bus.js";

export const notificationController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId || !req.user?.id) {
        throw ApiError.badRequest("Authenticated workspace context required");
      }
      const status =
        req.query.status === "unread" || req.query.status === "read"
          ? req.query.status
          : "all";
      const page = req.query.page ? Math.max(1, parseInt(String(req.query.page), 10) || 1) : 1;
      const limit = req.query.limit ? Math.min(50, Math.max(1, parseInt(String(req.query.limit), 10) || 7)) : 7;

      const result = await notificationService.listForUser({
        customerId,
        userId: req.user.id,
        status,
        type: typeof req.query.type === "string" ? req.query.type : undefined,
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        page,
        limit,
      });

      return sendSuccess(res, result, "Notifications retrieved");
    } catch (err) {
      next(err);
    }
  },

  async unreadCount(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId || !req.user?.id) {
        throw ApiError.badRequest("Authenticated workspace context required");
      }
      const result = await notificationService.getUnreadCount(customerId, req.user.id);
      return sendSuccess(res, result, "Unread count retrieved");
    } catch (err) {
      next(err);
    }
  },

  async markRead(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId || !req.user?.id) {
        throw ApiError.badRequest("Authenticated workspace context required");
      }
      const result = await notificationService.markAsRead(
        customerId,
        req.user.id,
        String(req.params.id),
      );
      return sendSuccess(res, result, "Notification marked as read");
    } catch (err) {
      next(err);
    }
  },

  async markAllRead(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId || !req.user?.id) {
        throw ApiError.badRequest("Authenticated workspace context required");
      }
      const result = await notificationService.markAllAsRead(customerId, req.user.id);
      return sendSuccess(res, result, "All notifications marked as read");
    } catch (err) {
      next(err);
    }
  },

  events(req: Request, res: Response) {
    const customerId = resolveTenantCustomerId(req);
    const userId = req.user?.id;
    if (!customerId || !userId) {
      return res.status(400).json({ success: false, error: "Authenticated workspace context required" });
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    const heartbeat = setInterval(() => {
      res.write(`: ping\n\n`);
    }, 25000);

    const unsubscribe = realtimeBus.subscribeNotifications(customerId, userId, (evt) => {
      res.write(`event: ${evt.event}\ndata: ${JSON.stringify(evt.payload)}\n\n`);
    });

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      res.end();
    });
  },
};
