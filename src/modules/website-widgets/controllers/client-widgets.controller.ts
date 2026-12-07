import type { NextFunction, Request, Response } from "express";
import { resolveTenantCustomerId } from "../../../middleware/auth.middleware.js";
import { ApiError } from "../../../utils/api-error.js";
import { sendSuccess } from "../../../utils/api-response.js";
import { sendPaginated } from "../../../utils/pagination.js";
import { widgetConfigService } from "../services/widget-config.service.js";
import {
  createWidgetSchema,
  updateDomainsSchema,
  widgetConfigSchema,
} from "../validators/widget.validators.js";

function getTenantId(req: Request): string {
  const cid = resolveTenantCustomerId(
    req,
    typeof req.query.customerId === "string" ? req.query.customerId : undefined,
  );
  if (!cid) throw ApiError.badRequest("Customer context required");
  return cid;
}

export const clientWidgetsController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const result = await widgetConfigService.listWidgets(
        customerId,
        req.query as Record<string, unknown>,
      );
      return sendPaginated(res, result.items, result.pagination, "Website widgets retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const parsed = createWidgetSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid widget configuration", parsed.error.flatten()));
      }
      const data = await widgetConfigService.createWidget(
        customerId,
        req.user!.id,
        parsed.data as any,
      );
      return sendSuccess(res, data, "Website widget created", 201);
    } catch (err) {
      return next(err);
    }
  },

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await widgetConfigService.getWidgetById(customerId, String(req.params.id));
      return sendSuccess(res, data, "Website widget retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async updateConfig(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const parsed = widgetConfigSchema.deepPartial().safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid widget settings", parsed.error.flatten()));
      }
      const data = await widgetConfigService.updateDraftConfig(
        customerId,
        req.user!.id,
        String(req.params.id),
        parsed.data as any,
      );
      return sendSuccess(res, data, "Draft saved");
    } catch (err) {
      return next(err);
    }
  },

  async preview(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const widget = await widgetConfigService.getWidgetById(customerId, String(req.params.id));
      return sendSuccess(res, { config: widget.draftConfig, status: widget.status });
    } catch (err) {
      return next(err);
    }
  },

  async publish(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await widgetConfigService.publishWidget(
        customerId,
        req.user!.id,
        String(req.params.id),
      );
      return sendSuccess(res, data, "Widget published");
    } catch (err) {
      return next(err);
    }
  },

  async discard(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await widgetConfigService.discardDraft(customerId, String(req.params.id));
      return sendSuccess(res, data, "Draft changes discarded");
    } catch (err) {
      return next(err);
    }
  },

  async pause(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const paused = typeof req.body?.paused === "boolean" ? req.body.paused : true;
      const data = await widgetConfigService.togglePause(
        customerId,
        req.user!.id,
        String(req.params.id),
        paused,
      );
      return sendSuccess(res, data, paused ? "Widget paused" : "Widget activated");
    } catch (err) {
      return next(err);
    }
  },

  async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await widgetConfigService.deleteWidget(
        customerId,
        req.user!.id,
        String(req.params.id),
      );
      return sendSuccess(res, data, "Widget deleted");
    } catch (err) {
      return next(err);
    }
  },

  async updateDomains(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const parsed = updateDomainsSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid domain configuration", parsed.error.flatten()));
      }
      const data = await widgetConfigService.updateDomains(
        customerId,
        req.user!.id,
        String(req.params.id),
        parsed.data.domains,
        parsed.data.domainRestricted,
      );
      return sendSuccess(res, data, "Authorized domains updated");
    } catch (err) {
      return next(err);
    }
  },

  async installation(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const host =
        process.env.WIDGET_PUBLIC_HOST ||
        `${req.protocol}://${req.get("host") || "localhost:5000"}`;
      const data = await widgetConfigService.getInstallationInfo(customerId, String(req.params.id), host);
      return sendSuccess(res, data, "Installation details retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async testInstallation(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await widgetConfigService.testInstallation(customerId, String(req.params.id));
      return sendSuccess(res, data, "Installation check complete");
    } catch (err) {
      return next(err);
    }
  },

  async analytics(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await widgetConfigService.getAnalytics(
        customerId,
        String(req.params.id),
        req.query as Record<string, unknown>,
      );
      return sendSuccess(res, data, "Widget analytics retrieved");
    } catch (err) {
      return next(err);
    }
  },
};
