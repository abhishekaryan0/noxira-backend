import type { NextFunction, Request, Response } from "express";
import { reportsService } from "../services/reports.service.js";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { ApiError } from "../utils/api-error.js";
import { sendSuccess } from "../utils/api-response.js";
import { entitlementService } from "../modules/billing/entitlement.service.js";

function getTenantId(req: Request): string {
  const cid = resolveTenantCustomerId(
    req,
    typeof req.query.customerId === "string" ? req.query.customerId : undefined,
  );
  if (!cid) {
    throw ApiError.badRequest("Customer workspace context is required for reports");
  }
  return cid;
}

async function requireReportFeature(req: Request, customerId: string, featureKey: string) {
  if (req.user?.workspaceRole === "SUPERADMIN") return;
  await entitlementService.requireFeature(customerId, featureKey);
}

export const reportsController = {
  async overview(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      await requireReportFeature(req, customerId, "analytics.basic");
      const data = await reportsService.getOverview(customerId, req.query as Record<string, unknown>);
      return sendSuccess(res, data, "Report overview retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async messageActivity(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await reportsService.getMessageActivity(
        customerId,
        req.query as Record<string, unknown>,
      );
      return sendSuccess(res, data, "Message activity report retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async conversations(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await reportsService.getConversationsReport(
        customerId,
        req.query as Record<string, unknown>,
      );
      return sendSuccess(res, data, "Conversation analytics retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async channels(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await reportsService.getChannelsReport(
        customerId,
        req.query as Record<string, unknown>,
      );
      return sendSuccess(res, data, "Channel performance retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async campaigns(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await reportsService.getCampaignsReport(
        customerId,
        req.query as Record<string, unknown>,
      );
      return sendSuccess(res, data, "Campaign performance retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async agents(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await reportsService.getAgentsReport(
        customerId,
        req.query as Record<string, unknown>,
      );
      return sendSuccess(res, data, "Agent performance retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async contacts(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = getTenantId(req);
      const data = await reportsService.getContactsEngagement(
        customerId,
        req.query as Record<string, unknown>,
      );
      return sendSuccess(res, data, "Contacts engagement retrieved");
    } catch (err) {
      return next(err);
    }
  },
};
