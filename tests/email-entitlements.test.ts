import test from "node:test";
import assert from "node:assert/strict";
import {
  entitlementService,
  getEntitlementDisplayLabel,
  type ResolvedEntitlements,
} from "../src/modules/billing/entitlement.service.js";
import { DEFAULT_PLAN_SEEDS } from "../prisma/seed/plans.seed.js";

function makeEntitlements(overrides: Partial<ResolvedEntitlements>): ResolvedEntitlements {
  return {
    workspaceId: "ws-test-1",
    subscriptionId: "sub-test-1",
    planKey: "professional",
    planName: "Professional",
    planVersionId: "pv-test-1",
    status: "ACTIVE",
    overagePolicy: "BLOCK",
    currentPeriodStart: new Date("2026-12-01T00:00:00Z"),
    currentPeriodEnd: new Date("2027-01-01T00:00:00Z"),
    features: {
      "channels.email": true,
      "email.campaigns.enabled": true,
    },
    limits: {
      "channels.email.max": { limit: 3, isUnlimited: false, resetPeriod: null },
      "email.sends.monthly": { limit: 5000, isUnlimited: false, resetPeriod: "MONTHLY" },
    },
    activeAddOns: [],
    overridesApplied: 0,
    ...overrides,
  };
}

test("Email entitlement display labels and seed definitions are consistent", () => {
  assert.equal(getEntitlementDisplayLabel("channels.email"), "Email");
  assert.equal(getEntitlementDisplayLabel("channels.email.max"), "Connected Email Mailboxes");
  assert.equal(getEntitlementDisplayLabel("email.campaigns.enabled"), "Email Campaigns");
  assert.equal(getEntitlementDisplayLabel("email.sends.monthly"), "Monthly Email Sends");

  const starter = DEFAULT_PLAN_SEEDS.find((p) => p.key === "starter")!;
  const enterprise = DEFAULT_PLAN_SEEDS.find((p) => p.key === "enterprise")!;
  assert.equal(starter.features.find((f) => f.key === "channels.email")?.enabled, false);
  assert.equal(starter.limits.find((l) => l.key === "channels.email.max")?.value, 0);
  assert.equal(enterprise.features.find((f) => f.key === "channels.email")?.enabled, true);
  assert.equal(enterprise.limits.find((l) => l.key === "channels.email.max")?.isUnlimited, true);
});

test("Email entitlements enforce feature availability, limits, and subscription lifecycle", async () => {
  const origGet = entitlementService.getWorkspaceEntitlements.bind(entitlementService);
  const origUsage = entitlementService.getCurrentResourceUsage.bind(entitlementService);

  let mockEnt = makeEntitlements({});
  let mockMailboxesUsed = 0;
  let mockEmailsSent = 0;

  (entitlementService as any).getWorkspaceEntitlements = async () => mockEnt;
  (entitlementService as any).getCurrentResourceUsage = async (_ws: string, key: string) => {
    if (key === "channels.email.max") return mockMailboxesUsed;
    if (key === "email.sends.monthly") return mockEmailsSent;
    return 0;
  };

  try {
    // 1. Active plan with Email enabled & quota available -> allowed
    await entitlementService.requireFeature("ws-test-1", "channels.email");
    await entitlementService.requireFeature("ws-test-1", "email.campaigns.enabled");
    await entitlementService.enforceLimit("ws-test-1", "channels.email.max", 1);
    await entitlementService.enforceLimit("ws-test-1", "email.sends.monthly", 100);

    // 2. Mailbox limit reached -> rejected
    mockMailboxesUsed = 3;
    await assert.rejects(() => entitlementService.enforceLimit("ws-test-1", "channels.email.max", 1));

    // 3. Monthly email send allowance reached -> rejected
    mockEmailsSent = 4950;
    await assert.rejects(() => entitlementService.enforceLimit("ws-test-1", "email.sends.monthly", 100));

    // 4. Starter plan with Email disabled & 0 allowance -> rejected
    mockEnt = makeEntitlements({
      planKey: "starter",
      planName: "Starter",
      features: { "channels.email": false, "email.campaigns.enabled": false },
      limits: {
        "channels.email.max": { limit: 0, isUnlimited: false, resetPeriod: null },
        "email.sends.monthly": { limit: 0, isUnlimited: false, resetPeriod: "MONTHLY" },
      },
    });
    mockMailboxesUsed = 0;
    mockEmailsSent = 0;
    await assert.rejects(() => entitlementService.requireFeature("ws-test-1", "channels.email"));
    await assert.rejects(() => entitlementService.requireFeature("ws-test-1", "email.campaigns.enabled"));
    await assert.rejects(() => entitlementService.enforceLimit("ws-test-1", "channels.email.max", 1));

    // 5. Expired & Suspended subscriptions -> rejected
    mockEnt = makeEntitlements({ status: "EXPIRED" });
    await assert.rejects(() => entitlementService.requireFeature("ws-test-1", "channels.email"));
    mockEnt = makeEntitlements({ status: "SUSPENDED" });
    await assert.rejects(() => entitlementService.enforceLimit("ws-test-1", "email.sends.monthly", 1));

    // 6. Reactivated / Upgraded to Enterprise unlimited -> allowed
    mockEnt = makeEntitlements({
      status: "ACTIVE",
      planKey: "enterprise",
      limits: {
        "channels.email.max": { limit: null, isUnlimited: true, resetPeriod: null },
        "email.sends.monthly": { limit: null, isUnlimited: true, resetPeriod: "MONTHLY" },
      },
    });
    mockMailboxesUsed = 50;
    mockEmailsSent = 100000;
    await entitlementService.requireFeature("ws-test-1", "channels.email");
    await entitlementService.enforceLimit("ws-test-1", "channels.email.max", 1);
    await entitlementService.enforceLimit("ws-test-1", "email.sends.monthly", 5000);
  } finally {
    (entitlementService as any).getWorkspaceEntitlements = origGet;
    (entitlementService as any).getCurrentResourceUsage = origUsage;
  }
});
