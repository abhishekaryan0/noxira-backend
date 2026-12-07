import { prisma } from "../../config/prisma.js";
import { fromPaise, toPaise } from "../../utils/money.js";

export const revenueAnalyticsService = {
  async getSuperadminOverview() {
    const [
      subscriptions,
      paidInvoicesByType,
      providerCostAgg,
      adjustmentsAgg,
      reconciliationExceptions,
    ] = await Promise.all([
      prisma.subscription.findMany({
        where: { isCurrent: true },
        include: {
          plan: { select: { id: true, key: true, name: true } },
          customer: { select: { id: true, businessName: true, ownerName: true, email: true } },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.invoice.groupBy({
        by: ["invoiceType"],
        where: { paymentStatus: "paid" },
        _sum: { amount: true, gst: true, totalAmount: true },
        _count: { _all: true },
      }),
      prisma.providerCost.groupBy({
        by: ["channel", "reconciliationStatus"],
        _sum: {
          providerCost: true,
          markupAmount: true,
          customerCharge: true,
          taxAmount: true,
          totalCharge: true,
        },
        _count: { _all: true },
      }),
      prisma.billingAdjustment.groupBy({
        by: ["type"],
        _sum: { amount: true },
        _count: { _all: true },
      }),
      prisma.providerCost.count({
        where: { reconciliationStatus: { in: ["PENDING", "DISPUTED", "FAILED"] } },
      }),
    ]);

    let mrrPaise = 0;
    const statusCounts: Record<string, number> = {
      TRIAL: 0,
      ACTIVE: 0,
      PAST_DUE: 0,
      GRACE_PERIOD: 0,
      CANCELLED: 0,
      EXPIRED: 0,
      SUSPENDED: 0,
      PAYMENT_PENDING: 0,
    };

    for (const sub of subscriptions) {
      statusCounts[sub.status] = (statusCounts[sub.status] || 0) + 1;
      if ((sub.status === "ACTIVE" || sub.status === "PAST_DUE" || sub.status === "GRACE_PERIOD") && !sub.isComplimentary) {
        const unitPaise = toPaise(sub.unitAmount);
        mrrPaise += sub.billingInterval === "ANNUAL" ? Math.round(unitPaise / 12) : unitPaise;
      }
    }

    const mrr = fromPaise(mrrPaise);
    const arr = fromPaise(mrrPaise * 12);

    let subscriptionRevenue = 0;
    let addOnRevenue = 0;
    let walletRechargeCollections = 0;
    let totalTaxesCollected = 0;

    for (const inv of paidInvoicesByType) {
      const net = Number(inv._sum.amount || 0);
      const tax = Number(inv._sum.gst || 0);
      totalTaxesCollected = fromPaise(toPaise(totalTaxesCollected) + toPaise(tax));
      if (inv.invoiceType === "SUBSCRIPTION") subscriptionRevenue = fromPaise(toPaise(subscriptionRevenue) + toPaise(net));
      else if (inv.invoiceType === "ADDON") addOnRevenue = fromPaise(toPaise(addOnRevenue) + toPaise(net));
      else if (inv.invoiceType === "WALLET_RECHARGE") walletRechargeCollections = fromPaise(toPaise(walletRechargeCollections) + toPaise(net));
    }

    let grossCommBillings = 0;
    let providerPassThroughCosts = 0;
    let netCommMargin = 0;

    for (const pc of providerCostAgg) {
      if (pc.reconciliationStatus === "REFUNDED" || pc.reconciliationStatus === "FAILED") continue;
      grossCommBillings = fromPaise(toPaise(grossCommBillings) + toPaise(pc._sum.customerCharge || 0));
      providerPassThroughCosts = fromPaise(toPaise(providerPassThroughCosts) + toPaise(pc._sum.providerCost || 0));
      netCommMargin = fromPaise(toPaise(netCommMargin) + toPaise(pc._sum.markupAmount || 0));
    }

    let totalRefunds = 0;
    for (const adj of adjustmentsAgg) {
      if (adj.type === "REFUND" || adj.type === "CREDIT_NOTE") {
        totalRefunds = fromPaise(toPaise(totalRefunds) + toPaise(adj._sum.amount || 0));
      }
    }

    return {
      mrr,
      arr,
      statusCounts,
      totalSubscribers: subscriptions.length,
      revenueBreakdown: {
        subscriptionRevenue,
        addOnRevenue,
        grossCommunicationBillings: grossCommBillings,
        providerPassThroughCosts,
        netCommunicationMargin: netCommMargin,
        walletRechargeCollections,
        totalTaxesCollected,
        totalRefunds,
      },
      reconciliationExceptions,
    };
  },

  async listCustomerSubscriptions() {
    const customers = await prisma.customerProfile.findMany({
      where: { deletedAt: null },
      include: {
        subscriptions: {
          where: { isCurrent: true },
          take: 1,
          include: { plan: true },
        },
        wallet: true,
        invoices: {
          where: { paymentStatus: "pending" },
          select: { id: true, totalAmount: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return customers.map((c) => {
      const sub = c.subscriptions[0];
      const mrrContribution =
        sub && !sub.isComplimentary && ["ACTIVE", "PAST_DUE", "GRACE_PERIOD"].includes(sub.status)
          ? sub.billingInterval === "ANNUAL"
            ? fromPaise(Math.round(toPaise(sub.unitAmount) / 12))
            : Number(sub.unitAmount)
          : 0;

      return {
        customerId: c.id,
        businessName: c.businessName,
        ownerName: c.ownerName,
        email: c.email,
        planKey: sub?.plan.key || null,
        planName: sub?.plan.name || "No Plan",
        subscriptionStatus: sub?.status || "NONE",
        billingInterval: sub?.billingInterval || null,
        renewalDate: sub?.currentPeriodEnd?.toISOString() || null,
        mrrContribution,
        outstandingInvoiceCount: c.invoices.length,
        outstandingAmount: c.invoices.reduce((sum, inv) => fromPaise(toPaise(sum) + toPaise(inv.totalAmount)), 0),
        walletBalance: Number(c.wallet?.balance ?? c.walletBalance),
        isComplimentary: sub?.isComplimentary ?? false,
      };
    });
  },

  async getProviderCostReport() {
    const rows = await prisma.providerCost.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
      include: {
        customer: { select: { id: true, businessName: true } },
      },
    });
    return rows.map((r) => ({
      id: r.id,
      customerId: r.customerId,
      businessName: r.customer.businessName,
      channel: r.channel,
      provider: r.provider,
      externalMessageId: r.externalMessageId,
      providerCost: Number(r.providerCost),
      markupAmount: Number(r.markupAmount),
      customerCharge: Number(r.customerCharge),
      taxAmount: Number(r.taxAmount),
      totalCharge: Number(r.totalCharge),
      reconciliationStatus: r.reconciliationStatus,
      failureReason: r.failureReason,
      createdAt: r.createdAt.toISOString(),
    }));
  },
};
