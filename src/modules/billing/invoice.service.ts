import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { calculateTaxPaise, fromPaise, toPaise } from "../../utils/money.js";
import type { InvoiceType, Prisma } from "@prisma/client";

const NOXIRA_HOME_STATE = (process.env.NOXIRA_HOME_STATE || "Karnataka").toLowerCase();

export interface InvoiceLineInput {
  description: string;
  itemType: string;
  quantity: number;
  unitPrice: number;
  discount?: number;
  taxRate?: number;
}

export const invoiceService = {
  async resolveTaxConfig(customerId: string, appliesTo = "ALL") {
    const [billingAddr, customer, taxConfigs] = await Promise.all([
      prisma.billingAddress.findUnique({ where: { customerId } }),
      prisma.customerProfile.findUnique({ where: { id: customerId } }),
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
    const isIntraState = country === "IN" && customerState && customerState === NOXIRA_HOME_STATE;

    return {
      rate,
      taxType,
      isIntraState,
      placeOfSupply: billingAddr?.state || customer?.state || "India",
      billingAddress: billingAddr
        ? `${billingAddr.addressLine1}${billingAddr.addressLine2 ? `, ${billingAddr.addressLine2}` : ""}, ${billingAddr.city}, ${billingAddr.state} ${billingAddr.postalCode}`
        : `${customer?.city || ""}, ${customer?.state || ""}`,
      gstin: billingAddr?.gstin || customer?.gstin || "N/A",
      businessName: billingAddr?.legalName || customer?.businessName || "Customer",
      ownerName: customer?.ownerName || "",
    };
  },

  async createInvoice(
    tx: Prisma.TransactionClient,
    params: {
      customerId: string;
      invoiceType: InvoiceType;
      subscriptionId?: string;
      description: string;
      transactionReference: string;
      paymentStatus?: "paid" | "pending" | "failed";
      billingPeriodStart?: Date;
      billingPeriodEnd?: Date;
      dueDate?: Date;
      lines: InvoiceLineInput[];
    },
  ) {
    const taxCtx = await this.resolveTaxConfig(params.customerId, params.invoiceType);

    let subtotalPaise = 0;
    let totalDiscountPaise = 0;
    let totalTaxPaise = 0;

    const computedLines = params.lines.map((line) => {
      const grossPaise = Math.round(toPaise(line.unitPrice) * line.quantity);
      const discountPaise = toPaise(line.discount || 0);
      const taxablePaise = Math.max(0, grossPaise - discountPaise);
      const lineRate = line.taxRate !== undefined ? line.taxRate : taxCtx.rate;
      const taxPaise = calculateTaxPaise(taxablePaise, lineRate);
      const lineTotalPaise = taxablePaise + taxPaise;

      subtotalPaise += grossPaise;
      totalDiscountPaise += discountPaise;
      totalTaxPaise += taxPaise;

      return {
        description: line.description,
        itemType: line.itemType,
        quantity: line.quantity,
        unitPrice: line.unitPrice,
        discount: fromPaise(discountPaise),
        taxableValue: fromPaise(taxablePaise),
        taxRate: lineRate,
        taxAmount: fromPaise(taxPaise),
        totalAmount: fromPaise(lineTotalPaise),
      };
    });

    const taxableAmountPaise = Math.max(0, subtotalPaise - totalDiscountPaise);
    const grandTotalPaise = taxableAmountPaise + totalTaxPaise;

    const taxBreakdown =
      taxCtx.taxType === "GST" && taxCtx.rate > 0
        ? taxCtx.isIntraState
          ? {
              cgstRate: taxCtx.rate / 2,
              cgstAmount: fromPaise(Math.floor(totalTaxPaise / 2)),
              sgstRate: taxCtx.rate / 2,
              sgstAmount: fromPaise(totalTaxPaise - Math.floor(totalTaxPaise / 2)),
            }
          : {
              igstRate: taxCtx.rate,
              igstAmount: fromPaise(totalTaxPaise),
            }
        : { taxType: taxCtx.taxType, rate: taxCtx.rate, amount: fromPaise(totalTaxPaise) };

    const invoiceNumber = `INV-${new Date().getFullYear()}-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

    const invoice = await tx.invoice.create({
      data: {
        invoiceNumber,
        customerId: params.customerId,
        invoiceType: params.invoiceType,
        subscriptionId: params.subscriptionId || null,
        businessName: taxCtx.businessName,
        ownerName: taxCtx.ownerName,
        gstin: taxCtx.gstin,
        billingAddress: taxCtx.billingAddress,
        placeOfSupply: taxCtx.placeOfSupply,
        currency: "INR",
        subtotal: fromPaise(subtotalPaise),
        discountAmount: fromPaise(totalDiscountPaise),
        amount: fromPaise(taxableAmountPaise),
        gst: fromPaise(totalTaxPaise),
        taxRate: taxCtx.rate,
        taxBreakdown: taxBreakdown as any,
        totalAmount: fromPaise(grandTotalPaise),
        paymentStatus: params.paymentStatus || "pending",
        description: params.description,
        transactionReference: params.transactionReference,
        billingPeriodStart: params.billingPeriodStart || null,
        billingPeriodEnd: params.billingPeriodEnd || null,
        dueDate: params.dueDate || null,
        paidAt: params.paymentStatus === "paid" ? new Date() : null,
        isFinalized: true,
        lineItems: {
          create: computedLines,
        },
      },
      include: { lineItems: true },
    });

    return invoice;
  },

  async getInvoiceDetail(invoiceId: string, customerId?: string) {
    const invoice = await prisma.invoice.findFirst({
      where: {
        id: invoiceId,
        ...(customerId ? { customerId } : {}),
      },
      include: {
        lineItems: true,
        adjustments: true,
      },
    });
    if (!invoice) throw ApiError.notFound("Invoice not found");
    return invoice;
  },

  /**
   * Generates a valid, self-contained PDF 1.4 document buffer for the invoice.
   */
  generateInvoicePdfBuffer(invoice: {
    invoiceNumber: string;
    createdAt: Date;
    paymentStatus: string;
    invoiceType: string;
    transactionReference: string;
    businessName: string;
    ownerName: string;
    gstin: string;
    billingAddress: string;
    placeOfSupply: string | null;
    description: string;
    amount: unknown;
    taxRate: unknown;
    gst: unknown;
    totalAmount: unknown;
    lineItems: Array<{
      description: string;
      quantity: unknown;
      unitPrice: unknown;
      taxAmount: unknown;
      totalAmount: unknown;
    }>;
  }): Buffer {
    const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const lines: string[] = [
      `NOXIRA SAAS PLATFORM - TAX INVOICE`,
      `================================================================`,
      `Invoice Number : ${invoice.invoiceNumber}`,
      `Invoice Date   : ${invoice.createdAt.toISOString().split("T")[0]}`,
      `Status         : ${invoice.paymentStatus.toUpperCase()}`,
      `Invoice Type   : ${invoice.invoiceType}`,
      `Reference      : ${invoice.transactionReference}`,
      `----------------------------------------------------------------`,
      `Billed To      : ${invoice.businessName}`,
      `Attention      : ${invoice.ownerName}`,
      `GSTIN          : ${invoice.gstin}`,
      `Address        : ${invoice.billingAddress}`,
      `Place of Supply: ${invoice.placeOfSupply || "India"}`,
      `----------------------------------------------------------------`,
      `LINE ITEMS:`,
    ];

    if (invoice.lineItems.length > 0) {
      for (const item of invoice.lineItems) {
        lines.push(
          `- ${item.description} | Qty: ${Number(item.quantity)} | Price: INR ${Number(item.unitPrice).toFixed(2)} | Tax: INR ${Number(item.taxAmount).toFixed(2)} | Total: INR ${Number(item.totalAmount).toFixed(2)}`,
        );
      }
    } else {
      lines.push(`- ${invoice.description} | Amount: INR ${Number(invoice.amount).toFixed(2)}`);
    }

    lines.push(`----------------------------------------------------------------`);
    lines.push(`Taxable Value  : INR ${Number(invoice.amount).toFixed(2)}`);
    lines.push(`Tax (${Number(invoice.taxRate || 18).toFixed(2)}%)   : INR ${Number(invoice.gst).toFixed(2)}`);
    lines.push(`TOTAL AMOUNT   : INR ${Number(invoice.totalAmount).toFixed(2)}`);
    lines.push(`================================================================`);
    lines.push(`Generated by Noxira Billing Engine. Computer-generated invoice.`);

    let streamContent = "BT\n/F1 10 Tf\n40 780 Td\n14 TL\n";
    for (const line of lines) {
      streamContent += `(${esc(line)}) Tj\nT*\n`;
    }
    streamContent += "ET\n";

    const objects: string[] = [
      "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
      "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
      "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
      `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, "utf8")} >>\nstream\n${streamContent}endstream\nendobj\n`,
      "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n",
    ];

    let pdf = "%PDF-1.4\n";
    const offsets: number[] = [0];
    for (const obj of objects) {
      offsets.push(Buffer.byteLength(pdf, "utf8"));
      pdf += obj;
    }
    const xrefOffset = Buffer.byteLength(pdf, "utf8");
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i++) {
      pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

    return Buffer.from(pdf, "utf8");
  },
};
