import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { prisma } from "./config/prisma.js";
import { startBillingJobs, stopBillingJobs } from "./modules/billing/billing.jobs.js";
import { telegramWorkerService } from "./modules/telegram/telegram-worker.service.js";
import { emailMailboxService } from "./modules/email/email-mailbox.service.js";
import { emailCampaignService } from "./modules/email/email-campaign.service.js";

const app = createApp();

const server = app.listen(env.PORT, () => {
  logger.info(`Smsunmukt Backend API running on http://localhost:${env.PORT} [${env.NODE_ENV}]`);
  if (env.NODE_ENV !== "test") {
    startBillingJobs();
    emailMailboxService.startEmailSyncWorker();
    emailCampaignService.startEmailCampaignScheduler();
    void telegramWorkerService.startTelegramWorkers().catch((err) => {
      logger.error({ err: (err as Error).message }, "Failed to start Telegram MTProto workers");
    });
  }
});

async function shutdown(signal: string) {
  logger.info(`Received ${signal}. Shutting down gracefully...`);
  stopBillingJobs();
  emailMailboxService.stopEmailSyncWorker();
  emailCampaignService.stopEmailCampaignScheduler();
  await telegramWorkerService.stopTelegramWorkers();
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
