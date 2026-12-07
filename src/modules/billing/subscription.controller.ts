import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../../config/prisma.js";
import { resolveTenantCustomerId } from "../../middleware/auth.middleware.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/api-response.js";
import { planAdminService } from "./plan-admin.service.js";
import { subscriptionService } from "./subscription.service.js";
import { entitlementService } from "./entitlement.service.js";
import { usageMeteringService } from "./usage-metering.service.js";
import { walletService } from "./wallet.service.js";
import { invoiceService } from "./invoice.service.js";
import { revenueAnalyticsService } from "./revenue-analytics.service.js";
import { billingNotificationService } from "./billing-notification.service.js";
import { runBillingLifecycleTick } from "./billing.jobs.js";
import { superadminOpsService } from "./superadmin-ops.service.js";

export const subscriptionController = {
  // ---- Public ----
  async listPublicPlans(_req: Request, res: Response, next: NextFunction) {
    try {
      const plans = await planAdminService.listPublicPlans();
      return sendSuccess(res, plans, "Public plans retrieved");
    } catch (err) {
      next(err);
    }
  },

  async listPublicAddOns(_req: Request, res: Response, next: NextFunction) {
    try {
      const addOns = await planAdminService.listAddOns(true);
      return sendSuccess(res, addOns, "Active add-ons retrieved");
    } catch (err) {
      next(err);
    }
  },

  // ---- Payment Gateway Webhooks (no user auth, verified by HMAC signature) ----
  async handlePaymentWebhook(req: Request, res: Response, next: NextFunction) {
    try {
      const provider = (String(req.params.provider) || "razorpay").toLowerCase();
      const signatureHeader =
        (req.headers["x-razorpay-signature"] as string) ||
        (req.headers["x-webhook-signature"] as string) ||
        "";
      const payload = (req.body || {}) as Record<string, any>;
      const eventId =
        (req.headers["x-razorpay-event-id"] as string) ||
        payload.event_id ||
        payload.id ||
        `evt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const eventType = String(payload.event || payload.eventType || "payment.captured");
      const rawBody = (req as any).rawBody || JSON.stringify(payload);

      const result = await subscriptionService.handleGatewayWebhook({
        provider,
        eventId,
        eventType,
        rawBody,
        signatureHeader,
        payload,
      });

      return sendSuccess(res, result, "Webhook processed");
    } catch (err) {
      next(err);
    }
  },

  // ---- Customer Workspace Billing & Subscription ----
  async getWorkspaceOverview(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.query.customerId as string | undefined);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");

      const [details, wallet, usage, recentTransactions, outstandingInvoices] = await Promise.all([
        subscriptionService.getCurrentWithDetails(customerId),
        walletService.getOrCreateWallet(customerId),
        usageMeteringService.getUsageDashboard(customerId),
        prisma.walletTransaction.findMany({
          where: { customerId },
          orderBy: { createdAt: "desc" },
          take: 10,
        }),
        prisma.invoice.findMany({
          where: { customerId, paymentStatus: { not: "paid" } },
          orderBy: { createdAt: "desc" },
          take: 10,
        }),
      ]);

      return sendSuccess(
        res,
        {
          ...details,
          wallet,
          usage,
          recentTransactions,
          outstandingInvoices,
        },
        "Billing overview retrieved",
      );
    } catch (err) {
      next(err);
    }
  },

  async getEntitlements(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.query.customerId as string | undefined);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");
      const entitlements = await entitlementService.getEffectiveEntitlementsPayload(customerId);
      return sendSuccess(res, entitlements, "Workspace entitlements retrieved");
    } catch (err) {
      next(err);
    }
  },

  async initiateSubscription(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");

      const input = z
        .object({
          planKey: z.string().min(1),
          billingInterval: z.enum(["MONTHLY", "ANNUAL"]).default("MONTHLY"),
          startTrial: z.boolean().optional(),
          idempotencyKey: z.string().optional(),
        })
        .parse(req.body);

      const result = await subscriptionService.initiateSubscription(customerId, req.user!.id, input);
      return sendSuccess(res, result, "Subscription initiated", 201);
    } catch (err) {
      next(err);
    }
  },

  async verifyPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");

      const input = z
        .object({
          paymentId: z.string().uuid(),
          gatewayOrderId: z.string().min(1),
          gatewayPaymentId: z.string().min(1),
          gatewaySignature: z.string().min(1),
        })
        .parse(req.body);

      const result = await subscriptionService.verifyClientPayment(customerId, input);
      return sendSuccess(res, result, "Payment verified");
    } catch (err) {
      next(err);
    }
  },

  async upgradeSubscription(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");

      const input = z
        .object({
          targetPlanKey: z.string().min(1),
          billingInterval: z.enum(["MONTHLY", "ANNUAL"]).optional(),
          immediate: z.boolean().default(true),
          idempotencyKey: z.string().optional(),
        })
        .parse(req.body);

      const result = await subscriptionService.upgradeSubscription(customerId, req.user!.id, input);
      return sendSuccess(res, result, "Upgrade processed");
    } catch (err) {
      next(err);
    }
  },

  async downgradeSubscription(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");

      const input = z
        .object({
          targetPlanKey: z.string().min(1),
          billingInterval: z.enum(["MONTHLY", "ANNUAL"]).optional(),
          confirmed: z.boolean().optional(),
        })
        .parse(req.body);

      const result = await subscriptionService.downgradeSubscription(customerId, req.user!.id, input);
      return sendSuccess(res, result, "Downgrade processed");
    } catch (err) {
      next(err);
    }
  },

  async cancelSubscription(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");

      const input = z
        .object({
          immediate: z.boolean().optional(),
          reason: z.string().max(500).optional(),
        })
        .parse(req.body || {});

      const isSuperadmin = req.user!.workspaceRole === "SUPERADMIN";
      const result = await subscriptionService.cancelSubscription(customerId, req.user!.id, {
        ...input,
        isSuperadmin,
      });
      return sendSuccess(res, result, "Subscription cancellation recorded");
    } catch (err) {
      next(err);
    }
  },

  async purchaseAddOn(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");

      const input = z
        .object({
          addOnKey: z.string().min(1),
          quantity: z.coerce.number().int().min(1).max(100).optional(),
          idempotencyKey: z.string().optional(),
        })
        .parse(req.body);

      const result = await subscriptionService.purchaseAddOn(customerId, req.user!.id, input);
      return sendSuccess(res, result, "Add-on purchase initiated", 201);
    } catch (err) {
      next(err);
    }
  },

  async getUsageDashboard(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.query.customerId as string | undefined);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");

      const from = typeof req.query.from === "string" ? new Date(req.query.from) : undefined;
      const to = typeof req.query.to === "string" ? new Date(req.query.to) : undefined;
      const usage = await usageMeteringService.getUsageDashboard(customerId, from, to);
      return sendSuccess(res, usage, "Usage dashboard retrieved");
    } catch (err) {
      next(err);
    }
  },

  async getWallet(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.query.customerId as string | undefined);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");
      const wallet = await walletService.getOrCreateWallet(customerId);
      return sendSuccess(res, wallet, "Wallet retrieved");
    } catch (err) {
      next(err);
    }
  },

  async updateWalletSettings(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");
      const input = z
        .object({
          minBalanceAlert: z.coerce.number().min(0).optional(),
          dailySpendLimit: z.coerce.number().min(0).nullable().optional(),
          monthlySpendLimit: z.coerce.number().min(0).nullable().optional(),
          autoRechargeEnabled: z.boolean().optional(),
          autoRechargeAmount: z.coerce.number().min(100).nullable().optional(),
          autoRechargeThreshold: z.coerce.number().min(0).nullable().optional(),
        })
        .parse(req.body);
      const updated = await walletService.updateWalletSettings(customerId, input);
      return sendSuccess(res, updated, "Wallet settings updated");
    } catch (err) {
      next(err);
    }
  },

  async initiateWalletRecharge(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");
      const input = z
        .object({
          amount: z.coerce.number().min(100).max(1000000),
          idempotencyKey: z.string().optional(),
        })
        .parse(req.body);
      const result = await walletService.initiateWalletRecharge(customerId, req.user!.id, input);
      return sendSuccess(res, result, "Wallet recharge initiated", 201);
    } catch (err) {
      next(err);
    }
  },

  async downloadInvoicePdf(req: Request, res: Response, next: NextFunction) {
    try {
      const isSuperadmin = req.user!.workspaceRole === "SUPERADMIN";
      const customerId = isSuperadmin ? undefined : req.user!.customerId;
      if (!isSuperadmin && !customerId) throw ApiError.forbidden("Workspace context required");

      const invoice = await invoiceService.getInvoiceDetail(String(req.params.id), customerId);
      const pdfBuffer = invoiceService.generateInvoicePdfBuffer(invoice);

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${invoice.invoiceNumber}.pdf"`);
      return res.send(pdfBuffer);
    } catch (err) {
      next(err);
    }
  },

  async listPaymentMethods(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.query.customerId as string | undefined);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");
      const methods = await prisma.paymentMethod.findMany({
        where: { customerId },
        orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
      });
      return sendSuccess(res, methods, "Payment methods retrieved");
    } catch (err) {
      next(err);
    }
  },

  async upsertBillingAddress(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req, req.body?.customerId);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");
      const input = z
        .object({
          legalName: z.string().min(2),
          gstin: z.string().optional(),
          addressLine1: z.string().min(2),
          addressLine2: z.string().optional(),
          city: z.string().min(2),
          state: z.string().min(2),
          stateCode: z.string().optional(),
          postalCode: z.string().min(4),
          country: z.string().default("IN"),
          email: z.string().email().optional(),
          phone: z.string().optional(),
        })
        .parse(req.body);

      const address = await prisma.billingAddress.upsert({
        where: { customerId },
        update: input,
        create: { customerId, ...input },
      });
      return sendSuccess(res, address, "Billing address saved");
    } catch (err) {
      next(err);
    }
  },

  async markNotificationRead(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("Workspace customerId is required");
      await billingNotificationService.markRead(customerId, String(req.params.id));
      return sendSuccess(res, { read: true }, "Notification marked as read");
    } catch (err) {
      next(err);
    }
  },

  // ---- Superadmin Plan & Billing Management ----
  async adminListPlans(_req: Request, res: Response, next: NextFunction) {
    try {
      const plans = await planAdminService.listAllPlans(true);
      return sendSuccess(res, plans, "All plans retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminGetPlanDetail(req: Request, res: Response, next: NextFunction) {
    try {
      const plan = await planAdminService.getPlanDetail(String(req.params.id));
      return sendSuccess(res, plan, "Plan detail retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminCreatePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          key: z.string().min(2),
          name: z.string().min(2),
          description: z.string().optional(),
          status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]).optional(),
          visibility: z.enum(["PUBLIC", "PRIVATE"]).optional(),
          isFeatured: z.boolean().optional(),
          isEnterprise: z.boolean().optional(),
          displayOrder: z.coerce.number().int().optional(),
          currency: z.string().optional(),
          trialDays: z.coerce.number().int().min(0).optional(),
          gracePeriodDays: z.coerce.number().int().min(0).optional(),
          versionData: z.object({
            monthlyPrice: z.coerce.number().min(0),
            annualPrice: z.coerce.number().min(0),
            currency: z.string().optional(),
            billingInterval: z.enum(["MONTHLY", "ANNUAL", "CUSTOM"]).optional(),
            overagePolicy: z.enum(["BLOCK", "ALLOW_WITH_OVERAGE", "NOTIFY_ONLY"]).optional(),
            additionalSeatPrice: z.coerce.number().min(0).nullable().optional(),
            additionalChannelPrice: z.coerce.number().min(0).nullable().optional(),
            usageResetPolicy: z.string().optional(),
            upgradePolicy: z.string().optional(),
            downgradePolicy: z.string().optional(),
            trialRequiresPaymentMethod: z.boolean().optional(),
            addOnEligible: z.boolean().optional(),
            features: z.array(z.object({ featureKey: z.string(), enabled: z.boolean() })),
            limits: z.array(
              z.object({
                limitKey: z.string(),
                limitValue: z.coerce.number().int().min(0).nullable(),
                isUnlimited: z.boolean().optional(),
                resetPeriod: z.string().nullable().optional(),
              }),
            ),
          }),
        })
        .parse(req.body);

      const plan = await planAdminService.createPlan(req.user!.id, input);
      return sendSuccess(res, plan, "Plan created", 201);
    } catch (err) {
      next(err);
    }
  },

  async adminUpdatePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const plan = await planAdminService.updatePlanCreatingVersion(String(req.params.id), req.user!.id, req.body);
      return sendSuccess(res, plan, "Plan updated (new immutable version created if pricing/limits changed)");
    } catch (err) {
      next(err);
    }
  },

  async adminDuplicatePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z.object({ key: z.string().min(2), name: z.string().min(2) }).parse(req.body);
      const plan = await planAdminService.duplicatePlan(String(req.params.id), req.user!.id, input.key, input.name);
      return sendSuccess(res, plan, "Plan duplicated", 201);
    } catch (err) {
      next(err);
    }
  },

  async adminSetPlanStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z.object({ status: z.enum(["DRAFT", "ACTIVE", "ARCHIVED"]) }).parse(req.body);
      const plan = await planAdminService.setPlanStatus(String(req.params.id), req.user!.id, input.status);
      return sendSuccess(res, plan, "Plan status updated");
    } catch (err) {
      next(err);
    }
  },

  async adminDeletePlan(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await planAdminService.deletePlanIfUnused(String(req.params.id), req.user!.id);
      return sendSuccess(res, result, "Plan deleted");
    } catch (err) {
      next(err);
    }
  },

  async adminMigratePlanVersion(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          targetVersionId: z.string().uuid(),
          subscriptionIds: z.array(z.string().uuid()).optional(),
        })
        .parse(req.body);
      const result = await planAdminService.migrateSubscriptionsToVersion(
        String(req.params.id),
        input.targetVersionId,
        req.user!.id,
        input.subscriptionIds,
      );
      return sendSuccess(res, result, "Subscriptions migrated");
    } catch (err) {
      next(err);
    }
  },

  async adminListAddOns(_req: Request, res: Response, next: NextFunction) {
    try {
      const items = await planAdminService.listAddOns(false);
      return sendSuccess(res, items, "Add-ons retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminCreateAddOn(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          key: z.string().min(2),
          name: z.string().min(2),
          description: z.string().optional(),
          pricingModel: z.enum(["FLAT", "PER_UNIT", "TIERED"]).optional(),
          price: z.coerce.number().min(0),
          billingInterval: z.enum(["MONTHLY", "ANNUAL", "CUSTOM"]).optional(),
          supportsQuantity: z.boolean().optional(),
          maxQuantity: z.coerce.number().int().positive().nullable().optional(),
          eligiblePlanKeys: z.array(z.string()).optional(),
          entitlementType: z.enum(["FEATURE", "LIMIT"]),
          entitlementKey: z.string().min(2),
          entitlementValue: z.coerce.number().int().nullable().optional(),
          taxRate: z.coerce.number().min(0).max(100).nullable().optional(),
        })
        .parse(req.body);
      const created = await planAdminService.createAddOn(req.user!.id, input);
      return sendSuccess(res, created, "Add-on created", 201);
    } catch (err) {
      next(err);
    }
  },

  async adminUpdateAddOn(req: Request, res: Response, next: NextFunction) {
    try {
      const updated = await planAdminService.updateAddOn(String(req.params.id), req.user!.id, req.body);
      return sendSuccess(res, updated, "Add-on updated");
    } catch (err) {
      next(err);
    }
  },

  async adminOverview(_req: Request, res: Response, next: NextFunction) {
    try {
      const data = await revenueAnalyticsService.getSuperadminOverview();
      return sendSuccess(res, data, "Superadmin billing overview retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminCustomerSubscriptions(_req: Request, res: Response, next: NextFunction) {
    try {
      const items = await revenueAnalyticsService.listCustomerSubscriptions();
      return sendSuccess(res, items, "Customer subscriptions retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminProviderCosts(_req: Request, res: Response, next: NextFunction) {
    try {
      const items = await revenueAnalyticsService.getProviderCostReport();
      return sendSuccess(res, items, "Provider costs retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminAssignCustomerPlan(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          planKey: z.string().min(1),
          billingInterval: z.enum(["MONTHLY", "ANNUAL", "CUSTOM"]).default("MONTHLY"),
          isComplimentary: z.boolean().optional(),
          trialDays: z.coerce.number().int().min(0).optional(),
          reason: z.string().min(3),
        })
        .parse(req.body);
      const sub = await subscriptionService.superadminAssignPlan(String(req.params.customerId), req.user!.id, input);
      return sendSuccess(res, sub, "Customer plan updated");
    } catch (err) {
      next(err);
    }
  },

  async adminSetCustomerSubscriptionStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          action: z.enum(["SUSPEND", "REACTIVATE"]),
          reason: z.string().min(3),
        })
        .parse(req.body);
      const sub = await subscriptionService.superadminSetStatus(
        String(req.params.customerId),
        req.user!.id,
        input.action,
        input.reason,
      );
      return sendSuccess(res, sub, `Subscription ${input.action.toLowerCase()}ed`);
    } catch (err) {
      next(err);
    }
  },

  async adminListCustomerOverrides(req: Request, res: Response, next: NextFunction) {
    try {
      const items = await planAdminService.listWorkspaceOverrides(String(req.params.customerId));
      return sendSuccess(res, items, "Overrides retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminSetCustomerOverride(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          key: z.string().min(2),
          overrideType: z.enum(["FEATURE", "LIMIT"]),
          boolValue: z.boolean().nullable().optional(),
          limitValue: z.coerce.number().int().min(0).nullable().optional(),
          isUnlimited: z.boolean().optional(),
          reason: z.string().min(3),
        })
        .parse(req.body);
      const ov = await planAdminService.setWorkspaceOverride(String(req.params.customerId), req.user!.id, input);
      return sendSuccess(res, ov, "Entitlement override saved");
    } catch (err) {
      next(err);
    }
  },

  async adminRemoveCustomerOverride(req: Request, res: Response, next: NextFunction) {
    try {
      const resData = await planAdminService.removeWorkspaceOverride(
        String(req.params.customerId),
        String(req.params.key),
        req.user!.id,
      );
      return sendSuccess(res, resData, "Entitlement override removed");
    } catch (err) {
      next(err);
    }
  },

  async adminWalletAdjustment(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          type: z.enum(["CREDIT", "DEBIT", "REFUND"]),
          amount: z.coerce.number().positive(),
          reason: z.string().min(3),
        })
        .parse(req.body);
      const result = await walletService.manualAdjustmentBySuperadmin(String(req.params.customerId), req.user!.id, input);
      return sendSuccess(res, result, "Wallet adjustment recorded");
    } catch (err) {
      next(err);
    }
  },

  async adminListTaxConfigs(_req: Request, res: Response, next: NextFunction) {
    try {
      const items = await prisma.taxConfiguration.findMany({ orderBy: { createdAt: "asc" } });
      return sendSuccess(res, items, "Tax configurations retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminListUsagePricing(_req: Request, res: Response, next: NextFunction) {
    try {
      const items = await prisma.usagePricing.findMany({
        orderBy: [{ channel: "asc" }, { countryCode: "asc" }, { category: "asc" }],
      });
      return sendSuccess(res, items, "Usage pricing rules retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminCreateUsagePricing(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          channel: z.string().min(2),
          provider: z.string().min(2),
          countryCode: z.string().default("IN"),
          category: z.string().min(2),
          route: z.string().default("default"),
          providerCost: z.coerce.number().min(0),
          customerPrice: z.coerce.number().min(0),
          taxRate: z.coerce.number().min(0).max(100).default(18),
        })
        .parse(req.body);

      const markupAmount = Number((input.customerPrice - input.providerCost).toFixed(4));
      const created = await prisma.usagePricing.create({
        data: {
          channel: input.channel.toLowerCase(),
          provider: input.provider.toLowerCase(),
          countryCode: input.countryCode.toUpperCase(),
          category: input.category.toLowerCase(),
          route: input.route.toLowerCase(),
          providerCost: input.providerCost,
          markupAmount,
          customerPrice: input.customerPrice,
          taxRate: input.taxRate,
        },
      });
      return sendSuccess(res, created, "Usage pricing rule created", 201);
    } catch (err) {
      next(err);
    }
  },

  async adminUpdateUsagePricing(req: Request, res: Response, next: NextFunction) {
    try {
      const id = String(req.params.id);
      const existing = await prisma.usagePricing.findUnique({ where: { id } });
      if (!existing) throw ApiError.notFound("Usage pricing rule not found");

      const input = z
        .object({
          providerCost: z.coerce.number().min(0).optional(),
          customerPrice: z.coerce.number().min(0).optional(),
          taxRate: z.coerce.number().min(0).max(100).optional(),
          isActive: z.boolean().optional(),
        })
        .parse(req.body);

      const nextProviderCost = input.providerCost ?? Number(existing.providerCost);
      const nextCustomerPrice = input.customerPrice ?? Number(existing.customerPrice);
      const markupAmount = Number((nextCustomerPrice - nextProviderCost).toFixed(4));

      const updated = await prisma.usagePricing.update({
        where: { id },
        data: {
          ...input,
          markupAmount,
        },
      });
      return sendSuccess(res, updated, "Usage pricing rule updated");
    } catch (err) {
      next(err);
    }
  },

  async adminRunLifecycleJobs(_req: Request, res: Response, next: NextFunction) {
    try {
      const result = await runBillingLifecycleTick();
      return sendSuccess(res, result, "Lifecycle jobs executed");
    } catch (err) {
      next(err);
    }
  },

  async adminDashboardMetrics(req: Request, res: Response, next: NextFunction) {
    try {
      const from = typeof req.query.from === "string" && req.query.from ? new Date(req.query.from) : undefined;
      const to = typeof req.query.to === "string" && req.query.to ? new Date(req.query.to) : undefined;
      const data = await superadminOpsService.getDashboardMetrics(from, to);
      return sendSuccess(res, data, "Superadmin dashboard metrics retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminCustomerDetail(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await superadminOpsService.getCustomerFullDetail(String(req.params.customerId));
      return sendSuccess(res, data, "Customer full detail retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminExtendTrial(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          extraDays: z.coerce.number().int().min(1).max(90),
          reason: z.string().min(3),
        })
        .parse(req.body);
      const sub = await superadminOpsService.extendCustomerTrial(
        String(req.params.customerId),
        req.user!.id,
        input.extraDays,
        input.reason,
      );
      return sendSuccess(res, sub, "Trial extended");
    } catch (err) {
      next(err);
    }
  },

  async adminPaymentsAndInvoices(req: Request, res: Response, next: NextFunction) {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      const data = await superadminOpsService.listPaymentsAndInvoices(status);
      return sendSuccess(res, data, "Payments and invoices retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminAuditLogs(req: Request, res: Response, next: NextFunction) {
    try {
      const action = typeof req.query.action === "string" ? req.query.action : undefined;
      const customerId = typeof req.query.customerId === "string" ? req.query.customerId : undefined;
      const logs = await superadminOpsService.listAuditLogs({ action, customerId });
      return sendSuccess(res, logs, "Audit logs retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminGetPlatformSettings(_req: Request, res: Response, next: NextFunction) {
    try {
      const settings = await superadminOpsService.getPlatformSettings();
      return sendSuccess(res, settings, "Platform settings retrieved");
    } catch (err) {
      next(err);
    }
  },

  async adminUpdatePlatformSettings(req: Request, res: Response, next: NextFunction) {
    try {
      const settings = await superadminOpsService.updatePlatformSettings(req.user!.id, req.body || {});
      return sendSuccess(res, settings, "Platform settings saved to database");
    } catch (err) {
      next(err);
    }
  },

  async adminReconcilePayment(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await subscriptionService.reconcileAdminPayment(
        String(req.params.paymentId),
        req.user!.id,
      );
      return sendSuccess(res, result, "Payment reconciliation checked");
    } catch (err) {
      next(err);
    }
  },

  async adminRefundPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          amount: z.coerce.number().positive().optional(),
          reason: z.string().max(300).optional(),
        })
        .parse(req.body || {});
      const result = await subscriptionService.refundAdminPayment(
        String(req.params.paymentId),
        input.amount,
        input.reason,
        req.user!.id,
      );
      return sendSuccess(res, result, "Refund processed successfully");
    } catch (err) {
      next(err);
    }
  },
};
