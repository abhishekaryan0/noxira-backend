import type {
  ConnectedChannel,
  Contact,
  ConversationStatus,
  PriorityLevel,
  PrismaClient,
  SavedReplyCategory,
  TeamMember,
} from "@prisma/client";

const DEMO_SAVED_REPLIES: Array<{
  title: string;
  shortcut: string;
  content: string;
  category: SavedReplyCategory;
}> = [
  {
    title: "Welcome Message",
    shortcut: "/welcome",
    content: "Namaste! Welcome to Smsunmukt Demo Company. How can we assist you today?",
    category: "GREETING",
  },
  {
    title: "Business Hours",
    shortcut: "/hours",
    content: "Our support team is available Monday to Saturday, 9:30 AM to 6:30 PM IST.",
    category: "FAQ",
  },
  {
    title: "Pricing Inquiry",
    shortcut: "/pricing",
    content: "We offer flexible messaging bundles starting at ₹1,500. Let us know your monthly volume for a custom quote!",
    category: "SALES",
  },
  {
    title: "Order Status",
    shortcut: "/order",
    content: "Could you please share your order number? We will check the live dispatch status right away.",
    category: "SUPPORT",
  },
  {
    title: "Customer Support Escalation",
    shortcut: "/escalate",
    content: "We have escalated your request to our senior technical team. You will receive an update within 2 hours.",
    category: "SUPPORT",
  },
  {
    title: "Follow-up Check-in",
    shortcut: "/followup",
    content: "Hi! Just checking in to see if you had any questions about the proposal we shared earlier.",
    category: "SALES",
  },
  {
    title: "Thank You Note",
    shortcut: "/thanks",
    content: "Thank you for choosing Smsunmukt Demo Company! Please reach out anytime if you need help.",
    category: "GREETING",
  },
  {
    title: "Billing & GST Invoice",
    shortcut: "/invoice",
    content: "Your GST tax invoice is automatically generated after every recharge and available in the Invoices section.",
    category: "BILLING",
  },
  {
    title: "Product Information",
    shortcut: "/product",
    content: "Our platform unifies WhatsApp, Instagram, Messenger, Telegram, and Bulk SMS in one inbox.",
    category: "FAQ",
  },
];

export async function seedDemoInbox(
  prisma: PrismaClient,
  customerId: string,
  channels: ConnectedChannel[],
  contacts: Contact[],
  team: TeamMember[],
) {
  for (const sr of DEMO_SAVED_REPLIES) {
    await prisma.savedReply.upsert({
      where: { customerId_shortcut: { customerId, shortcut: sr.shortcut } },
      update: {},
      create: { customerId, ...sr },
    });
  }

  const existingCount = await prisma.conversation.count({ where: { customerId } });
  if (existingCount > 0) {
    console.log(`✔ Demo conversations already present (${existingCount}), skipping duplicate creation.`);
    return;
  }

  const statuses: ConversationStatus[] = ["OPEN", "UNREAD", "RESOLVED", "OPEN", "UNREAD"];
  const priorities: PriorityLevel[] = ["HIGH", "MEDIUM", "LOW"];
  const sampleQueries = [
    "Hi, I want to check the status of my recent order #ORD-4821.",
    "Can you share bulk pricing for 50,000 monthly messages?",
    "We need help setting up our WhatsApp Business profile.",
    "Thanks for the quick delivery! Everything arrived in great condition.",
    "Is API integration available for our custom ERP software?",
  ];

  const convCount = Math.min(16, contacts.length);
  for (let i = 0; i < convCount; i++) {
    const contact = contacts[i]!;
    const channel = channels[i % channels.length]!;
    const agent = team[i % team.length]!;
    const status = statuses[i % statuses.length]!;
    const priority = priorities[i % priorities.length]!;
    const query = sampleQueries[i % sampleQueries.length]!;
    const createdAt = new Date(Date.now() - (convCount - i) * 3600 * 1000);

    await prisma.conversation.create({
      data: {
        customerId,
        channelId: channel.id,
        channelType: channel.channelType,
        customerName: contact.name,
        customerIdentifier: contact.mobile,
        customerEmail: contact.email,
        status,
        priority,
        assignedToId: agent.id,
        assignedToName: agent.name,
        tags: contact.tags,
        lastMessage: status === "RESOLVED" ? "Glad we could help! Marking this resolved." : query,
        lastMessageTime: new Date(createdAt.getTime() + 10 * 60 * 1000),
        lastMessageSender: status === "RESOLVED" ? "AGENT" : "CUSTOMER",
        unreadCount: status === "UNREAD" ? 2 : 0,
        createdAt,
        messages: {
          create: [
            {
              sender: "CUSTOMER",
              senderName: contact.name,
              content: query,
              status: "DELIVERED",
              channelType: channel.channelType,
              createdAt,
            },
            ...(status !== "UNREAD"
              ? [
                  {
                    sender: "AGENT" as const,
                    senderName: agent.name,
                    content:
                      status === "RESOLVED"
                        ? "Glad we could help! Marking this resolved."
                        : "Hi " + contact.name.split(" ")[0] + ", checking this for you right now.",
                    status: "READ" as const,
                    channelType: channel.channelType,
                    createdAt: new Date(createdAt.getTime() + 10 * 60 * 1000),
                  },
                ]
              : []),
          ],
        },
        internalNotes: {
          create: [
            {
              author: agent.name,
              content: `Demo conversation assigned to ${agent.name} (${contact.groupName}).`,
            },
          ],
        },
      },
    });
  }

  console.log(`✔ Seeded ${DEMO_SAVED_REPLIES.length} saved replies and ${convCount} demo conversations.`);
}
