import crypto from "node:crypto";
import Razorpay from "razorpay";
import { ApiError } from "../../utils/api-error.js";

function toGatewayError(action: string, err: any): ApiError {
  const desc =
    err?.error?.description ||
    err?.description ||
    err?.message ||
    "Unknown Razorpay gateway error";
  const status = Number(err?.statusCode || 502);
  if (status === 401) {
    return new ApiError(
      502,
      `Razorpay authentication failed (${desc}). Please verify RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in backend/.env.`,
      "RAZORPAY_AUTH_FAILED",
    );
  }
  return new ApiError(502, `Razorpay ${action} failed: ${desc}`, "RAZORPAY_GATEWAY_ERROR");
}

export interface GatewayCustomerInput {
  customerId: string;
  name: string;
  email: string;
  phone?: string;
}

export interface GatewayOrderInput {
  amountPaise: number;
  currency: string;
  receipt: string;
  notes?: Record<string, string>;
}

export interface GatewayOrderResult {
  provider: string;
  gatewayOrderId: string;
  amountPaise: number;
  currency: string;
  checkoutPayload: Record<string, unknown>;
}

export interface GatewayVerifyPaymentInput {
  gatewayOrderId: string;
  gatewayPaymentId: string;
  gatewaySignature: string;
}

export interface GatewayPaymentSnapshot {
  id: string;
  orderId?: string;
  amountPaise: number;
  currency: string;
  status: string;
  method?: string;
  errorDescription?: string;
}

export interface PaymentGatewayAdapter {
  readonly providerName: string;
  createCustomer(input: GatewayCustomerInput): Promise<{ gatewayCustomerId: string }>;
  createPaymentOrder(input: GatewayOrderInput): Promise<GatewayOrderResult>;
  verifyPaymentSignature(input: GatewayVerifyPaymentInput): boolean;
  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean;
  fetchPayment(gatewayPaymentId: string): Promise<GatewayPaymentSnapshot>;
  fetchOrderPayments(gatewayOrderId: string): Promise<GatewayPaymentSnapshot[]>;
  refundPayment(gatewayPaymentId: string, amountPaise: number, reason?: string): Promise<{ refundId: string; status: string }>;
}

/**
 * Razorpay adapter powered by the official Razorpay Node.js SDK and timing-safe HMAC-SHA256 verification.
 * Never hardcodes credentials; reads RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, and RAZORPAY_WEBHOOK_SECRET from env.
 */
export class RazorpayGatewayAdapter implements PaymentGatewayAdapter {
  readonly providerName = "razorpay";

  private get keyId(): string {
    return process.env.RAZORPAY_KEY_ID || "";
  }

  private get keySecret(): string {
    return process.env.RAZORPAY_KEY_SECRET || "";
  }

  private get webhookSecret(): string {
    return process.env.RAZORPAY_WEBHOOK_SECRET || this.keySecret;
  }

  private getClient(): Razorpay {
    if (!this.keyId || !this.keySecret) {
      throw new Error("Razorpay credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured.");
    }
    return new Razorpay({
      key_id: this.keyId,
      key_secret: this.keySecret,
    });
  }

  async createCustomer(input: GatewayCustomerInput): Promise<{ gatewayCustomerId: string }> {
    if (!this.keyId || !this.keySecret) {
      return { gatewayCustomerId: `rzp_cust_pending_${input.customerId.slice(0, 8)}` };
    }
    const client = this.getClient();
    const customer = await client.customers.create({
      name: input.name,
      email: input.email,
      contact: input.phone,
      fail_existing: 0,
    });
    return { gatewayCustomerId: customer.id };
  }

  async createPaymentOrder(input: GatewayOrderInput): Promise<GatewayOrderResult> {
    if (input.amountPaise < 100) {
      throw new Error("Minimum Razorpay payment amount is 100 paise (₹1.00).");
    }

    if (!this.keyId || !this.keySecret) {
      const orderId = `order_unconfigured_${crypto.randomBytes(6).toString("hex")}`;
      return {
        provider: this.providerName,
        gatewayOrderId: orderId,
        amountPaise: input.amountPaise,
        currency: input.currency,
        checkoutPayload: {
          configured: false,
          keyId: null,
          orderId,
          amountPaise: input.amountPaise,
          currency: input.currency,
          message: "Payment gateway credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured.",
        },
      };
    }

    try {
      const client = this.getClient();
      const order = await client.orders.create({
        amount: input.amountPaise,
        currency: input.currency,
        receipt: input.receipt.slice(0, 40),
        notes: input.notes || {},
      });

      return {
        provider: this.providerName,
        gatewayOrderId: order.id,
        amountPaise: Number(order.amount),
        currency: order.currency,
        checkoutPayload: {
          configured: true,
          keyId: this.keyId,
          orderId: order.id,
          amountPaise: Number(order.amount),
          currency: order.currency,
        },
      };
    } catch (err) {
      throw toGatewayError("order creation", err);
    }
  }

  verifyPaymentSignature(input: GatewayVerifyPaymentInput): boolean {
    if (!this.keySecret || !input.gatewayOrderId || !input.gatewayPaymentId || !input.gatewaySignature) {
      return false;
    }
    const expected = crypto
      .createHmac("sha256", this.keySecret)
      .update(`${input.gatewayOrderId}|${input.gatewayPaymentId}`)
      .digest("hex");
    if (expected.length !== input.gatewaySignature.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(input.gatewaySignature));
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean {
    if (!this.webhookSecret || !signatureHeader || !rawBody) return false;
    const expected = crypto
      .createHmac("sha256", this.webhookSecret)
      .update(rawBody)
      .digest("hex");
    if (expected.length !== signatureHeader.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
  }

  async fetchPayment(gatewayPaymentId: string): Promise<GatewayPaymentSnapshot> {
    try {
      const client = this.getClient();
      const p = await client.payments.fetch(gatewayPaymentId);
      return {
        id: p.id,
        orderId: p.order_id,
        amountPaise: Number(p.amount),
        currency: p.currency,
        status: p.status,
        method: p.method,
        errorDescription: p.error_description || undefined,
      };
    } catch (err) {
      throw toGatewayError("fetchPayment", err);
    }
  }

  async fetchOrderPayments(gatewayOrderId: string): Promise<GatewayPaymentSnapshot[]> {
    try {
      const client = this.getClient();
      const list = await client.orders.fetchPayments(gatewayOrderId);
      const items = Array.isArray(list?.items) ? list.items : [];
      return items.map((p: any) => ({
        id: p.id,
        orderId: p.order_id,
        amountPaise: Number(p.amount),
        currency: p.currency,
        status: p.status,
        method: p.method,
        errorDescription: p.error_description || undefined,
      }));
    } catch (err) {
      throw toGatewayError("fetchOrderPayments", err);
    }
  }

  async refundPayment(gatewayPaymentId: string, amountPaise: number, reason?: string) {
    try {
      const client = this.getClient();
      const refund = await client.payments.refund(gatewayPaymentId, {
        amount: amountPaise,
        notes: reason ? { reason } : undefined,
      });
      return { refundId: refund.id, status: refund.status || "processed" };
    } catch (err) {
      throw toGatewayError("refund", err);
    }
  }
}

export function getPaymentGateway(provider?: string): PaymentGatewayAdapter {
  const selected = (provider || process.env.PAYMENT_GATEWAY_PROVIDER || "razorpay").toLowerCase();
  switch (selected) {
    case "razorpay":
    default:
      return new RazorpayGatewayAdapter();
  }
}
