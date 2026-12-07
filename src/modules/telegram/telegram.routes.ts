import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth } from "../../middleware/auth.middleware.js";
import { requireAnyPermission } from "../../middleware/rbac.middleware.js";
import { telegramController } from "./telegram.controller.js";

const router = Router();
router.use(requireAuth);

const telegramAuthRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: "Too many Telegram verification attempts. Please wait a few minutes and try again.",
  },
});

router.post(
  "/personal/start",
  telegramAuthRateLimiter,
  requireAnyPermission("channels.connect", "integrations.manage"),
  telegramController.startAuth,
);

router.post(
  "/personal/verify-code",
  telegramAuthRateLimiter,
  requireAnyPermission("channels.connect", "integrations.manage"),
  telegramController.verifyCode,
);

router.post(
  "/personal/verify-password",
  telegramAuthRateLimiter,
  requireAnyPermission("channels.connect", "integrations.manage"),
  telegramController.verifyPassword,
);

router.post(
  "/personal/:id/sync",
  requireAnyPermission("channels.manage", "channels.connect", "integrations.manage"),
  telegramController.syncChannel,
);

router.post(
  "/personal/:id/disconnect",
  requireAnyPermission("channels.disconnect", "channels.manage", "integrations.manage"),
  telegramController.disconnectChannel,
);

export default router;
