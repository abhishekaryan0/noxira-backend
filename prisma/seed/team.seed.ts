import type { PrismaClient, SocialChannelType, TeamMemberRole, TeamMemberStatus } from "@prisma/client";

export async function seedDemoTeam(prisma: PrismaClient, customerId: string) {
  const defaultTeam = await prisma.team.upsert({
    where: { customerId_name: { customerId, name: "Customer Support" } },
    update: {},
    create: {
      customerId,
      name: "Customer Support",
      description: "Primary customer engagement & resolution desk",
    },
  });

  const members: Array<{
    name: string;
    email: string;
    role: TeamMemberRole;
    status: TeamMemberStatus;
    activeChats: number;
    channels: SocialChannelType[];
  }> = [
    {
      name: "Aarav Mehta",
      email: "aarav.lead@smsunmukt.com",
      role: "ADMIN",
      status: "OFFLINE",
      activeChats: 0,
      channels: ["WHATSAPP", "INSTAGRAM", "MESSENGER", "TELEGRAM", "WEBSITE_CHAT"],
    },
    {
      name: "Priya Nair",
      email: "priya.support@smsunmukt.com",
      role: "MANAGER",
      status: "OFFLINE",
      activeChats: 0,
      channels: ["WHATSAPP", "MESSENGER", "WEBSITE_CHAT"],
    },
    {
      name: "Rohan Verma",
      email: "rohan.agent@smsunmukt.com",
      role: "AGENT",
      status: "OFFLINE",
      activeChats: 0,
      channels: ["INSTAGRAM", "TELEGRAM", "WEBSITE_CHAT"],
    },
  ];

  const created = [];
  for (const m of members) {
    const record = await prisma.teamMember.upsert({
      where: { customerId_email: { customerId, email: m.email } },
      update: {},
      create: {
        customerId,
        teamId: defaultTeam.id,
        name: m.name,
        email: m.email,
        role: m.role,
        status: m.status,
        accountStatus: "ACTIVE",
        maxActiveConversations: 10,
        activeChats: m.activeChats,
        channels: m.channels,
      },
    });
    created.push(record);
  }

  console.log(`✔ Seeded ${created.length} demo team members.`);
  return created;
}
