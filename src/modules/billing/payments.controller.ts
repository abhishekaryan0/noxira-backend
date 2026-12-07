import type { NextFunction, Request, Response } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { sendSuccess } from "../../utils/api-response.js";
import { subscriptionService } from "./subscription.service.js";
import { walletService } from "./wallet.service.js";
import { pricingEngineService } from "./pricing-engine.service.js";
import { toPaise } from "../../utils/money.js";

function resolveWorkspaceId(req: Request): string {
  const user = req.user;
  if (!user) throw ApiError.unauthorized("Authentication required");
  if (user.role === "SUPER_ADMIN" || user.role === "ADMIN") {
    const headerWs = req.headers["x-workspace-id"];
    if (typeof headerWs === "string" && headerWs.trim()) return headerWs.trim();
  }
  if (!user.customerId) throw ApiError.badRequest("Active workspace not found");
  return user.customerId;
}

const createOrderSchema = z.object({
  purpose: z.enum([
    "SUBSCRIPTION",
    "PLAN_UPGRADE",
    "ADDON_PURCHASE",
    "WALLET_RECHARGE",
    "INVOICE_PAYMENT",
  ]),
  planKey: z.string().min(1).optional(),
  targetPlanKey: z.string().min(1).optional(),
  billingInterval: z.enum(["MONTHLY", "ANNUAL"]).default("MONTHLY"),
  startTrial: z.boolean().optional(),
  addOnKey: z.string().min(1).optional(),
  quantity: z.coerce.number().int().min(1).max(1000).default(1),
  amount: z.coerce.number().positive().optional(),
  invoiceId: z.string().uuid().optional(),
  idempotencyKey: z.string().optional(),
});

const verifyPaymentSchema = z.object({
  razorpay_order_id: z.string().min(1).optional(),
  razorpay_payment_id: z.string().min(1).optional(),
  razorpay_signature: z.string().min(1).optional(),
  gatewayOrderId: z.string().min(1).optional(),
  gatewayPaymentId: z.string().min(1).optional(),
  gatewaySignature: z.string().min(1).optional(),
  paymentId: z.string().uuid().optional(),
});

export const paymentsController = {
  async getQuote(req: Request, res: Response, next: NextFunction) {
    try {
      const workspaceId = resolveWorkspaceId(req);
      const input = createOrderSchema.parse(req.body);
      let quote;
      if (input.purpose === "SUBSCRIPTION") {
        if (!input.planKey) throw ApiError.badRequest("planKey is required");
        quote = await pricingEngineService.calculateSubscriptionPrice(workspaceId, {
          planKey: input.planKey,
          billingInterval: input.billingInterval,
          startTrial: input.startTrial,
        });
      } else if (input.purpose === "PLAN_UPGRADE") {
        const targetPlanKey = input.targetPlanKey || input.planKey;
        if (!targetPlanKey) throw ApiError.badRequest("targetPlanKey is required");
        quote = await pricingEngineService.calculateUpgradePrice(workspaceId, {
          targetPlanKey,
          billingInterval: input.billingInterval,
        });
      } else if (input.purpose === "ADDON_PURCHASE") {
        if (!input.addOnKey) throw ApiError.badRequest("addOnKey is required");
        quote = await pricingEngineService.calculateAddOnPrice(workspaceId, {
          addOnKey: input.addOnKey,
          quantity: input.quantity,
        });
      } else if (input.purpose === "WALLET_RECHARGE") {
        if (!input.amount) throw ApiError.badRequest("amount is required");
        quote = await pricingEngineService.calculateWalletRecharge(workspaceId, {
          amount: input.amount,
        });
      } else {
        if (!input.invoiceId) throw ApiError.badRequest("invoiceId is required");
        quote = await pricingEngineService.calculateInvoiceTotal(workspaceId, input.invoiceId);
      }
      return sendSuccess(res, quote, "Checkout quote calculated");
    } catch (err) {
      next(err);
    }
  },

  async createOrder(req: Request, res: Response, next: NextFunction) {
    try {
      const workspaceId = resolveWorkspaceId(req);
      const input = createOrderSchema.parse(req.body);
      const actorId = req.user!.id;

      const customer = await prisma.customerProfile.findUnique({
        where: { id: workspaceId },
        select: { businessName: true, ownerName: true, email: true, mobile: true },
      });

      let payment: any = null;
      let invoice: any = null;
      let checkout: any = null;
      let requiresPayment = true;
      let extra: Record<string, unknown> = {};

      if (input.purpose === "SUBSCRIPTION") {
        if (!input.planKey) throw ApiError.badRequest("planKey is required for SUBSCRIPTION");
        const result = await subscriptionService.initiateSubscription(workspaceId, actorId, {
          planKey: input.planKey,
          billingInterval: input.billingInterval,
          startTrial: input.startTrial,
          idempotencyKey: input.idempotencyKey,
        });
        requiresPayment = result.requiresPayment;
        payment = (result as any).payment || null;
        invoice = (result as any).invoice || null;
        checkout = (result as any).checkout || null;
        extra = { subscription: result.subscription };
      } else if (input.purpose === "PLAN_UPGRADE") {
        const targetKey = input.targetPlanKey || input.planKey;
        if (!targetKey) throw ApiError.badRequest("targetPlanKey is required for PLAN_UPGRADE");
        const result = await subscriptionService.upgradeSubscription(workspaceId, actorId, {
          targetPlanKey: targetKey,
          billingInterval: input.billingInterval,
          immediate: true,
        });
        requiresPayment = result.requiresPayment;
        payment = (result as any).payment || null;
        invoice = (result as any).invoice || null;
        checkout = (result as any).checkout || null;
        extra = { upgradedImmediately: (result as any).upgradedImmediately };
      } else if (input.purpose === "ADDON_PURCHASE") {
        if (!input.addOnKey) throw ApiError.badRequest("addOnKey is required for ADDON_PURCHASE");
        const result = await subscriptionService.purchaseAddOn(workspaceId, actorId, {
          addOnKey: input.addOnKey,
          quantity: input.quantity,
        });
        payment = result.payment;
        invoice = result.invoice;
        checkout = result.checkout;
        extra = { addOnKey: input.addOnKey, quantity: input.quantity };
      } else if (input.purpose === "WALLET_RECHARGE") {
        if (!input.amount) throw ApiError.badRequest("amount is required for WALLET_RECHARGE");
        const result = await walletService.initiateWalletRecharge(workspaceId, actorId, {
          amount: input.amount,
          idempotencyKey: input.idempotencyKey,
        });
        payment = result.payment;
        invoice = result.invoice;
        checkout = result.checkout;
        extra = { breakdown: (result as any).breakdown };
      } else if (input.purpose === "INVOICE_PAYMENT") {
        if (!input.invoiceId) throw ApiError.badRequest("invoiceId is required for INVOICE_PAYMENT");
        const result = await subscriptionService.initiateInvoicePayment(workspaceId, input.invoiceId);
        payment = result.payment;
        invoice = result.invoice;
        checkout = result.checkout;
      }

      if (requiresPayment && checkout) {
        const amountPaise = Number(checkout.amountPaise || (payment ? toPaise(Number(payment.amount)) : 0));
        if (amountPaise < 100) {
          throw ApiError.badRequest("Minimum Razorpay payment amount is 100 paise (₹1.00)");
        }
      }

      return sendSuccess(
        res,
        {
          requiresPayment,
          purpose: input.purpose,
          paymentId: payment?.id || null,
          orderId: checkout?.orderId || payment?.gatewayOrderId || null,
          amountPaise: checkout?.amountPaise ?? (payment ? toPaise(Number(payment.amount)) : 0),
          currency: checkout?.currency || payment?.currency || "INR",
          keyId: checkout?.keyId || process.env.RAZORPAY_KEY_ID || null,
          configured: Boolean(checkout?.configured ?? (process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET)),
          invoice: invoice
            ? {
                id: invoice.id,
                invoiceNumber: invoice.invoiceNumber,
                subtotal: Number(invoice.subtotal ?? invoice.amount),
                gst: Number(invoice.gst ?? 0),
                totalAmount: Number(invoice.totalAmount),
              }
            : null,
          prefill: customer
            ? {
                name: customer.ownerName || customer.businessName,
                email: customer.email,
                contact: customer.mobile || undefined,
              }
            : undefined,
          ...extra,
        },
        requiresPayment ? "Razorpay order created" : "Action completed without payment",
      );
    } catch (err) {
      next(err);
    }
  },

  async verifyPayment(req: Request, res: Response, next: NextFunction) {
    try {
      const workspaceId = resolveWorkspaceId(req);
      const input = verifyPaymentSchema.parse(req.body);
      const gatewayOrderId = input.razorpay_order_id || input.gatewayOrderId;
      const gatewayPaymentId = input.razorpay_payment_id || input.gatewayPaymentId;
      const gatewaySignature = input.razorpay_signature || input.gatewaySignature;

      if (!gatewayOrderId || !gatewayPaymentId || !gatewaySignature) {
        throw ApiError.badRequest("razorpay_order_id, razorpay_payment_id, and razorpay_signature are required");
      }

      const result = await subscriptionService.verifyClientPayment(workspaceId, {
        paymentId: input.paymentId,
        gatewayOrderId,
        gatewayPaymentId,
        gatewaySignature,
      });

      return sendSuccess(res, result, "Payment verified successfully");
    } catch (err) {
      next(err);
    }
  },

  async handleWebhook(req: Request, res: Response, next: NextFunction) {
    try {
      const signatureHeader = String(req.headers["x-razorpay-signature"] || "");
      const rawBody = (req as any).rawBody || JSON.stringify(req.body || {});
      const payload = (req.body || {}) as Record<string, any>;
      const eventType = String(payload.event || "unknown");
      const eventId = String(
        req.headers["x-razorpay-event-id"] ||
          payload.payload?.payment?.entity?.id ||
          payload.payload?.refund?.entity?.id ||
          crypto.createHash("sha256").update(rawBody).digest("hex"),
      );

      const result = await subscriptionService.handleGatewayWebhook({
        provider: "razorpay",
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
};
