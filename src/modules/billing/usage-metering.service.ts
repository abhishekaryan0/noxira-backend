import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { entitlementService } from "./entitlement.service.js";
import { billingNotificationService } from "./billing-notification.service.js";
import type { UsageUnit } from "@prisma/client";

const USAGE_TYPE_TO_LIMIT_KEY: Record<string, string> = {
  TEAM_SEAT: "seats.max",
  FACEBOOK_ACCOUNT: "channels.facebook.max",
  INSTAGRAM_ACCOUNT: "channels.instagram.max",
  WHATSAPP_ACCOUNT: "channels.whatsapp.max",
  TELEGRAM_BOT: "channels.telegram.max",
  EMAIL_ACCOUNT: "channels.email.max",
  EMAIL_CAMPAIGN_SEND: "email.sends.monthly",
  WEBSITE_WIDGET: "widgets.max",
  CONTACT: "contacts.max",
  BROADCAST_CAMPAIGN: "broadcasts.monthly",
  BROADCAST_RECIPIENT: "broadcast_recipients.monthly",
  AUTOMATION_EXECUTION: "automation.executions.monthly",
  AI_CREDIT: "ai.credits.monthly",
  API_REQUEST: "api.requests.monthly",
  STORAGE_BYTES: "storage.bytes.max",
};

function getPeriodBounds(sub?: { currentPeriodStart: Date; currentPeriodEnd: Date } | null) {
  if (sub) {
    return { start: sub.currentPeriodStart, end: sub.currentPeriodEnd };
  }
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { start, end };
}

export const usageMeteringService = {
  async recordEvent(params: {
    workspaceId: string;
    usageType: string;
    quantity: number;
    unit?: UsageUnit;
    sourceModule: string;
    sourceRecordId?: string;
    idempotencyKey: string;
    pricingVersionId?: string;
    metadata?: Record<string, unknown>;
    enforceQuota?: boolean;
  }) {
    const existing = await prisma.usageEvent.findUnique({
      where: { idempotencyKey: params.idempotencyKey },
    });
    if (existing) {
      return { event: existing, deduplicated: true };
    }

    const ent = await entitlementService.getWorkspaceEntitlements(params.workspaceId);
    const bounds = { start: ent.currentPeriodStart, end: ent.currentPeriodEnd };
    const limitKey = USAGE_TYPE_TO_LIMIT_KEY[params.usageType];

    const result = await prisma.$transaction(async (tx) => {
      // Re-check inside transaction for concurrency safety
      const dup = await tx.usageEvent.findUnique({
        where: { idempotencyKey: params.idempotencyKey },
      });
      if (dup) return { event: dup, deduplicated: true };

      if (limitKey) {
        // Ensure counter row exists
        await tx.usageCounter.upsert({
          where: {
            customerId_limitKey_periodStart: {
              customerId: params.workspaceId,
              limitKey,
              periodStart: bounds.start,
            },
          },
          update: {},
          create: {
            customerId: params.workspaceId,
            limitKey,
            periodStart: bounds.start,
            periodEnd: bounds.end,
            usedValue: 0,
            reservedValue: 0,
          },
        });

        // Lock counter row with SELECT ... FOR UPDATE to prevent concurrent race conditions
        const lockedRows = await tx.$queryRaw<Array<{ id: string; used_value: string; reserved_value: string }>>`
          SELECT id, used_value::text, reserved_value::text
          FROM usage_counters
          WHERE customer_id = ${params.workspaceId}::uuid
            AND limit_key = ${limitKey}
            AND period_start = ${bounds.start}
          FOR UPDATE
        `;

        const currentUsed = lockedRows[0]
          ? Number(lockedRows[0].used_value) + Number(lockedRows[0].reserved_value)
          : 0;

        if (params.enforceQuota) {
          const limitInfo = ent.limits[limitKey];
          if (!limitInfo) {
            throw ApiError.planLimitReached({
              feature: limitKey,
              limit: 0,
              currentUsage: currentUsed,
              requested: params.quantity,
              message: `Your ${ent.planName || "current"} plan does not include ${limitKey}.`,
            });
          }
          if (!limitInfo.isUnlimited && limitInfo.limit !== null) {
            if (currentUsed + params.quantity > limitInfo.limit && ent.overagePolicy === "BLOCK") {
              throw ApiError.planLimitReached({
                feature: limitKey,
                limit: limitInfo.limit,
                currentUsage: currentUsed,
                requested: params.quantity,
                message: `Monthly ${limitKey} limit (${limitInfo.limit}) reached (used: ${currentUsed}, requested: ${params.quantity}).`,
              });
            }
          }
        }

        await tx.usageCounter.update({
          where: {
            customerId_limitKey_periodStart: {
              customerId: params.workspaceId,
              limitKey,
              periodStart: bounds.start,
            },
          },
          data: {
            usedValue: { increment: params.quantity },
          },
        });

        // Notify if approaching 80% or 100%
        const limitInfo = ent.limits[limitKey];
        if (limitInfo && !limitInfo.isUnlimited && limitInfo.limit && limitInfo.limit > 0) {
          const newTotal = currentUsed + params.quantity;
          const pct = (newTotal / limitInfo.limit) * 100;
          const periodTag = bounds.start.toISOString().slice(0, 10);
          if (pct >= 100) {
            void billingNotificationService.notify({
              customerId: params.workspaceId,
              type: "USAGE_LIMIT_REACHED",
              title: `Usage limit reached: ${limitKey}`,
              message: `You have reached 100% of your ${limitKey} allowance (${newTotal} / ${limitInfo.limit}).`,
              dedupeKey: `limit-100:${params.workspaceId}:${limitKey}:${periodTag}`,
            });
          } else if (pct >= 80) {
            void billingNotificationService.notify({
              customerId: params.workspaceId,
              type: "USAGE_LIMIT_APPROACHING",
              title: `Usage approaching limit: ${limitKey}`,
              message: `You have used ${Math.round(pct)}% of your ${limitKey} allowance (${newTotal} / ${limitInfo.limit}).`,
              dedupeKey: `limit-80:${params.workspaceId}:${limitKey}:${periodTag}`,
            });
          }
        }
      }

      const event = await tx.usageEvent.create({
        data: {
          customerId: params.workspaceId,
          usageType: params.usageType,
          quantity: params.quantity,
          unit: params.unit || "COUNT",
          sourceModule: params.sourceModule,
          sourceRecordId: params.sourceRecordId || null,
          idempotencyKey: params.idempotencyKey,
          billingPeriodStart: bounds.start,
          billingPeriodEnd: bounds.end,
          pricingVersionId: params.pricingVersionId || null,
          metadata: params.metadata ? (params.metadata as any) : undefined,
        },
      });

      return { event, deduplicated: false };
    });

    return result;
  },

  async getUsageDashboard(workspaceId: string, from?: Date, to?: Date) {
    const ent = await entitlementService.getWorkspaceEntitlements(workspaceId);
    const bounds = getPeriodBounds({
      currentPeriodStart: ent.currentPeriodStart,
      currentPeriodEnd: ent.currentPeriodEnd,
    });
    const periodFrom = from || bounds.start;
    const periodTo = to || bounds.end;

    // Fetch live resource counts and period counters in parallel
    const [
      seatsUsed,
      fbUsed,
      igUsed,
      waUsed,
      tgBotUsed,
      tgPersonalUsed,
      emailMailboxesUsed,
      widgetsUsed,
      contactsUsed,
      broadcastsUsed,
      recipientsUsed,
      emailSendsUsed,
      autoExecUsed,
      aiCreditsUsed,
      apiReqUsed,
      providerCostAgg,
      usageEventsByType,
    ] = await Promise.all([
      entitlementService.getCurrentResourceUsage(workspaceId, "seats.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "channels.facebook.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "channels.instagram.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "channels.whatsapp.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "channels.telegram.bot.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "channels.telegram.personal.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "channels.email.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "widgets.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "contacts.max"),
      entitlementService.getCurrentResourceUsage(workspaceId, "broadcasts.monthly", bounds.start),
      entitlementService.getCurrentResourceUsage(workspaceId, "broadcast_recipients.monthly", bounds.start),
      entitlementService.getCurrentResourceUsage(workspaceId, "email.sends.monthly", bounds.start),
      entitlementService.getCurrentResourceUsage(workspaceId, "automation.executions.monthly", bounds.start),
      entitlementService.getCurrentResourceUsage(workspaceId, "ai.credits.monthly", bounds.start),
      entitlementService.getCurrentResourceUsage(workspaceId, "api.requests.monthly", bounds.start),
      prisma.providerCost.groupBy({
        by: ["channel", "reconciliationStatus"],
        where: {
          customerId: workspaceId,
          createdAt: { gte: periodFrom, lte: periodTo },
        },
        _count: { _all: true },
        _sum: { customerCharge: true, taxAmount: true, totalCharge: true },
      }),
      prisma.usageEvent.groupBy({
        by: ["usageType"],
        where: {
          customerId: workspaceId,
          occurredAt: { gte: periodFrom, lte: periodTo },
        },
        _sum: { quantity: true },
        _count: { _all: true },
      }),
    ]);

    const formatMetric = (limitKey: string, used: number, fallbackLimitKey?: string) => {
      const l = ent.limits[limitKey] ?? (fallbackLimitKey ? ent.limits[fallbackLimitKey] : undefined);
      return {
        limitKey,
        used,
        limit: l?.isUnlimited ? null : (l?.limit ?? 0),
        isUnlimited: Boolean(l?.isUnlimited),
        remaining: l?.isUnlimited ? null : Math.max(0, (l?.limit ?? 0) - used),
      };
    };

    const whatsappStats = { count: 0, totalCharge: 0, taxAmount: 0 };
    const smsStats = { count: 0, totalCharge: 0, taxAmount: 0 };
    const emailStats = { count: 0, totalCharge: 0, taxAmount: 0 };
    for (const row of providerCostAgg) {
      if (row.reconciliationStatus === "REFUNDED" || row.reconciliationStatus === "FAILED") continue;
      if (row.channel === "whatsapp") {
        whatsappStats.count += row._count._all;
        whatsappStats.totalCharge += Number(row._sum.totalCharge || 0);
        whatsappStats.taxAmount += Number(row._sum.taxAmount || 0);
      } else if (row.channel === "sms") {
        smsStats.count += row._count._all;
        smsStats.totalCharge += Number(row._sum.totalCharge || 0);
        smsStats.taxAmount += Number(row._sum.taxAmount || 0);
      } else if (row.channel === "email") {
        emailStats.count += row._count._all;
        emailStats.totalCharge += Number(row._sum.totalCharge || 0);
        emailStats.taxAmount += Number(row._sum.taxAmount || 0);
      }
    }

    return {
      period: {
        from: periodFrom.toISOString(),
        to: periodTo.toISOString(),
      },
      subscriptionAllowanceUsage: {
        seats: formatMetric("seats.max", seatsUsed),
        facebookAccounts: formatMetric("channels.facebook.max", fbUsed),
        instagramAccounts: formatMetric("channels.instagram.max", igUsed),
        whatsappAccounts: formatMetric("channels.whatsapp.max", waUsed),
        telegramBots: formatMetric("channels.telegram.bot.max", tgBotUsed, "channels.telegram.max"),
        telegramPersonal: formatMetric("channels.telegram.personal.max", tgPersonalUsed, "channels.telegram.max"),
        emailMailboxes: formatMetric("channels.email.max", emailMailboxesUsed),
        websiteWidgets: formatMetric("widgets.max", widgetsUsed),
        contacts: formatMetric("contacts.max", contactsUsed),
        broadcastsMonthly: formatMetric("broadcasts.monthly", broadcastsUsed),
        broadcastRecipientsMonthly: formatMetric("broadcast_recipients.monthly", recipientsUsed),
        emailSendsMonthly: formatMetric("email.sends.monthly", emailSendsUsed),
        automationExecutionsMonthly: formatMetric("automation.executions.monthly", autoExecUsed),
        apiRequestsMonthly: formatMetric("api.requests.monthly", apiReqUsed),
      },
      communicationUsage: {
        whatsapp: whatsappStats,
        sms: smsStats,
        email: emailStats,
      },
      aiAndAddOnUsage: {
        aiCredits: formatMetric("ai.credits.monthly", aiCreditsUsed),
        activeAddOns: ent.activeAddOns,
      },
      eventsSummary: usageEventsByType.map((e) => ({
        usageType: e.usageType,
        totalQuantity: Number(e._sum.quantity || 0),
        eventCount: e._count._all,
      })),
    };
  },
};
