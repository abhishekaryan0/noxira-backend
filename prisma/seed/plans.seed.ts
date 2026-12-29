import type { PrismaClient } from "@prisma/client";

export interface PlanSeedDefinition {
  key: string;
  name: string;
  description: string;
  status: "ACTIVE" | "DRAFT" | "ARCHIVED";
  visibility: "PUBLIC" | "PRIVATE";
  isFeatured: boolean;
  isEnterprise: boolean;
  displayOrder: number;
  trialDays: number;
  gracePeriodDays: number;
  monthlyPrice: number;
  annualPrice: number;
  additionalSeatPrice?: number;
  additionalChannelPrice?: number;
  features: Array<{ key: string; enabled: boolean }>;
  limits: Array<{ key: string; value: number | null; isUnlimited?: boolean; resetPeriod?: string }>;
}

export const DEFAULT_PLAN_SEEDS: PlanSeedDefinition[] = [
  {
    key: "starter",
    name: "Starter",
    description: "Essential omnichannel inbox and messaging for small teams getting started.",
    status: "ACTIVE",
    visibility: "PUBLIC",
    isFeatured: false,
    isEnterprise: false,
    displayOrder: 1,
    trialDays: 14,
    gracePeriodDays: 3,
    monthlyPrice: 999,
    annualPrice: 9990,
    additionalSeatPrice: 299,
    additionalChannelPrice: 399,
    features: [
      { key: "inbox.enabled", enabled: true },
      { key: "contacts.enabled", enabled: true },
      { key: "broadcasts.enabled", enabled: true },
      { key: "automation.enabled", enabled: true },
      { key: "analytics.basic", enabled: true },
      { key: "analytics.advanced", enabled: false },
      { key: "team.assignment", enabled: true },
      { key: "team.custom_roles", enabled: false },
      { key: "channels.facebook", enabled: true },
      { key: "channels.instagram", enabled: true },
      { key: "channels.whatsapp", enabled: true },
      { key: "channels.telegram", enabled: true },
      { key: "channels.telegram.bot", enabled: true },
      { key: "channels.telegram.personal", enabled: true },
      { key: "channels.website_widget", enabled: true },
      { key: "channels.email", enabled: false },
      { key: "email.campaigns.enabled", enabled: false },
      { key: "api.access", enabled: false },
      { key: "ai.assistant", enabled: false },
      { key: "ai.advanced", enabled: false },
      { key: "audit_logs.advanced", enabled: false },
      { key: "support.priority", enabled: false },
    ],
    limits: [
      { key: "seats.max", value: 2 },
      { key: "channels.facebook.max", value: 1 },
      { key: "channels.instagram.max", value: 1 },
      { key: "channels.whatsapp.max", value: 1 },
      { key: "channels.telegram.max", value: 1 },
      { key: "channels.telegram.bot.max", value: 1 },
      { key: "channels.telegram.personal.max", value: 1 },
      { key: "widgets.max", value: 1 },
      { key: "channels.email.max", value: 0 },
      { key: "contacts.max", value: 500 },
      { key: "broadcasts.monthly", value: 5, resetPeriod: "MONTHLY" },
      { key: "broadcast_recipients.monthly", value: 500, resetPeriod: "MONTHLY" },
      { key: "email.sends.monthly", value: 0, resetPeriod: "MONTHLY" },
      { key: "automation.active.max", value: 2 },
      { key: "automation.executions.monthly", value: 500, resetPeriod: "MONTHLY" },
      { key: "ai.credits.monthly", value: 0, resetPeriod: "MONTHLY" },
      { key: "api.requests.monthly", value: 0, resetPeriod: "MONTHLY" },
      { key: "storage.bytes.max", value: 536870912 }, // 512 MB
    ],
  },
  {
    key: "growth",
    name: "Growth",
    description: "Built for growing teams scaling multi-channel customer support and campaigns.",
    status: "ACTIVE",
    visibility: "PUBLIC",
    isFeatured: false,
    isEnterprise: false,
    displayOrder: 2,
    trialDays: 14,
    gracePeriodDays: 5,
    monthlyPrice: 2499,
    annualPrice: 24990,
    additionalSeatPrice: 249,
    additionalChannelPrice: 349,
    features: [
      { key: "inbox.enabled", enabled: true },
      { key: "contacts.enabled", enabled: true },
      { key: "broadcasts.enabled", enabled: true },
      { key: "automation.enabled", enabled: true },
      { key: "analytics.basic", enabled: true },
      { key: "analytics.advanced", enabled: false },
      { key: "team.assignment", enabled: true },
      { key: "team.custom_roles", enabled: false },
      { key: "channels.facebook", enabled: true },
      { key: "channels.instagram", enabled: true },
      { key: "channels.whatsapp", enabled: true },
      { key: "channels.telegram", enabled: true },
      { key: "channels.telegram.bot", enabled: true },
      { key: "channels.telegram.personal", enabled: true },
      { key: "channels.website_widget", enabled: true },
      { key: "channels.email", enabled: true },
      { key: "email.campaigns.enabled", enabled: false },
      { key: "api.access", enabled: false },
      { key: "ai.assistant", enabled: true },
      { key: "ai.advanced", enabled: false },
      { key: "audit_logs.advanced", enabled: false },
      { key: "support.priority", enabled: false },
    ],
    limits: [
      { key: "seats.max", value: 5 },
      { key: "channels.facebook.max", value: 2 },
      { key: "channels.instagram.max", value: 2 },
      { key: "channels.whatsapp.max", value: 1 },
      { key: "channels.telegram.max", value: 2 },
      { key: "channels.telegram.bot.max", value: 2 },
      { key: "channels.telegram.personal.max", value: 2 },
      { key: "widgets.max", value: 2 },
      { key: "channels.email.max", value: 1 },
      { key: "contacts.max", value: 2500 },
      { key: "broadcasts.monthly", value: 20, resetPeriod: "MONTHLY" },
      { key: "broadcast_recipients.monthly", value: 2500, resetPeriod: "MONTHLY" },
      { key: "email.sends.monthly", value: 0, resetPeriod: "MONTHLY" },
      { key: "automation.active.max", value: 5 },
      { key: "automation.executions.monthly", value: 2500, resetPeriod: "MONTHLY" },
      { key: "ai.credits.monthly", value: 500, resetPeriod: "MONTHLY" },
      { key: "api.requests.monthly", value: 10000, resetPeriod: "MONTHLY" },
      { key: "storage.bytes.max", value: 2147483647 }, // ~2 GB
    ],
  },
  {
    key: "professional",
    name: "Professional",
    description: "Advanced routing, analytics, API access, and AI capabilities for established brands.",
    status: "ACTIVE",
    visibility: "PUBLIC",
    isFeatured: true,
    isEnterprise: false,
    displayOrder: 3,
    trialDays: 14,
    gracePeriodDays: 7,
    monthlyPrice: 4999,
    annualPrice: 49990,
    additionalSeatPrice: 199,
    additionalChannelPrice: 299,
    features: [
      { key: "inbox.enabled", enabled: true },
      { key: "contacts.enabled", enabled: true },
      { key: "broadcasts.enabled", enabled: true },
      { key: "automation.enabled", enabled: true },
      { key: "analytics.basic", enabled: true },
      { key: "analytics.advanced", enabled: true },
      { key: "team.assignment", enabled: true },
      { key: "team.custom_roles", enabled: false },
      { key: "channels.facebook", enabled: true },
      { key: "channels.instagram", enabled: true },
      { key: "channels.whatsapp", enabled: true },
      { key: "channels.telegram", enabled: true },
      { key: "channels.telegram.bot", enabled: true },
      { key: "channels.telegram.personal", enabled: true },
      { key: "channels.website_widget", enabled: true },
      { key: "channels.email", enabled: true },
      { key: "email.campaigns.enabled", enabled: true },
      { key: "api.access", enabled: true },
      { key: "ai.assistant", enabled: true },
      { key: "ai.advanced", enabled: true },
      { key: "audit_logs.advanced", enabled: true },
      { key: "support.priority", enabled: true },
    ],
    limits: [
      { key: "seats.max", value: 10 },
      { key: "channels.facebook.max", value: 5 },
      { key: "channels.instagram.max", value: 5 },
      { key: "channels.whatsapp.max", value: 3 },
      { key: "channels.telegram.max", value: 5 },
      { key: "channels.telegram.bot.max", value: 5 },
      { key: "channels.telegram.personal.max", value: 3 },
      { key: "widgets.max", value: 5 },
      { key: "channels.email.max", value: 3 },
      { key: "contacts.max", value: 10000 },
      { key: "broadcasts.monthly", value: 50, resetPeriod: "MONTHLY" },
      { key: "broadcast_recipients.monthly", value: 10000, resetPeriod: "MONTHLY" },
      { key: "email.sends.monthly", value: 5000, resetPeriod: "MONTHLY" },
      { key: "automation.active.max", value: 20 },
      { key: "automation.executions.monthly", value: 10000, resetPeriod: "MONTHLY" },
      { key: "ai.credits.monthly", value: 2500, resetPeriod: "MONTHLY" },
      { key: "api.requests.monthly", value: 50000, resetPeriod: "MONTHLY" },
      { key: "storage.bytes.max", value: 1073741824 }, // 1 GB per unit -> Int32 safe
    ],
  },
  {
    key: "business",
    name: "Business",
    description: "High-capacity omnichannel operations with custom roles, advanced API, and priority SLA.",
    status: "ACTIVE",
    visibility: "PUBLIC",
    isFeatured: false,
    isEnterprise: false,
    displayOrder: 4,
    trialDays: 14,
    gracePeriodDays: 7,
    monthlyPrice: 9999,
    annualPrice: 99990,
    additionalSeatPrice: 149,
    additionalChannelPrice: 249,
    features: [
      { key: "inbox.enabled", enabled: true },
      { key: "contacts.enabled", enabled: true },
      { key: "broadcasts.enabled", enabled: true },
      { key: "automation.enabled", enabled: true },
      { key: "analytics.basic", enabled: true },
      { key: "analytics.advanced", enabled: true },
      { key: "team.assignment", enabled: true },
      { key: "team.custom_roles", enabled: true },
      { key: "channels.facebook", enabled: true },
      { key: "channels.instagram", enabled: true },
      { key: "channels.whatsapp", enabled: true },
      { key: "channels.telegram", enabled: true },
      { key: "channels.telegram.bot", enabled: true },
      { key: "channels.telegram.personal", enabled: true },
      { key: "channels.website_widget", enabled: true },
      { key: "channels.email", enabled: true },
      { key: "email.campaigns.enabled", enabled: true },
      { key: "api.access", enabled: true },
      { key: "ai.assistant", enabled: true },
      { key: "ai.advanced", enabled: true },
      { key: "audit_logs.advanced", enabled: true },
      { key: "support.priority", enabled: true },
    ],
    limits: [
      { key: "seats.max", value: 25 },
      { key: "channels.facebook.max", value: 10 },
      { key: "channels.instagram.max", value: 10 },
      { key: "channels.whatsapp.max", value: 5 },
      { key: "channels.telegram.max", value: 10 },
      { key: "channels.telegram.bot.max", value: 10 },
      { key: "channels.telegram.personal.max", value: 5 },
      { key: "widgets.max", value: 10 },
      { key: "channels.email.max", value: 10 },
      { key: "contacts.max", value: 50000 },
      { key: "broadcasts.monthly", value: null, isUnlimited: true, resetPeriod: "MONTHLY" },
      { key: "broadcast_recipients.monthly", value: 50000, resetPeriod: "MONTHLY" },
      { key: "email.sends.monthly", value: 25000, resetPeriod: "MONTHLY" },
      { key: "automation.active.max", value: 50 },
      { key: "automation.executions.monthly", value: 50000, resetPeriod: "MONTHLY" },
      { key: "ai.credits.monthly", value: 10000, resetPeriod: "MONTHLY" },
      { key: "api.requests.monthly", value: 250000, resetPeriod: "MONTHLY" },
      { key: "storage.bytes.max", value: 2147483647 },
    ],
  },
  {
    key: "enterprise",
    name: "Enterprise",
    description: "Custom contract pricing, dedicated infrastructure, unlimited allowances, and postpaid options.",
    status: "ACTIVE",
    visibility: "PRIVATE",
    isFeatured: false,
    isEnterprise: true,
    displayOrder: 5,
    trialDays: 0,
    gracePeriodDays: 14,
    monthlyPrice: 0,
    annualPrice: 0,
    features: [
      { key: "inbox.enabled", enabled: true },
      { key: "contacts.enabled", enabled: true },
      { key: "broadcasts.enabled", enabled: true },
      { key: "automation.enabled", enabled: true },
      { key: "analytics.basic", enabled: true },
      { key: "analytics.advanced", enabled: true },
      { key: "team.assignment", enabled: true },
      { key: "team.custom_roles", enabled: true },
      { key: "channels.facebook", enabled: true },
      { key: "channels.instagram", enabled: true },
      { key: "channels.whatsapp", enabled: true },
      { key: "channels.telegram", enabled: true },
      { key: "channels.telegram.bot", enabled: true },
      { key: "channels.telegram.personal", enabled: true },
      { key: "channels.website_widget", enabled: true },
      { key: "channels.email", enabled: true },
      { key: "email.campaigns.enabled", enabled: true },
      { key: "api.access", enabled: true },
      { key: "ai.assistant", enabled: true },
      { key: "ai.advanced", enabled: true },
      { key: "audit_logs.advanced", enabled: true },
      { key: "support.priority", enabled: true },
    ],
    limits: [
      { key: "seats.max", value: null, isUnlimited: true },
      { key: "channels.facebook.max", value: null, isUnlimited: true },
      { key: "channels.instagram.max", value: null, isUnlimited: true },
      { key: "channels.whatsapp.max", value: null, isUnlimited: true },
      { key: "channels.telegram.max", value: null, isUnlimited: true },
      { key: "channels.telegram.bot.max", value: null, isUnlimited: true },
      { key: "channels.telegram.personal.max", value: null, isUnlimited: true },
      { key: "widgets.max", value: null, isUnlimited: true },
      { key: "channels.email.max", value: null, isUnlimited: true },
      { key: "contacts.max", value: null, isUnlimited: true },
      { key: "broadcasts.monthly", value: null, isUnlimited: true, resetPeriod: "MONTHLY" },
      { key: "broadcast_recipients.monthly", value: null, isUnlimited: true, resetPeriod: "MONTHLY" },
      { key: "email.sends.monthly", value: null, isUnlimited: true, resetPeriod: "MONTHLY" },
      { key: "automation.active.max", value: null, isUnlimited: true },
      { key: "automation.executions.monthly", value: null, isUnlimited: true, resetPeriod: "MONTHLY" },
      { key: "ai.credits.monthly", value: null, isUnlimited: true, resetPeriod: "MONTHLY" },
      { key: "api.requests.monthly", value: null, isUnlimited: true, resetPeriod: "MONTHLY" },
      { key: "storage.bytes.max", value: null, isUnlimited: true },
    ],
  },
];

export async function seedPlansAndBilling(prisma: PrismaClient) {
  for (const def of DEFAULT_PLAN_SEEDS) {
    const existing = await prisma.plan.findUnique({ where: { key: def.key } });
    if (!existing) {
      const plan = await prisma.plan.create({
        data: {
          key: def.key,
          name: def.name,
          description: def.description,
          status: def.status,
          visibility: def.visibility,
          isFeatured: def.isFeatured,
          isEnterprise: def.isEnterprise,
          displayOrder: def.displayOrder,
          currency: "INR",
          trialDays: def.trialDays,
          gracePeriodDays: def.gracePeriodDays,
        },
      });

      const version = await prisma.planVersion.create({
        data: {
          planId: plan.id,
          version: 1,
          isCurrent: true,
          monthlyPrice: def.monthlyPrice,
          annualPrice: def.annualPrice,
          currency: "INR",
          billingInterval: def.isEnterprise ? "CUSTOM" : "MONTHLY",
          overagePolicy: "BLOCK",
          additionalSeatPrice: def.additionalSeatPrice ?? null,
          additionalChannelPrice: def.additionalChannelPrice ?? null,
          usageResetPolicy: "MONTHLY_PERIOD",
          upgradePolicy: "IMMEDIATE_PRORATED",
          downgradePolicy: "NEXT_PERIOD",
        },
      });

      await prisma.planFeature.createMany({
        data: def.features.map((f) => ({
          planVersionId: version.id,
          featureKey: f.key,
          enabled: f.enabled,
        })),
      });

      await prisma.planLimit.createMany({
        data: def.limits.map((l) => ({
          planVersionId: version.id,
          limitKey: l.key,
          limitValue: l.value,
          isUnlimited: l.isUnlimited ?? false,
          resetPeriod: l.resetPeriod ?? null,
        })),
      });
    } else {
      const currentVersion = await prisma.planVersion.findFirst({
        where: { planId: existing.id, isCurrent: true },
        include: { features: true, limits: true },
      });
      if (currentVersion) {
        const existingFeatureKeys = new Set(currentVersion.features.map((f) => f.featureKey));
        const missingFeatures = def.features.filter((f) => !existingFeatureKeys.has(f.key));
        if (missingFeatures.length > 0) {
          await prisma.planFeature.createMany({
            data: missingFeatures.map((f) => ({
              planVersionId: currentVersion.id,
              featureKey: f.key,
              enabled: f.enabled,
            })),
          });
        }

        const existingLimitKeys = new Set(currentVersion.limits.map((l) => l.limitKey));
        const missingLimits = def.limits.filter((l) => !existingLimitKeys.has(l.key));
        if (missingLimits.length > 0) {
          await prisma.planLimit.createMany({
            data: missingLimits.map((l) => ({
              planVersionId: currentVersion.id,
              limitKey: l.key,
              limitValue: l.value,
              isUnlimited: l.isUnlimited ?? false,
              resetPeriod: l.resetPeriod ?? null,
            })),
          });
        }
      }
    }
  }

  // Default Add-ons
  const addOns = [
    {
      key: "extra_seat",
      name: "Additional Team Seat",
      description: "Add an extra team member seat to your workspace.",
      pricingModel: "PER_UNIT" as const,
      price: 249,
      billingInterval: "MONTHLY" as const,
      supportsQuantity: true,
      maxQuantity: 100,
      eligiblePlanKeys: ["starter", "growth", "professional", "business"],
      entitlementType: "LIMIT",
      entitlementKey: "seats.max",
      entitlementValue: 1,
    },
    {
      key: "extra_whatsapp_number",
      name: "Additional WhatsApp Number",
      description: "Connect an additional WhatsApp Business phone number.",
      pricingModel: "PER_UNIT" as const,
      price: 499,
      billingInterval: "MONTHLY" as const,
      supportsQuantity: true,
      maxQuantity: 25,
      eligiblePlanKeys: ["starter", "growth", "professional", "business"],
      entitlementType: "LIMIT",
      entitlementKey: "channels.whatsapp.max",
      entitlementValue: 1,
    },
    {
      key: "extra_facebook_page",
      name: "Additional Facebook Page",
      description: "Connect an additional Facebook Messenger page.",
      pricingModel: "PER_UNIT" as const,
      price: 299,
      billingInterval: "MONTHLY" as const,
      supportsQuantity: true,
      maxQuantity: 25,
      eligiblePlanKeys: ["starter", "growth", "professional", "business"],
      entitlementType: "LIMIT",
      entitlementKey: "channels.facebook.max",
      entitlementValue: 1,
    },
    {
      key: "extra_instagram_account",
      name: "Additional Instagram Account",
      description: "Connect an additional Instagram Direct Messaging account.",
      pricingModel: "PER_UNIT" as const,
      price: 299,
      billingInterval: "MONTHLY" as const,
      supportsQuantity: true,
      maxQuantity: 25,
      eligiblePlanKeys: ["starter", "growth", "professional", "business"],
      entitlementType: "LIMIT",
      entitlementKey: "channels.instagram.max",
      entitlementValue: 1,
    },
    {
      key: "extra_website_widget",
      name: "Additional Website Widget",
      description: "Deploy an additional live chat widget on another domain.",
      pricingModel: "PER_UNIT" as const,
      price: 299,
      billingInterval: "MONTHLY" as const,
      supportsQuantity: true,
      maxQuantity: 25,
      eligiblePlanKeys: ["starter", "growth", "professional", "business"],
      entitlementType: "LIMIT",
      entitlementKey: "widgets.max",
      entitlementValue: 1,
    },
    {
      key: "ai_credits_pack_1000",
      name: "AI Credits Pack (1,000 Credits)",
      description: "Monthly pack of 1,000 AI assistant and summary credits.",
      pricingModel: "PER_UNIT" as const,
      price: 499,
      billingInterval: "MONTHLY" as const,
      supportsQuantity: true,
      maxQuantity: 50,
      eligiblePlanKeys: ["starter", "growth", "professional", "business"],
      entitlementType: "LIMIT",
      entitlementKey: "ai.credits.monthly",
      entitlementValue: 1000,
    },
    {
      key: "advanced_analytics_addon",
      name: "Advanced Analytics",
      description: "Unlock advanced funnel, SLA, and conversion analytics.",
      pricingModel: "FLAT" as const,
      price: 799,
      billingInterval: "MONTHLY" as const,
      supportsQuantity: false,
      maxQuantity: 1,
      eligiblePlanKeys: ["starter", "growth"],
      entitlementType: "FEATURE",
      entitlementKey: "analytics.advanced",
      entitlementValue: 1,
    },
    {
      key: "api_access_addon",
      name: "API Access",
      description: "Unlock REST API access and 25,000 monthly API requests.",
      pricingModel: "FLAT" as const,
      price: 999,
      billingInterval: "MONTHLY" as const,
      supportsQuantity: false,
      maxQuantity: 1,
      eligiblePlanKeys: ["starter", "growth"],
      entitlementType: "FEATURE",
      entitlementKey: "api.access",
      entitlementValue: 1,
    },
  ];

  for (const addon of addOns) {
    await prisma.addOn.upsert({
      where: { key: addon.key },
      update: {},
      create: addon,
    });
  }

  // Default Tax Configuration (India GST 18%)
  const existingTax = await prisma.taxConfiguration.findFirst({
    where: { countryCode: "IN", isDefault: true },
  });
  if (!existingTax) {
    await prisma.taxConfiguration.create({
      data: {
        name: "India GST (18%)",
        countryCode: "IN",
        taxType: "GST",
        rate: 18.0,
        appliesTo: "ALL",
        isDefault: true,
        isActive: true,
      },
    });
  }

  // Default Usage Pricing (WhatsApp & SMS)
  const existingUsagePricing = await prisma.usagePricing.count();
  if (existingUsagePricing === 0) {
    await prisma.usagePricing.createMany({
      data: [
        {
          channel: "whatsapp",
          provider: "meta_cloud",
          countryCode: "IN",
          category: "marketing",
          route: "default",
          providerCost: 0.72,
          markupAmount: 0.13,
          customerPrice: 0.85,
          taxRate: 18.0,
        },
        {
          channel: "whatsapp",
          provider: "meta_cloud",
          countryCode: "IN",
          category: "utility",
          route: "default",
          providerCost: 0.30,
          markupAmount: 0.12,
          customerPrice: 0.42,
          taxRate: 18.0,
        },
        {
          channel: "whatsapp",
          provider: "meta_cloud",
          countryCode: "IN",
          category: "authentication",
          route: "default",
          providerCost: 0.25,
          markupAmount: 0.10,
          customerPrice: 0.35,
          taxRate: 18.0,
        },
        {
          channel: "sms",
          provider: "dlt_gateway",
          countryCode: "IN",
          category: "transactional",
          route: "default",
          providerCost: 0.09,
          markupAmount: 0.07,
          customerPrice: 0.16,
          taxRate: 18.0,
        },
        {
          channel: "sms",
          provider: "dlt_gateway",
          countryCode: "IN",
          category: "promotional",
          route: "default",
          providerCost: 0.08,
          markupAmount: 0.06,
          customerPrice: 0.14,
          taxRate: 18.0,
        },
      ],
    });
  }

  console.log("✔ Subscription plans, add-ons, tax & usage pricing ready.");
}
