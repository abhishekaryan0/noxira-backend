import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { calculateProrationPaise, fromPaise, toPaise } from "../../utils/money.js";
import { entitlementService } from "./entitlement.service.js";
import { getPaymentGateway } from "./payment-gateway.adapter.js";
import { invoiceService } from "./invoice.service.js";
import { pricingEngineService } from "./pricing-engine.service.js";
import { billingNotificationService } from "./billing-notification.service.js";
import type { BillingInterval, SubscriptionStatus } from "@prisma/client";

function addInterval(date: Date, interval: BillingInterval): Date {
  const next = new Date(date);
  if (interval === "ANNUAL") {
    next.setFullYear(next.getFullYear() + 1);
  } else {
    next.setMonth(next.getMonth() + 1);
  }
  return next;
}

export const subscriptionService = {
  async getCurrentWithDetails(workspaceId: string) {
    const [sub, entitlements, history, notifications] = await Promise.all([
      entitlementService.getWorkspaceSubscription(workspaceId),
      entitlementService.getWorkspaceEntitlements(workspaceId),
      prisma.subscriptionHistory.findMany({
        where: { customerId: workspaceId },
        orderBy: { createdAt: "desc" },
        take: 25,
      }),
      billingNotificationService.listForWorkspace(workspaceId, false),
    ]);

    return {
      subscription: sub,
      entitlements,
      history,
      notifications,
    };
  },

  async initiateSubscription(
    workspaceId: string,
    actorId: string,
    input: {
      planKey: string;
      billingInterval: BillingInterval;
      startTrial?: boolean;
      idempotencyKey?: string;
    },
  ) {
    const plan = await prisma.plan.findFirst({
      where: { key: input.planKey, status: "ACTIVE" },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    });
    if (!plan || !plan.versions[0]) {
      throw ApiError.notFound(`Active plan "${input.planKey}" not found`);
    }
    if (plan.isEnterprise) {
      throw ApiError.badRequest(
        "Enterprise plans require custom contract provisioning. Please contact sales.",
      );
    }

    const version = plan.versions[0];
    const unitAmount =
      input.billingInterval === "ANNUAL"
        ? Number(version.annualPrice)
        : Number(version.monthlyPrice);

    const now = new Date();
    const useTrial = Boolean(input.startTrial && plan.trialDays > 0 && !version.trialRequiresPaymentMethod);
    const trialEnd = useTrial ? new Date(now.getTime() + plan.trialDays * 86400_000) : null;
    const periodEnd = useTrial ? trialEnd! : addInterval(now, input.billingInterval);
    const initialStatus: SubscriptionStatus = useTrial ? "TRIAL" : "PAYMENT_PENDING";

    const sub = await prisma.$transaction(async (tx) => {
      // Mark any previous non-operational pending subscriptions as not current
      const existingCurrent = await tx.subscription.findFirst({
        where: { customerId: workspaceId, isCurrent: true },
      });
      if (existingCurrent && ["TRIAL", "ACTIVE", "PAST_DUE", "GRACE_PERIOD"].includes(existingCurrent.status)) {
        throw ApiError.conflict(
          "Workspace already has an active subscription. Use upgrade or downgrade instead.",
        );
      }
      if (existingCurrent) {
        await tx.subscription.update({
          where: { id: existingCurrent.id },
          data: { isCurrent: false },
        });
      }

      const created = await tx.subscription.create({
        data: {
          customerId: workspaceId,
          planId: plan.id,
          planVersionId: version.id,
          status: initialStatus,
          billingInterval: input.billingInterval,
          currency: version.currency,
          unitAmount,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          trialStart: useTrial ? now : null,
          trialEnd,
          isCurrent: true,
        },
      });

      await tx.subscriptionHistory.create({
        data: {
          subscriptionId: created.id,
          customerId: workspaceId,
          eventType: useTrial ? "TRIAL_STARTED" : "SUBSCRIPTION_INITIATED",
          toPlanId: plan.id,
          toPlanVersionId: version.id,
          toStatus: initialStatus,
          actorId,
        },
      });

      return created;
    });

    if (useTrial) {
      entitlementService.invalidateWorkspaceCache(workspaceId);
      await billingNotificationService.notify({
        customerId: workspaceId,
        type: "TRIAL_STARTED",
        title: `${plan.name} trial started`,
        message: `Your ${plan.trialDays}-day free trial of ${plan.name} is now active until ${trialEnd!.toISOString().split("T")[0]}.`,
        dedupeKey: `trial-start:${sub.id}`,
      });
      return { subscription: sub, requiresPayment: false };
    }

    // Create invoice & payment order via payment gateway
    const gateway = getPaymentGateway();
    const result = await prisma.$transaction(async (tx) => {
      const invoice = await invoiceService.createInvoice(tx, {
        customerId: workspaceId,
        invoiceType: "SUBSCRIPTION",
        subscriptionId: sub.id,
        description: `${plan.name} Plan (${input.billingInterval})`,
        transactionReference: `SUB-${sub.id.slice(0, 8).toUpperCase()}`,
        paymentStatus: "pending",
        billingPeriodStart: now,
        billingPeriodEnd: periodEnd,
        lines: [
          {
            description: `${plan.name} Subscription (${input.billingInterval})`,
            itemType: "SUBSCRIPTION",
            quantity: 1,
            unitPrice: unitAmount,
          },
        ],
      });

      const order = await gateway.createPaymentOrder({
        amountPaise: toPaise(invoice.totalAmount),
        currency: invoice.currency,
        receipt: invoice.invoiceNumber,
        notes: { workspaceId, subscriptionId: sub.id, invoiceId: invoice.id },
      });

      const payment = await tx.payment.create({
        data: {
          customerId: workspaceId,
          subscriptionId: sub.id,
          invoiceId: invoice.id,
          gatewayProvider: order.provider,
          gatewayOrderId: order.gatewayOrderId,
          amount: invoice.totalAmount,
          currency: invoice.currency,
          status: "PENDING",
          idempotencyKey: input.idempotencyKey || null,
          metadata: { purpose: "NEW_SUBSCRIPTION", planId: plan.id, planVersionId: version.id },
        },
      });

      return { invoice, payment, checkout: order.checkoutPayload };
    });

    return {
      subscription: sub,
      requiresPayment: true,
      ...result,
    };
  },

  async activateSubscriptionFromVerifiedPayment(
    paymentId: string,
    gatewayPaymentId: string,
    paymentMethod?: string,
  ) {
    const payment = await prisma.payment.findUnique({
      where: { id: paymentId },
    });
    if (!payment) throw ApiError.notFound("Payment record not found");
    if (payment.status === "CAPTURED") {
      return { alreadyProcessed: true, payment };
    }

    const updated = await prisma.$transaction(async (tx) => {
      const fresh = await tx.payment.findUnique({ where: { id: paymentId } });
      if (!fresh || fresh.status === "CAPTURED") {
        return { alreadyProcessed: true, payment: fresh };
      }

      const paidPayment = await tx.payment.update({
        where: { id: paymentId },
        data: {
          status: "CAPTURED",
          gatewayPaymentId,
          paymentMethod: paymentMethod || fresh.paymentMethod || "online",
          paidAt: new Date(),
        },
      });

      if (fresh.invoiceId) {
        await tx.invoice.update({
          where: { id: fresh.invoiceId },
          data: {
            paymentStatus: "paid",
            paidAt: new Date(),
            transactionReference: gatewayPaymentId,
          },
        });
      }

      const meta = (fresh.metadata || {}) as Record<string, any>;

      if (fresh.subscriptionId) {
        const sub = await tx.subscription.findUnique({
          where: { id: fresh.subscriptionId },
          include: { plan: true },
        });
        if (sub) {
          if (meta.purpose === "UPGRADE" && meta.targetPlanId && meta.targetPlanVersionId) {
            await tx.subscription.update({
              where: { id: sub.id },
              data: {
                planId: meta.targetPlanId,
                planVersionId: meta.targetPlanVersionId,
                billingInterval: meta.targetInterval || sub.billingInterval,
                unitAmount: meta.targetUnitAmount ?? sub.unitAmount,
                ...(meta.resetPeriod && meta.newPeriodEnd
                  ? {
                      currentPeriodStart: new Date(),
                      currentPeriodEnd: new Date(meta.newPeriodEnd),
                    }
                  : {}),
                status: "ACTIVE",
                gracePeriodEnd: null,
              },
            });
            await tx.subscriptionHistory.create({
              data: {
                subscriptionId: sub.id,
                customerId: sub.customerId,
                eventType: "PLAN_UPGRADED",
                fromPlanId: sub.planId,
                toPlanId: meta.targetPlanId,
                fromPlanVersionId: sub.planVersionId,
                toPlanVersionId: meta.targetPlanVersionId,
                fromStatus: sub.status,
                toStatus: "ACTIVE",
              },
            });
          } else {
            await tx.subscription.update({
              where: { id: sub.id },
              data: {
                status: "ACTIVE",
                gracePeriodEnd: null,
              },
            });
            await tx.subscriptionHistory.create({
              data: {
                subscriptionId: sub.id,
                customerId: sub.customerId,
                eventType: "SUBSCRIPTION_ACTIVATED",
                toPlanId: sub.planId,
                toPlanVersionId: sub.planVersionId,
                fromStatus: sub.status,
                toStatus: "ACTIVE",
              },
            });
          }
          entitlementService.invalidateWorkspaceCache(sub.customerId);
        }
      }

      // Handle Add-on purchase activation
      if (meta.purpose === "ADDON_PURCHASE" && meta.addOnId) {
        const addOn = await tx.addOn.findUnique({ where: { id: meta.addOnId } });
        if (addOn) {
          const qty = Number(meta.quantity || 1);
          const existingWa = await tx.workspaceAddOn.findFirst({
            where: { customerId: fresh.customerId, addOnId: addOn.id, status: "ACTIVE" },
          });
          if (existingWa && addOn.supportsQuantity) {
            await tx.workspaceAddOn.update({
              where: { id: existingWa.id },
              data: { quantity: existingWa.quantity + qty },
            });
          } else if (!existingWa) {
            await tx.workspaceAddOn.create({
              data: {
                customerId: fresh.customerId,
                subscriptionId: fresh.subscriptionId || null,
                addOnId: addOn.id,
                quantity: qty,
                unitPrice: addOn.price,
                status: "ACTIVE",
              },
            });
          }
          entitlementService.invalidateWorkspaceCache(fresh.customerId);
        }
      }

      // Handle Wallet recharge activation
      if (meta.purpose === "WALLET_RECHARGE") {
        const rechargeAmount = Number(meta.baseAmount || fresh.amount);
        const wallet = await tx.wallet.upsert({
          where: { customerId: fresh.customerId },
          update: {},
          create: { customerId: fresh.customerId, balance: 0 },
        });
        const prev = Number(wallet.balance);
        const next = fromPaise(toPaise(prev) + toPaise(rechargeAmount));
        await tx.wallet.update({
          where: { id: wallet.id },
          data: { balance: next },
        });
        await tx.customerProfile.update({
          where: { id: fresh.customerId },
          data: { walletBalance: next },
        });
        await tx.walletTransaction.create({
          data: {
            customerId: fresh.customerId,
            walletId: wallet.id,
            type: "RECHARGE",
            amount: rechargeAmount,
            previousBalance: prev,
            newBalance: next,
            reference: gatewayPaymentId,
            description: `Wallet recharge via ${paymentMethod || "Gateway"}`,
            paymentMethod: paymentMethod || "Gateway",
            idempotencyKey: `wallet-rch:${gatewayPaymentId}`,
          },
        });
      }

      return { alreadyProcessed: false, payment: paidPayment };
    });

    if (!updated.alreadyProcessed) {
      await billingNotificationService.notify({
        customerId: payment.customerId,
        type: "PAYMENT_SUCCESS",
        title: "Payment verified & processed",
        message: `Payment of ₹${Number(payment.amount).toFixed(2)} (${gatewayPaymentId}) has been confirmed.`,
        dedupeKey: `pay-success:${gatewayPaymentId}`,
      });
    }

    return updated;
  },

  async verifyClientPayment(
    workspaceId: string,
    input: {
      paymentId?: string;
      gatewayOrderId: string;
      gatewayPaymentId: string;
      gatewaySignature: string;
    },
  ) {
    const payment = await prisma.payment.findFirst({
      where: input.paymentId
        ? { id: input.paymentId, customerId: workspaceId }
        : { gatewayOrderId: input.gatewayOrderId, customerId: workspaceId },
    });
    if (!payment) throw ApiError.notFound("Payment record not found for this workspace");

    if (payment.gatewayOrderId && payment.gatewayOrderId !== input.gatewayOrderId) {
      throw ApiError.badRequest("Order ID does not match the pending payment record");
    }

    const gateway = getPaymentGateway(payment.gatewayProvider);
    const valid = gateway.verifyPaymentSignature({
      gatewayOrderId: input.gatewayOrderId,
      gatewayPaymentId: input.gatewayPaymentId,
      gatewaySignature: input.gatewaySignature,
    });

    if (!valid) {
      throw ApiError.badRequest("Invalid payment signature. Payment cannot be verified.");
    }

    let method: string | undefined;
    if (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET) {
      try {
        const snapshot = await gateway.fetchPayment(input.gatewayPaymentId);
        if (snapshot.orderId && snapshot.orderId !== input.gatewayOrderId) {
          throw ApiError.badRequest("Gateway payment order mismatch");
        }
        const expectedPaise = toPaise(Number(payment.amount));
        if (snapshot.amountPaise !== expectedPaise || snapshot.currency !== payment.currency) {
          throw ApiError.badRequest("Paid amount or currency does not match order");
        }
        if (snapshot.status === "failed") {
          throw ApiError.badRequest(snapshot.errorDescription || "Payment failed at Razorpay");
        }
        method = snapshot.method;
      } catch (err) {
        if (err instanceof ApiError) throw err;
        // If Razorpay fetch fails transiently, HMAC signature was already verified timing-safely.
      }
    }

    return this.activateSubscriptionFromVerifiedPayment(payment.id, input.gatewayPaymentId, method);
  },

  async handleGatewayWebhook(params: {
    provider: string;
    eventId: string;
    eventType: string;
    rawBody: string;
    signatureHeader: string;
    payload: Record<string, any>;
  }) {
    const gateway = getPaymentGateway(params.provider);
    const signatureValid = gateway.verifyWebhookSignature(params.rawBody, params.signatureHeader);

    // Idempotent webhook storage
    const existing = await prisma.paymentWebhookEvent.findUnique({
      where: { eventId: params.eventId },
    });
    if (existing && existing.status === "PROCESSED") {
      return { deduplicated: true, status: "PROCESSED" };
    }

    const webhookRecord = await prisma.paymentWebhookEvent.upsert({
      where: { eventId: params.eventId },
      update: {
        retryCount: { increment: 1 },
        signatureValid,
      },
      create: {
        provider: params.provider,
        eventId: params.eventId,
        eventType: params.eventType,
        signatureValid,
        payload: params.payload,
        status: signatureValid ? "RECEIVED" : "REJECTED_INVALID_SIGNATURE",
      },
    });

    if (!signatureValid) {
      throw ApiError.unauthorized("Invalid payment webhook signature");
    }

    try {
      const paymentEntity = params.payload?.payload?.payment?.entity || params.payload?.data || {};
      const orderEntity = params.payload?.payload?.order?.entity || {};
      const refundEntity = params.payload?.payload?.refund?.entity || {};

      const gatewayOrderId = (paymentEntity.order_id || orderEntity.id) as string | undefined;
      const gatewayPaymentId = (paymentEntity.id || refundEntity.payment_id) as string | undefined;

      if (params.eventType === "payment.authorized") {
        if (gatewayOrderId) {
          const payment = await prisma.payment.findFirst({ where: { gatewayOrderId } });
          if (payment && payment.status === "PENDING") {
            await prisma.payment.update({
              where: { id: payment.id },
              data: {
                gatewayPaymentId: gatewayPaymentId || payment.gatewayPaymentId,
                paymentMethod: paymentEntity.method || payment.paymentMethod,
                metadata: {
                  ...((payment.metadata as Record<string, unknown>) || {}),
                  authorizedAt: new Date().toISOString(),
                },
              },
            });
          }
        }
      } else if (
        params.eventType === "payment.captured" ||
        params.eventType === "payment.paid" ||
        params.eventType === "order.paid"
      ) {
        if (gatewayOrderId && gatewayPaymentId) {
          const payment = await prisma.payment.findFirst({
            where: { gatewayOrderId },
          });
          if (payment) {
            await this.activateSubscriptionFromVerifiedPayment(
              payment.id,
              gatewayPaymentId,
              paymentEntity.method,
            );
          }
        }
      } else if (params.eventType === "payment.failed") {
        if (gatewayOrderId) {
          const payment = await prisma.payment.findFirst({
            where: { gatewayOrderId },
          });
          if (payment && payment.status !== "CAPTURED") {
            await prisma.payment.update({
              where: { id: payment.id },
              data: {
                status: "FAILED",
                gatewayPaymentId: gatewayPaymentId || payment.gatewayPaymentId,
                failureReason: paymentEntity.error_description || "Payment failed at gateway",
              },
            });
            await billingNotificationService.notify({
              customerId: payment.customerId,
              type: "PAYMENT_FAILED",
              title: "Payment failed",
              message: `Your payment of ₹${Number(payment.amount).toFixed(2)} failed. Please retry or update your payment method.`,
              dedupeKey: `pay-fail:${params.eventId}`,
            });
          }
        }
      } else if (params.eventType === "refund.created" || params.eventType === "refund.processed") {
        const targetPaymentId = refundEntity.payment_id as string | undefined;
        if (targetPaymentId) {
          const payment = await prisma.payment.findFirst({
            where: { gatewayPaymentId: targetPaymentId },
          });
          if (payment) {
            const refundPaise = Number(refundEntity.amount || 0);
            const totalPaise = toPaise(Number(payment.amount));
            const nextRefundedPaise = Math.min(totalPaise, toPaise(Number(payment.refundedAmount)) + refundPaise);
            const nextStatus = nextRefundedPaise >= totalPaise ? "REFUNDED" : "PARTIALLY_REFUNDED";
            await prisma.payment.update({
              where: { id: payment.id },
              data: {
                refundedAmount: fromPaise(nextRefundedPaise),
                status: nextStatus,
                metadata: {
                  ...((payment.metadata as Record<string, unknown>) || {}),
                  lastRefundId: refundEntity.id,
                  lastRefundStatus: refundEntity.status,
                },
              },
            });
          }
        }
      }

      await prisma.paymentWebhookEvent.update({
        where: { id: webhookRecord.id },
        data: { status: "PROCESSED", processedAt: new Date(), error: null },
      });

      return { deduplicated: false, status: "PROCESSED" };
    } catch (err) {
      await prisma.paymentWebhookEvent.update({
        where: { id: webhookRecord.id },
        data: { status: "FAILED", error: (err as Error).message },
      });
      throw err;
    }
  },

  async upgradeSubscription(
    workspaceId: string,
    actorId: string,
    input: {
      targetPlanKey: string;
      billingInterval?: BillingInterval;
      immediate?: boolean;
      idempotencyKey?: string;
    },
  ) {
    const sub = await entitlementService.getWorkspaceSubscription(workspaceId);
    if (!sub) throw ApiError.notFound("No active subscription found for workspace");

    const quote = await pricingEngineService.calculateUpgradePrice(workspaceId, {
      targetPlanKey: input.targetPlanKey,
      billingInterval: input.billingInterval,
    });
    const meta = (quote.meta || {}) as {
      targetPlanId: string;
      targetPlanVersionId: string;
      targetUnitAmount: number;
      resetPeriod: boolean;
      newPeriodEnd: string;
    };
    const targetInterval = (quote.billingInterval || sub.billingInterval) as BillingInterval;
    const now = new Date();

    // If prorated amount is 0 (e.g. complimentary or same price), upgrade immediately
    if (quote.totalPayablePaise === 0 || sub.isComplimentary) {
      await prisma.$transaction(async (tx) => {
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            planId: meta.targetPlanId,
            planVersionId: meta.targetPlanVersionId,
            billingInterval: targetInterval,
            unitAmount: meta.targetUnitAmount,
            ...(meta.resetPeriod && meta.newPeriodEnd
              ? { currentPeriodStart: now, currentPeriodEnd: new Date(meta.newPeriodEnd) }
              : {}),
            status: "ACTIVE",
            scheduledPlanId: null,
            scheduledPlanVersionId: null,
          },
        });
        await tx.subscriptionHistory.create({
          data: {
            subscriptionId: sub.id,
            customerId: workspaceId,
            eventType: "PLAN_UPGRADED",
            fromPlanId: sub.planId,
            toPlanId: meta.targetPlanId,
            fromPlanVersionId: sub.planVersionId,
            toPlanVersionId: meta.targetPlanVersionId,
            actorId,
          },
        });
      });
      entitlementService.invalidateWorkspaceCache(workspaceId);
      return { upgradedImmediately: true, requiresPayment: false };
    }

    // Create proration invoice & payment order (entitlements apply after verified payment)
    const gateway = getPaymentGateway();
    const result = await prisma.$transaction(async (tx) => {
      const invoice = await invoiceService.createInvoice(tx, {
        customerId: workspaceId,
        invoiceType: "SUBSCRIPTION",
        subscriptionId: sub.id,
        description: quote.title,
        transactionReference: `UPG-${sub.id.slice(0, 8).toUpperCase()}`,
        paymentStatus: "pending",
        billingPeriodStart: now,
        billingPeriodEnd: meta.newPeriodEnd ? new Date(meta.newPeriodEnd) : sub.currentPeriodEnd,
        lines: [
          {
            description: quote.description,
            itemType: "SUBSCRIPTION_UPGRADE",
            quantity: 1,
            unitPrice: quote.unitPrice,
          },
        ],
      });

      const order = await gateway.createPaymentOrder({
        amountPaise: toPaise(invoice.totalAmount),
        currency: invoice.currency,
        receipt: invoice.invoiceNumber,
        notes: { workspaceId, subscriptionId: sub.id, purpose: "UPGRADE" },
      });

      const payment = await tx.payment.create({
        data: {
          customerId: workspaceId,
          subscriptionId: sub.id,
          invoiceId: invoice.id,
          gatewayProvider: order.provider,
          gatewayOrderId: order.gatewayOrderId,
          amount: invoice.totalAmount,
          currency: invoice.currency,
          status: "PENDING",
          idempotencyKey: input.idempotencyKey || null,
          metadata: {
            purpose: "UPGRADE",
            targetPlanId: meta.targetPlanId,
            targetPlanVersionId: meta.targetPlanVersionId,
            targetInterval,
            targetUnitAmount: meta.targetUnitAmount,
            resetPeriod: meta.resetPeriod,
            newPeriodEnd: meta.newPeriodEnd,
          },
        },
      });

      return { invoice, payment, checkout: order.checkoutPayload };
    });

    return { upgradedImmediately: false, requiresPayment: true, ...result };
  },

  async downgradeSubscription(
    workspaceId: string,
    actorId: string,
    input: {
      targetPlanKey: string;
      billingInterval?: BillingInterval;
      confirmed?: boolean;
    },
  ) {
    const sub = await entitlementService.getWorkspaceSubscription(workspaceId);
    if (!sub) throw ApiError.notFound("No active subscription found");

    const targetPlan = await prisma.plan.findFirst({
      where: { key: input.targetPlanKey, status: "ACTIVE" },
      include: {
        versions: {
          where: { isCurrent: true },
          take: 1,
          include: { limits: true },
        },
      },
    });
    if (!targetPlan || !targetPlan.versions[0]) {
      throw ApiError.notFound(`Target plan "${input.targetPlanKey}" not found`);
    }

    const targetVersion = targetPlan.versions[0];
    // Check which current resources exceed the new plan's limits
    const exceedingResources: Array<{ limitKey: string; currentUsage: number; newLimit: number }> = [];
    for (const l of targetVersion.limits) {
      if (l.isUnlimited || l.limitValue === null) continue;
      const used = await entitlementService.getCurrentResourceUsage(workspaceId, l.limitKey);
      if (used > l.limitValue) {
        exceedingResources.push({ limitKey: l.limitKey, currentUsage: used, newLimit: l.limitValue });
      }
    }

    if (exceedingResources.length > 0 && !input.confirmed) {
      return {
        requiresConfirmation: true,
        exceedingResources,
        message:
          "Your current usage exceeds some limits of the target plan. Existing data and channels will NOT be deleted, but creating new resources will be restricted after downgrade.",
      };
    }

    const targetInterval = input.billingInterval || sub.billingInterval;
    const updated = await prisma.$transaction(async (tx) => {
      const s = await tx.subscription.update({
        where: { id: sub.id },
        data: {
          scheduledPlanId: targetPlan.id,
          scheduledPlanVersionId: targetVersion.id,
          scheduledInterval: targetInterval,
        },
      });
      await tx.subscriptionHistory.create({
        data: {
          subscriptionId: sub.id,
          customerId: workspaceId,
          eventType: "PLAN_DOWNGRADE_SCHEDULED",
          fromPlanId: sub.planId,
          toPlanId: targetPlan.id,
          fromPlanVersionId: sub.planVersionId,
          toPlanVersionId: targetVersion.id,
          actorId,
          reason: `Scheduled for renewal on ${sub.currentPeriodEnd.toISOString().split("T")[0]}`,
        },
      });
      return s;
    });

    await billingNotificationService.notify({
      customerId: workspaceId,
      type: "PLAN_DOWNGRADE_SCHEDULED",
      title: "Plan downgrade scheduled",
      message: `Your subscription will switch to ${targetPlan.name} on ${sub.currentPeriodEnd.toISOString().split("T")[0]}.`,
      dedupeKey: `downgrade:${sub.id}:${targetPlan.id}:${sub.currentPeriodEnd.toISOString().slice(0, 10)}`,
    });

    return {
      requiresConfirmation: false,
      scheduled: true,
      effectiveDate: sub.currentPeriodEnd,
      exceedingResources,
      subscription: updated,
    };
  },

  async cancelSubscription(
    workspaceId: string,
    actorId: string,
    input: { immediate?: boolean; reason?: string; isSuperadmin?: boolean },
  ) {
    const sub = await entitlementService.getWorkspaceSubscription(workspaceId);
    if (!sub) throw ApiError.notFound("No active subscription found");

    const immediate = Boolean(input.immediate && input.isSuperadmin);
    const now = new Date();

    const updated = await prisma.$transaction(async (tx) => {
      const s = await tx.subscription.update({
        where: { id: sub.id },
        data: immediate
          ? {
              status: "CANCELLED",
              cancelledAt: now,
              cancellationReason: input.reason || "Cancelled immediately",
              autoRenew: false,
            }
          : {
              cancelAtPeriodEnd: true,
              cancelledAt: now,
              cancellationReason: input.reason || "Cancelled at period end",
              autoRenew: false,
            },
      });

      await tx.subscriptionHistory.create({
        data: {
          subscriptionId: sub.id,
          customerId: workspaceId,
          eventType: immediate ? "SUBSCRIPTION_CANCELLED_IMMEDIATE" : "SUBSCRIPTION_CANCEL_SCHEDULED",
          fromStatus: sub.status,
          toStatus: immediate ? "CANCELLED" : sub.status,
          actorId,
          reason: input.reason,
        },
      });
      return s;
    });

    entitlementService.invalidateWorkspaceCache(workspaceId);
    await billingNotificationService.notify({
      customerId: workspaceId,
      type: "SUBSCRIPTION_CANCELLED",
      title: "Subscription cancelled",
      message: immediate
        ? "Your subscription has been cancelled immediately. Workspace data is preserved."
        : `Your subscription will cancel at the end of the current period (${sub.currentPeriodEnd.toISOString().split("T")[0]}).`,
      dedupeKey: `cancel:${sub.id}:${now.toISOString().slice(0, 10)}`,
    });

    return updated;
  },

  async purchaseAddOn(
    workspaceId: string,
    actorId: string,
    input: { addOnKey: string; quantity?: number; idempotencyKey?: string },
  ) {
    const sub = await entitlementService.getWorkspaceSubscription(workspaceId);
    if (!sub) throw ApiError.badRequest("Active subscription required to purchase add-ons");

    const addOn = await prisma.addOn.findUnique({ where: { key: input.addOnKey } });
    if (!addOn || !addOn.isActive) throw ApiError.notFound("Add-on not found or inactive");

    if (addOn.eligiblePlanKeys.length > 0 && !addOn.eligiblePlanKeys.includes(sub.plan.key)) {
      throw ApiError.badRequest(
        `Add-on "${addOn.name}" is not available on the ${sub.plan.name} plan.`,
      );
    }

    const quantity = addOn.supportsQuantity ? Math.max(1, input.quantity || 1) : 1;
    if (addOn.maxQuantity && quantity > addOn.maxQuantity) {
      throw ApiError.badRequest(`Maximum quantity for "${addOn.name}" is ${addOn.maxQuantity}.`);
    }

    // Prevent purchasing duplicate non-quantity add-ons
    if (!addOn.supportsQuantity) {
      const existing = await prisma.workspaceAddOn.findFirst({
        where: { customerId: workspaceId, addOnId: addOn.id, status: "ACTIVE" },
      });
      if (existing) {
        throw ApiError.conflict(`"${addOn.name}" is already active on your workspace.`);
      }
    }

    const unitPrice = Number(addOn.price);
    const gateway = getPaymentGateway();

    const result = await prisma.$transaction(async (tx) => {
      const invoice = await invoiceService.createInvoice(tx, {
        customerId: workspaceId,
        invoiceType: "ADDON",
        subscriptionId: sub.id,
        description: `Add-on: ${addOn.name} x${quantity}`,
        transactionReference: `ADD-${addOn.key.toUpperCase()}-${Date.now().toString().slice(-6)}`,
        paymentStatus: "pending",
        lines: [
          {
            description: `${addOn.name} (${quantity} unit${quantity > 1 ? "s" : ""})`,
            itemType: "ADDON",
            quantity,
            unitPrice,
            taxRate: addOn.taxRate ? Number(addOn.taxRate) : undefined,
          },
        ],
      });

      const order = await gateway.createPaymentOrder({
        amountPaise: toPaise(invoice.totalAmount),
        currency: invoice.currency,
        receipt: invoice.invoiceNumber,
        notes: { workspaceId, addOnId: addOn.id, purpose: "ADDON_PURCHASE" },
      });

      const payment = await tx.payment.create({
        data: {
          customerId: workspaceId,
          subscriptionId: sub.id,
          invoiceId: invoice.id,
          gatewayProvider: order.provider,
          gatewayOrderId: order.gatewayOrderId,
          amount: invoice.totalAmount,
          currency: invoice.currency,
          status: "PENDING",
          idempotencyKey: input.idempotencyKey || null,
          metadata: {
            purpose: "ADDON_PURCHASE",
            addOnId: addOn.id,
            quantity,
            actorId,
          },
        },
      });

      return { invoice, payment, checkout: order.checkoutPayload };
    });

    return result;
  },

  async superadminAssignPlan(
    workspaceId: string,
    actorId: string,
    input: {
      planKey: string;
      billingInterval: BillingInterval;
      isComplimentary?: boolean;
      trialDays?: number;
      reason: string;
    },
  ) {
    const plan = await prisma.plan.findUnique({
      where: { key: input.planKey },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    });
    if (!plan || !plan.versions[0]) throw ApiError.notFound("Plan not found");

    const version = plan.versions[0];
    const now = new Date();
    const isTrial = Boolean(input.trialDays && input.trialDays > 0);
    const periodEnd = isTrial
      ? new Date(now.getTime() + input.trialDays! * 86400_000)
      : addInterval(now, input.billingInterval);
    const status: SubscriptionStatus = isTrial ? "TRIAL" : "ACTIVE";

    const sub = await prisma.$transaction(async (tx) => {
      const current = await tx.subscription.findFirst({
        where: { customerId: workspaceId, isCurrent: true },
      });
      if (current) {
        await tx.subscription.update({
          where: { id: current.id },
          data: { isCurrent: false },
        });
      }

      const created = await tx.subscription.create({
        data: {
          customerId: workspaceId,
          planId: plan.id,
          planVersionId: version.id,
          status,
          billingInterval: input.billingInterval,
          currency: version.currency,
          unitAmount: input.isComplimentary
            ? 0
            : input.billingInterval === "ANNUAL"
              ? version.annualPrice
              : version.monthlyPrice,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          trialStart: isTrial ? now : null,
          trialEnd: isTrial ? periodEnd : null,
          isComplimentary: Boolean(input.isComplimentary),
          isCurrent: true,
        },
      });

      await tx.subscriptionHistory.create({
        data: {
          subscriptionId: created.id,
          customerId: workspaceId,
          eventType: input.isComplimentary ? "COMPLIMENTARY_GRANTED" : "SUPERADMIN_PLAN_ASSIGNED",
          fromPlanId: current?.planId || null,
          toPlanId: plan.id,
          toPlanVersionId: version.id,
          toStatus: status,
          actorId,
          reason: input.reason,
        },
      });

      await tx.billingAuditLog.create({
        data: {
          customerId: workspaceId,
          actorId,
          actorRole: "SUPERADMIN",
          action: "SUPERADMIN_ASSIGN_PLAN",
          resource: "Subscription",
          resourceId: created.id,
          reason: input.reason,
          newState: { planKey: plan.key, status, isComplimentary: Boolean(input.isComplimentary) },
        },
      });

      return created;
    });

    entitlementService.invalidateWorkspaceCache(workspaceId);
    return sub;
  },

  async superadminSetStatus(
    workspaceId: string,
    actorId: string,
    action: "SUSPEND" | "REACTIVATE",
    reason: string,
  ) {
    const sub = await entitlementService.getWorkspaceSubscription(workspaceId);
    if (!sub) throw ApiError.notFound("Subscription not found");

    const nextStatus: SubscriptionStatus = action === "SUSPEND" ? "SUSPENDED" : "ACTIVE";
    const updated = await prisma.$transaction(async (tx) => {
      const s = await tx.subscription.update({
        where: { id: sub.id },
        data: { status: nextStatus },
      });
      await tx.subscriptionHistory.create({
        data: {
          subscriptionId: sub.id,
          customerId: workspaceId,
          eventType: action === "SUSPEND" ? "SUBSCRIPTION_SUSPENDED" : "SUBSCRIPTION_REACTIVATED",
          fromStatus: sub.status,
          toStatus: nextStatus,
          actorId,
          reason,
        },
      });
      await tx.billingAuditLog.create({
        data: {
          customerId: workspaceId,
          actorId,
          actorRole: "SUPERADMIN",
          action: `SUBSCRIPTION_${action}`,
          resource: "Subscription",
          resourceId: sub.id,
          reason,
          previousState: { status: sub.status },
          newState: { status: nextStatus },
        },
      });
      return s;
    });

    entitlementService.invalidateWorkspaceCache(workspaceId);
    return updated;
  },

  /**
   * Reliable scheduled lifecycle processor (idempotent).
   * Handles trial expiry, grace period expiry, scheduled downgrades, cancellations, and renewals.
   */
  async processLifecycleJobs() {
    const now = new Date();
    const summary = {
      trialsExpired: 0,
      graceExpired: 0,
      cancelledAtPeriodEnd: 0,
      renewed: 0,
    };

    // 1. Trials that ended
    const expiredTrials = await prisma.subscription.findMany({
      where: { isCurrent: true, status: "TRIAL", trialEnd: { lte: now } },
      include: { plan: true },
    });

    for (const sub of expiredTrials) {
      const graceDays = sub.plan.gracePeriodDays ?? 3;
      const graceEnd = new Date(now.getTime() + graceDays * 86400_000);
      await prisma.subscription.update({
        where: { id: sub.id },
        data: {
          status: graceDays > 0 ? "GRACE_PERIOD" : "EXPIRED",
          gracePeriodEnd: graceDays > 0 ? graceEnd : null,
        },
      });
      entitlementService.invalidateWorkspaceCache(sub.customerId);
      await billingNotificationService.notify({
        customerId: sub.customerId,
        type: graceDays > 0 ? "GRACE_PERIOD_STARTED" : "SUBSCRIPTION_EXPIRED",
        title: "Trial period ended",
        message:
          graceDays > 0
            ? `Your trial has ended. You are in a ${graceDays}-day grace period until ${graceEnd.toISOString().split("T")[0]}.`
            : "Your trial has expired. Subscribe to a plan to restore full access.",
        dedupeKey: `trial-end:${sub.id}`,
      });
      summary.trialsExpired++;
    }

    // 2. Grace periods that ended
    const expiredGrace = await prisma.subscription.findMany({
      where: { isCurrent: true, status: "GRACE_PERIOD", gracePeriodEnd: { lte: now } },
    });
    for (const sub of expiredGrace) {
      await prisma.subscription.update({
        where: { id: sub.id },
        data: { status: "EXPIRED" },
      });
      entitlementService.invalidateWorkspaceCache(sub.customerId);
      await billingNotificationService.notify({
        customerId: sub.customerId,
        type: "SUBSCRIPTION_EXPIRED",
        title: "Subscription expired",
        message: "Your grace period has ended and your subscription is now expired. Your data remains safe.",
        dedupeKey: `grace-end:${sub.id}`,
      });
      summary.graceExpired++;
    }

    // 3. Active subscriptions due for renewal or period-end cancellation
    const dueRenewals = await prisma.subscription.findMany({
      where: {
        isCurrent: true,
        status: "ACTIVE",
        currentPeriodEnd: { lte: now },
      },
      include: { plan: true },
    });

    for (const sub of dueRenewals) {
      if (sub.cancelAtPeriodEnd) {
        await prisma.subscription.update({
          where: { id: sub.id },
          data: { status: "CANCELLED" },
        });
        entitlementService.invalidateWorkspaceCache(sub.customerId);
        summary.cancelledAtPeriodEnd++;
        continue;
      }

      const nextPlanId = sub.scheduledPlanId || sub.planId;
      const nextVersionId = sub.scheduledPlanVersionId || sub.planVersionId;
      const nextInterval = sub.scheduledInterval || sub.billingInterval;
      const nextStart = sub.currentPeriodEnd;
      const nextEnd = addInterval(nextStart, nextInterval);

      const nextVersion = await prisma.planVersion.findUnique({ where: { id: nextVersionId } });
      const nextUnitAmount = sub.isComplimentary
        ? 0
        : nextVersion
          ? Number(nextInterval === "ANNUAL" ? nextVersion.annualPrice : nextVersion.monthlyPrice)
          : Number(sub.unitAmount);

      await prisma.$transaction(async (tx) => {
        await tx.subscription.update({
          where: { id: sub.id },
          data: {
            planId: nextPlanId,
            planVersionId: nextVersionId,
            billingInterval: nextInterval,
            unitAmount: nextUnitAmount,
            currentPeriodStart: nextStart,
            currentPeriodEnd: nextEnd,
            scheduledPlanId: null,
            scheduledPlanVersionId: null,
            scheduledInterval: null,
            // If paid plan & not complimentary, mark PAST_DUE until renewal invoice is paid
            status: nextUnitAmount > 0 ? "PAST_DUE" : "ACTIVE",
          },
        });

        if (nextUnitAmount > 0) {
          await invoiceService.createInvoice(tx, {
            customerId: sub.customerId,
            invoiceType: "SUBSCRIPTION",
            subscriptionId: sub.id,
            description: `Subscription Renewal (${nextInterval})`,
            transactionReference: `REN-${sub.id.slice(0, 8).toUpperCase()}-${nextStart.toISOString().slice(0, 10)}`,
            paymentStatus: "pending",
            billingPeriodStart: nextStart,
            billingPeriodEnd: nextEnd,
            dueDate: new Date(nextStart.getTime() + 7 * 86400_000),
            lines: [
              {
                description: `Subscription Renewal (${nextInterval})`,
                itemType: "SUBSCRIPTION",
                quantity: 1,
                unitPrice: nextUnitAmount,
              },
            ],
          });
        }
      });

      entitlementService.invalidateWorkspaceCache(sub.customerId);
      summary.renewed++;
    }

    return summary;
  },

  /**
   * Create a Razorpay order for an existing unpaid/pending invoice.
   */
  async initiateInvoicePayment(workspaceId: string, invoiceId: string) {
    const quote = await pricingEngineService.calculateInvoiceTotal(workspaceId, invoiceId);
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, customerId: workspaceId },
    });
    if (!invoice) throw ApiError.notFound("Invoice not found");

    const totalPaise = quote.totalPayablePaise;

    // Reuse an existing pending Razorpay payment for this invoice if amount matches
    const existingPending = await prisma.payment.findFirst({
      where: {
        customerId: workspaceId,
        invoiceId: invoice.id,
        status: "PENDING",
        gatewayOrderId: { not: null },
      },
      orderBy: { createdAt: "desc" },
    });

    if (
      existingPending &&
      existingPending.gatewayOrderId &&
      !existingPending.gatewayOrderId.startsWith("order_unconfigured_") &&
      toPaise(existingPending.amount) === totalPaise
    ) {
      return {
        invoice,
        payment: existingPending,
        checkout: {
          configured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
          keyId: process.env.RAZORPAY_KEY_ID || null,
          orderId: existingPending.gatewayOrderId,
          amountPaise: totalPaise,
          currency: existingPending.currency,
        },
      };
    }

    const gateway = getPaymentGateway("razorpay");
    const order = await gateway.createPaymentOrder({
      amountPaise: totalPaise,
      currency: invoice.currency || "INR",
      receipt: invoice.invoiceNumber,
      notes: {
        purpose: "INVOICE_PAYMENT",
        workspaceId,
        invoiceId: invoice.id,
      },
    });

    const payment = await prisma.payment.create({
      data: {
        customerId: workspaceId,
        subscriptionId: invoice.subscriptionId,
        invoiceId: invoice.id,
        gatewayProvider: order.provider,
        gatewayOrderId: order.gatewayOrderId,
        amount: quote.totalPayable,
        currency: invoice.currency || "INR",
        status: "PENDING",
        metadata: {
          purpose: "INVOICE_PAYMENT",
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
        },
      },
    });

    return { invoice, payment, checkout: order.checkoutPayload };
  },

  /**
   * Superadmin: Fetch live status from Razorpay and reconcile a pending/failed payment.
   */
  async reconcileAdminPayment(paymentId: string, actorId: string) {
    const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw ApiError.notFound("Payment not found");
    if (!payment.gatewayOrderId) {
      throw ApiError.badRequest("Payment has no Razorpay order ID to reconcile");
    }

    const gateway = getPaymentGateway(payment.gatewayProvider);
    const payments = await gateway.fetchOrderPayments(payment.gatewayOrderId);
    const captured = payments.find((p) => p.status === "captured" || p.status === "authorized");

    if (!captured) {
      return { reconciled: false, status: payment.status, gatewayPayments: payments };
    }

    if (captured.status === "captured") {
      const res = await this.activateSubscriptionFromVerifiedPayment(
        payment.id,
        captured.id,
        captured.method,
      );
      await prisma.auditLog.create({
        data: {
          userId: actorId,
          customerId: payment.customerId,
          action: "PAYMENT_RECONCILED",
          resource: "Payment",
          resourceId: payment.id,
          details: JSON.stringify({ gatewayOrderId: payment.gatewayOrderId, gatewayPaymentId: captured.id }),
        },
      });
      return { reconciled: true, alreadyProcessed: res.alreadyProcessed, gatewayPaymentId: captured.id };
    }

    return {
      reconciled: false,
      status: "AUTHORIZED_NOT_CAPTURED",
      gatewayPaymentId: captured.id,
    };
  },

  /**
   * Superadmin: Issue a full or partial refund via Razorpay SDK and record audit log.
   */
  async refundAdminPayment(
    paymentId: string,
    amountRupees: number | undefined,
    reason: string | undefined,
    actorId: string,
  ) {
    const payment = await prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw ApiError.notFound("Payment not found");
    if (!payment.gatewayPaymentId) {
      throw ApiError.badRequest("Cannot refund a payment without a captured gateway payment ID");
    }
    if (payment.status !== "CAPTURED" && payment.status !== "PARTIALLY_REFUNDED") {
      throw ApiError.badRequest(`Payment in status ${payment.status} cannot be refunded`);
    }

    const calc = pricingEngineService.calculateRefundAmount({
      originalAmount: Number(payment.amount),
      alreadyRefunded: Number(payment.refundedAmount),
      requestedAmount: amountRupees,
    });

    const gateway = getPaymentGateway(payment.gatewayProvider);
    const refundRes = await gateway.refundPayment(payment.gatewayPaymentId, calc.refundPaise, reason);

    const nextRefundedPaise = toPaise(Number(payment.refundedAmount)) + calc.refundPaise;
    const nextStatus = calc.isFullRefund ? "REFUNDED" : "PARTIALLY_REFUNDED";

    const updated = await prisma.$transaction(async (tx) => {
      const p = await tx.payment.update({
        where: { id: payment.id },
        data: {
          refundedAmount: fromPaise(nextRefundedPaise),
          status: nextStatus,
          metadata: {
            ...((payment.metadata as Record<string, unknown>) || {}),
            lastRefundId: refundRes.refundId,
            lastRefundReason: reason || null,
            lastRefundStatus: refundRes.status,
          },
        },
      });

      await tx.billingAdjustment.create({
        data: {
          customerId: payment.customerId,
          invoiceId: payment.invoiceId,
          type: "REFUND",
          amount: calc.refundAmount,
          reason: reason || `Razorpay refund ${refundRes.refundId}`,
          actorId,
        },
      });

      await tx.auditLog.create({
        data: {
          userId: actorId,
          customerId: payment.customerId,
          action: "PAYMENT_REFUNDED",
          resource: "Payment",
          resourceId: payment.id,
          details: JSON.stringify({
            refundId: refundRes.refundId,
            refundAmount: calc.refundAmount,
            reason: reason || null,
          }),
        },
      });

      return p;
    });

    return { payment: updated, refund: refundRes };
  },
};
