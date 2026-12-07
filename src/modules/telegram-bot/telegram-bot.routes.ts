import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth, requireRoles } from "../../middleware/auth.middleware.js";
import { requireAnyPermission } from "../../middleware/rbac.middleware.js";
import { telegramBotController } from "./telegram-bot.controller.js";

const router = Router();
router.use(requireAuth);

const botConnectRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: "Too many Telegram bot verification attempts. Please wait a few minutes.",
  },
});

router.get("/", requireAnyPermission("channels.view", "channels.view_assigned", "integrations.view"), telegramBotController.list);

router.post(
  "/inspect",
  botConnectRateLimiter,
  requireAnyPermission("channels.connect", "integrations.manage"),
  telegramBotController.inspect,
);

router.post(
  "/connect",
  botConnectRateLimiter,
  requireAnyPermission("channels.connect", "integrations.manage"),
  telegramBotController.connect,
);

router.patch(
  "/:id/rename",
  requireAnyPermission("channels.manage", "integrations.manage"),
  telegramBotController.rename,
);

router.get(
  "/:id/health",
  requireAnyPermission("channels.view", "channels.manage", "integrations.view"),
  telegramBotController.health,
);

router.post(
  "/:id/test",
  requireAnyPermission("channels.view", "channels.manage", "integrations.view"),
  telegramBotController.health,
);

router.post(
  "/:id/reconnect",
  requireAnyPermission("channels.connect", "channels.manage", "integrations.manage"),
  telegramBotController.reconnect,
);

router.post(
  "/:id/disconnect",
  requireAnyPermission("channels.disconnect", "channels.manage", "integrations.manage"),
  telegramBotController.disconnect,
);

export const adminTelegramBotsRouter = Router();
adminTelegramBotsRouter.use(requireAuth, requireRoles("SUPER_ADMIN", "ADMIN"));
adminTelegramBotsRouter.get("/", telegramBotController.adminList);

export default router;
