import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import { buildPaginationMeta, parseTableQuery } from "../utils/pagination.js";

const TXN_SORT_FIELDS = ["createdAt", "amount", "type", "newBalance"] as const;
const INVOICE_SORT_FIELDS = ["createdAt", "totalAmount", "invoiceNumber"] as const;

export const billingService = {
  async rechargeWallet(customerId: string, amount: number, paymentMethod: string) {
    const cleanAmount = Number(amount);
    if (!cleanAmount || cleanAmount < 100) {
      throw ApiError.badRequest("Minimum recharge amount is ₹100");
    }

    const customer = await prisma.customerProfile.findFirst({ where: { id: customerId, deletedAt: null } });
    if (!customer) throw ApiError.notFound("Customer profile not found");

    return prisma.$transaction(async (tx) => {
      const prev = Number(customer.walletBalance);
      const next = prev + cleanAmount;
      const ref = `RCH-${Date.now()}`;

      const updated = await tx.customerProfile.update({
        where: { id: customerId },
        data: { walletBalance: next },
      });

      const transaction = await tx.walletTransaction.create({
        data: {
          customerId,
          type: "RECHARGE",
          amount: cleanAmount,
          previousBalance: prev,
          newBalance: next,
          reference: ref,
          description: `Wallet recharge via ${paymentMethod}`,
          paymentMethod,
        },
      });

      const gst = Number((cleanAmount * 0.18).toFixed(2));
      const totalAmount = Number((cleanAmount + gst).toFixed(2));
      const invoice = await tx.invoice.create({
        data: {
          invoiceNumber: `INV-${Date.now()}`,
          customerId,
          businessName: customer.businessName,
          ownerName: customer.ownerName,
          gstin: customer.gstin || "N/A",
          billingAddress: `${customer.city}, ${customer.state}`,
          amount: cleanAmount,
          gst,
          totalAmount,
          paymentStatus: "paid",
          description: `SMS & Messaging Wallet Recharge (${paymentMethod})`,
          transactionReference: ref,
        },
      });

      return { newBalance: Number(updated.walletBalance), transaction, invoice };
    });
  },

  async listTransactions(customerId: string | undefined, query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, TXN_SORT_FIELDS, "createdAt", "desc");
    const where: any = {};
    if (customerId) where.customerId = customerId;

    const type = typeof query.type === "string" ? query.type.toUpperCase() : "";
    if (
      type &&
      type !== "ALL" &&
      ["RECHARGE", "SMS_DEDUCTION", "WHATSAPP_DEDUCTION", "REFUND", "MANUAL_CREDIT", "MANUAL_DEBIT"].includes(type)
    ) {
      where.type = type;
    }

    if (pq.dateFrom || pq.dateTo) {
      where.createdAt = {
        ...(pq.dateFrom ? { gte: pq.dateFrom } : {}),
        ...(pq.dateTo ? { lte: pq.dateTo } : {}),
      };
    }

    if (pq.search) {
      where.OR = [
        { reference: { contains: pq.search, mode: "insensitive" } },
        { description: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [rows, totalRecords] = await Promise.all([
      prisma.walletTransaction.findMany({
        where,
        skip: pq.skip,
        take: pq.take,
        orderBy: pq.orderBy,
        include: { customer: { select: { businessName: true } } },
      }),
      prisma.walletTransaction.count({ where }),
    ]);

    const items = rows.map((t) => ({
      id: t.id,
      customerId: t.customerId,
      customerName: t.customer.businessName,
      type: t.type.toLowerCase(),
      amount: Number(t.amount),
      previousBalance: Number(t.previousBalance),
      newBalance: Number(t.newBalance),
      reference: t.reference,
      date: t.createdAt.toISOString().split("T")[0],
      channel: t.channel || undefined,
      paymentMethod: t.paymentMethod || undefined,
    }));

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async listInvoices(customerId: string | undefined, query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, INVOICE_SORT_FIELDS, "createdAt", "desc");
    const where: any = {};
    if (customerId) where.customerId = customerId;

    const status = typeof query.status === "string" ? query.status.toLowerCase() : "";
    if (status && status !== "all") where.paymentStatus = status;

    if (pq.dateFrom || pq.dateTo) {
      where.createdAt = {
        ...(pq.dateFrom ? { gte: pq.dateFrom } : {}),
        ...(pq.dateTo ? { lte: pq.dateTo } : {}),
      };
    }

    if (pq.search) {
      where.OR = [
        { invoiceNumber: { contains: pq.search, mode: "insensitive" } },
        { businessName: { contains: pq.search, mode: "insensitive" } },
        { transactionReference: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [rows, totalRecords] = await Promise.all([
      prisma.invoice.findMany({ where, skip: pq.skip, take: pq.take, orderBy: pq.orderBy }),
      prisma.invoice.count({ where }),
    ]);

    const items = rows.map((i) => ({
      id: i.id,
      invoiceNumber: i.invoiceNumber,
      customerId: i.customerId,
      businessName: i.businessName,
      ownerName: i.ownerName,
      gstin: i.gstin,
      billingAddress: i.billingAddress,
      amount: Number(i.amount),
      gst: Number(i.gst),
      totalAmount: Number(i.totalAmount),
      paymentStatus: i.paymentStatus,
      invoiceDate: i.createdAt.toISOString().split("T")[0],
      description: i.description,
      transactionReference: i.transactionReference,
    }));

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async listPricing() {
    return prisma.pricingConfig.findMany({ orderBy: { type: "asc" } });
  },

  async updatePricing(type: string, sellingPrice: number) {
    const existing = await prisma.pricingConfig.findUnique({ where: { type } });
    if (!existing) throw ApiError.notFound("Pricing tier not found");

    const grossMargin = Number((sellingPrice - Number(existing.supplierCost)).toFixed(4));
    return prisma.pricingConfig.update({
      where: { type },
      data: { sellingPrice, grossMargin },
    });
  },
};
