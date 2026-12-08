import bcrypt from "bcrypt";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { prisma } from "../config/prisma.js";
import { env } from "../config/env.js";
import { ApiError } from "../utils/api-error.js";
import { sha256 } from "../utils/crypto.js";
import { captchaService } from "./captcha.service.js";
import { resolveUserWorkspaceContext } from "../middleware/rbac.middleware.js";
import { buildMobileLookupCandidates } from "../utils/phone.js";
import { logger } from "../config/logger.js";

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

export interface SafeOrganizationSummary {
  name: string;
  industry?: string | null;
  status?: string | null;
  teamName?: string | null;
}

async function buildOrganizationSummary(
  customerId?: string,
  teamId?: string,
): Promise<SafeOrganizationSummary | undefined> {
  if (!customerId) return undefined;
  const [customer, team] = await Promise.all([
    prisma.customerProfile.findUnique({
      where: { id: customerId },
      select: { businessName: true, businessCategory: true, accountStatus: true },
    }),
    teamId
      ? prisma.team.findUnique({
          where: { id: teamId },
          select: { name: true },
        })
      : Promise.resolve(null),
  ]);
  if (!customer) return undefined;
  return {
    name: customer.businessName,
    industry: customer.businessCategory,
    status: customer.accountStatus,
    teamName: team?.name ?? null,
  };
}

export const authService = {
  signAccessToken(user: { id: string; email: string; name: string; role: string }) {
    return jwt.sign(
      { sub: user.id, email: user.email, name: user.name, role: user.role },
      env.JWT_ACCESS_SECRET,
      { expiresIn: env.ACCESS_TOKEN_EXPIRES_IN as jwt.SignOptions["expiresIn"] },
    );
  },

  async login(
    input: { email: string; password: string; captchaId: string; captchaCode: string; rememberMe?: boolean },
    meta: { ipAddress?: string; userAgent?: string },
  ) {
    // 1. Validate CAPTCHA before any user lookup
    const captchaResult = await captchaService.verifyAndConsume(input.captchaId, input.captchaCode);
    if (!captchaResult.valid) {
      await prisma.loginAttempt.create({
        data: {
          email: input.email.toLowerCase(),
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          success: false,
          failureReason: "INVALID_CAPTCHA",
        },
      });
      throw ApiError.badRequest(captchaResult.error || "Invalid CAPTCHA");
    }

    const cleanIdentifier = input.email.trim().toLowerCase();
    const mobileCandidates = buildMobileLookupCandidates(input.email);

    const user = await prisma.user.findFirst({
      where: {
        deletedAt: null,
        OR: [
          { email: cleanIdentifier },
          ...(mobileCandidates.length > 0
            ? [{ customer: { deletedAt: null, mobile: { in: mobileCandidates } } }]
            : []),
        ],
      },
      include: {
        customer: true,
        agency: true,
      },
    });

    if (!user) {
      logger.warn(
        { reason: "USER_NOT_FOUND", identifierType: cleanIdentifier.includes("@") ? "email" : "mobile" },
        "Authentication rejected: user not found",
      );
      await prisma.loginAttempt.create({
        data: {
          email: cleanIdentifier,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          success: false,
          failureReason: "USER_NOT_FOUND",
        },
      });
      throw ApiError.unauthorized("Invalid credentials");
    }

    if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
      const minsLeft = Math.ceil((user.lockedUntil.getTime() - Date.now()) / 60000);
      throw ApiError.tooManyRequests(
        `Account temporarily locked due to multiple failed attempts. Try again in ${minsLeft} minute(s).`,
      );
    }

    if (user.status !== "ACTIVE") {
      logger.warn({ userId: user.id, status: user.status }, "Authentication rejected: inactive user");
      await prisma.loginAttempt.create({
        data: {
          userId: user.id,
          email: user.email,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          success: false,
          failureReason: `ACCOUNT_${user.status}`,
        },
      });
      throw ApiError.forbidden("Your account is inactive or suspended. Contact administrator.");
    }

    if (user.customer && (user.customer.deletedAt || user.customer.accountStatus !== "ACTIVE")) {
      logger.warn(
        { userId: user.id, customerId: user.customer.id, customerStatus: user.customer.accountStatus },
        "Authentication rejected: inactive customer workspace",
      );
      await prisma.loginAttempt.create({
        data: {
          userId: user.id,
          email: user.email,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          success: false,
          failureReason: `CUSTOMER_${user.customer.accountStatus}`,
        },
      });
      throw ApiError.forbidden("Your workspace is inactive or suspended. Contact administrator.");
    }

    const validPassword = await bcrypt.compare(input.password, user.passwordHash);
    if (!validPassword) {
      const nextAttempts = user.failedLoginAttempts + 1;
      const shouldLock = nextAttempts >= MAX_FAILED_ATTEMPTS;
      await prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginAttempts: shouldLock ? 0 : nextAttempts,
          lockedUntil: shouldLock ? new Date(Date.now() + LOCKOUT_MINUTES * 60 * 1000) : null,
        },
      });
      await prisma.loginAttempt.create({
        data: {
          userId: user.id,
          email: user.email,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          success: false,
          failureReason: "INVALID_PASSWORD",
        },
      });
      throw ApiError.unauthorized(
        shouldLock
          ? `Too many failed attempts. Account locked for ${LOCKOUT_MINUTES} minutes.`
          : `Invalid credentials (${MAX_FAILED_ATTEMPTS - nextAttempts} attempts remaining).`,
      );
    }

    // Success: reset lockout counters, create session, log audit
    const rawRefreshToken = crypto.randomBytes(48).toString("hex");
    const refreshTokenHash = sha256(rawRefreshToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginAttempts: 0,
          lockedUntil: null,
          lastLoginAt: new Date(),
        },
      }),
      prisma.userSession.create({
        data: {
          userId: user.id,
          refreshTokenHash,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          expiresAt,
        },
      }),
      prisma.loginAttempt.create({
        data: {
          userId: user.id,
          email: user.email,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          success: true,
        },
      }),
      prisma.auditLog.create({
        data: {
          userId: user.id,
          customerId: user.customer?.id,
          action: "AUTH_LOGIN",
          resource: "User",
          resourceId: user.id,
          details: `Signed in as ${user.role}`,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        },
      }),
    ]);

    const accessToken = this.signAccessToken(user);
    const ctx = await resolveUserWorkspaceContext(user);
    if (user.role === "CLIENT" && !ctx.customerId) {
      logger.error({ userId: user.id }, "Authentication rejected: client user missing workspace");
      throw ApiError.forbidden("No active workspace is linked to this account. Contact administrator.");
    }
    const organization = await buildOrganizationSummary(ctx.customerId, ctx.teamId);

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      rememberMe: input.rememberMe ?? true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        workspaceRole: ctx.workspaceRole,
        permissions: ctx.permissions,
        teamMemberId: ctx.teamMemberId,
        teamId: ctx.teamId,
        avatar: user.avatar,
        customerId: ctx.customerId,
        businessName: organization?.name ?? user.customer?.businessName,
        organization,
        agencyId: user.agency?.id,
      },
    };
  },

  async refresh(rawRefreshToken: string | undefined, meta: { ipAddress?: string; userAgent?: string }) {
    if (!rawRefreshToken) {
      throw ApiError.unauthorized("Refresh token is required");
    }

    const tokenHash = sha256(rawRefreshToken);
    const session = await prisma.userSession.findUnique({
      where: { refreshTokenHash: tokenHash },
      include: {
        user: {
          include: {
            customer: { select: { id: true, businessName: true } },
            agency: { select: { id: true } },
          },
        },
      },
    });

    if (!session || session.revokedAt || session.expiresAt.getTime() < Date.now()) {
      throw ApiError.unauthorized("Session expired. Please sign in again.");
    }

    if (session.user.deletedAt || session.user.status !== "ACTIVE") {
      throw ApiError.forbidden("Account is inactive or suspended");
    }

    const accessToken = this.signAccessToken(session.user);
    const ctx = await resolveUserWorkspaceContext(session.user);
    const organization = await buildOrganizationSummary(ctx.customerId, ctx.teamId);
    return {
      accessToken,
      user: {
        id: session.user.id,
        email: session.user.email,
        name: session.user.name,
        role: session.user.role,
        workspaceRole: ctx.workspaceRole,
        permissions: ctx.permissions,
        teamMemberId: ctx.teamMemberId,
        teamId: ctx.teamId,
        avatar: session.user.avatar,
        customerId: ctx.customerId,
        businessName: organization?.name ?? session.user.customer?.businessName,
        organization,
        agencyId: session.user.agency?.id,
      },
      meta,
    };
  },

  async logout(rawRefreshToken: string | undefined, userId?: string) {
    if (rawRefreshToken) {
      await prisma.userSession.updateMany({
        where: { refreshTokenHash: sha256(rawRefreshToken), revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    if (userId) {
      await prisma.auditLog.create({
        data: {
          userId,
          action: "AUTH_LOGOUT",
          resource: "User",
          resourceId: userId,
          details: "User signed out",
        },
      });
    }
  },

  async getMe(userId: string) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        customer: { select: { id: true, businessName: true, businessCategory: true, mobile: true, walletBalance: true } },
        agency: { select: { id: true, agencyName: true } },
      },
    });
    if (!user || user.deletedAt) throw ApiError.notFound("User not found");
    const ctx = await resolveUserWorkspaceContext(user);
    const organization = await buildOrganizationSummary(ctx.customerId, ctx.teamId);

    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      workspaceRole: ctx.workspaceRole,
      permissions: ctx.permissions,
      teamMemberId: ctx.teamMemberId,
      teamId: ctx.teamId,
      status: user.status,
      avatar: user.avatar,
      customerId: ctx.customerId,
      businessName: organization?.name ?? user.customer?.businessName,
      category: organization?.industry ?? user.customer?.businessCategory,
      organization,
      phone: ctx.workspaceRole === "AGENT" ? undefined : user.customer?.mobile,
      agencyId: user.agency?.id,
    };
  },

  async requestPasswordReset(email: string) {
    const user = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (!user || user.deletedAt) {
      return { sent: true };
    }

    const rawToken = crypto.randomBytes(32).toString("hex");
    await prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256(rawToken),
        expiresAt: new Date(Date.now() + 30 * 60 * 1000),
      },
    });

    return { sent: true };
  },

  async resetPassword(token: string, newPassword: string) {
    const record = await prisma.passwordResetToken.findUnique({
      where: { tokenHash: sha256(token) },
    });

    if (!record || record.usedAt || record.expiresAt.getTime() < Date.now()) {
      throw ApiError.badRequest("Invalid or expired password reset token");
    }

    const passwordHash = await bcrypt.hash(newPassword, 12);

    await prisma.$transaction([
      prisma.user.update({
        where: { id: record.userId },
        data: { passwordHash, failedLoginAttempts: 0, lockedUntil: null },
      }),
      prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      prisma.userSession.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);

    return { reset: true };
  },
};
