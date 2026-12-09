import { prisma } from "../../config/prisma.js";
import { realtimeBus } from "../../utils/realtime-bus.js";
import type { Prisma } from "@prisma/client";

export type AppNotificationType =
  | "NEW_MESSAGE"
  | "NEW_CONVERSATION"
  | "ASSIGNMENT"
  | "CAMPAIGN"
  | "PAYMENT"
  | "SUBSCRIPTION"
  | "TEAM_ACTIVITY";

export const notificationService = {
  async notifyUser(params: {
    customerId: string;
    recipientUserId: string;
    type: AppNotificationType;
    title: string;
    description: string;
    entityType?: string;
    entityId?: string;
    dedupeKey?: string;
  }) {
    if (!params.customerId || !params.recipientUserId) return null;
    try {
      const record = params.dedupeKey
        ? await prisma.appNotification.upsert({
            where: { dedupeKey: params.dedupeKey },
            update: {},
            create: {
              customerId: params.customerId,
              recipientUserId: params.recipientUserId,
              type: params.type,
              title: params.title,
              description: params.description,
              entityType: params.entityType || null,
              entityId: params.entityId || null,
              dedupeKey: params.dedupeKey,
            },
          })
        : await prisma.appNotification.create({
            data: {
              customerId: params.customerId,
              recipientUserId: params.recipientUserId,
              type: params.type,
              title: params.title,
              description: params.description,
              entityType: params.entityType || null,
              entityId: params.entityId || null,
            },
          });

      realtimeBus.emitNotificationEvent(params.customerId, params.recipientUserId, record);
      return record;
    } catch {
      return null;
    }
  },

  async notifyWorkspaceOwner(params: {
    customerId: string;
    type: AppNotificationType;
    title: string;
    description: string;
    entityType?: string;
    entityId?: string;
    dedupeKey?: string;
  }) {
    const profile = await prisma.customerProfile.findUnique({
      where: { id: params.customerId },
      select: { userId: true },
    });
    if (!profile?.userId) return null;

    return this.notifyUser({
      ...params,
      recipientUserId: profile.userId,
    });
  },

  async listForUser(params: {
    customerId: string;
    userId: string;
    status?: "all" | "unread" | "read";
    type?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, params.page || 1);
    const limit = Math.min(50, Math.max(1, params.limit || 7));
    const skip = (page - 1) * limit;

    const where: Prisma.AppNotificationWhereInput = {
      customerId: params.customerId,
      recipientUserId: params.userId,
    };

    if (params.status === "unread") where.isRead = false;
    else if (params.status === "read") where.isRead = true;

    if (params.type && params.type !== "all") {
      where.type = params.type.toUpperCase();
    }

    if (params.search?.trim()) {
      const q = params.search.trim();
      where.OR = [
        { title: { contains: q, mode: "insensitive" } },
        { description: { contains: q, mode: "insensitive" } },
      ];
    }

    const [total, unreadCount, items] = await Promise.all([
      prisma.appNotification.count({ where }),
      prisma.appNotification.count({
        where: {
          customerId: params.customerId,
          recipientUserId: params.userId,
          isRead: false,
        },
      }),
      prisma.appNotification.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
    ]);

    return {
      items,
      unreadCount,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  },

  async getUnreadCount(customerId: string, userId: string) {
    const unreadCount = await prisma.appNotification.count({
      where: {
        customerId,
        recipientUserId: userId,
        isRead: false,
      },
    });
    return { unreadCount };
  },

  async markAsRead(customerId: string, userId: string, id: string) {
    await prisma.appNotification.updateMany({
      where: {
        id,
        customerId,
        recipientUserId: userId,
        isRead: false,
      },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    });
    return this.getUnreadCount(customerId, userId);
  },

  async markAllAsRead(customerId: string, userId: string) {
    await prisma.appNotification.updateMany({
      where: {
        customerId,
        recipientUserId: userId,
        isRead: false,
      },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    });
    return { unreadCount: 0 };
  },
};
