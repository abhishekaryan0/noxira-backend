import path from "node:path";
import express from "express";
import helmet from "helmet";
import cors from "cors";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import { pinoHttp } from "pino-http";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { prisma } from "./config/prisma.js";
import { errorHandler } from "./middleware/error.middleware.js";

import authRoutes from "./routes/auth.routes.js";
import bootstrapRoutes from "./routes/bootstrap.routes.js";
import customersRoutes from "./routes/customers.routes.js";
import contactsRoutes from "./routes/contacts.routes.js";
import channelsRoutes from "./routes/channels.routes.js";
import telegramRoutes from "./modules/telegram/telegram.routes.js";
import telegramBotRoutes, { adminTelegramBotsRouter } from "./modules/telegram-bot/telegram-bot.routes.js";
import { handleTelegramBotWebhook } from "./modules/telegram-bot/telegram-bot.webhook.js";
import inboxRoutes from "./routes/inbox.routes.js";
import { inboxController } from "./controllers/inbox.controller.js";
import { metaWhatsappWebhookController } from "./controllers/meta-whatsapp-webhook.controller.js";
import campaignsRoutes from "./routes/campaigns.routes.js";
import billingRoutes from "./routes/billing.routes.js";
import switchingRoutes from "./routes/switching.routes.js";
import reportsRoutes from "./routes/reports.routes.js";
import clientWidgetsRoutes from "./modules/website-widgets/routes/client-widgets.routes.js";
import publicWidgetsRoutes from "./modules/website-widgets/routes/public-widgets.routes.js";
import adminWidgetsRoutes from "./modules/website-widgets/routes/admin-widgets.routes.js";
import teamRoutes, { publicTeamInviteRouter } from "./modules/team/team.routes.js";
import { publicBrandRouter, adminBrandRouter } from "./modules/brand/brand.routes.js";
import {
  publicPlansRouter,
  paymentWebhookRouter,
  workspaceSubscriptionRouter,
  adminBillingRouter,
} from "./modules/billing/subscription.routes.js";
import { paymentsRouter } from "./modules/billing/payments.routes.js";
import notificationRoutes from "./modules/notifications/notification.routes.js";
import {
  adminEmailRouter,
  emailChannelRouter,
  emailWebhookRouter,
  emailWorkspaceRouter,
  publicEmailRouter,
} from "./modules/email/email.routes.js";

export function createApp() {
  const app = express();

  app.set("trust proxy", 1);

  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );
  // Allow cross-origin embedding for public widget runtime & script
  app.use("/widget.js", cors({ origin: true }));
  app.use("/api/v1/public/widgets", cors({ origin: true }));
  app.use(
    cors({
      origin: env.CORS_ORIGIN.split(",").map((o) => o.trim()),
      credentials: true,
    }),
  );
  app.use(
    express.json({
      limit: "6mb",
      verify: (req: any, _res, buf) => {
        if (
          req.originalUrl?.startsWith("/webhooks/meta/whatsapp") ||
          req.originalUrl?.startsWith("/api/v1/webhooks/meta/whatsapp") ||
          req.originalUrl?.startsWith("/api/v1/webhooks/email") ||
          req.originalUrl?.startsWith("/api/v1/webhooks/payments") ||
          req.originalUrl?.startsWith("/api/v1/payments/webhook") ||
          req.originalUrl?.startsWith("/api/payments/webhook")
        ) {
          req.rawBody = buf.toString("utf8");
        }
      },
    }),
  );
  app.use(cookieParser(env.COOKIE_SECRET));
  app.use(pinoHttp({ logger }));

  app.use(
    "/api/",
    rateLimit({
      windowMs: 60 * 1000,
      max: 240,
      standardHeaders: true,
      legacyHeaders: false,
    }),
  );

  app.get("/api/v1/health", async (_req, res) => {
    let database = "down";
    try {
      await prisma.$queryRaw`SELECT 1`;
      database = "up";
    } catch {
      database = "down";
    }
    res.json({
      success: true,
      service: "noxira-backend",
      database,
      uptime: process.uptime(),
    });
  });

  app.get("/widget.js", (_req, res) => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.sendFile(path.resolve(process.cwd(), "public", "widget", "widget.js"));
  });

  app.use("/api/v1/auth", authRoutes);
  app.use("/api/v1/brand", publicBrandRouter);
  app.use("/api/v1/bootstrap", bootstrapRoutes);
  app.use("/api/v1/customers", customersRoutes);
  app.use("/api/v1/contacts", contactsRoutes);
  app.post("/api/webhooks/telegram/bot/:connectionIdentifier", handleTelegramBotWebhook);
  app.post("/api/v1/webhooks/telegram/bot/:connectionIdentifier", handleTelegramBotWebhook);
  app.use("/api/v1/channels/telegram/bots", telegramBotRoutes);
  app.use("/api/v1/channels/telegram", telegramRoutes);
  app.use("/api/v1/channels/email", emailChannelRouter);
  app.use("/api/v1/channels", channelsRoutes);
  app.use("/api/v1/email", emailWorkspaceRouter);
  app.use("/api/v1/public/email", publicEmailRouter);
  app.use("/api/v1/webhooks/email", emailWebhookRouter);
  app.use("/api/v1/admin/email", adminEmailRouter);
  app.use("/api/v1/admin/channels/telegram-bots", adminTelegramBotsRouter);
  app.get("/webhooks/meta/whatsapp", metaWhatsappWebhookController.verify);
  app.post("/webhooks/meta/whatsapp", metaWhatsappWebhookController.receive);
  app.get("/api/v1/webhooks/meta/whatsapp", metaWhatsappWebhookController.verify);
  app.post("/api/v1/webhooks/meta/whatsapp", metaWhatsappWebhookController.receive);
  app.post("/api/v1/webhooks/social/:provider", inboxController.handleSocialWebhook);
  app.use("/api/v1", inboxRoutes);
  app.use("/api/v1/campaigns", campaignsRoutes);
  app.use("/api/v1", billingRoutes);
  app.use("/api/v1", switchingRoutes);
  app.use("/api/v1/reports", reportsRoutes);
  app.use("/api/v1/client/website-widgets", clientWidgetsRoutes);
  app.use("/api/v1/public/widgets", publicWidgetsRoutes);
  app.use("/api/v1/admin/website-widgets", adminWidgetsRoutes);
  app.use("/api/v1/admin/brand", adminBrandRouter);
  app.use("/api/v1/client/team", teamRoutes);
  app.use("/api/v1/public/team-invitations", publicTeamInviteRouter);
  app.use("/api/v1/public", publicPlansRouter);
  app.use("/api/v1/webhooks/payments", paymentWebhookRouter);
  app.use("/api/v1/payments", paymentsRouter);
  app.use("/api/payments", paymentsRouter);
  app.use("/api/v1/subscription", workspaceSubscriptionRouter);
  app.use("/api/v1/admin/billing", adminBillingRouter);
  app.use("/api/v1/notifications", notificationRoutes);

  app.use((_req, res) => {
    res.status(404).json({ success: false, error: "Endpoint not found" });
  });

  app.use(errorHandler);

  return app;
}
