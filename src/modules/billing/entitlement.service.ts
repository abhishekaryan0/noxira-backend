import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import type { OveragePolicy, SubscriptionStatus } from "@prisma/client";

export interface ResolvedEntitlements {
  workspaceId: string;
  subscriptionId: string | null;
  planKey: string | null;
  planName: string | null;
  planVersionId: string | null;
  status: SubscriptionStatus | "NONE";
  overagePolicy: OveragePolicy;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  features: Record<string, boolean>;
  limits: Record<string, { limit: number | null; isUnlimited: boolean; resetPeriod: string | null }>;
  activeAddOns: Array<{
    id: string;
    addOnKey: string;
    name: string;
    quantity: number;
    entitlementType: string;
    entitlementKey: string;
    entitlementValue: number | null;
  }>;
  overridesApplied: number;
}

export interface LimitCheckResult {
  allowed: boolean;
  limitKey: string;
  limit: number | null;
  isUnlimited: boolean;
  currentUsage: number;
  requested: number;
  remaining: number | null;
  overagePolicy: OveragePolicy;
  planName: string | null;
}

const CACHE_TTL_MS = 30_000; // 30s safe cache, invalidated on any plan/sub/addon/override mutation
const entitlementCache = new Map<string, { expiresAt: number; data: ResolvedEntitlements }>();

const ACTIVE_SUBSCRIPTION_STATUSES: SubscriptionStatus[] = [
  "TRIAL",
  "ACTIVE",
  "PAST_DUE",
  "GRACE_PERIOD",
];

const ENTITLEMENT_DISPLAY_LABELS: Record<string, string> = {
  "inbox.enabled": "Unified Inbox",
  "contacts.enabled": "Contacts & CRM",
  "broadcasts.enabled": "Broadcasts & Campaigns",
  "analytics.basic": "Basic Analytics",
  "analytics.advanced": "Advanced Analytics",
  "team.assignment": "Team Assignment",
  "team.custom_roles": "Custom Roles",
  "channels.facebook": "Facebook Messenger",
  "channels.instagram": "Instagram Direct",
  "channels.whatsapp": "WhatsApp Business",
  "channels.telegram": "Telegram",
  "channels.telegram.bot": "Telegram Bots",
  "channels.telegram.personal": "Telegram Personal Accounts",
  "channels.website_widget": "Website Live Chat",
  "channels.email": "Email",
  "email.campaigns.enabled": "Email Campaigns",
  "audit_logs.advanced": "Advanced Audit Logs",
  "support.priority": "Priority Support",
  "seats.max": "Team Members",
  "channels.facebook.max": "Facebook Pages",
  "channels.instagram.max": "Instagram Accounts",
  "channels.whatsapp.max": "WhatsApp Numbers",
  "channels.telegram.max": "Telegram Channels",
  "channels.telegram.bot.max": "Telegram Bots",
  "channels.telegram.personal.max": "Telegram Personal Accounts",
  "channels.email.max": "Connected Email Mailboxes",
  "email.sends.monthly": "Monthly Email Sends",
  "widgets.max": "Website Live Chat Widgets",
  "contacts.max": "Contacts Allowance",
  "broadcasts.monthly": "Monthly Broadcast Campaigns",
  "broadcast_recipients.monthly": "Monthly Broadcast Recipients",
  "storage.bytes.max": "Media Storage",
};

export function getEntitlementDisplayLabel(key: string): string {
  if (ENTITLEMENT_DISPLAY_LABELS[key]) return ENTITLEMENT_DISPLAY_LABELS[key];
  return key
    .replace(/\.(max|monthly|enabled)$/, "")
    .replace(/[._-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function resolveEffectiveSubscriptionStatus(sub: {
  status: SubscriptionStatus;
  trialEnd: Date | null;
  gracePeriodEnd: Date | null;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
} | null): { effectiveStatus: SubscriptionStatus | "NONE"; isOperational: boolean } {
  if (!sub) return { effectiveStatus: "NONE", isOperational: false };
  const now = new Date();

  if (sub.status === "TRIAL") {
    const trialActive = !sub.trialEnd || sub.trialEnd > now;
    const graceActive = Boolean(sub.gracePeriodEnd && sub.gracePeriodEnd > now);
    if (!trialActive && !graceActive) {
      return { effectiveStatus: "EXPIRED", isOperational: false };
    }
    return { effectiveStatus: "TRIAL", isOperational: true };
  }

  if (sub.status === "GRACE_PERIOD") {
    if (sub.gracePeriodEnd && sub.gracePeriodEnd <= now) {
      return { effectiveStatus: "EXPIRED", isOperational: false };
    }
    return { effectiveStatus: "GRACE_PERIOD", isOperational: true };
  }

  if (sub.status === "ACTIVE") {
    if (sub.cancelAtPeriodEnd && sub.currentPeriodEnd <= now) {
      return { effectiveStatus: "CANCELLED", isOperational: false };
    }
    return { effectiveStatus: "ACTIVE", isOperational: true };
  }

  if (sub.status === "PAST_DUE") {
    return { effectiveStatus: "PAST_DUE", isOperational: true };
  }

  return { effectiveStatus: sub.status, isOperational: false };
}

function assertOperationalSubscription(ent: ResolvedEntitlements, key?: string): void {
  if (ent.status === "NONE") {
    throw ApiError.forbidden(
      "Your workspace does not have an active subscription. Please choose a plan to continue.",
      { feature: key, subscriptionStatus: ent.status },
      "SUBSCRIPTION_REQUIRED",
    );
  }
  if (ent.status === "EXPIRED") {
    throw ApiError.forbidden(
      "Your subscription has expired. Renew or upgrade your plan to restore access.",
      { feature: key, subscriptionStatus: ent.status },
      "SUBSCRIPTION_EXPIRED",
    );
  }
  if (ent.status === "SUSPENDED") {
    throw ApiError.forbidden(
      "Your subscription is currently suspended. Contact your administrator or support to reactivate it.",
      { feature: key, subscriptionStatus: ent.status },
      "SUBSCRIPTION_SUSPENDED",
    );
  }
  if (!ACTIVE_SUBSCRIPTION_STATUSES.includes(ent.status as SubscriptionStatus)) {
    throw ApiError.forbidden(
      "Your subscription is not in an active state. Please activate or renew your plan.",
      { feature: key, subscriptionStatus: ent.status },
      "INVALID_SUBSCRIPTION_STATE",
    );
  }
}

function getDefaultPeriodBounds(): { start: Date; end: Date } {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 0, 0, 0, 0));
  return { start, end };
}

export const entitlementService = {
  invalidateWorkspaceCache(workspaceId: string) {
    entitlementCache.delete(workspaceId);
  },

  invalidateAllCache() {
    entitlementCache.clear();
  },

  async getWorkspaceSubscription(workspaceId: string) {
    return prisma.subscription.findFirst({
      where: {
        customerId: workspaceId,
        isCurrent: true,
      },
      include: {
        plan: true,
        planVersion: {
          include: {
            features: true,
            limits: true,
          },
        },
        workspaceAddOns: {
          where: { status: "ACTIVE" },
          include: { addOn: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });
  },

  async getSubscriptionStatus(workspaceId: string) {
    const sub = await this.getWorkspaceSubscription(workspaceId);
    if (!sub) {
      return {
        hasSubscription: false,
        status: "NONE" as const,
        isOperational: false,
        planKey: null,
        planName: null,
      };
    }

    const now = new Date();
    const isOperational =
      ACTIVE_SUBSCRIPTION_STATUSES.includes(sub.status) &&
      (sub.status !== "TRIAL" || !sub.trialEnd || sub.trialEnd > now || Boolean(sub.gracePeriodEnd && sub.gracePeriodEnd > now));

    return {
      hasSubscription: true,
      subscriptionId: sub.id,
      status: sub.status,
      isOperational,
      planKey: sub.plan.key,
      planName: sub.plan.name,
      billingInterval: sub.billingInterval,
      currentPeriodStart: sub.currentPeriodStart,
      currentPeriodEnd: sub.currentPeriodEnd,
      trialEnd: sub.trialEnd,
      gracePeriodEnd: sub.gracePeriodEnd,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
    };
  },

  async getWorkspaceEntitlements(workspaceId: string, skipCache = false): Promise<ResolvedEntitlements> {
    if (!skipCache) {
      const cached = entitlementCache.get(workspaceId);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
      }
    }

    const [sub, activeAddOns, overrides] = await Promise.all([
      this.getWorkspaceSubscription(workspaceId),
      prisma.workspaceAddOn.findMany({
        where: {
          customerId: workspaceId,
          status: "ACTIVE",
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        include: { addOn: true },
      }),
      prisma.entitlementOverride.findMany({
        where: {
          customerId: workspaceId,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
      }),
    ]);

    const defaultBounds = getDefaultPeriodBounds();
    const features: Record<string, boolean> = {};
    const limits: Record<string, { limit: number | null; isUnlimited: boolean; resetPeriod: string | null }> = {};

    const { effectiveStatus, isOperational } = resolveEffectiveSubscriptionStatus(sub);

    if (sub && sub.planVersion && isOperational) {
      for (const f of sub.planVersion.features) {
        features[f.featureKey] = f.enabled;
      }
      for (const l of sub.planVersion.limits) {
        limits[l.limitKey] = {
          limit: l.isUnlimited ? null : (l.limitValue ?? 0),
          isUnlimited: l.isUnlimited,
          resetPeriod: l.resetPeriod,
        };
      }
    }

    // Apply purchased active add-ons (never silently removed, additive to plan allowance)
    if (isOperational) {
      for (const wa of activeAddOns) {
        if (wa.addOn.entitlementType === "FEATURE") {
          features[wa.addOn.entitlementKey] = true;
          // If API access add-on is purchased, also ensure a minimum monthly API request allowance if none exists
          if (wa.addOn.entitlementKey === "api.access" && (!limits["api.requests.monthly"] || (limits["api.requests.monthly"].limit ?? 0) === 0)) {
            limits["api.requests.monthly"] = { limit: 25000 * wa.quantity, isUnlimited: false, resetPeriod: "MONTHLY" };
          }
        } else if (wa.addOn.entitlementType === "LIMIT") {
          const existing = limits[wa.addOn.entitlementKey];
          const delta = (wa.addOn.entitlementValue ?? 1) * wa.quantity;
          if (!existing) {
            limits[wa.addOn.entitlementKey] = { limit: delta, isUnlimited: false, resetPeriod: null };
          } else if (!existing.isUnlimited) {
            existing.limit = (existing.limit ?? 0) + delta;
          }
        }
      }
    }

    // Apply authorized workspace-specific overrides only while subscription is operational
    if (isOperational) {
      for (const ov of overrides) {
        if (ov.overrideType === "FEATURE") {
          features[ov.key] = Boolean(ov.boolValue);
        } else if (ov.overrideType === "LIMIT") {
          limits[ov.key] = {
            limit: ov.isUnlimited ? null : (ov.limitValue ?? 0),
            isUnlimited: ov.isUnlimited,
            resetPeriod: limits[ov.key]?.resetPeriod ?? null,
          };
        }
      }
    }

    const resolved: ResolvedEntitlements = {
      workspaceId,
      subscriptionId: sub?.id ?? null,
      planKey: sub?.plan.key ?? null,
      planName: sub?.plan.name ?? null,
      planVersionId: sub?.planVersionId ?? null,
      status: effectiveStatus,
      overagePolicy: sub?.planVersion?.overagePolicy ?? "BLOCK",
      currentPeriodStart: sub?.currentPeriodStart ?? defaultBounds.start,
      currentPeriodEnd: sub?.currentPeriodEnd ?? defaultBounds.end,
      features,
      limits,
      activeAddOns: activeAddOns.map((wa) => ({
        id: wa.id,
        addOnKey: wa.addOn.key,
        name: wa.addOn.name,
        quantity: wa.quantity,
        entitlementType: wa.addOn.entitlementType,
        entitlementKey: wa.addOn.entitlementKey,
        entitlementValue: wa.addOn.entitlementValue,
      })),
      overridesApplied: overrides.length,
    };

    entitlementCache.set(workspaceId, { expiresAt: Date.now() + CACHE_TTL_MS, data: resolved });
    return resolved;
  },

  async hasFeature(workspaceId: string, featureKey: string): Promise<boolean> {
    const ent = await this.getWorkspaceEntitlements(workspaceId);
    if (ent.status === "NONE" || !ACTIVE_SUBSCRIPTION_STATUSES.includes(ent.status as SubscriptionStatus)) {
      return false;
    }
    return Boolean(ent.features[featureKey]);
  },

  async requireFeature(workspaceId: string, featureKey: string, customMessage?: string): Promise<void> {
    const ent = await this.getWorkspaceEntitlements(workspaceId);
    assertOperationalSubscription(ent, featureKey);
    if (!ent.features[featureKey]) {
      const label = getEntitlementDisplayLabel(featureKey);
      throw ApiError.forbidden(
        customMessage ||
          `Your ${ent.planName || "current"} plan does not include ${label}. Please upgrade your plan or contact your administrator.`,
        { feature: featureKey, label },
        "FEATURE_NOT_INCLUDED",
      );
    }
  },

  async getCurrentResourceUsage(workspaceId: string, limitKey: string, periodStart?: Date): Promise<number> {
    switch (limitKey) {
      case "seats.max": {
        const [activeMembers, pendingInvites] = await Promise.all([
          prisma.teamMember.count({
            where: { customerId: workspaceId, deletedAt: null, accountStatus: "ACTIVE" },
          }),
          prisma.teamInvitation.count({
            where: { customerId: workspaceId, status: "PENDING", expiresAt: { gt: new Date() } },
          }),
        ]);
        return activeMembers + pendingInvites;
      }
      case "channels.facebook.max":
        return prisma.connectedChannel.count({
          where: { customerId: workspaceId, channelType: "MESSENGER", status: { not: "DISCONNECTED" } },
        });
      case "channels.instagram.max":
        return prisma.connectedChannel.count({
          where: { customerId: workspaceId, channelType: "INSTAGRAM", status: { not: "DISCONNECTED" } },
        });
      case "channels.whatsapp.max":
        return prisma.connectedChannel.count({
          where: { customerId: workspaceId, channelType: "WHATSAPP", status: { not: "DISCONNECTED" } },
        });
      case "channels.telegram.max":
        return prisma.connectedChannel.count({
          where: { customerId: workspaceId, channelType: "TELEGRAM", status: { not: "DISCONNECTED" } },
        });
      case "channels.telegram.bot.max":
        return prisma.connectedChannel.count({
          where: {
            customerId: workspaceId,
            channelType: "TELEGRAM",
            connectionType: "TELEGRAM_BOT",
            status: { not: "DISCONNECTED" },
          },
        });
      case "channels.telegram.personal.max":
        return prisma.connectedChannel.count({
          where: {
            customerId: workspaceId,
            channelType: "TELEGRAM",
            connectionType: "PERSONAL",
            status: { not: "DISCONNECTED" },
          },
        });
      case "channels.email.max":
        return prisma.connectedChannel.count({
          where: {
            customerId: workspaceId,
            channelType: "EMAIL",
            status: { not: "DISCONNECTED" },
          },
        });
      case "widgets.max":
        return prisma.websiteWidget.count({
          where: { customerId: workspaceId, deletedAt: null },
        });
      case "contacts.max":
        return prisma.contact.count({
          where: { customerId: workspaceId, deletedAt: null },
        });
      default: {
        // Period-based usage counter
        const bounds = periodStart ? { start: periodStart } : getDefaultPeriodBounds();
        const counter = await prisma.usageCounter.findFirst({
          where: {
            customerId: workspaceId,
            limitKey,
            periodStart: { lte: new Date() },
            periodEnd: { gte: bounds.start },
          },
          orderBy: { periodStart: "desc" },
        });
        return counter ? Number(counter.usedValue) + Number(counter.reservedValue) : 0;
      }
    }
  },

  async checkLimit(
    workspaceId: string,
    limitKey: string,
    requestedQuantity = 1,
    currentUsageOverride?: number,
  ): Promise<LimitCheckResult> {
    const ent = await this.getWorkspaceEntitlements(workspaceId);
    const limitEntry = ent.limits[limitKey];
    const currentUsage =
      currentUsageOverride !== undefined
        ? currentUsageOverride
        : await this.getCurrentResourceUsage(workspaceId, limitKey, ent.currentPeriodStart);

    if (ent.status === "NONE" || !ACTIVE_SUBSCRIPTION_STATUSES.includes(ent.status as SubscriptionStatus)) {
      return {
        allowed: false,
        limitKey,
        limit: 0,
        isUnlimited: false,
        currentUsage,
        requested: requestedQuantity,
        remaining: 0,
        overagePolicy: "BLOCK",
        planName: ent.planName,
      };
    }

    if (!limitEntry) {
      return {
        allowed: false,
        limitKey,
        limit: 0,
        isUnlimited: false,
        currentUsage,
        requested: requestedQuantity,
        remaining: 0,
        overagePolicy: ent.overagePolicy,
        planName: ent.planName,
      };
    }

    if (limitEntry.isUnlimited || limitEntry.limit === null) {
      return {
        allowed: true,
        limitKey,
        limit: null,
        isUnlimited: true,
        currentUsage,
        requested: requestedQuantity,
        remaining: null,
        overagePolicy: ent.overagePolicy,
        planName: ent.planName,
      };
    }

    const limit = limitEntry.limit;
    const remaining = Math.max(0, limit - currentUsage);
    const withinLimit = currentUsage + requestedQuantity <= limit;
    const allowed = withinLimit || ent.overagePolicy !== "BLOCK";

    return {
      allowed,
      limitKey,
      limit,
      isUnlimited: false,
      currentUsage,
      requested: requestedQuantity,
      remaining,
      overagePolicy: ent.overagePolicy,
      planName: ent.planName,
    };
  },

  async enforceLimit(
    workspaceId: string,
    limitKey: string,
    requestedQuantity = 1,
    customMessage?: string,
    currentUsageOverride?: number,
  ): Promise<LimitCheckResult> {
    const ent = await this.getWorkspaceEntitlements(workspaceId);
    assertOperationalSubscription(ent, limitKey);

    const check = await this.checkLimit(workspaceId, limitKey, requestedQuantity, currentUsageOverride);
    if (!check.allowed) {
      const label = getEntitlementDisplayLabel(limitKey);
      const isMonthlyMetered = ent.limits[limitKey]?.resetPeriod === "MONTHLY";
      const message =
        customMessage ||
        (isMonthlyMetered
          ? `The requested operation exceeds your remaining ${label} allowance (${check.currentUsage}/${check.limit ?? 0}) for this billing period.`
          : `You have reached the ${label} limit (${check.limit ?? 0}) for your current subscription. Review your plan or contact your administrator.`);

      throw ApiError.forbidden(
        message,
        {
          feature: limitKey,
          label,
          limit: check.limit,
          currentUsage: check.currentUsage,
          requested: requestedQuantity,
        },
        isMonthlyMetered ? "USAGE_LIMIT_REACHED" : "PLAN_LIMIT_REACHED",
      );
    }
    return check;
  },

  async getRemainingUsage(workspaceId: string, limitKey: string) {
    const check = await this.checkLimit(workspaceId, limitKey, 0);
    return {
      limitKey,
      limit: check.limit,
      isUnlimited: check.isUnlimited,
      used: check.currentUsage,
      remaining: check.remaining,
    };
  },

  async getEffectiveEntitlementsPayload(workspaceId: string) {
    const [ent, sub, workspace, publicPlans, thresholdSetting] = await Promise.all([
      this.getWorkspaceEntitlements(workspaceId, true),
      this.getWorkspaceSubscription(workspaceId),
      prisma.customerProfile.findUnique({
        where: { id: workspaceId },
        select: { id: true, businessName: true },
      }),
      prisma.plan.findMany({
        where: { status: "ACTIVE", visibility: "PUBLIC" },
        orderBy: { displayOrder: "asc" },
        include: {
          versions: {
            where: { isCurrent: true },
            take: 1,
            include: { features: true },
          },
        },
      }),
      prisma.platformSetting.findUnique({ where: { key: "usage_warning_thresholds" } }),
    ]);

    const thresholds = (thresholdSetting?.value as { info?: number; warning?: number; critical?: number } | null) || {};
    const warningThresholds = {
      info: thresholds.info ?? 70,
      warning: thresholds.warning ?? 85,
      critical: thresholds.critical ?? 100,
    };

    // Determine minimum required plan for each feature dynamically from active public plans
    const minPlanForFeature = new Map<string, string>();
    for (const p of publicPlans) {
      const v = p.versions[0];
      if (!v) continue;
      for (const f of v.features) {
        if (f.enabled && !minPlanForFeature.has(f.featureKey)) {
          minPlanForFeature.set(f.featureKey, p.name);
        }
      }
    }

    const addOnFeatureKeys = new Set(
      ent.activeAddOns.filter((a) => a.entitlementType === "FEATURE").map((a) => a.entitlementKey),
    );

    const featuresPayload: Record<
      string,
      { enabled: boolean; source: "PLAN" | "ADDON" | "OVERRIDE" | "NONE"; requiredPlan: string | null }
    > = {};

    const allFeatureKeys = new Set([
      ...Object.keys(ent.features),
      ...Array.from(minPlanForFeature.keys()),
    ]);

    for (const fk of allFeatureKeys) {
      const enabled = Boolean(ent.features[fk]);
      const source: "PLAN" | "ADDON" | "OVERRIDE" | "NONE" = !enabled
        ? "NONE"
        : addOnFeatureKeys.has(fk)
          ? "ADDON"
          : "PLAN";
      featuresPayload[fk] = {
        enabled,
        source,
        requiredPlan: enabled ? null : minPlanForFeature.get(fk) || null,
      };
    }

    const limitKeys = Object.keys(ent.limits);
    const usageValues = await Promise.all(
      limitKeys.map((lk) => this.getCurrentResourceUsage(workspaceId, lk, ent.currentPeriodStart)),
    );

    const limitsPayload: Record<
      string,
      {
        limit: number | null;
        isUnlimited: boolean;
        used: number;
        remaining: number | null;
        policy: string;
        resetAt: string | null;
      }
    > = {};

    limitKeys.forEach((lk, idx) => {
      const l = ent.limits[lk];
      const used = usageValues[idx] ?? 0;
      const limitNum = l.isUnlimited ? null : (l.limit ?? 0);
      limitsPayload[lk] = {
        limit: limitNum,
        isUnlimited: l.isUnlimited,
        used,
        remaining: l.isUnlimited || limitNum === null ? null : Math.max(0, limitNum - used),
        policy: ent.overagePolicy,
        resetAt: l.resetPeriod === "MONTHLY" ? ent.currentPeriodEnd.toISOString() : null,
      };
    });

    return {
      workspace: {
        id: workspace?.id || workspaceId,
        name: workspace?.businessName || "Workspace",
      },
      subscription: sub
        ? {
            id: sub.id,
            planKey: sub.plan.key,
            planName: sub.plan.name,
            status: sub.status,
            billingInterval: sub.billingInterval,
            currentPeriodStart: sub.currentPeriodStart.toISOString(),
            currentPeriodEnd: sub.currentPeriodEnd.toISOString(),
            trialEnd: sub.trialEnd?.toISOString() || null,
            cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
          }
        : null,
      features: featuresPayload,
      limits: limitsPayload,
      activeAddOns: ent.activeAddOns,
      warningThresholds,
    };
  },
};
