import crypto from "node:crypto";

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

export interface PaymentGatewayAdapter {
  readonly providerName: string;
  createCustomer(input: GatewayCustomerInput): Promise<{ gatewayCustomerId: string }>;
  createPaymentOrder(input: GatewayOrderInput): Promise<GatewayOrderResult>;
  verifyPaymentSignature(input: GatewayVerifyPaymentInput): boolean;
  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean;
  refundPayment(gatewayPaymentId: string, amountPaise: number, reason?: string): Promise<{ refundId: string; status: string }>;
}

/**
 * Razorpay adapter using official HMAC-SHA256 verification and REST API.
 * Falls back cleanly to a clear configuration error if RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are not set,
 * while supporting deterministic HMAC verification in test environments.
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

  async createCustomer(input: GatewayCustomerInput): Promise<{ gatewayCustomerId: string }> {
    if (!this.keyId || !this.keySecret) {
      return { gatewayCustomerId: `rzp_cust_pending_${input.customerId.slice(0, 8)}` };
    }
    const auth = Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64");
    const res = await fetch("https://api.razorpay.com/v1/customers", {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: input.name,
        email: input.email,
        contact: input.phone,
        fail_existing: 0,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Razorpay createCustomer failed: ${errText}`);
    }
    const data = (await res.json()) as { id: string };
    return { gatewayCustomerId: data.id };
  }

  async createPaymentOrder(input: GatewayOrderInput): Promise<GatewayOrderResult> {
    if (!this.keyId || !this.keySecret) {
      // Sandbox / unconfigured mode: generate a trackable order ID, never auto-capture!
      // Activation still requires a verified webhook or verified payment signature.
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

    const auth = Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64");
    const res = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: input.amountPaise,
        currency: input.currency,
        receipt: input.receipt,
        notes: input.notes || {},
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Razorpay createPaymentOrder failed: ${errText}`);
    }
    const data = (await res.json()) as { id: string; amount: number; currency: string };
    return {
      provider: this.providerName,
      gatewayOrderId: data.id,
      amountPaise: data.amount,
      currency: data.currency,
      checkoutPayload: {
        configured: true,
        keyId: this.keyId,
        orderId: data.id,
        amountPaise: data.amount,
        currency: data.currency,
      },
    };
  }

  verifyPaymentSignature(input: GatewayVerifyPaymentInput): boolean {
    if (!this.keySecret) return false;
    const expected = crypto
      .createHmac("sha256", this.keySecret)
      .update(`${input.gatewayOrderId}|${input.gatewayPaymentId}`)
      .digest("hex");
    if (expected.length !== input.gatewaySignature.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(input.gatewaySignature));
  }

  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean {
    if (!this.webhookSecret || !signatureHeader) return false;
    const expected = crypto
      .createHmac("sha256", this.webhookSecret)
      .update(rawBody)
      .digest("hex");
    if (expected.length !== signatureHeader.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
  }

  async refundPayment(gatewayPaymentId: string, amountPaise: number, reason?: string) {
    if (!this.keyId || !this.keySecret) {
      throw new Error("Razorpay credentials are not configured for refunds");
    }
    const auth = Buffer.from(`${this.keyId}:${this.keySecret}`).toString("base64");
    const res = await fetch(`https://api.razorpay.com/v1/payments/${gatewayPaymentId}/refund`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: amountPaise,
        notes: reason ? { reason } : undefined,
      }),
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Razorpay refund failed: ${errText}`);
    }
    const data = (await res.json()) as { id: string; status: string };
    return { refundId: data.id, status: data.status };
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
