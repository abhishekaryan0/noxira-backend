import type { PrismaClient } from "@prisma/client";

export async function seedDemoCampaignsAndSupport(
  prisma: PrismaClient,
  customerId: string,
  businessName: string,
) {
  const existingBroadcasts = await prisma.broadcastCampaign.count({ where: { customerId } });
  if (existingBroadcasts === 0) {
    const now = Date.now();
    await prisma.broadcastCampaign.create({
      data: {
        customerId,
        customerName: businessName,
        campaignName: "Festive Season VIP Offer (Demo)",
        description: "Sample completed broadcast to VIP segment",
        channels: ["WHATSAPP", "INSTAGRAM"],
        selectedChannelIds: [],
        audienceType: "FILTERED",
        targetCount: 120,
        excludedCount: 5,
        messageContent: "Namaste {{name}}! Enjoy 20% off on your next order as a VIP member.",
        deliveryType: "NOW",
        sendingSpeed: "NORMAL",
        status: "COMPLETED",
        sent: 120,
        delivered: 116,
        read: 94,
        failed: 4,
        queued: 0,
        deliveryRate: 96.67,
        startedDate: new Date(now - 3 * 86400000),
        completedDate: new Date(now - 3 * 86400000 + 600000),
        timeline: {
          create: [
            { event: "Demo Broadcast Created", details: "Seeded demo completed campaign", type: "INFO" },
            { event: "Demo Summary Recorded", details: "116 delivered, 4 failed (sample stats)", type: "SUCCESS" },
          ],
        },
      },
    });

    await prisma.broadcastCampaign.create({
      data: {
        customerId,
        customerName: businessName,
        campaignName: "Weekend Flash Sale Announcement (Demo)",
        description: "Scheduled omnichannel promotion",
        channels: ["WHATSAPP", "MESSENGER"],
        selectedChannelIds: [],
        audienceType: "ALL",
        targetCount: 250,
        excludedCount: 10,
        messageContent: "Flash Sale starts Saturday 10 AM! Use code FLASH20.",
        deliveryType: "SCHEDULED",
        scheduledTime: new Date(now + 2 * 86400000),
        sendingSpeed: "SAFE",
        status: "SCHEDULED",
        queued: 250,
        timeline: {
          create: [
            { event: "Broadcast Scheduled", details: "Scheduled for 48 hours from now", type: "INFO" },
          ],
        },
      },
    });

    await prisma.broadcastCampaign.create({
      data: {
        customerId,
        customerName: businessName,
        campaignName: "New Product Launch Draft (Demo)",
        description: "Draft awaiting creative approval",
        channels: ["INSTAGRAM", "TELEGRAM"],
        selectedChannelIds: [],
        audienceType: "FILTERED",
        targetCount: 80,
        messageContent: "Introducing our new Summer Collection! Early access starts soon.",
        deliveryType: "NOW",
        sendingSpeed: "NORMAL",
        status: "DRAFT",
        queued: 80,
        timeline: {
          create: [
            { event: "Draft Saved", details: "Saved in draft state", type: "INFO" },
          ],
        },
      },
    });

    await prisma.broadcastCampaign.create({
      data: {
        customerId,
        customerName: businessName,
        campaignName: "Abandoned Cart Reminder (Demo)",
        description: "Paused demo campaign",
        channels: ["WHATSAPP"],
        selectedChannelIds: [],
        audienceType: "MANUAL",
        targetCount: 40,
        messageContent: "You left items in your cart! Complete checkout within 24 hours.",
        deliveryType: "NOW",
        sendingSpeed: "SAFE",
        status: "PAUSED",
        sent: 15,
        delivered: 14,
        read: 10,
        failed: 1,
        queued: 25,
        deliveryRate: 93.33,
        timeline: {
          create: [
            { event: "Broadcast Paused", details: "Paused by demo user", type: "WARNING" },
          ],
        },
      },
    });
  }

  const existingCampaigns = await prisma.campaign.count({ where: { customerId } });
  if (existingCampaigns === 0) {
    await prisma.campaign.createMany({
      data: [
        {
          customerId,
          customerName: businessName,
          campaignName: "Order OTP Verification (Demo)",
          channel: "sms",
          messageType: "transactional",
          senderId: "UNMUKT",
          messageContent: "Your verification OTP is {#var#}. Valid for 5 minutes.",
          totalRecipients: 500,
          delivered: 492,
          failed: 8,
          pending: 0,
          cost: 80.0,
          status: "COMPLETED",
        },
        {
          customerId,
          customerName: businessName,
          campaignName: "Monthly Newsletter Alert (Demo)",
          channel: "sms",
          messageType: "promotional",
          senderId: "UNMUKT",
          messageContent: "Check out our new arrivals this month at Smsunmukt Demo Store.",
          totalRecipients: 300,
          delivered: 285,
          failed: 15,
          pending: 0,
          cost: 42.0,
          status: "COMPLETED",
        },
        {
          customerId,
          customerName: businessName,
          campaignName: "Scheduled Renewal Reminder (Demo)",
          channel: "whatsapp",
          messageType: "utility",
          messageContent: "Hi {{1}}, your subscription renews in 3 days.",
          totalRecipients: 150,
          delivered: 0,
          failed: 0,
          pending: 150,
          cost: 63.0,
          status: "SCHEDULED",
          scheduledDate: new Date(Date.now() + 86400000),
        },
      ],
    });
  }

  const existingTemplates = await prisma.template.count({ where: { customerId } });
  if (existingTemplates === 0) {
    await prisma.template.createMany({
      data: [
        {
          customerId,
          name: "OTP Verification Template",
          channel: "sms",
          category: "transactional",
          content: "Your Smsunmukt OTP is {#var#}. Do not share it with anyone.",
          senderHeader: "UNMUKT",
          approvalStatus: "approved",
          variables: ["otp"],
        },
        {
          customerId,
          name: "Order Dispatch Update",
          channel: "whatsapp",
          category: "utility",
          content: "Hi {{1}}, your order {{2}} has been shipped and will arrive soon.",
          approvalStatus: "approved",
          variables: ["customer_name", "order_id"],
        },
      ],
    });
  }

  const existingHeaders = await prisma.senderHeader.count({ where: { customerId } });
  if (existingHeaders === 0) {
    await prisma.senderHeader.createMany({
      data: [
        {
          customerId,
          customerName: businessName,
          header: "UNMUKT",
          category: "transactional",
          dltEntityId: "1101999888777666555",
          dltOperator: "Jio DLT",
          description: "Primary transactional & OTP header",
          status: "APPROVED",
        },
        {
          customerId,
          customerName: businessName,
          header: "SMDEMO",
          category: "promotional",
          dltEntityId: "1101999888777666555",
          dltOperator: "Airtel DLT",
          description: "Promotional offers header",
          status: "PENDING",
        },
      ],
    });
  }

  const existingTickets = await prisma.supportTicket.count({ where: { customerId } });
  if (existingTickets === 0) {
    await prisma.supportTicket.create({
      data: {
        customerId,
        customerName: businessName,
        subject: "DLT Header Whitelisting Assistance (Demo)",
        category: "DLT Approval",
        priority: "medium",
        status: "open",
        messages: {
          create: [
            {
              sender: "customer",
              senderName: "Aarav Mehta",
              message: "Please help verify our SMDEMO promotional header on Airtel DLT.",
            },
            {
              sender: "support",
              senderName: "Super Administrator",
              message: "We have received your DLT entity details and submitted them for operator review.",
            },
          ],
        },
      },
    });
  }

  console.log("✔ Seeded demo broadcasts, campaigns, templates, headers, and support ticket.");
}
