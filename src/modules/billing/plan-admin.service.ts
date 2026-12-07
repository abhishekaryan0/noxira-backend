import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { entitlementService } from "./entitlement.service.js";
import type {
  AddOnPricingModel,
  BillingInterval,
  OveragePolicy,
  PlanStatus,
  PlanVisibility,
} from "@prisma/client";

export interface PlanVersionInput {
  monthlyPrice: number;
  annualPrice: number;
  currency?: string;
  billingInterval?: BillingInterval;
  overagePolicy?: OveragePolicy;
  additionalSeatPrice?: number | null;
  additionalChannelPrice?: number | null;
  usageResetPolicy?: string;
  upgradePolicy?: string;
  downgradePolicy?: string;
  trialRequiresPaymentMethod?: boolean;
  addOnEligible?: boolean;
  features: Array<{ featureKey: string; enabled: boolean }>;
  limits: Array<{ limitKey: string; limitValue: number | null; isUnlimited?: boolean; resetPeriod?: string | null }>;
}

export const planAdminService = {
  async listPublicPlans() {
    const plans = await prisma.plan.findMany({
      where: { status: "ACTIVE", visibility: "PUBLIC" },
      orderBy: [{ displayOrder: "asc" }, { createdAt: "asc" }],
      include: {
        versions: {
          where: { isCurrent: true },
          take: 1,
          include: {
            features: { orderBy: { featureKey: "asc" } },
            limits: { orderBy: { limitKey: "asc" } },
          },
        },
      },
    });

    return plans.map((p) => {
      const v = p.versions[0];
      return {
        id: p.id,
        key: p.key,
        name: p.name,
        description: p.description,
        isFeatured: p.isFeatured,
        isEnterprise: p.isEnterprise,
        displayOrder: p.displayOrder,
        currency: p.currency,
        trialDays: p.trialDays,
        currentVersion: v
          ? {
              id: v.id,
              version: v.version,
              monthlyPrice: Number(v.monthlyPrice),
              annualPrice: Number(v.annualPrice),
              billingInterval: v.billingInterval,
              additionalSeatPrice: v.additionalSeatPrice ? Number(v.additionalSeatPrice) : null,
              additionalChannelPrice: v.additionalChannelPrice ? Number(v.additionalChannelPrice) : null,
              addOnEligible: v.addOnEligible,
              features: v.features.map((f) => ({ featureKey: f.featureKey, enabled: f.enabled })),
              limits: v.limits.map((l) => ({
                limitKey: l.limitKey,
                limitValue: l.isUnlimited ? null : l.limitValue,
                isUnlimited: l.isUnlimited,
                resetPeriod: l.resetPeriod,
              })),
            }
          : null,
      };
    });
  },

  async listAllPlans(includeArchived = true) {
    const plans = await prisma.plan.findMany({
      where: includeArchived ? {} : { status: { not: "ARCHIVED" } },
      orderBy: [{ displayOrder: "asc" }, { createdAt: "asc" }],
      include: {
        versions: {
          where: { isCurrent: true },
          take: 1,
          include: {
            features: true,
            limits: true,
          },
        },
        _count: {
          select: {
            subscriptions: { where: { isCurrent: true, status: { in: ["TRIAL", "ACTIVE", "PAST_DUE", "GRACE_PERIOD"] } } },
            versions: true,
          },
        },
      },
    });

    return plans.map((p) => {
      const v = p.versions[0];
      return {
        id: p.id,
        key: p.key,
        name: p.name,
        description: p.description,
        status: p.status,
        visibility: p.visibility,
        isFeatured: p.isFeatured,
        isEnterprise: p.isEnterprise,
        displayOrder: p.displayOrder,
        currency: p.currency,
        trialDays: p.trialDays,
        gracePeriodDays: p.gracePeriodDays,
        activeSubscribers: p._count.subscriptions,
        totalVersions: p._count.versions,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        currentVersion: v
          ? {
              id: v.id,
              version: v.version,
              monthlyPrice: Number(v.monthlyPrice),
              annualPrice: Number(v.annualPrice),
              billingInterval: v.billingInterval,
              overagePolicy: v.overagePolicy,
              additionalSeatPrice: v.additionalSeatPrice ? Number(v.additionalSeatPrice) : null,
              additionalChannelPrice: v.additionalChannelPrice ? Number(v.additionalChannelPrice) : null,
              usageResetPolicy: v.usageResetPolicy,
              upgradePolicy: v.upgradePolicy,
              downgradePolicy: v.downgradePolicy,
              trialRequiresPaymentMethod: v.trialRequiresPaymentMethod,
              addOnEligible: v.addOnEligible,
              features: v.features.map((f) => ({ featureKey: f.featureKey, enabled: f.enabled })),
              limits: v.limits.map((l) => ({
                limitKey: l.limitKey,
                limitValue: l.isUnlimited ? null : l.limitValue,
                isUnlimited: l.isUnlimited,
                resetPeriod: l.resetPeriod,
              })),
            }
          : null,
      };
    });
  },

  async getPlanDetail(planId: string) {
    const plan = await prisma.plan.findUnique({
      where: { id: planId },
      include: {
        versions: {
          orderBy: { version: "desc" },
          include: {
            features: true,
            limits: true,
            _count: { select: { subscriptions: true } },
          },
        },
        subscriptions: {
          where: { isCurrent: true },
          include: {
            customer: { select: { id: true, businessName: true, email: true } },
          },
          take: 50,
          orderBy: { createdAt: "desc" },
        },
      },
    });
    if (!plan) throw ApiError.notFound("Plan not found");
    return plan;
  },

  async createPlan(
    actorId: string,
    input: {
      key: string;
      name: string;
      description?: string;
      status?: PlanStatus;
      visibility?: PlanVisibility;
      isFeatured?: boolean;
      isEnterprise?: boolean;
      displayOrder?: number;
      currency?: string;
      trialDays?: number;
      gracePeriodDays?: number;
      versionData: PlanVersionInput;
    },
  ) {
    const cleanKey = input.key.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    const existing = await prisma.plan.findUnique({ where: { key: cleanKey } });
    if (existing) throw ApiError.conflict(`Plan with key "${cleanKey}" already exists`);

    return prisma.$transaction(async (tx) => {
      const plan = await tx.plan.create({
        data: {
          key: cleanKey,
          name: input.name.trim(),
          description: input.description?.trim() || null,
          status: input.status || "DRAFT",
          visibility: input.visibility || "PUBLIC",
          isFeatured: input.isFeatured ?? false,
          isEnterprise: input.isEnterprise ?? false,
          displayOrder: input.displayOrder ?? 10,
          currency: input.currency || "INR",
          trialDays: input.trialDays ?? 14,
          gracePeriodDays: input.gracePeriodDays ?? 3,
        },
      });

      const v = input.versionData;
      const version = await tx.planVersion.create({
        data: {
          planId: plan.id,
          version: 1,
          isCurrent: true,
          monthlyPrice: v.monthlyPrice,
          annualPrice: v.annualPrice,
          currency: v.currency || input.currency || "INR",
          billingInterval: v.billingInterval || "MONTHLY",
          overagePolicy: v.overagePolicy || "BLOCK",
          additionalSeatPrice: v.additionalSeatPrice ?? null,
          additionalChannelPrice: v.additionalChannelPrice ?? null,
          usageResetPolicy: v.usageResetPolicy || "MONTHLY_PERIOD",
          upgradePolicy: v.upgradePolicy || "IMMEDIATE_PRORATED",
          downgradePolicy: v.downgradePolicy || "NEXT_PERIOD",
          trialRequiresPaymentMethod: v.trialRequiresPaymentMethod ?? false,
          addOnEligible: v.addOnEligible ?? true,
          createdById: actorId,
        },
      });

      if (v.features.length > 0) {
        await tx.planFeature.createMany({
          data: v.features.map((f) => ({
            planVersionId: version.id,
            featureKey: f.featureKey,
            enabled: f.enabled,
          })),
        });
      }

      if (v.limits.length > 0) {
        await tx.planLimit.createMany({
          data: v.limits.map((l) => ({
            planVersionId: version.id,
            limitKey: l.limitKey,
            limitValue: l.isUnlimited ? null : l.limitValue,
            isUnlimited: Boolean(l.isUnlimited),
            resetPeriod: l.resetPeriod || null,
          })),
        });
      }

      await tx.billingAuditLog.create({
        data: {
          actorId,
          actorRole: "SUPERADMIN",
          action: "PLAN_CREATED",
          resource: "Plan",
          resourceId: plan.id,
          newState: { key: plan.key, name: plan.name, version: 1 },
        },
      });

      return plan;
    });
  },

  async updatePlanCreatingVersion(
    planId: string,
    actorId: string,
    input: {
      name?: string;
      description?: string;
      status?: PlanStatus;
      visibility?: PlanVisibility;
      isFeatured?: boolean;
      isEnterprise?: boolean;
      displayOrder?: number;
      trialDays?: number;
      gracePeriodDays?: number;
      versionData?: PlanVersionInput;
    },
  ) {
    const plan = await prisma.plan.findUnique({
      where: { id: planId },
      include: { versions: { orderBy: { version: "desc" }, take: 1 } },
    });
    if (!plan) throw ApiError.notFound("Plan not found");

    const updated = await prisma.$transaction(async (tx) => {
      const updatedPlan = await tx.plan.update({
        where: { id: planId },
        data: {
          ...(input.name !== undefined ? { name: input.name.trim() } : {}),
          ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
          ...(input.isFeatured !== undefined ? { isFeatured: input.isFeatured } : {}),
          ...(input.isEnterprise !== undefined ? { isEnterprise: input.isEnterprise } : {}),
          ...(input.displayOrder !== undefined ? { displayOrder: input.displayOrder } : {}),
          ...(input.trialDays !== undefined ? { trialDays: input.trialDays } : {}),
          ...(input.gracePeriodDays !== undefined ? { gracePeriodDays: input.gracePeriodDays } : {}),
        },
      });

      let newVersionNumber = plan.versions[0]?.version || 1;
      if (input.versionData) {
        newVersionNumber = (plan.versions[0]?.version || 0) + 1;
        await tx.planVersion.updateMany({
          where: { planId, isCurrent: true },
          data: { isCurrent: false },
        });

        const v = input.versionData;
        const newVersion = await tx.planVersion.create({
          data: {
            planId,
            version: newVersionNumber,
            isCurrent: true,
            monthlyPrice: v.monthlyPrice,
            annualPrice: v.annualPrice,
            currency: v.currency || plan.currency,
            billingInterval: v.billingInterval || "MONTHLY",
            overagePolicy: v.overagePolicy || "BLOCK",
            additionalSeatPrice: v.additionalSeatPrice ?? null,
            additionalChannelPrice: v.additionalChannelPrice ?? null,
            usageResetPolicy: v.usageResetPolicy || "MONTHLY_PERIOD",
            upgradePolicy: v.upgradePolicy || "IMMEDIATE_PRORATED",
            downgradePolicy: v.downgradePolicy || "NEXT_PERIOD",
            trialRequiresPaymentMethod: v.trialRequiresPaymentMethod ?? false,
            addOnEligible: v.addOnEligible ?? true,
            createdById: actorId,
          },
        });

        if (v.features.length > 0) {
          await tx.planFeature.createMany({
            data: v.features.map((f) => ({
              planVersionId: newVersion.id,
              featureKey: f.featureKey,
              enabled: f.enabled,
            })),
          });
        }

        if (v.limits.length > 0) {
          await tx.planLimit.createMany({
            data: v.limits.map((l) => ({
              planVersionId: newVersion.id,
              limitKey: l.limitKey,
              limitValue: l.isUnlimited ? null : l.limitValue,
              isUnlimited: Boolean(l.isUnlimited),
              resetPeriod: l.resetPeriod || null,
            })),
          });
        }
      }

      await tx.billingAuditLog.create({
        data: {
          actorId,
          actorRole: "SUPERADMIN",
          action: "PLAN_UPDATED",
          resource: "Plan",
          resourceId: planId,
          newState: { version: newVersionNumber, status: updatedPlan.status },
        },
      });

      return updatedPlan;
    });

    entitlementService.invalidateAllCache();
    return updated;
  },

  async duplicatePlan(planId: string, actorId: string, newKey: string, newName: string) {
    const source = await prisma.plan.findUnique({
      where: { id: planId },
      include: {
        versions: {
          where: { isCurrent: true },
          take: 1,
          include: { features: true, limits: true },
        },
      },
    });
    if (!source || !source.versions[0]) throw ApiError.notFound("Source plan not found");

    const v = source.versions[0];
    return this.createPlan(actorId, {
      key: newKey,
      name: newName,
      description: source.description || undefined,
      status: "DRAFT",
      visibility: source.visibility,
      isFeatured: false,
      isEnterprise: source.isEnterprise,
      displayOrder: source.displayOrder + 1,
      currency: source.currency,
      trialDays: source.trialDays,
      gracePeriodDays: source.gracePeriodDays,
      versionData: {
        monthlyPrice: Number(v.monthlyPrice),
        annualPrice: Number(v.annualPrice),
        currency: v.currency,
        billingInterval: v.billingInterval,
        overagePolicy: v.overagePolicy,
        additionalSeatPrice: v.additionalSeatPrice ? Number(v.additionalSeatPrice) : null,
        additionalChannelPrice: v.additionalChannelPrice ? Number(v.additionalChannelPrice) : null,
        usageResetPolicy: v.usageResetPolicy,
        upgradePolicy: v.upgradePolicy,
        downgradePolicy: v.downgradePolicy,
        trialRequiresPaymentMethod: v.trialRequiresPaymentMethod,
        addOnEligible: v.addOnEligible,
        features: v.features.map((f) => ({ featureKey: f.featureKey, enabled: f.enabled })),
        limits: v.limits.map((l) => ({
          limitKey: l.limitKey,
          limitValue: l.limitValue,
          isUnlimited: l.isUnlimited,
          resetPeriod: l.resetPeriod,
        })),
      },
    });
  },

  async setPlanStatus(planId: string, actorId: string, status: PlanStatus) {
    const plan = await prisma.plan.findUnique({ where: { id: planId } });
    if (!plan) throw ApiError.notFound("Plan not found");

    const updated = await prisma.plan.update({
      where: { id: planId },
      data: { status },
    });

    await prisma.billingAuditLog.create({
      data: {
        actorId,
        actorRole: "SUPERADMIN",
        action: `PLAN_STATUS_${status}`,
        resource: "Plan",
        resourceId: planId,
        previousState: { status: plan.status },
        newState: { status },
      },
    });

    return updated;
  },

  async deletePlanIfUnused(planId: string, actorId: string) {
    const subCount = await prisma.subscription.count({ where: { planId } });
    if (subCount > 0) {
      throw ApiError.conflict(
        "Cannot hard-delete a plan that has active or historical subscriptions. Archive the plan instead.",
      );
    }
    await prisma.plan.delete({ where: { id: planId } });
    await prisma.billingAuditLog.create({
      data: {
        actorId,
        actorRole: "SUPERADMIN",
        action: "PLAN_DELETED",
        resource: "Plan",
        resourceId: planId,
      },
    });
    return { deleted: true };
  },

  async migrateSubscriptionsToVersion(
    planId: string,
    targetVersionId: string,
    actorId: string,
    subscriptionIds?: string[],
  ) {
    const version = await prisma.planVersion.findFirst({
      where: { id: targetVersionId, planId },
    });
    if (!version) throw ApiError.notFound("Target plan version not found");

    const subs = await prisma.subscription.findMany({
      where: {
        planId,
        isCurrent: true,
        ...(subscriptionIds && subscriptionIds.length > 0 ? { id: { in: subscriptionIds } } : {}),
      },
    });

    await prisma.$transaction(async (tx) => {
      for (const s of subs) {
        const newUnitAmount =
          s.billingInterval === "ANNUAL" ? version.annualPrice : version.monthlyPrice;
        await tx.subscription.update({
          where: { id: s.id },
          data: { planVersionId: version.id, unitAmount: newUnitAmount },
        });
        await tx.subscriptionHistory.create({
          data: {
            subscriptionId: s.id,
            customerId: s.customerId,
            eventType: "VERSION_MIGRATED",
            fromPlanId: s.planId,
            toPlanId: s.planId,
            fromPlanVersionId: s.planVersionId,
            toPlanVersionId: version.id,
            actorId,
            reason: `Migrated to plan version v${version.version} by Superadmin`,
          },
        });
        entitlementService.invalidateWorkspaceCache(s.customerId);
      }
    });

    return { migratedCount: subs.length };
  },

  // ---- Add-ons Management ----
  async listAddOns(activeOnly = false) {
    return prisma.addOn.findMany({
      where: activeOnly ? { isActive: true } : {},
      orderBy: { createdAt: "asc" },
    });
  },

  async createAddOn(
    actorId: string,
    input: {
      key: string;
      name: string;
      description?: string;
      pricingModel?: AddOnPricingModel;
      price: number;
      currency?: string;
      billingInterval?: BillingInterval;
      supportsQuantity?: boolean;
      maxQuantity?: number | null;
      isActive?: boolean;
      eligiblePlanKeys?: string[];
      entitlementType: "FEATURE" | "LIMIT";
      entitlementKey: string;
      entitlementValue?: number | null;
      taxRate?: number | null;
    },
  ) {
    const cleanKey = input.key.trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    const existing = await prisma.addOn.findUnique({ where: { key: cleanKey } });
    if (existing) throw ApiError.conflict(`Add-on with key "${cleanKey}" already exists`);

    const created = await prisma.addOn.create({
      data: {
        key: cleanKey,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        pricingModel: input.pricingModel || "PER_UNIT",
        price: input.price,
        currency: input.currency || "INR",
        billingInterval: input.billingInterval || "MONTHLY",
        supportsQuantity: input.supportsQuantity ?? true,
        maxQuantity: input.maxQuantity ?? null,
        isActive: input.isActive ?? true,
        eligiblePlanKeys: input.eligiblePlanKeys || [],
        entitlementType: input.entitlementType,
        entitlementKey: input.entitlementKey,
        entitlementValue: input.entitlementValue ?? 1,
        taxRate: input.taxRate ?? null,
      },
    });

    await prisma.billingAuditLog.create({
      data: {
        actorId,
        actorRole: "SUPERADMIN",
        action: "ADDON_CREATED",
        resource: "AddOn",
        resourceId: created.id,
        newState: { key: created.key, price: Number(created.price) },
      },
    });

    return created;
  },

  async updateAddOn(
    id: string,
    actorId: string,
    input: Partial<{
      name: string;
      description: string;
      price: number;
      isActive: boolean;
      supportsQuantity: boolean;
      maxQuantity: number | null;
      eligiblePlanKeys: string[];
      entitlementValue: number | null;
      taxRate: number | null;
    }>,
  ) {
    const existing = await prisma.addOn.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound("Add-on not found");

    const updated = await prisma.addOn.update({
      where: { id },
      data: input,
    });
    entitlementService.invalidateAllCache();
    await prisma.billingAuditLog.create({
      data: {
        actorId,
        actorRole: "SUPERADMIN",
        action: "ADDON_UPDATED",
        resource: "AddOn",
        resourceId: id,
        newState: input as any,
      },
    });
    return updated;
  },

  // ---- Workspace Entitlement Overrides ----
  async listWorkspaceOverrides(customerId: string) {
    return prisma.entitlementOverride.findMany({
      where: { customerId },
      orderBy: { createdAt: "desc" },
    });
  },

  async setWorkspaceOverride(
    customerId: string,
    actorId: string,
    input: {
      key: string;
      overrideType: "FEATURE" | "LIMIT";
      boolValue?: boolean | null;
      limitValue?: number | null;
      isUnlimited?: boolean;
      reason: string;
      expiresAt?: Date | null;
    },
  ) {
    const override = await prisma.entitlementOverride.upsert({
      where: { customerId_key: { customerId, key: input.key } },
      update: {
        overrideType: input.overrideType,
        boolValue: input.overrideType === "FEATURE" ? Boolean(input.boolValue) : null,
        limitValue: input.overrideType === "LIMIT" && !input.isUnlimited ? (input.limitValue ?? 0) : null,
        isUnlimited: input.overrideType === "LIMIT" ? Boolean(input.isUnlimited) : false,
        reason: input.reason,
        grantedById: actorId,
        expiresAt: input.expiresAt ?? null,
      },
      create: {
        customerId,
        key: input.key,
        overrideType: input.overrideType,
        boolValue: input.overrideType === "FEATURE" ? Boolean(input.boolValue) : null,
        limitValue: input.overrideType === "LIMIT" && !input.isUnlimited ? (input.limitValue ?? 0) : null,
        isUnlimited: input.overrideType === "LIMIT" ? Boolean(input.isUnlimited) : false,
        reason: input.reason,
        grantedById: actorId,
        expiresAt: input.expiresAt ?? null,
      },
    });

    entitlementService.invalidateWorkspaceCache(customerId);
    await prisma.billingAuditLog.create({
      data: {
        customerId,
        actorId,
        actorRole: "SUPERADMIN",
        action: "ENTITLEMENT_OVERRIDE_SET",
        resource: "EntitlementOverride",
        resourceId: override.id,
        reason: input.reason,
        newState: input as any,
      },
    });
    return override;
  },

  async removeWorkspaceOverride(customerId: string, key: string, actorId: string) {
    await prisma.entitlementOverride.deleteMany({
      where: { customerId, key },
    });
    entitlementService.invalidateWorkspaceCache(customerId);
    await prisma.billingAuditLog.create({
      data: {
        customerId,
        actorId,
        actorRole: "SUPERADMIN",
        action: "ENTITLEMENT_OVERRIDE_REMOVED",
        resource: "EntitlementOverride",
        resourceId: key,
      },
    });
    return { removed: true };
  },
};
