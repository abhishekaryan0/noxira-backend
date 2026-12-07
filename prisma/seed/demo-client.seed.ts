import bcrypt from "bcrypt";
import type { PrismaClient } from "@prisma/client";

export async function seedDemoClientAndOrg(prisma: PrismaClient) {
  const email = (process.env.DEMO_CLIENT_EMAIL || "demo@noxira.in").toLowerCase().trim();
  const password = process.env.DEMO_CLIENT_PASSWORD || "Demo@123456";
  const orgName = "Noxira Demo Company";

  const passwordHash = await bcrypt.hash(password, 12);

  const user = await prisma.user.upsert({
    where: { email },
    update: {},
    create: {
      email,
      passwordHash,
      name: "Aarav Mehta",
      role: "CLIENT",
      status: "ACTIVE",
    },
  });

  const organization = await prisma.customerProfile.upsert({
    where: { email },
    update: {},
    create: {
      userId: user.id,
      businessName: orgName,
      ownerName: "Aarav Mehta",
      email,
      mobile: "9810011223",
      businessCategory: "E-Commerce & Retail",
      city: "Bengaluru",
      state: "Karnataka",
      gstin: "29DEMOC1234F1Z5",
      dltEntityId: "1101999888777666555",
      walletBalance: 25000.0,
      totalMessages: 1480,
      accountStatus: "ACTIVE",
    },
  });

  // Initial wallet transaction & invoice (idempotent by reference)
  const existingTxn = await prisma.walletTransaction.findFirst({
    where: { customerId: organization.id, reference: "DEMO-INIT-RCH-001" },
  });
  if (!existingTxn) {
    await prisma.walletTransaction.create({
      data: {
        customerId: organization.id,
        type: "RECHARGE",
        amount: 25000.0,
        previousBalance: 0.0,
        newBalance: 25000.0,
        reference: "DEMO-INIT-RCH-001",
        description: "Demo workspace initial wallet balance",
        paymentMethod: "UPI",
      },
    });
  }

  await prisma.invoice.upsert({
    where: { invoiceNumber: "INV-DEMO-2026-001" },
    update: {},
    create: {
      invoiceNumber: "INV-DEMO-2026-001",
      customerId: organization.id,
      businessName: organization.businessName,
      ownerName: organization.ownerName,
      gstin: organization.gstin || "N/A",
      billingAddress: `${organization.city}, ${organization.state}`,
      amount: 25000.0,
      gst: 4500.0,
      totalAmount: 29500.0,
      paymentStatus: "paid",
      description: "Demo Company Wallet Recharge",
      transactionReference: "DEMO-INIT-RCH-001",
    },
  });

  await prisma.wallet.upsert({
    where: { customerId: organization.id },
    update: {},
    create: {
      customerId: organization.id,
      currency: "INR",
      balance: 25000.0,
      minBalanceAlert: 500.0,
    },
  });

  const existingSub = await prisma.subscription.findFirst({
    where: { customerId: organization.id, isCurrent: true },
  });
  if (!existingSub) {
    const proPlan = await prisma.plan.findUnique({
      where: { key: "professional" },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    });
    if (proPlan && proPlan.versions[0]) {
      const now = new Date();
      const periodEnd = new Date(now);
      periodEnd.setMonth(periodEnd.getMonth() + 1);
      await prisma.subscription.create({
        data: {
          customerId: organization.id,
          planId: proPlan.id,
          planVersionId: proPlan.versions[0].id,
          status: "ACTIVE",
          billingInterval: "MONTHLY",
          currency: "INR",
          unitAmount: proPlan.versions[0].monthlyPrice,
          currentPeriodStart: now,
          currentPeriodEnd: periodEnd,
          isCurrent: true,
        },
      });
    }
  }

  console.log("✔ Demo Client & Organization ready:", email, "->", organization.businessName);
  return { user, organization };
}
