import { logger } from "../../config/logger.js";
import { subscriptionService } from "./subscription.service.js";

let timer: NodeJS.Timeout | null = null;
let isRunning = false;

export async function runBillingLifecycleTick() {
  if (isRunning) return null;
  isRunning = true;
  try {
    const result = await subscriptionService.processLifecycleJobs();
    logger.info({ result }, "Billing lifecycle tick completed");
    return result;
  } catch (err) {
    logger.error({ err }, "Billing lifecycle tick failed");
    return null;
  } finally {
    isRunning = false;
  }
}

export function startBillingJobs(intervalMs = 15 * 60 * 1000) {
  if (timer) return;
  timer = setInterval(() => {
    void runBillingLifecycleTick();
  }, intervalMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  logger.info({ intervalMs }, "Billing lifecycle scheduler started");
}

export function stopBillingJobs() {
  if (timer) {
    clearInterval(timer);
    timer = null;
    logger.info("Billing lifecycle scheduler stopped");
  }
}
