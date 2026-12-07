import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { seedSuperadmin } from "./superadmin.seed.js";
import { seedDemoClientAndOrg } from "./demo-client.seed.js";
import { seedDemoTeam } from "./team.seed.js";
import { seedDemoChannels } from "./channels.seed.js";
import { seedDemoContacts } from "./contacts.seed.js";
import { seedDemoInbox } from "./conversations.seed.js";
import { seedDemoCampaignsAndSupport } from "./campaigns.seed.js";
import { seedPlansAndBilling } from "./plans.seed.js";

const prisma = new PrismaClient();

async function seedPricingConfigs() {
  const defaults = [
    { channel: "sms", type: "promotional_sms", supplierCost: 0.08, sellingPrice: 0.14, grossMargin: 0.06, description: "Promotional SMS (Non-DND)" },
    { channel: "sms", type: "transactional_sms", supplierCost: 0.09, sellingPrice: 0.16, grossMargin: 0.07, description: "Transactional & OTP SMS" },
    { channel: "whatsapp", type: "whatsapp_marketing", supplierCost: 0.72, sellingPrice: 0.85, grossMargin: 0.13, description: "WhatsApp Marketing Conversation" },
    { channel: "whatsapp", type: "whatsapp_utility", supplierCost: 0.30, sellingPrice: 0.42, grossMargin: 0.12, description: "WhatsApp Utility Conversation" },
  ];

  for (const p of defaults) {
    await prisma.pricingConfig.upsert({
      where: { type: p.type },
      update: {},
      create: p,
    });
  }
  console.log("✔ Default pricing configurations ready.");
}

async function main() {
  console.log("Starting Smsunmukt database seed...");
  await seedSuperadmin(prisma);
  await seedPricingConfigs();
  await seedPlansAndBilling(prisma);

  const shouldSeedDemo =
    process.env.NODE_ENV !== "production" || process.env.SEED_DEMO_DATA === "true";

  if (shouldSeedDemo) {
    const { organization } = await seedDemoClientAndOrg(prisma);
    const team = await seedDemoTeam(prisma, organization.id);
    const channels = await seedDemoChannels(prisma, organization.id);
    const contacts = await seedDemoContacts(prisma, organization.id);
    await seedDemoInbox(prisma, organization.id, channels, contacts, team);
    await seedDemoCampaignsAndSupport(prisma, organization.id, organization.businessName);
  } else {
    console.log("Production mode detected (SEED_DEMO_DATA != true): skipping demo data.");
  }

  console.log("Smsunmukt database seed completed successfully.");
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
