import type { NextFunction, Request, Response } from "express";
import { resolveTenantCustomerId } from "./auth.middleware.js";
import { entitlementService } from "../modules/billing/entitlement.service.js";
import { ApiError } from "../utils/api-error.js";

/**
 * Express middleware enforcing a subscription feature entitlement on the backend.
 * Superadmins bypass workspace plan checks; all tenant users (Owner, Manager, Agent)
 * are strictly verified against their workspace's effective entitlements.
 */
export function requireFeature(featureKey: string, customMessage?: string) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        return next(ApiError.unauthorized("Authentication required"));
      }
      if (req.user.workspaceRole === "SUPERADMIN") {
        return next();
      }
      const workspaceId = resolveTenantCustomerId(req);
      if (!workspaceId) {
        return next(ApiError.forbidden("Active workspace context is required"));
      }
      await entitlementService.requireFeature(workspaceId, featureKey, customMessage);
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Express middleware enforcing a subscription numeric/monthly limit on the backend.
 */
export function requireLimit(limitKey: string, requestedQuantity = 1, customMessage?: string) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!req.user) {
        return next(ApiError.unauthorized("Authentication required"));
      }
      if (req.user.workspaceRole === "SUPERADMIN") {
        return next();
      }
      const workspaceId = resolveTenantCustomerId(req);
      if (!workspaceId) {
        return next(ApiError.forbidden("Active workspace context is required"));
      }
      await entitlementService.enforceLimit(workspaceId, limitKey, requestedQuantity, customMessage);
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
