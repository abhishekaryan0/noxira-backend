import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  addMoney,
  calculateProrationPaise,
  calculateTaxPaise,
  fromPaise,
  subtractMoney,
  toPaise,
} from "../src/utils/money.js";
import { ApiError } from "../src/utils/api-error.js";
import { RazorpayGatewayAdapter } from "../src/modules/billing/payment-gateway.adapter.js";
import { resolveTenantCustomerId, requireRoles } from "../src/middleware/auth.middleware.js";
import { requirePermissions } from "../src/middleware/rbac.middleware.js";
import { requireFeature, requireLimit } from "../src/middleware/entitlement.middleware.js";
import { entitlementService } from "../src/modules/billing/entitlement.service.js";
import { invoiceService } from "../src/modules/billing/invoice.service.js";
import { DEFAULT_PLAN_SEEDS } from "../prisma/seed/plans.seed.js";

test("integer-paise money arithmetic avoids floating-point drift", () => {
  assert.equal(addMoney(0.1, 0.2), 0.3);
  assert.equal(subtractMoney(1000.0, 0.85), 999.15);
  assert.equal(toPaise(2499.99), 249999);
  assert.equal(fromPaise(249999), 2499.99);
  assert.equal(calculateTaxPaise(toPaise(999), 18), 17982);
  // Halfway through 30-day period upgrading from ₹999 to ₹2,499
  const prorated = calculateProrationPaise(toPaise(2499 - 999), 15, 30);
  assert.equal(fromPaise(prorated), 750);
});

test("RazorpayGatewayAdapter verifies valid HMAC-SHA256 payment and webhook signatures", () => {
  process.env.RAZORPAY_KEY_SECRET = "test_rzp_secret_123456";
  process.env.RAZORPAY_WEBHOOK_SECRET = "test_wh_secret_123456";

  const adapter = new RazorpayGatewayAdapter();
  const orderId = "order_test_001";
  const paymentId = "pay_test_001";
  const validPaySig = crypto
    .createHmac("sha256", "test_rzp_secret_123456")
    .update(`${orderId}|${paymentId}`)
    .digest("hex");

  assert.equal(
    adapter.verifyPaymentSignature({
      gatewayOrderId: orderId,
      gatewayPaymentId: paymentId,
      gatewaySignature: validPaySig,
    }),
    true,
  );
  assert.equal(
    adapter.verifyPaymentSignature({
      gatewayOrderId: orderId,
      gatewayPaymentId: paymentId,
      gatewaySignature: "0".repeat(64),
    }),
    false,
  );

  const rawBody = JSON.stringify({ event: "payment.captured", id: "evt_1" });
  const validWhSig = crypto
    .createHmac("sha256", "test_wh_secret_123456")
    .update(rawBody)
    .digest("hex");

  assert.equal(adapter.verifyWebhookSignature(rawBody, validWhSig), true);
  assert.equal(adapter.verifyWebhookSignature(rawBody, "invalid_sig"), false);
  assert.equal(adapter.verifyWebhookSignature(`${rawBody}tamper`, validWhSig), false);
});

test("tenant isolation prevents workspaceId spoofing and blocks agents from billing", () => {
  const clientReq: any = {
    user: {
      id: "u1",
      role: "CLIENT",
      workspaceRole: "CLIENT_OWNER",
      customerId: "workspace-A",
      permissions: ["billing.view", "billing.manage"],
    },
  };
  // Even if client passes workspace-B in query/body, resolveTenantCustomerId enforces workspace-A
  assert.equal(resolveTenantCustomerId(clientReq, "workspace-B"), "workspace-A");

  // Agent without billing.view is blocked by requirePermissions
  const agentReq: any = {
    user: {
      id: "u2",
      role: "CLIENT",
      workspaceRole: "AGENT",
      customerId: "workspace-A",
      permissions: ["inbox.view_assigned", "inbox.reply"],
    },
  };
  let nextErr: any = null;
  requirePermissions("billing.view")(agentReq, {} as any, (err?: unknown) => {
    nextErr = err;
  });
  assert.ok(nextErr instanceof ApiError);
  assert.equal(nextErr.statusCode, 403);

  // Client Owner is blocked from Superadmin routes
  let roleErr: any = null;
  requireRoles("SUPER_ADMIN", "ADMIN")(clientReq, {} as any, (err?: unknown) => {
    roleErr = err;
  });
  assert.ok(roleErr instanceof ApiError);
  assert.equal(roleErr.statusCode, 403);
});

test("structured ApiError helpers expose PLAN_LIMIT_REACHED and FEATURE_LOCKED codes", () => {
  const limitErr = ApiError.planLimitReached({
    feature: "seats.max",
    limit: 5,
    currentUsage: 5,
    requested: 1,
    message: "Your Growth plan includes 5 team members.",
  });
  assert.equal(limitErr.statusCode, 403);
  assert.equal(limitErr.code, "PLAN_LIMIT_REACHED");

  const lockErr = ApiError.featureLocked("analytics.advanced", "Upgrade required");
  assert.equal(lockErr.statusCode, 403);
  assert.equal(lockErr.code, "FEATURE_LOCKED");
});

test("invoiceService generates valid PDF 1.4 buffer", () => {
  const pdf = invoiceService.generateInvoicePdfBuffer({
    invoiceNumber: "INV-2026-000123",
    createdAt: new Date("2026-12-06T00:00:00Z"),
    paymentStatus: "paid",
    invoiceType: "SUBSCRIPTION",
    transactionReference: "pay_test_123",
    businessName: "Noxira Test Org",
    ownerName: "Test Owner",
    gstin: "29ABCDE1234F1Z5",
    billingAddress: "Bengaluru, Karnataka",
    placeOfSupply: "Karnataka",
    description: "Professional Plan (MONTHLY)",
    amount: 4999,
    taxRate: 18,
    gst: 899.82,
    totalAmount: 5898.82,
    lineItems: [
      {
        description: "Professional Plan (MONTHLY)",
        quantity: 1,
        unitPrice: 4999,
        taxAmount: 899.82,
        totalAmount: 5898.82,
      },
    ],
  });

  const text = pdf.toString("utf8");
  assert.ok(text.startsWith("%PDF-1.4"));
  assert.ok(text.includes("INV-2026-000123"));
  assert.ok(text.includes("5898.82"));
  assert.ok(text.endsWith("%%EOF"));
});

test("default plan seeds define 5 plans and explicit unlimited flags for Enterprise", () => {
  const keys = DEFAULT_PLAN_SEEDS.map((p) => p.key);
  assert.deepEqual(keys, ["starter", "growth", "professional", "business", "enterprise"]);

  const enterprise = DEFAULT_PLAN_SEEDS.find((p) => p.key === "enterprise")!;
  assert.equal(enterprise.isEnterprise, true);
  assert.equal(enterprise.visibility, "PRIVATE");
  assert.ok(enterprise.limits.every((l) => l.isUnlimited === true && l.value === null));
});


test("entitlement middleware blocks locked features and over-limit requests on backend", async () => {
  const origRequireFeature = entitlementService.requireFeature;
  const origEnforceLimit = entitlementService.enforceLimit;

  try {
    entitlementService.requireFeature = async (_ws: string, key: string) => {
      throw ApiError.featureLocked(key, `Feature ${key} requires upgrade`);
    };
    entitlementService.enforceLimit = async (_ws: string, key: string) => {
      throw ApiError.planLimitReached({
        feature: key,
        limit: 5,
        currentUsage: 5,
        requested: 1,
        message: "Limit reached",
      });
    };

    const clientReq: any = {
      user: {
        id: "u1",
        role: "CLIENT",
        workspaceRole: "CLIENT_OWNER",
        customerId: "ws-1",
        permissions: ["reports.view_organization"],
      },
    };

    let featErr: any = null;
    await requireFeature("analytics.advanced")(clientReq, {} as any, (err?: unknown) => {
      featErr = err;
    });
    assert.ok(featErr instanceof ApiError);
    assert.equal(featErr.statusCode, 403);
    assert.equal(featErr.code, "FEATURE_LOCKED");

    let limErr: any = null;
    await requireLimit("seats.max")(clientReq, {} as any, (err?: unknown) => {
      limErr = err;
    });
    assert.ok(limErr instanceof ApiError);
    assert.equal(limErr.statusCode, 403);
    assert.equal(limErr.code, "PLAN_LIMIT_REACHED");

    // Superadmin bypasses workspace plan checks
    const adminReq: any = {
      user: {
        id: "admin-1",
        role: "SUPER_ADMIN",
        workspaceRole: "SUPERADMIN",
        permissions: [],
      },
    };
    let adminErr: any = null;
    await requireFeature("analytics.advanced")(adminReq, {} as any, (err?: unknown) => {
      adminErr = err;
    });
    assert.equal(adminErr, undefined);
  } finally {
    entitlementService.requireFeature = origRequireFeature;
    entitlementService.enforceLimit = origEnforceLimit;
  }
});

test("pricingEngineService handles tax-exclusive, tax-inclusive, and GST splits accurately", async () => {
  const { pricingEngineService } = await import("../src/modules/billing/pricing-engine.service.js");

  // Tax-exclusive 18% GST on ₹2,499 (Growth Plan), inter-state IGST
  const excl = pricingEngineService.calculateTax({
    amountPaise: 249900,
    ratePercent: 18,
    isInclusive: false,
    isIntraState: false,
  });
  assert.equal(excl.taxableAmount, 2499);
  assert.equal(excl.taxAmount, 449.82);
  assert.equal(excl.totalAmount, 2948.82);
  assert.equal((excl.breakdown as any).igstAmount, 449.82);

  // Tax-inclusive 18% GST on ₹1,180, intra-state CGST+SGST
  const incl = pricingEngineService.calculateTax({
    amountPaise: 118000,
    ratePercent: 18,
    isInclusive: true,
    isIntraState: true,
  });
  assert.equal(incl.taxableAmount, 1000);
  assert.equal(incl.taxAmount, 180);
  assert.equal(incl.totalAmount, 1180);
  assert.equal((incl.breakdown as any).cgstAmount, 90);
  assert.equal((incl.breakdown as any).sgstAmount, 90);
});

test("pricingEngineService prevents double taxation on wallet-funded communication usage", async () => {
  const { pricingEngineService } = await import("../src/modules/billing/pricing-engine.service.js");

  // Wallet recharge already collected GST -> usage deduction must be 0% tax
  const noDoubleTax = pricingEngineService.calculateCommunicationCharge({
    providerCostPerUnit: 0.72,
    markupPerUnit: 0.13,
    customerPricePerUnit: 0.85,
    units: 10,
    taxRatePercent: 18,
    walletTaxedOnRecharge: true,
  });
  assert.equal(noDoubleTax.customerCharge, 8.5);
  assert.equal(noDoubleTax.taxAmount, 0);
  assert.equal(noDoubleTax.totalCharge, 8.5);
  assert.equal(noDoubleTax.providerCost, 7.2);
  assert.equal(noDoubleTax.markupAmount, 1.3);
});

test("pricingEngineService validates refund bounds and rejects over-refunds", async () => {
  const { pricingEngineService } = await import("../src/modules/billing/pricing-engine.service.js");

  const partial = pricingEngineService.calculateRefundAmount({
    originalAmount: 1180,
    alreadyRefunded: 0,
    requestedAmount: 500,
  });
  assert.equal(partial.refundAmount, 500);
  assert.equal(partial.remainingAfterRefund, 680);
  assert.equal(partial.isFullRefund, false);

  assert.throws(
    () =>
      pricingEngineService.calculateRefundAmount({
        originalAmount: 1180,
        alreadyRefunded: 500,
        requestedAmount: 700,
      }),
    (err: any) => err instanceof ApiError && err.statusCode === 400,
  );
});
