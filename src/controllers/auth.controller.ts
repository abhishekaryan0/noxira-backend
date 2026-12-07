import type { NextFunction, Request, Response } from "express";
import { env, isProd } from "../config/env.js";
import { sendSuccess } from "../utils/api-response.js";
import { captchaService } from "../services/captcha.service.js";
import { authService } from "../services/auth.service.js";
import {
  forgotPasswordValidator,
  loginValidator,
  resetPasswordValidator,
} from "../validators/auth.validator.js";

function getCookieBaseOpts() {
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: (isProd ? "none" : "lax") as "none" | "lax",
    path: "/",
    ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
  };
}

function setAuthCookies(res: Response, accessToken: string, refreshToken: string, remember = true) {
  const baseOpts = getCookieBaseOpts();
  res.cookie("smsunmukt_access_token", accessToken, { ...baseOpts, maxAge: 15 * 60 * 1000 });
  res.cookie("smsunmukt_refresh_token", refreshToken, {
    ...baseOpts,
    maxAge: remember ? 7 * 24 * 60 * 60 * 1000 : undefined,
  });
}

function clearAuthCookies(res: Response) {
  const baseOpts = getCookieBaseOpts();
  res.clearCookie("smsunmukt_access_token", baseOpts);
  res.clearCookie("smsunmukt_refresh_token", baseOpts);
}

export const authController = {
  async getCaptcha(req: Request, res: Response, next: NextFunction) {
    try {
      const oldCaptchaId = typeof req.query.oldCaptchaId === "string" ? req.query.oldCaptchaId : undefined;
      const result = await captchaService.generate(req.ip, oldCaptchaId);
      return sendSuccess(res, result, "CAPTCHA generated");
    } catch (err) {
      next(err);
    }
  },

  async login(req: Request, res: Response, next: NextFunction) {
    try {
      const input = loginValidator.parse(req.body);
      const result = await authService.login(input, {
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });
      setAuthCookies(res, result.accessToken, result.refreshToken, result.rememberMe);
      return sendSuccess(res, { user: result.user, accessToken: result.accessToken }, "Signed in successfully");
    } catch (err) {
      next(err);
    }
  },

  async refresh(req: Request, res: Response, next: NextFunction) {
    try {
      const token = req.cookies?.smsunmukt_refresh_token as string | undefined;
      const result = await authService.refresh(token, {
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"],
      });
      res.cookie("smsunmukt_access_token", result.accessToken, {
        ...getCookieBaseOpts(),
        maxAge: 15 * 60 * 1000,
      });
      return sendSuccess(res, { user: result.user, accessToken: result.accessToken }, "Session refreshed");
    } catch (err) {
      next(err);
    }
  },

  async logout(req: Request, res: Response, next: NextFunction) {
    try {
      const token = req.cookies?.smsunmukt_refresh_token as string | undefined;
      await authService.logout(token, req.user?.id);
      clearAuthCookies(res);
      return sendSuccess(res, { loggedOut: true }, "Logged out");
    } catch (err) {
      next(err);
    }
  },

  async me(req: Request, res: Response, next: NextFunction) {
    try {
      const profile = await authService.getMe(req.user!.id);
      return sendSuccess(res, profile, "Authenticated user profile");
    } catch (err) {
      next(err);
    }
  },

  async forgotPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { email } = forgotPasswordValidator.parse(req.body);
      const result = await authService.requestPasswordReset(email);
      return sendSuccess(res, result, "If an account exists, reset instructions have been issued");
    } catch (err) {
      next(err);
    }
  },

  async resetPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { token, newPassword } = resetPasswordValidator.parse(req.body);
      const result = await authService.resetPassword(token, newPassword);
      return sendSuccess(res, result, "Password reset successful");
    } catch (err) {
      next(err);
    }
  },
};
