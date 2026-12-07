import type { NextFunction, Request, Response } from "express";
import { sendSuccess } from "../../../utils/api-response.js";
import { sendPaginated } from "../../../utils/pagination.js";
import { widgetConfigService } from "../services/widget-config.service.js";

export const adminWidgetsController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await widgetConfigService.adminListWidgets(
        req.query as Record<string, unknown>,
      );
      return sendPaginated(
        res,
        result.items,
        result.pagination,
        "Platform website widgets retrieved",
      );
    } catch (err) {
      return next(err);
    }
  },

  async getSettings(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await widgetConfigService.getPlatformSettings();
      return sendSuccess(res, data, "Platform widget settings retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async updateSettings(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await widgetConfigService.updatePlatformSettings(req.user!.id, req.body || {});
      return sendSuccess(res, data, "Platform widget settings updated");
    } catch (err) {
      return next(err);
    }
  },

  async togglePolicyPause(req: Request, res: Response, next: NextFunction) {
    try {
      const paused = typeof req.body?.paused === "boolean" ? req.body.paused : true;
      const reason = typeof req.body?.reason === "string" ? req.body.reason : undefined;
      const data = await widgetConfigService.adminTogglePolicyPause(
        req.user!.id,
        String(req.params.id),
        paused,
        reason,
      );
      return sendSuccess(
        res,
        data,
        paused ? "Widget paused by platform policy" : "Widget policy pause lifted",
      );
    } catch (err) {
      return next(err);
    }
  },

  async getSecurityEvents(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await widgetConfigService.adminGetSecurityEvents(String(req.params.id));
      return sendSuccess(res, data, "Security events retrieved");
    } catch (err) {
      return next(err);
    }
  },
};
