import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { fromPaise, toPaise } from "../../utils/money.js";
import { getPaymentGateway } from "./payment-gateway.adapter.js";
import { invoiceService } from "./invoice.service.js";
import { pricingEngineService } from "./pricing-engine.service.js";
import { billingNotificationService } from "./billing-notification.service.js";
import { usageMeteringService } from "./usage-metering.service.js";

export const walletService = {
  async getOrCreateWallet(workspaceId: string) {
    let wallet = await prisma.wallet.findUnique({ where: { customerId: workspaceId } });
    if (!wallet) {
      const customer = await prisma.customerProfile.findUnique({
        where: { id: workspaceId },
        select: { walletBalance: true },
      });
      wallet = await prisma.wallet.create({
        data: {
          customerId: workspaceId,
          currency: "INR",
          balance: customer?.walletBalance ?? 0,
        },
      });
    }
    return wallet;
  },

  async updateWalletSettings(
    workspaceId: string,
    input: {
      minBalanceAlert?: number;
      dailySpendLimit?: number | null;
      monthlySpendLimit?: number | null;
      autoRechargeEnabled?: boolean;
      autoRechargeAmount?: number | null;
      autoRechargeThreshold?: number | null;
    },
  ) {
    await this.getOrCreateWallet(workspaceId);
    return prisma.wallet.update({
      where: { customerId: workspaceId },
      data: input,
    });
  },

  async initiateWalletRecharge(
    workspaceId: string,
    actorId: string,
    input: { amount: number; idempotencyKey?: string },
  ) {
    const quote = await pricingEngineService.calculateWalletRecharge(workspaceId, { amount: input.amount });
    const creditAmount = quote.walletCreditAmount ?? input.amount;

    const gateway = getPaymentGateway();
    return prisma.$transaction(async (tx) => {
      const invoice = await invoiceService.createInvoice(tx, {
        customerId: workspaceId,
        invoiceType: "WALLET_RECHARGE",
        description: `Communication Wallet Recharge`,
        transactionReference: `WLT-RCH-${Date.now().toString().slice(-6)}`,
        paymentStatus: "pending",
        lines: [
          {
            description: "Communication Wallet Top-up (WhatsApp / SMS)",
            itemType: "WALLET_RECHARGE",
            quantity: 1,
            unitPrice: input.amount,
          },
        ],
      });

      const order = await gateway.createPaymentOrder({
        amountPaise: toPaise(invoice.totalAmount),
        currency: invoice.currency,
        receipt: invoice.invoiceNumber,
        notes: { workspaceId, purpose: "WALLET_RECHARGE" },
      });

      const payment = await tx.payment.create({
        data: {
          customerId: workspaceId,
          invoiceId: invoice.id,
          gatewayProvider: order.provider,
          gatewayOrderId: order.gatewayOrderId,
          amount: invoice.totalAmount,
          currency: invoice.currency,
          status: "PENDING",
          idempotencyKey: input.idempotencyKey || null,
          metadata: {
            purpose: "WALLET_RECHARGE",
            baseAmount: creditAmount,
            actorId,
          },
        },
      });

      return { invoice, payment, checkout: order.checkoutPayload, breakdown: quote };
    });
  },

  async resolveUsagePricing(params: {
    channel: string;
    provider?: string;
    countryCode?: string;
    category?: string;
    route?: string;
  }) {
    const now = new Date();
    const candidates = await prisma.usagePricing.findMany({
      where: {
        channel: params.channel.toLowerCase(),
        isActive: true,
        effectiveFrom: { lte: now },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
      },
      orderBy: { effectiveFrom: "desc" },
    });

    const match =
      candidates.find(
        (c) =>
          (!params.provider || c.provider === params.provider) &&
          (!params.countryCode || c.countryCode === params.countryCode) &&
          (!params.category || c.category === params.category) &&
          (!params.route || c.route === params.route),
      ) ||
      candidates.find(
        (c) =>
          (!params.countryCode || c.countryCode === params.countryCode) &&
          (!params.category || c.category === params.category),
      ) ||
      candidates[0] ||
      null;

    return match;
  },

  /**
   * Step 1-6 of outbound WhatsApp/SMS usage billing:
   * Checks wallet balance (or approved postpaid credit), reserves estimated charge atomically with row lock,
   * and creates a pending ProviderCost record.
   */
  async reserveForOutboundMessage(
    workspaceId: string,
    params: {
      channel: "whatsapp" | "sms";
      provider?: string;
      countryCode?: string;
      category?: string;
      route?: string;
      externalMessageId?: string;
      idempotencyKey: string;
      parts?: number;
    },
  ) {
    const [pricing, rechargeTaxRule] = await Promise.all([
      this.resolveUsagePricing(params),
      pricingEngineService.resolveTaxRule(workspaceId, "WALLET_RECHARGE"),
    ]);
    const units = Math.max(1, params.parts || 1);

    const providerCostPerUnit = pricing ? Number(pricing.providerCost) : params.channel === "whatsapp" ? 0.5 : 0.1;
    const markupPerUnit = pricing ? Number(pricing.markupAmount) : 0.1;
    const customerChargePerUnit = pricing ? Number(pricing.customerPrice) : providerCostPerUnit + markupPerUnit;
    const taxRate = pricing ? Number(pricing.taxRate) : 18;

    const charge = pricingEngineService.calculateCommunicationCharge({
      providerCostPerUnit,
      markupPerUnit,
      customerPricePerUnit: customerChargePerUnit,
      units,
      taxRatePercent: taxRate,
      walletTaxedOnRecharge: rechargeTaxRule.rate > 0,
    });

    const providerCostTotal = charge.providerCost;
    const markupTotal = charge.markupAmount;
    const totalCharge = charge.totalCharge;
    const customerCharge = charge.customerCharge;
    const taxAmount = charge.taxAmount;

    // Ensure wallet exists before locking
    await this.getOrCreateWallet(workspaceId);

    const record = await prisma.$transaction(async (tx) => {
      if (params.externalMessageId) {
        const existingPc = await tx.providerCost.findUnique({
          where: { externalMessageId: params.externalMessageId },
        });
        if (existingPc) return existingPc;
      }

      const locked = await tx.$queryRaw<
        Array<{
          id: string;
          balance: string;
          reserved_balance: string;
          min_balance_alert: string;
          is_postpaid_approved: boolean;
          postpaid_credit_limit: string;
        }>
      >`
        SELECT id, balance::text, reserved_balance::text, min_balance_alert::text, is_postpaid_approved, postpaid_credit_limit::text
        FROM wallets
        WHERE customer_id = ${workspaceId}::uuid
        FOR UPDATE
      `;

      const w = locked[0];
      if (!w) throw ApiError.notFound("Workspace wallet not found");

      const balancePaise = toPaise(w.balance);
      const reservedPaise = toPaise(w.reserved_balance);
      const creditLimitPaise = w.is_postpaid_approved ? toPaise(w.postpaid_credit_limit) : 0;
      const availablePaise = balancePaise - reservedPaise + creditLimitPaise;
      const neededPaise = toPaise(totalCharge);

      if (availablePaise < neededPaise) {
        throw ApiError.paymentRequired(
          `Insufficient messaging wallet balance. Required ₹${totalCharge.toFixed(2)}, available ₹${fromPaise(availablePaise).toFixed(2)}. Please recharge your communication wallet.`,
          {
            code: "INSUFFICIENT_WALLET_BALANCE",
            channel: params.channel,
            required: totalCharge,
            available: fromPaise(availablePaise),
          },
          "INSUFFICIENT_WALLET_BALANCE",
        );
      }

      await tx.wallet.update({
        where: { id: w.id },
        data: {
          reservedBalance: fromPaise(reservedPaise + neededPaise),
        },
      });

      const usageRes = await usageMeteringService.recordEvent({
        workspaceId,
        usageType: params.channel === "whatsapp" ? "WHATSAPP_MESSAGE" : "SMS_MESSAGE",
        quantity: units,
        unit: "MESSAGES",
        sourceModule: params.channel,
        sourceRecordId: params.externalMessageId,
        idempotencyKey: params.idempotencyKey,
        pricingVersionId: pricing?.id,
      });

      return tx.providerCost.create({
        data: {
          customerId: workspaceId,
          channel: params.channel,
          provider: params.provider || pricing?.provider || "default",
          externalMessageId: params.externalMessageId || null,
          usageEventId: usageRes.event.id,
          usagePricingId: pricing?.id || null,
          providerCost: providerCostTotal,
          markupAmount: markupTotal,
          customerCharge,
          taxAmount,
          totalCharge,
          reconciliationStatus: "RESERVED",
        },
      });
    });

    return record;
  },

  /**
   * Step 9-12 of outbound usage billing:
   * Reconciles final delivery/billing status from provider webhook.
   * Idempotent: repeated webhooks will not double-deduct or double-refund.
   */
  async reconcileMessageDelivery(
    externalMessageId: string,
    params: {
      status: "DELIVERED" | "FAILED";
      actualProviderCost?: number;
      failureReason?: string;
      refundOnFailure?: boolean;
      idempotencyKey: string;
    },
  ) {
    const pc = await prisma.providerCost.findUnique({
      where: { externalMessageId },
    });
    if (!pc) return null;
    if (pc.reconciliationStatus === "RECONCILED" || pc.reconciliationStatus === "REFUNDED") {
      return { deduplicated: true, providerCost: pc };
    }

    const result = await prisma.$transaction(async (tx) => {
      const fresh = await tx.providerCost.findUnique({ where: { id: pc.id } });
      if (!fresh || fresh.reconciliationStatus === "RECONCILED" || fresh.reconciliationStatus === "REFUNDED") {
        return { deduplicated: true, providerCost: fresh };
      }

      const locked = await tx.$queryRaw<
        Array<{ id: string; balance: string; reserved_balance: string; min_balance_alert: string }>
      >`
        SELECT id, balance::text, reserved_balance::text, min_balance_alert::text
        FROM wallets
        WHERE customer_id = ${fresh.customerId}::uuid
        FOR UPDATE
      `;
      const w = locked[0];
      if (!w) throw ApiError.notFound("Wallet not found during reconciliation");

      const reservedAmountPaise = toPaise(fresh.totalCharge);
      const currentReservedPaise = toPaise(w.reserved_balance);
      const nextReservedPaise = Math.max(0, currentReservedPaise - reservedAmountPaise);
      const currentBalancePaise = toPaise(w.balance);

      const shouldRefund = params.status === "FAILED" && Boolean(params.refundOnFailure);

      if (shouldRefund) {
        await tx.wallet.update({
          where: { id: w.id },
          data: { reservedBalance: fromPaise(nextReservedPaise) },
        });
        const updatedPc = await tx.providerCost.update({
          where: { id: fresh.id },
          data: {
            reconciliationStatus: "REFUNDED",
            failureReason: params.failureReason || "Delivery failed - reservation released",
            reconciledAt: new Date(),
          },
        });
        return { deduplicated: false, providerCost: updatedPc };
      }

      // Deduct final charge from wallet balance and create immutable WalletTransaction
      const nextBalancePaise = currentBalancePaise - reservedAmountPaise;
      const nextBalance = fromPaise(nextBalancePaise);
      const prevBalance = fromPaise(currentBalancePaise);

      await tx.wallet.update({
        where: { id: w.id },
        data: {
          balance: nextBalance,
          reservedBalance: fromPaise(nextReservedPaise),
        },
      });
      await tx.customerProfile.update({
        where: { id: fresh.customerId },
        data: { walletBalance: nextBalance },
      });

      await tx.walletTransaction.create({
        data: {
          customerId: fresh.customerId,
          walletId: w.id,
          type: fresh.channel === "whatsapp" ? "WHATSAPP_DEDUCTION" : "SMS_DEDUCTION",
          amount: fresh.totalCharge,
          previousBalance: prevBalance,
          newBalance: nextBalance,
          reference: externalMessageId,
          description: `${fresh.channel.toUpperCase()} message charge (reconciled)`,
          channel: fresh.channel,
          idempotencyKey: params.idempotencyKey,
        },
      });

      const updatedPc = await tx.providerCost.update({
        where: { id: fresh.id },
        data: {
          ...(params.actualProviderCost !== undefined ? { providerCost: params.actualProviderCost } : {}),
          reconciliationStatus: "RECONCILED",
          failureReason: params.status === "FAILED" ? params.failureReason || "Non-refundable carrier failure" : null,
          reconciledAt: new Date(),
        },
      });

      if (nextBalance <= Number(w.min_balance_alert)) {
        void billingNotificationService.notify({
          customerId: fresh.customerId,
          type: "WALLET_LOW_BALANCE",
          title: "Low messaging wallet balance",
          message: `Your messaging wallet balance is ₹${nextBalance.toFixed(2)}, which is below your alert threshold of ₹${Number(w.min_balance_alert).toFixed(2)}.`,
          dedupeKey: `low-bal:${fresh.customerId}:${new Date().toISOString().slice(0, 10)}`,
        });
      }

      return { deduplicated: false, providerCost: updatedPc };
    });

    return result;
  },

  async manualAdjustmentBySuperadmin(
    workspaceId: string,
    actorId: string,
    input: {
      type: "CREDIT" | "DEBIT" | "REFUND";
      amount: number;
      reason: string;
    },
  ) {
    if (input.amount <= 0) throw ApiError.badRequest("Adjustment amount must be positive");
    await this.getOrCreateWallet(workspaceId);

    return prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string; balance: string }>>`
        SELECT id, balance::text FROM wallets WHERE customer_id = ${workspaceId}::uuid FOR UPDATE
      `;
      const w = locked[0];
      if (!w) throw ApiError.notFound("Wallet not found");

      const prevPaise = toPaise(w.balance);
      const deltaPaise = toPaise(input.amount);
      const isCredit = input.type === "CREDIT" || input.type === "REFUND";
      const nextPaise = isCredit ? prevPaise + deltaPaise : prevPaise - deltaPaise;

      if (nextPaise < 0) {
        throw ApiError.badRequest("Manual debit cannot reduce wallet balance below zero");
      }

      const prevBalance = fromPaise(prevPaise);
      const nextBalance = fromPaise(nextPaise);

      await tx.wallet.update({
        where: { id: w.id },
        data: { balance: nextBalance },
      });
      await tx.customerProfile.update({
        where: { id: workspaceId },
        data: { walletBalance: nextBalance },
      });

      const txn = await tx.walletTransaction.create({
        data: {
          customerId: workspaceId,
          walletId: w.id,
          type: input.type === "REFUND" ? "REFUND" : isCredit ? "MANUAL_CREDIT" : "MANUAL_DEBIT",
          amount: input.amount,
          previousBalance: prevBalance,
          newBalance: nextBalance,
          reference: `ADJ-${Date.now()}`,
          description: input.reason,
          actorId,
        },
      });

      const adjustment = await tx.billingAdjustment.create({
        data: {
          customerId: workspaceId,
          type: input.type,
          amount: input.amount,
          reason: input.reason,
          actorId,
        },
      });

      await tx.billingAuditLog.create({
        data: {
          customerId: workspaceId,
          actorId,
          actorRole: "SUPERADMIN",
          action: `WALLET_${input.type}`,
          resource: "Wallet",
          resourceId: w.id,
          reason: input.reason,
          previousState: { balance: prevBalance },
          newState: { balance: nextBalance },
        },
      });

      return { walletBalance: nextBalance, transaction: txn, adjustment };
    });
  },
};
