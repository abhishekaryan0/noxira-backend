import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { fromPaise, toPaise } from "../../utils/money.js";
import { revenueAnalyticsService } from "./revenue-analytics.service.js";
import { usageMeteringService } from "./usage-metering.service.js";
import { entitlementService } from "./entitlement.service.js";

const METRICS_CACHE_TTL_MS = 20_000;
const metricsCache = new Map<string, { expiresAt: number; data: any }>();

export const superadminOpsService = {
  invalidateMetricsCache() {
    metricsCache.clear();
  },

  async getDashboardMetrics(from?: Date, to?: Date) {
    const cacheKey = `${from?.toISOString() || "all"}:${to?.toISOString() || "now"}`;
    const cached = metricsCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.data;
    }
    const dateFilter = from || to ? { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } : undefined;

    const [
      revOverview,
      totalWorkspaces,
      activeWorkspaces,
      newWorkspaces,
      channelGroups,
      totalWidgets,
      totalConversations,
      totalMessages,
      activeBroadcasts,
      activeTeamMembers,
      subsByPlan,
      plans,
      paidInvoices,
      outstandingInvoicesAgg,
    ] = await Promise.all([
      revenueAnalyticsService.getSuperadminOverview(),
      prisma.customerProfile.count({ where: { deletedAt: null } }),
      prisma.customerProfile.count({ where: { deletedAt: null, accountStatus: "ACTIVE" } }),
      prisma.customerProfile.count({
        where: { deletedAt: null, ...(dateFilter ? { createdAt: dateFilter } : {}) },
      }),
      prisma.connectedChannel.groupBy({
        by: ["channelType"],
        where: { status: { not: "DISCONNECTED" } },
        _count: { _all: true },
      }),
      prisma.websiteWidget.count({ where: { deletedAt: null } }),
      prisma.conversation.count(),
      prisma.chatMessage.count(),
      prisma.broadcastCampaign.count({ where: { status: { in: ["SCHEDULED", "SENDING"] } } }),
      prisma.teamMember.count({ where: { deletedAt: null, accountStatus: "ACTIVE" } }),
      prisma.subscription.groupBy({
        by: ["planId"],
        where: { isCurrent: true },
        _count: { _all: true },
      }),
      prisma.plan.findMany({ select: { id: true, name: true, key: true } }),
      prisma.invoice.findMany({
        where: { paymentStatus: "paid", ...(dateFilter ? { createdAt: dateFilter } : {}) },
        select: { amount: true, gst: true, totalAmount: true, invoiceType: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      }),
      prisma.invoice.aggregate({
        where: { paymentStatus: { not: "paid" } },
        _sum: { totalAmount: true },
        _count: { _all: true },
      }),
    ]);

    const channelCounts: Record<string, number> = {
      WHATSAPP: 0,
      MESSENGER: 0,
      INSTAGRAM: 0,
      TELEGRAM: 0,
      WEBSITE_CHAT: 0,
    };
    for (const g of channelGroups) {
      channelCounts[g.channelType] = g._count._all;
    }

    const planNameMap = new Map(plans.map((p) => [p.id, p.name]));
    const planDistribution = subsByPlan.map((s) => ({
      planId: s.planId,
      planName: planNameMap.get(s.planId) || "Unknown",
      count: s._count._all,
    }));

    // Monthly revenue trend from real paid invoices
    const monthBuckets = new Map<string, { month: string; subscription: number; addOn: number; wallet: number }>();
    for (const inv of paidInvoices) {
      const month = inv.createdAt.toLocaleDateString("en-US", { month: "short", year: "2-digit" });
      const b = monthBuckets.get(month) || { month, subscription: 0, addOn: 0, wallet: 0 };
      const amt = Number(inv.amount);
      if (inv.invoiceType === "SUBSCRIPTION") b.subscription = fromPaise(toPaise(b.subscription) + toPaise(amt));
      else if (inv.invoiceType === "ADDON") b.addOn = fromPaise(toPaise(b.addOn) + toPaise(amt));
      else if (inv.invoiceType === "WALLET_RECHARGE") b.wallet = fromPaise(toPaise(b.wallet) + toPaise(amt));
      monthBuckets.set(month, b);
    }

    const payload = {
      businessOverview: {
        totalWorkspaces,
        activeWorkspaces,
        inactiveWorkspaces: Math.max(0, totalWorkspaces - activeWorkspaces),
        newWorkspaces,
        ...revOverview.statusCounts,
        mrr: revOverview.mrr,
        arr: revOverview.arr,
        outstandingAmount: Number(outstandingInvoicesAgg._sum.totalAmount || 0),
        outstandingCount: outstandingInvoicesAgg._count._all,
      },
      platformActivity: {
        whatsappAccounts: channelCounts.WHATSAPP,
        facebookPages: channelCounts.MESSENGER,
        instagramAccounts: channelCounts.INSTAGRAM,
        telegramBots: channelCounts.TELEGRAM,
        websiteWidgets: totalWidgets,
        totalConversations,
        totalMessages,
        activeBroadcasts,
        activeTeamMembers,
      },
      financialOverview: revOverview.revenueBreakdown,
      charts: {
        planDistribution,
        channelDistribution: [
          { name: "WhatsApp", value: channelCounts.WHATSAPP },
          { name: "Facebook", value: channelCounts.MESSENGER },
          { name: "Instagram", value: channelCounts.INSTAGRAM },
          { name: "Telegram", value: channelCounts.TELEGRAM },
          { name: "Widgets", value: totalWidgets },
        ],
        monthlyRevenueTrend: Array.from(monthBuckets.values()),
      },
    };

    if (metricsCache.size > 50) metricsCache.clear();
    metricsCache.set(cacheKey, { expiresAt: Date.now() + METRICS_CACHE_TTL_MS, data: payload });
    return payload;
  },

  async getCustomerFullDetail(customerId: string) {
    const customer = await prisma.customerProfile.findFirst({
      where: { id: customerId, deletedAt: null },
      include: {
        billingAddress: true,
        wallet: true,
        subscriptions: {
          orderBy: { createdAt: "desc" },
          include: {
            plan: true,
            planVersion: true,
            workspaceAddOns: { include: { addOn: true } },
          },
        },
        subscriptionHistories: { orderBy: { createdAt: "desc" }, take: 30 },
        entitlementOverrides: { orderBy: { createdAt: "desc" } },
        connectedChannels: {
          select: {
            id: true,
            channelType: true,
            name: true,
            username: true,
            identifier: true,
            status: true,
            webhookStatus: true,
            lastSyncAt: true,
            connectedAt: true,
            totalConversations: true,
            teamAccess: { include: { team: { select: { id: true, name: true } } } },
          },
          orderBy: { createdAt: "desc" },
        },
        websiteWidgets: {
          where: { deletedAt: null },
          select: { id: true, name: true, status: true, lastActivityAt: true, createdAt: true },
        },
        invoices: { orderBy: { createdAt: "desc" }, take: 30 },
        payments: { orderBy: { createdAt: "desc" }, take: 30 },
        transactions: { orderBy: { createdAt: "desc" }, take: 30 },
        billingAdjustments: { orderBy: { createdAt: "desc" }, take: 20 },
        billingAuditLogs: { orderBy: { createdAt: "desc" }, take: 30 },
      },
    });
    if (!customer) throw ApiError.notFound("Customer workspace not found");

    const [usage, teamCount, contactCount] = await Promise.all([
      usageMeteringService.getUsageDashboard(customerId),
      prisma.teamMember.count({ where: { customerId, deletedAt: null } }),
      prisma.contact.count({ where: { customerId, deletedAt: null } }),
    ]);

    return {
      customer: {
        id: customer.id,
        businessName: customer.businessName,
        ownerName: customer.ownerName,
        email: customer.email,
        mobile: customer.mobile,
        businessCategory: customer.businessCategory,
        city: customer.city,
        state: customer.state,
        gstin: customer.gstin,
        accountStatus: customer.accountStatus,
        createdAt: customer.createdAt.toISOString(),
        billingAddress: customer.billingAddress,
        teamCount,
        contactCount,
      },
      currentSubscription: customer.subscriptions.find((s) => s.isCurrent) || null,
      subscriptionHistory: customer.subscriptionHistories,
      entitlementOverrides: customer.entitlementOverrides,
      usage,
      channels: customer.connectedChannels,
      widgets: customer.websiteWidgets,
      wallet: customer.wallet,
      invoices: customer.invoices,
      payments: customer.payments,
      transactions: customer.transactions,
      adjustments: customer.billingAdjustments,
      activityLogs: customer.billingAuditLogs,
    };
  },

  async extendCustomerTrial(customerId: string, actorId: string, extraDays: number, reason: string) {
    if (extraDays < 1 || extraDays > 90) {
      throw ApiError.badRequest("Trial extension must be between 1 and 90 days");
    }
    const sub = await entitlementService.getWorkspaceSubscription(customerId);
    if (!sub) throw ApiError.notFound("No active subscription found");

    const baseDate = sub.trialEnd && sub.trialEnd > new Date() ? sub.trialEnd : new Date();
    const newTrialEnd = new Date(baseDate.getTime() + extraDays * 86400_000);

    const updated = await prisma.$transaction(async (tx) => {
      const s = await tx.subscription.update({
        where: { id: sub.id },
        data: {
          status: "TRIAL",
          trialEnd: newTrialEnd,
          currentPeriodEnd: newTrialEnd,
          gracePeriodEnd: null,
        },
      });
      await tx.subscriptionHistory.create({
        data: {
          subscriptionId: sub.id,
          customerId,
          eventType: "TRIAL_EXTENDED",
          fromStatus: sub.status,
          toStatus: "TRIAL",
          actorId,
          reason: `${reason} (+${extraDays} days)`,
        },
      });
      await tx.billingAuditLog.create({
        data: {
          customerId,
          actorId,
          actorRole: "SUPERADMIN",
          action: "TRIAL_EXTENDED",
          resource: "Subscription",
          resourceId: sub.id,
          reason,
          newState: { newTrialEnd: newTrialEnd.toISOString(), extraDays },
        },
      });
      return s;
    });

    entitlementService.invalidateWorkspaceCache(customerId);
    return updated;
  },

  async listPaymentsAndInvoices(status?: string) {
    const [payments, invoices, webhooks] = await Promise.all([
      prisma.payment.findMany({
        where: status && status !== "ALL" ? { status: status as any } : {},
        include: {
          customer: { select: { id: true, businessName: true, email: true } },
          invoice: { select: { id: true, invoiceNumber: true } },
        },
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      prisma.invoice.findMany({
        orderBy: { createdAt: "desc" },
        take: 100,
      }),
      prisma.paymentWebhookEvent.findMany({
        orderBy: { createdAt: "desc" },
        take: 50,
      }),
    ]);

    return { payments, invoices, webhooks };
  },

  async listAuditLogs(query: { action?: string; customerId?: string; limit?: number }) {
    const take = Math.min(200, Math.max(10, query.limit || 100));
    const where: any = {};
    if (query.action && query.action !== "ALL") where.action = { contains: query.action, mode: "insensitive" };
    if (query.customerId) where.customerId = query.customerId;

    const logs = await prisma.billingAuditLog.findMany({
      where,
      include: {
        customer: { select: { id: true, businessName: true } },
      },
      orderBy: { createdAt: "desc" },
      take,
    });
    return logs;
  },

  async getPlatformSettings() {
    const keys = [
      "general_settings",
      "billing_defaults",
      "usage_warning_thresholds",
      "notification_settings",
    ];
    const rows = await prisma.platformSetting.findMany({
      where: { key: { in: keys } },
    });
    const map = new Map(rows.map((r) => [r.key, r.value]));

    return {
      general: map.get("general_settings") || {
        platformName: "Noxira",
        supportEmail: "support@noxira.io",
        defaultTimezone: "Asia/Kolkata",
        defaultCurrency: "INR",
      },
      billing: map.get("billing_defaults") || {
        defaultTrialDays: 14,
        defaultGraceDays: 3,
        invoicePrefix: "INV",
        homeState: process.env.NOXIRA_HOME_STATE || "Karnataka",
      },
      warningThresholds: map.get("usage_warning_thresholds") || {
        info: 70,
        warning: 85,
        critical: 100,
      },
      notifications: map.get("notification_settings") || {
        subscriptionAlerts: true,
        paymentAlerts: true,
        usageLimitAlerts: true,
        walletLowBalanceAlerts: true,
      },
    };
  },

  async updatePlatformSettings(
    actorId: string,
    input: {
      general?: Record<string, unknown>;
      billing?: Record<string, unknown>;
      warningThresholds?: Record<string, unknown>;
      notifications?: Record<string, unknown>;
    },
  ) {
    const updates: Array<{ key: string; value: any }> = [];
    if (input.general) updates.push({ key: "general_settings", value: input.general });
    if (input.billing) updates.push({ key: "billing_defaults", value: input.billing });
    if (input.warningThresholds) updates.push({ key: "usage_warning_thresholds", value: input.warningThresholds });
    if (input.notifications) updates.push({ key: "notification_settings", value: input.notifications });

    await prisma.$transaction(async (tx) => {
      for (const u of updates) {
        await tx.platformSetting.upsert({
          where: { key: u.key },
          update: { value: u.value },
          create: { key: u.key, value: u.value },
        });
      }
      await tx.billingAuditLog.create({
        data: {
          actorId,
          actorRole: "SUPERADMIN",
          action: "PLATFORM_SETTINGS_UPDATED",
          resource: "PlatformSetting",
          newState: input as any,
        },
      });
    });

    entitlementService.invalidateAllCache();
    return this.getPlatformSettings();
  },
};
