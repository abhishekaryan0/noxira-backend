import type { NextFunction, Request, Response } from "express";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { bootstrapService } from "../services/bootstrap.service.js";
import { sendSuccess } from "../utils/api-response.js";

export const bootstrapController = {
  async getBootstrap(req: Request, res: Response, next: NextFunction) {
    try {
      const requestedCustomer = typeof req.query.customerId === "string" ? req.query.customerId : undefined;
      const isAdmin = req.user!.role === "SUPER_ADMIN" || req.user!.role === "ADMIN";
      const customerId = resolveTenantCustomerId(req, requestedCustomer);
      const data = await bootstrapService.getBootstrapData({
        isAdmin,
        customerId,
        workspaceRole: req.user!.workspaceRole,
        teamMemberId: req.user!.teamMemberId,
        teamIds: req.user!.teamIds,
        permissions: req.user!.permissions,
      });
      return sendSuccess(res, data, "Workspace data retrieved");
    } catch (err) {
      next(err);
    }
  },
};
