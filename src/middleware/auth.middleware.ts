import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import {
  resolveUserWorkspaceContext,
  type AppPermission,
  type WorkspaceRole,
} from "./rbac.middleware.js";

export interface AuthenticatedUser {
  id: string;
  email: string;
  name: string;
  role: "SUPER_ADMIN" | "ADMIN" | "CLIENT" | "AGENCY";
  workspaceRole: WorkspaceRole;
  customerId?: string;
  agencyId?: string;
  teamMemberId?: string;
  teamId?: string;
  teamIds?: string[];
  permissions: AppPermission[];
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

const AUTH_CACHE_TTL_MS = 15_000;
const authContextCache = new Map<string, { expiresAt: number; user: AuthenticatedUser }>();

export function invalidateAuthContextCache(userId?: string) {
  if (userId) authContextCache.delete(userId);
  else authContextCache.clear();
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const authHeader = req.headers.authorization;
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;
    const cookieToken = req.cookies?.smsunmukt_access_token as string | undefined;
    const token = bearerToken || cookieToken;

    if (!token) {
      throw ApiError.unauthorized("Authentication required");
    }

    const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET) as {
      sub: string;
      email: string;
      name: string;
      role: AuthenticatedUser["role"];
    };

    const cached = authContextCache.get(decoded.sub);
    if (cached && cached.expiresAt > Date.now()) {
      req.user = cached.user;
      return next();
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.sub },
      include: {
        customer: { select: { id: true, accountStatus: true, deletedAt: true } },
        agency: { select: { id: true, accountStatus: true } },
      },
    });

    if (!user || user.deletedAt || user.status !== "ACTIVE") {
      invalidateAuthContextCache(decoded.sub);
      const code = user?.status === "SUSPENDED" ? "ACCOUNT_SUSPENDED" : undefined;
      throw ApiError.unauthorized("Account is inactive or unauthorized", code);
    }

    const ctx = await resolveUserWorkspaceContext(user);

    if (ctx.customerId && user.role !== "SUPER_ADMIN" && user.role !== "ADMIN") {
      const workspaceCustomer =
        user.customer && user.customer.id === ctx.customerId
          ? user.customer
          : await prisma.customerProfile.findUnique({
              where: { id: ctx.customerId },
              select: { id: true, accountStatus: true, deletedAt: true },
            });

      if (!workspaceCustomer || workspaceCustomer.deletedAt || workspaceCustomer.accountStatus !== "ACTIVE") {
        invalidateAuthContextCache(user.id);
        if (workspaceCustomer?.accountStatus === "SUSPENDED") {
          throw ApiError.forbidden(
            "Your Noxira account has been suspended. Please contact your account administrator or Noxira support for assistance.",
            undefined,
            "ACCOUNT_SUSPENDED",
          );
        }
        throw ApiError.forbidden("Workspace is inactive or suspended", undefined, "ACCOUNT_DEACTIVATED");
      }
    }

    const authUser: AuthenticatedUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      workspaceRole: ctx.workspaceRole,
      customerId: ctx.customerId,
      agencyId: user.agency?.id,
      teamMemberId: ctx.teamMemberId,
      teamId: ctx.teamId,
      teamIds: ctx.teamIds,
      permissions: ctx.permissions,
    };

    if (authContextCache.size > 2000) authContextCache.clear();
    authContextCache.set(user.id, { expiresAt: Date.now() + AUTH_CACHE_TTL_MS, user: authUser });
    req.user = authUser;

    next();
  } catch (err) {
    if (err instanceof ApiError) return next(err);
    return next(ApiError.unauthorized("Invalid or expired session"));
  }
}

export function requireRoles(...roles: AuthenticatedUser["role"][]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(ApiError.unauthorized());
    }
    if (!roles.includes(req.user.role)) {
      return next(ApiError.forbidden("Insufficient permissions for this resource"));
    }
    next();
  };
}

export function resolveTenantCustomerId(req: Request, requestedCustomerId?: string): string | undefined {
  if (!req.user) return undefined;
  const isAdmin = req.user.role === "SUPER_ADMIN" || req.user.role === "ADMIN";
  if (isAdmin) {
    return requestedCustomerId && requestedCustomerId !== "all" ? requestedCustomerId : undefined;
  }
  return req.user.customerId;
}
