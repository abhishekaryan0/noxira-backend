import type { PrismaClient, SocialChannelType } from "@prisma/client";

export async function seedDemoChannels(prisma: PrismaClient, customerId: string) {
  // Never store fake access tokens or claim live connection without real credentials.
  // Channels are seeded as DISCONNECTED (Demo) until real provider credentials are connected.
  const channels: Array<{
    channelType: SocialChannelType;
    name: string;
    identifier: string;
    unreadCount: number;
    totalConversations: number;
  }> = [
    {
      channelType: "WHATSAPP",
      name: "WhatsApp Business (Demo)",
      identifier: "+91 98100 11223 (Not Connected)",
      unreadCount: 3,
      totalConversations: 6,
    },
    {
      channelType: "INSTAGRAM",
      name: "Instagram Direct (Demo)",
      identifier: "@smsunmukt_demo (Not Connected)",
      unreadCount: 2,
      totalConversations: 4,
    },
    {
      channelType: "MESSENGER",
      name: "Facebook Messenger (Demo)",
      identifier: "fb.me/smsunmukt.demo (Not Connected)",
      unreadCount: 1,
      totalConversations: 3,
    },
    {
      channelType: "TELEGRAM",
      name: "Telegram Bot (Demo)",
      identifier: "@smsunmukt_demo_bot (Not Connected)",
      unreadCount: 1,
      totalConversations: 3,
    },
  ];

  const results = [];
  for (const ch of channels) {
    let existing = await prisma.connectedChannel.findFirst({
      where: { customerId, channelType: ch.channelType, name: ch.name },
    });
    if (!existing) {
      existing = await prisma.connectedChannel.create({
        data: {
          customerId,
          channelType: ch.channelType,
          name: ch.name,
          identifier: ch.identifier,
          status: "DISCONNECTED",
          encryptedCredentials: null,
          webhookStatus: "DELAYED",
          autoReplyEnabled: false,
          unreadCount: ch.unreadCount,
          totalConversations: ch.totalConversations,
        },
      });
    }
    results.push(existing);
  }

  console.log(`✔ Seeded ${results.length} demo channels (marked Not Connected / Demo).`);
  return results;
}
