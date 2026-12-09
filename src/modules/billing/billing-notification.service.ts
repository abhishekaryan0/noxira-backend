import { prisma } from "../../config/prisma.js";
import type { BillingNotificationType } from "@prisma/client";
import { notificationService } from "../notifications/notification.service.js";

export const billingNotificationService = {
  async notify(params: {
    customerId: string;
    type: BillingNotificationType;
    title: string;
    message: string;
    dedupeKey: string;
    channel?: string;
    metadata?: Record<string, unknown>;
  }) {
    // Idempotent insert by dedupeKey so retries/webhooks never send duplicate notifications
    try {
      const created = await prisma.billingNotification.upsert({
        where: { dedupeKey: params.dedupeKey },
        update: {},
        create: {
          customerId: params.customerId,
          type: params.type,
          title: params.title,
          message: params.message,
          channel: params.channel || "IN_APP",
          dedupeKey: params.dedupeKey,
          metadata: params.metadata ? (params.metadata as any) : undefined,
        },
      });

      const isPayment =
        params.type === "PAYMENT_SUCCESS" ||
        params.type === "PAYMENT_FAILED" ||
        params.type === "INVOICE_GENERATED" ||
        params.type === "WALLET_LOW_BALANCE" ||
        params.type === "WALLET_RECHARGED";

      void notificationService.notifyWorkspaceOwner({
        customerId: params.customerId,
        type: isPayment ? "PAYMENT" : "SUBSCRIPTION",
        title: params.title,
        description: params.message,
        entityType: "billing",
        entityId: created.id,
        dedupeKey: `app-billing:${params.dedupeKey}`,
      });

      return created;
    } catch {
      return null;
    }
  },

  async listForWorkspace(customerId: string, unreadOnly = false) {
    return prisma.billingNotification.findMany({
      where: {
        customerId,
        ...(unreadOnly ? { isRead: false } : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  },

  async markRead(customerId: string, id: string) {
    return prisma.billingNotification.updateMany({
      where: { id, customerId },
      data: { isRead: true },
    });
  },
};
