import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { calculateProrationPaise, fromPaise, toPaise } from "../../utils/money.js";
import type { BillingInterval } from "@prisma/client";

const NOXIRA_HOME_STATE = (process.env.NOXIRA_HOME_STATE || "Karnataka").toLowerCase();

export interface TaxRuleContext {
  taxName: string;
  taxType: string;
  rate: number;
  isInclusive: boolean;
  isIntraState: boolean;
  placeOfSupply: string;
}

export interface TaxCalculationResult {
  taxablePaise: number;
  taxPaise: number;
  totalPaise: number;
  taxableAmount: number;
  taxAmount: number;
  totalAmount: number;
  taxName: string;
  taxType: string;
  taxRate: number;
  isInclusive: boolean;
  breakdown: Record<string, unknown>;
}

export interface CheckoutQuote {
  purpose: "SUBSCRIPTION" | "PLAN_UPGRADE" | "ADDON_PURCHASE" | "WALLET_RECHARGE" | "INVOICE_PAYMENT";
  title: string;
  description: string;
  quantity: number;
  unitPrice: number;
  subtotal: number;
  discount: number;
  taxableAmount: number;
  taxName: string;
  taxType: string;
  taxRate: number;
  taxAmount: number;
  isTaxInclusive: boolean;
  totalPayable: number;
  totalPayablePaise: number;
  currency: string;
  isRecurring: boolean;
  billingInterval?: string;
  walletCreditAmount?: number;
  requiresPayment: boolean;
  policyNote?: string;
  meta?: Record<string, unknown>;
}

function addBillingPeriod(start: Date, interval: BillingInterval): Date {
  const end = new Date(start);
  if (interval === "ANNUAL") {
    end.setFullYear(end.getFullYear() + 1);
  } else {
    end.setMonth(end.getMonth() + 1);
  }
  return end;
}

export const pricingEngineService = {
  async resolveTaxRule(workspaceId: string, appliesTo = "ALL"): Promise<TaxRuleContext> {
    const [billingAddr, customer, taxConfigs] = await Promise.all([
      prisma.billingAddress.findUnique({ where: { customerId: workspaceId } }),
      prisma.customerProfile.findUnique({ where: { id: workspaceId } }),
      prisma.taxConfiguration.findMany({
        where: { isActive: true },
        orderBy: [{ isDefault: "desc" }, { createdAt: "asc" }],
      }),
    ]);

    const country = billingAddr?.country || "IN";
    const customerState = (billingAddr?.state || customer?.state || "").toLowerCase();

    const matched =
      taxConfigs.find((t) => t.countryCode === country && t.appliesTo === appliesTo) ||
      taxConfigs.find((t) => t.countryCode === country && t.appliesTo === "ALL") ||
      taxConfigs.find((t) => t.isDefault) ||
      null;

    const rate = matched ? Number(matched.rate) : 0;
    const taxType = matched?.taxType || "GST";
    const taxName = matched?.name || (rate > 0 ? `${taxType} (${rate}%)` : "No Tax");
    const isInclusive = matched ? Boolean(matched.isInclusive) : false;
    const isIntraState = Boolean(country === "IN" && customerState && customerState === NOXIRA_HOME_STATE);

    return {
      taxName,
      taxType,
      rate,
      isInclusive,
      isIntraState,
      placeOfSupply: billingAddr?.state || customer?.state || "India",
    };
  },

  calculateTax(params: {
    amountPaise: number;
    ratePercent: number;
    isInclusive?: boolean;
    taxName?: string;
    taxType?: string;
    isIntraState?: boolean;
  }): TaxCalculationResult {
    const amountPaise = Math.max(0, Math.round(params.amountPaise));
    const rate = Math.max(0, Number(params.ratePercent || 0));
    const isInclusive = Boolean(params.isInclusive);
    const taxType = params.taxType || "GST";
    const taxName = params.taxName || (rate > 0 ? `${taxType} (${rate}%)` : "No Tax");

    let taxablePaise = amountPaise;
    let taxPaise = 0;
    let totalPaise = amountPaise;

    if (rate > 0 && amountPaise > 0) {
      if (isInclusive) {
        taxablePaise = Math.round((amountPaise * 100) / (100 + rate));
        taxPaise = amountPaise - taxablePaise;
        totalPaise = amountPaise;
      } else {
        taxablePaise = amountPaise;
        taxPaise = Math.round((amountPaise * rate) / 100);
        totalPaise = amountPaise + taxPaise;
      }
    }

    const breakdown =
      taxType === "GST" && rate > 0
        ? params.isIntraState
          ? {
              cgstRate: rate / 2,
              cgstAmount: fromPaise(Math.floor(taxPaise / 2)),
              sgstRate: rate / 2,
              sgstAmount: fromPaise(taxPaise - Math.floor(taxPaise / 2)),
            }
          : {
              igstRate: rate,
              igstAmount: fromPaise(taxPaise),
            }
        : { taxType, rate, amount: fromPaise(taxPaise) };

    return {
      taxablePaise,
      taxPaise,
      totalPaise,
      taxableAmount: fromPaise(taxablePaise),
      taxAmount: fromPaise(taxPaise),
      totalAmount: fromPaise(totalPaise),
      taxName,
      taxType,
      taxRate: rate,
      isInclusive,
      breakdown,
    };
  },

  calculateFinalPayableAmount(quote: Pick<CheckoutQuote, "totalPayablePaise" | "currency">) {
    return {
      amountPaise: quote.totalPayablePaise,
      totalAmount: fromPaise(quote.totalPayablePaise),
      currency: quote.currency || "INR",
    };
  },

  async calculateSubscriptionPrice(
    workspaceId: string,
    input: { planKey: string; billingInterval: "MONTHLY" | "ANNUAL"; startTrial?: boolean },
  ): Promise<CheckoutQuote> {
    const plan = await prisma.plan.findFirst({
      where: { key: input.planKey, status: "ACTIVE" },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    });
    if (!plan || !plan.versions[0]) {
      throw ApiError.notFound(`Plan "${input.planKey}" not found or inactive`);
    }
    if (plan.isEnterprise) {
      throw ApiError.badRequest("Enterprise plans require Superadmin custom provisioning");
    }

    const version = plan.versions[0];
    const unitPrice =
      input.billingInterval === "ANNUAL"
        ? Number(version.annualPrice)
        : Number(version.monthlyPrice);
    const useTrial = Boolean(input.startTrial && plan.trialDays > 0);
    const taxRule = await this.resolveTaxRule(workspaceId, "SUBSCRIPTION");

    if (useTrial || unitPrice === 0) {
      return {
        purpose: "SUBSCRIPTION",
        title: `${plan.name} Plan (${input.billingInterval})`,
        description: useTrial ? `${plan.trialDays}-day free trial` : `${plan.name} subscription`,
        quantity: 1,
        unitPrice,
        subtotal: useTrial ? 0 : unitPrice,
        discount: 0,
        taxableAmount: 0,
        taxName: taxRule.taxName,
        taxType: taxRule.taxType,
        taxRate: taxRule.rate,
        taxAmount: 0,
        isTaxInclusive: taxRule.isInclusive,
        totalPayable: 0,
        totalPayablePaise: 0,
        currency: version.currency || "INR",
        isRecurring: true,
        billingInterval: input.billingInterval,
        requiresPayment: false,
        policyNote: useTrial
          ? `Includes ${plan.trialDays}-day free trial. Renewals are billed manually via Standard Checkout at ₹${unitPrice.toFixed(2)} + applicable tax.`
          : undefined,
      };
    }

    const tax = this.calculateTax({
      amountPaise: toPaise(unitPrice),
      ratePercent: taxRule.rate,
      isInclusive: taxRule.isInclusive,
      taxName: taxRule.taxName,
      taxType: taxRule.taxType,
      isIntraState: taxRule.isIntraState,
    });

    return {
      purpose: "SUBSCRIPTION",
      title: `${plan.name} Plan (${input.billingInterval})`,
      description: `${plan.name} workspace subscription (${input.billingInterval.toLowerCase()})`,
      quantity: 1,
      unitPrice,
      subtotal: fromPaise(toPaise(unitPrice)),
      discount: 0,
      taxableAmount: tax.taxableAmount,
      taxName: tax.taxName,
      taxType: tax.taxType,
      taxRate: tax.taxRate,
      taxAmount: tax.taxAmount,
      isTaxInclusive: tax.isInclusive,
      totalPayable: tax.totalAmount,
      totalPayablePaise: tax.totalPaise,
      currency: version.currency || "INR",
      isRecurring: false,
      billingInterval: input.billingInterval,
      requiresPayment: tax.totalPaise > 0,
      policyNote: "One-time Standard Checkout for the selected billing period (no auto-debit).",
    };
  },

  async calculateUpgradePrice(
    workspaceId: string,
    input: { targetPlanKey: string; billingInterval?: BillingInterval },
  ): Promise<CheckoutQuote> {
    const sub = await prisma.subscription.findFirst({
      where: { customerId: workspaceId, isCurrent: true },
      include: { plan: true },
      orderBy: { createdAt: "desc" },
    });
    if (!sub) throw ApiError.notFound("No active subscription found for workspace");

    const targetPlan = await prisma.plan.findFirst({
      where: { key: input.targetPlanKey, status: "ACTIVE" },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    });
    if (!targetPlan || !targetPlan.versions[0]) {
      throw ApiError.notFound(`Target plan "${input.targetPlanKey}" not found`);
    }
    if (targetPlan.isEnterprise) {
      throw ApiError.badRequest("Enterprise upgrades must be provisioned by Superadmin.");
    }

    const targetVersion = targetPlan.versions[0];
    const targetInterval = input.billingInterval || sub.billingInterval;
    const targetUnitAmount =
      targetInterval === "ANNUAL"
        ? Number(targetVersion.annualPrice)
        : Number(targetVersion.monthlyPrice);

    const currentUnitPaise = toPaise(sub.unitAmount);
    const targetUnitPaise = toPaise(targetUnitAmount);
    const now = new Date();
    const remainingMs = Math.max(0, sub.currentPeriodEnd.getTime() - now.getTime());
    const totalMs = Math.max(1, sub.currentPeriodEnd.getTime() - sub.currentPeriodStart.getTime());

    let proratedPaise = 0;
    let newPeriodEnd = sub.currentPeriodEnd;
    let resetPeriod = false;

    if (sub.status === "TRIAL" || sub.isComplimentary) {
      proratedPaise = sub.isComplimentary ? 0 : targetUnitPaise;
      newPeriodEnd = addBillingPeriod(now, targetInterval);
      resetPeriod = true;
    } else if (targetInterval !== sub.billingInterval) {
      // Switching interval (e.g. Monthly -> Annual): credit unused value of current period against new full interval
      const unusedCurrentCreditPaise = calculateProrationPaise(currentUnitPaise, remainingMs, totalMs);
      proratedPaise = Math.max(0, targetUnitPaise - unusedCurrentCreditPaise);
      newPeriodEnd = addBillingPeriod(now, targetInterval);
      resetPeriod = true;
    } else {
      // Same interval: prorate price difference over remaining period
      proratedPaise = Math.max(0, calculateProrationPaise(targetUnitPaise - currentUnitPaise, remainingMs, totalMs));
    }

    const taxRule = await this.resolveTaxRule(workspaceId, "SUBSCRIPTION");
    const tax = this.calculateTax({
      amountPaise: proratedPaise,
      ratePercent: taxRule.rate,
      isInclusive: taxRule.isInclusive,
      taxName: taxRule.taxName,
      taxType: taxRule.taxType,
      isIntraState: taxRule.isIntraState,
    });

    const proratedRupees = fromPaise(proratedPaise);
    return {
      purpose: "PLAN_UPGRADE",
      title: `Upgrade: ${sub.plan.name} → ${targetPlan.name} (${targetInterval})`,
      description: resetPeriod
        ? `Full ${targetInterval.toLowerCase()} plan minus unused credit from ${sub.plan.name}`
        : `Prorated upgrade from ${sub.plan.name} to ${targetPlan.name}`,
      quantity: 1,
      unitPrice: proratedRupees,
      subtotal: proratedRupees,
      discount: 0,
      taxableAmount: tax.taxableAmount,
      taxName: tax.taxName,
      taxType: tax.taxType,
      taxRate: tax.taxRate,
      taxAmount: tax.taxAmount,
      isTaxInclusive: tax.isInclusive,
      totalPayable: tax.totalAmount,
      totalPayablePaise: tax.totalPaise,
      currency: targetVersion.currency || "INR",
      isRecurring: false,
      billingInterval: targetInterval,
      requiresPayment: tax.totalPaise > 0,
      policyNote: resetPeriod
        ? `Starts a new ${targetInterval.toLowerCase()} period today after applying unused time credit.`
        : `Prorated for the remaining billing period ending ${sub.currentPeriodEnd.toISOString().split("T")[0]}.`,
      meta: {
        targetPlanId: targetPlan.id,
        targetPlanVersionId: targetVersion.id,
        targetUnitAmount,
        resetPeriod,
        newPeriodEnd: newPeriodEnd.toISOString(),
      },
    };
  },

  async calculateAddOnPrice(
    workspaceId: string,
    input: { addOnKey: string; quantity?: number },
  ): Promise<CheckoutQuote> {
    const addOn = await prisma.addOn.findUnique({ where: { key: input.addOnKey } });
    if (!addOn || !addOn.isActive) {
      throw ApiError.notFound("Add-on not found or inactive");
    }

    const quantity = addOn.supportsQuantity ? Math.max(1, Math.floor(input.quantity || 1)) : 1;
    if (addOn.maxQuantity && quantity > addOn.maxQuantity) {
      throw ApiError.badRequest(`Maximum quantity for "${addOn.name}" is ${addOn.maxQuantity}.`);
    }

    const unitPrice = Number(addOn.price);
    const subtotalPaise = Math.round(toPaise(unitPrice) * quantity);
    const taxRule = await this.resolveTaxRule(workspaceId, "ADDON");
    const effectiveRate = addOn.taxRate !== null && addOn.taxRate !== undefined ? Number(addOn.taxRate) : taxRule.rate;

    const tax = this.calculateTax({
      amountPaise: subtotalPaise,
      ratePercent: effectiveRate,
      isInclusive: taxRule.isInclusive,
      taxName: taxRule.taxName,
      taxType: taxRule.taxType,
      isIntraState: taxRule.isIntraState,
    });

    return {
      purpose: "ADDON_PURCHASE",
      title: `Add-on: ${addOn.name}`,
      description: `${addOn.name} (${quantity} unit${quantity > 1 ? "s" : ""})`,
      quantity,
      unitPrice,
      subtotal: fromPaise(subtotalPaise),
      discount: 0,
      taxableAmount: tax.taxableAmount,
      taxName: tax.taxName,
      taxType: tax.taxType,
      taxRate: tax.taxRate,
      taxAmount: tax.taxAmount,
      isTaxInclusive: tax.isInclusive,
      totalPayable: tax.totalAmount,
      totalPayablePaise: tax.totalPaise,
      currency: addOn.currency || "INR",
      isRecurring: false,
      billingInterval: addOn.billingInterval,
      requiresPayment: tax.totalPaise > 0,
    };
  },

  async calculateWalletRecharge(
    workspaceId: string,
    input: { amount: number },
  ): Promise<CheckoutQuote> {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount < 100) {
      throw ApiError.badRequest("Minimum wallet recharge amount is ₹100");
    }
    if (amount > 1000000) {
      throw ApiError.badRequest("Maximum single wallet recharge amount is ₹10,00,000");
    }

    const basePaise = toPaise(amount);
    const taxRule = await this.resolveTaxRule(workspaceId, "WALLET_RECHARGE");
    const tax = this.calculateTax({
      amountPaise: basePaise,
      ratePercent: taxRule.rate,
      isInclusive: taxRule.isInclusive,
      taxName: taxRule.taxName,
      taxType: taxRule.taxType,
      isIntraState: taxRule.isIntraState,
    });

    // Wallet always receives exact taxable/credit value; if tax-exclusive, customer pays credit + tax.
    const walletCreditAmount = taxRule.isInclusive ? tax.taxableAmount : fromPaise(basePaise);

    return {
      purpose: "WALLET_RECHARGE",
      title: "Communication Wallet Recharge",
      description: "Prepaid balance for WhatsApp Business & SMS usage",
      quantity: 1,
      unitPrice: fromPaise(basePaise),
      subtotal: fromPaise(basePaise),
      discount: 0,
      taxableAmount: tax.taxableAmount,
      taxName: tax.taxName,
      taxType: tax.taxType,
      taxRate: tax.taxRate,
      taxAmount: tax.taxAmount,
      isTaxInclusive: tax.isInclusive,
      totalPayable: tax.totalAmount,
      totalPayablePaise: tax.totalPaise,
      currency: "INR",
      isRecurring: false,
      walletCreditAmount,
      requiresPayment: true,
      policyNote:
        tax.taxAmount > 0
          ? `Your wallet will be credited ₹${walletCreditAmount.toFixed(2)}. ${tax.taxName} is collected once at recharge; individual message deductions do not charge tax again.`
          : `Your wallet will be credited ₹${walletCreditAmount.toFixed(2)}.`,
    };
  },

  async calculateInvoiceTotal(workspaceId: string, invoiceId: string): Promise<CheckoutQuote> {
    const invoice = await prisma.invoice.findFirst({
      where: { id: invoiceId, customerId: workspaceId },
    });
    if (!invoice) throw ApiError.notFound("Invoice not found");
    if (invoice.paymentStatus === "paid") {
      throw ApiError.conflict("Invoice is already paid");
    }

    const capturedAgg = await prisma.payment.aggregate({
      where: {
        invoiceId: invoice.id,
        status: { in: ["CAPTURED", "PARTIALLY_REFUNDED"] },
      },
      _sum: { amount: true },
    });

    const originalTotalPaise = toPaise(invoice.totalAmount);
    const paidPaise = toPaise(capturedAgg._sum.amount || 0);
    const outstandingPaise = Math.max(0, originalTotalPaise - paidPaise);

    if (outstandingPaise < 100) {
      throw ApiError.badRequest("Outstanding invoice balance is below ₹1.00 or already settled");
    }

    return {
      purpose: "INVOICE_PAYMENT",
      title: `Invoice ${invoice.invoiceNumber}`,
      description: `Outstanding balance for invoice ${invoice.invoiceNumber}`,
      quantity: 1,
      unitPrice: fromPaise(outstandingPaise),
      subtotal: Number(invoice.subtotal ?? invoice.amount),
      discount: Number(invoice.discountAmount ?? 0),
      taxableAmount: Number(invoice.amount),
      taxName: Number(invoice.taxRate || 0) > 0 ? `Tax (${Number(invoice.taxRate)}%)` : "Tax",
      taxType: "GST",
      taxRate: Number(invoice.taxRate || 0),
      taxAmount: Number(invoice.gst || 0),
      isTaxInclusive: false,
      totalPayable: fromPaise(outstandingPaise),
      totalPayablePaise: outstandingPaise,
      currency: invoice.currency || "INR",
      isRecurring: false,
      requiresPayment: true,
      policyNote: paidPaise > 0 ? `Already paid: ₹${fromPaise(paidPaise).toFixed(2)}` : undefined,
      meta: {
        invoiceId: invoice.id,
        invoiceNumber: invoice.invoiceNumber,
        originalTotal: Number(invoice.totalAmount),
        alreadyPaid: fromPaise(paidPaise),
      },
    };
  },

  calculateCommunicationCharge(params: {
    providerCostPerUnit: number;
    markupPerUnit: number;
    customerPricePerUnit?: number;
    units: number;
    taxRatePercent?: number;
    walletTaxedOnRecharge?: boolean;
  }) {
    const units = Math.max(1, Math.floor(params.units || 1));
    const providerCostTotal = fromPaise(Math.round(toPaise(params.providerCostPerUnit) * units));
    const markupTotal = fromPaise(Math.round(toPaise(params.markupPerUnit) * units));
    const unitSelling =
      params.customerPricePerUnit !== undefined
        ? params.customerPricePerUnit
        : fromPaise(toPaise(params.providerCostPerUnit) + toPaise(params.markupPerUnit));
    const customerChargePaise = Math.round(toPaise(unitSelling) * units);

    // Prevent double taxation: when GST is already collected on wallet recharge, usage deduction is 0% tax.
    const walletTaxedOnRecharge = params.walletTaxedOnRecharge !== false;
    const effectiveTaxRate = walletTaxedOnRecharge ? 0 : Math.max(0, Number(params.taxRatePercent || 0));
    const taxPaise = effectiveTaxRate > 0 ? Math.round((customerChargePaise * effectiveTaxRate) / 100) : 0;

    return {
      units,
      providerCost: providerCostTotal,
      markupAmount: markupTotal,
      customerCharge: fromPaise(customerChargePaise),
      taxRate: effectiveTaxRate,
      taxAmount: fromPaise(taxPaise),
      totalCharge: fromPaise(customerChargePaise + taxPaise),
      totalChargePaise: customerChargePaise + taxPaise,
    };
  },

  calculateRefundAmount(params: {
    originalAmount: number;
    alreadyRefunded: number;
    requestedAmount?: number;
  }) {
    const totalPaise = toPaise(params.originalAmount);
    const refundedPaise = toPaise(params.alreadyRefunded);
    const remainingPaise = Math.max(0, totalPaise - refundedPaise);
    const refundPaise = params.requestedAmount !== undefined ? toPaise(params.requestedAmount) : remainingPaise;

    if (remainingPaise <= 0) {
      throw ApiError.badRequest("Payment has already been fully refunded");
    }
    if (refundPaise < 100 || refundPaise > remainingPaise) {
      throw ApiError.badRequest(
        `Refund amount must be between ₹1.00 and remaining refundable ₹${fromPaise(remainingPaise).toFixed(2)}`,
      );
    }

    const nextRefundedPaise = refundedPaise + refundPaise;
    return {
      refundPaise,
      refundAmount: fromPaise(refundPaise),
      remainingAfterRefund: fromPaise(totalPaise - nextRefundedPaise),
      isFullRefund: nextRefundedPaise >= totalPaise,
    };
  },
};
