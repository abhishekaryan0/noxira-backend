import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import { buildPaginationMeta, parseTableQuery } from "../utils/pagination.js";
import type { CampaignStatus, SocialChannelType } from "@prisma/client";

export type ReportPreset =
  | "today"
  | "yesterday"
  | "7d"
  | "30d"
  | "90d"
  | "month"
  | "prev_month"
  | "custom";

export type ReportGroupBy = "day" | "week" | "month";

export interface ResolvedDateRange {
  preset: ReportPreset;
  from: Date;
  to: Date;
  prevFrom: Date;
  prevTo: Date;
}

const VALID_SOCIAL_CHANNELS: SocialChannelType[] = [
  "WHATSAPP",
  "MESSENGER",
  "INSTAGRAM",
  "TELEGRAM",
];

const DELIVERABLE_CAMPAIGN_STATUSES: CampaignStatus[] = [
  "RUNNING",
  "COMPLETED",
  "FAILED",
];

const CAMPAIGN_SORT_FIELDS = [
  "createdAt",
  "campaignName",
  "channel",
  "totalRecipients",
  "delivered",
  "failed",
  "status",
] as const;

const ACTIVITY_SORT_FIELDS = [
  "date",
  "channel",
  "incoming",
  "outgoing",
  "total",
] as const;

const AGENT_SORT_FIELDS = [
  "name",
  "assignedConversations",
  "resolvedConversations",
  "avgResponseSeconds",
] as const;

function startOfDay(d: Date): Date {
  const out = new Date(d);
  out.setHours(0, 0, 0, 0);
  return out;
}

function endOfDay(d: Date): Date {
  const out = new Date(d);
  out.setHours(23, 59, 59, 999);
  return out;
}

export function resolveReportDateRange(query: Record<string, unknown>): ResolvedDateRange {
  const rawPreset = typeof query.preset === "string" ? query.preset : "30d";
  const preset: ReportPreset = (
    ["today", "yesterday", "7d", "30d", "90d", "month", "prev_month", "custom"].includes(rawPreset)
      ? rawPreset
      : "30d"
  ) as ReportPreset;

  const now = new Date();
  let from: Date;
  let to: Date;

  if (preset === "custom") {
    const rawFrom = typeof query.dateFrom === "string" ? query.dateFrom : "";
    const rawTo = typeof query.dateTo === "string" ? query.dateTo : "";
    if (!rawFrom || !rawTo) {
      throw ApiError.badRequest("Both dateFrom and dateTo are required for custom date range");
    }
    const parsedFrom = new Date(rawFrom);
    const parsedTo = new Date(rawTo);
    if (Number.isNaN(parsedFrom.getTime()) || Number.isNaN(parsedTo.getTime())) {
      throw ApiError.badRequest("Invalid custom date range format");
    }
    from = startOfDay(parsedFrom);
    to = endOfDay(parsedTo);
    if (from.getTime() > to.getTime()) {
      throw ApiError.badRequest("Start date cannot be after end date");
    }
  } else if (preset === "today") {
    from = startOfDay(now);
    to = endOfDay(now);
  } else if (preset === "yesterday") {
    const yest = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    from = startOfDay(yest);
    to = endOfDay(yest);
  } else if (preset === "7d") {
    to = endOfDay(now);
    from = startOfDay(new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000));
  } else if (preset === "90d") {
    to = endOfDay(now);
    from = startOfDay(new Date(now.getTime() - 89 * 24 * 60 * 60 * 1000));
  } else if (preset === "month") {
    from = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    to = endOfDay(now);
  } else if (preset === "prev_month") {
    from = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
    to = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
  } else {
    // 30d default
    to = endOfDay(now);
    from = startOfDay(new Date(now.getTime() - 29 * 24 * 60 * 60 * 1000));
  }

  const durationMs = Math.max(to.getTime() - from.getTime() + 1, 24 * 60 * 60 * 1000);
  const prevTo = new Date(from.getTime() - 1);
  const prevFrom = new Date(prevTo.getTime() - durationMs + 1);

  return { preset, from, to, prevFrom, prevTo };
}

function parseChannelFilter(query: Record<string, unknown>): SocialChannelType | undefined {
  const raw = typeof query.channel === "string" ? query.channel.toUpperCase() : "";
  if (!raw || raw === "ALL") return undefined;
  if (VALID_SOCIAL_CHANNELS.includes(raw as SocialChannelType)) {
    return raw as SocialChannelType;
  }
  return undefined;
}

function calcDelta(current: number, previous: number): number | null {
  if (previous <= 0) return null;
  return Number((((current - previous) / previous) * 100).toFixed(1));
}

function getBucketKey(date: Date, groupBy: ReportGroupBy): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  if (groupBy === "month") {
    return `${y}-${m}`;
  }
  if (groupBy === "week") {
    const copy = new Date(date);
    const day = copy.getDay();
    const diff = copy.getDate() - day + (day === 0 ? -6 : 1);
    copy.setDate(diff);
    const wy = copy.getFullYear();
    const wm = String(copy.getMonth() + 1).padStart(2, "0");
    const wd = String(copy.getDate()).padStart(2, "0");
    return `${wy}-${wm}-${wd}`;
  }
  return `${y}-${m}-${d}`;
}

async function computeAvgResponseSeconds(
  customerId: string,
  from: Date,
  to: Date,
  channelType?: SocialChannelType,
): Promise<number | null> {
  const msgs = await prisma.chatMessage.findMany({
    where: {
      isInternalNote: false,
      createdAt: { gte: from, lte: to },
      conversation: { customerId },
      ...(channelType ? { channelType } : {}),
    },
    select: {
      conversationId: true,
      sender: true,
      createdAt: true,
    },
    orderBy: [{ conversationId: "asc" }, { createdAt: "asc" }],
  });

  let totalDiffMs = 0;
  let pairCount = 0;
  let lastCustomerConvId: string | null = null;
  let lastCustomerTime: number | null = null;

  for (const m of msgs) {
    if (m.sender === "CUSTOMER") {
      if (lastCustomerConvId !== m.conversationId || lastCustomerTime === null) {
        lastCustomerConvId = m.conversationId;
        lastCustomerTime = m.createdAt.getTime();
      }
    } else if (m.sender === "AGENT") {
      if (lastCustomerConvId === m.conversationId && lastCustomerTime !== null) {
        const diff = m.createdAt.getTime() - lastCustomerTime;
        if (diff >= 0 && diff <= 7 * 24 * 60 * 60 * 1000) {
          totalDiffMs += diff;
          pairCount++;
        }
        lastCustomerTime = null;
      }
    }
  }

  if (pairCount === 0) return null;
  return Math.round(totalDiffMs / pairCount / 1000);
}

export const reportsService = {
  async getOverview(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);
    const channelType = parseChannelFilter(query);

    const msgWhereCur = {
      isInternalNote: false,
      createdAt: { gte: range.from, lte: range.to },
      conversation: { customerId },
      ...(channelType ? { channelType } : {}),
    };
    const msgWherePrev = {
      isInternalNote: false,
      createdAt: { gte: range.prevFrom, lte: range.prevTo },
      conversation: { customerId },
      ...(channelType ? { channelType } : {}),
    };

    const convWhereCur = {
      customerId,
      lastMessageTime: { gte: range.from, lte: range.to },
      ...(channelType ? { channelType } : {}),
    };
    const convWherePrev = {
      customerId,
      lastMessageTime: { gte: range.prevFrom, lte: range.prevTo },
      ...(channelType ? { channelType } : {}),
    };

    const campaignChannelFilter =
      typeof query.channel === "string" && ["sms", "whatsapp"].includes(query.channel.toLowerCase())
        ? query.channel.toLowerCase()
        : undefined;

    const campWhereCur = {
      customerId,
      createdAt: { gte: range.from, lte: range.to },
      status: { in: DELIVERABLE_CAMPAIGN_STATUSES },
      ...(campaignChannelFilter ? { channel: campaignChannelFilter } : {}),
    };
    const campWherePrev = {
      customerId,
      createdAt: { gte: range.prevFrom, lte: range.prevTo },
      status: { in: DELIVERABLE_CAMPAIGN_STATUSES },
      ...(campaignChannelFilter ? { channel: campaignChannelFilter } : {}),
    };

    const [
      incomingMessages,
      outgoingMessages,
      totalMessagesCur,
      prevIncoming,
      prevOutgoing,
      prevTotalMessages,
      totalConversations,
      resolvedConversations,
      prevTotalConversations,
      prevResolvedConversations,
      totalContacts,
      newContactsInPeriod,
      prevNewContacts,
      campaignAggCur,
      campaignAggPrev,
      avgResponseSeconds,
      prevAvgResponseSeconds,
    ] = await Promise.all([
      prisma.chatMessage.count({ where: { ...msgWhereCur, sender: "CUSTOMER" } }),
      prisma.chatMessage.count({ where: { ...msgWhereCur, sender: "AGENT" } }),
      prisma.chatMessage.count({ where: msgWhereCur }),
      prisma.chatMessage.count({ where: { ...msgWherePrev, sender: "CUSTOMER" } }),
      prisma.chatMessage.count({ where: { ...msgWherePrev, sender: "AGENT" } }),
      prisma.chatMessage.count({ where: msgWherePrev }),
      prisma.conversation.count({ where: convWhereCur }),
      prisma.conversation.count({ where: { ...convWhereCur, status: "RESOLVED" } }),
      prisma.conversation.count({ where: convWherePrev }),
      prisma.conversation.count({ where: { ...convWherePrev, status: "RESOLVED" } }),
      prisma.contact.count({ where: { customerId, deletedAt: null } }),
      prisma.contact.count({
        where: { customerId, deletedAt: null, createdAt: { gte: range.from, lte: range.to } },
      }),
      prisma.contact.count({
        where: { customerId, deletedAt: null, createdAt: { gte: range.prevFrom, lte: range.prevTo } },
      }),
      prisma.campaign.aggregate({
        where: campWhereCur,
        _sum: { totalRecipients: true, delivered: true, failed: true, cost: true },
        _count: { id: true },
      }),
      prisma.campaign.aggregate({
        where: campWherePrev,
        _sum: { totalRecipients: true, delivered: true },
      }),
      computeAvgResponseSeconds(customerId, range.from, range.to, channelType),
      computeAvgResponseSeconds(customerId, range.prevFrom, range.prevTo, channelType),
    ]);

    const campRecipients = campaignAggCur._sum.totalRecipients ?? 0;
    const campDelivered = campaignAggCur._sum.delivered ?? 0;
    const campaignDeliveryRate =
      campRecipients > 0 ? Number(((campDelivered / campRecipients) * 100).toFixed(1)) : null;

    const prevCampRecipients = campaignAggPrev._sum.totalRecipients ?? 0;
    const prevCampDelivered = campaignAggPrev._sum.delivered ?? 0;
    const prevDeliveryRate =
      prevCampRecipients > 0
        ? Number(((prevCampDelivered / prevCampRecipients) * 100).toFixed(1))
        : null;

    return {
      dateRange: {
        preset: range.preset,
        from: range.from.toISOString(),
        to: range.to.toISOString(),
        prevFrom: range.prevFrom.toISOString(),
        prevTo: range.prevTo.toISOString(),
      },
      metrics: {
        totalMessages: {
          value: totalMessagesCur,
          changePct: calcDelta(totalMessagesCur, prevTotalMessages),
        },
        incomingMessages: {
          value: incomingMessages,
          changePct: calcDelta(incomingMessages, prevIncoming),
        },
        outgoingMessages: {
          value: outgoingMessages,
          changePct: calcDelta(outgoingMessages, prevOutgoing),
        },
        totalConversations: {
          value: totalConversations,
          changePct: calcDelta(totalConversations, prevTotalConversations),
        },
        resolvedConversations: {
          value: resolvedConversations,
          changePct: calcDelta(resolvedConversations, prevResolvedConversations),
        },
        avgResponseSeconds: {
          value: avgResponseSeconds,
          changePct:
            avgResponseSeconds !== null && prevAvgResponseSeconds !== null && prevAvgResponseSeconds > 0
              ? Number((((avgResponseSeconds - prevAvgResponseSeconds) / prevAvgResponseSeconds) * 100).toFixed(1))
              : null,
        },
        totalContacts: {
          value: totalContacts,
          newInPeriod: newContactsInPeriod,
          changePct: calcDelta(newContactsInPeriod, prevNewContacts),
        },
        campaignDeliveryRate: {
          value: campaignDeliveryRate,
          delivered: campDelivered,
          totalRecipients: campRecipients,
          campaignsCount: campaignAggCur._count.id,
          changePct:
            campaignDeliveryRate !== null && prevDeliveryRate !== null
              ? Number((campaignDeliveryRate - prevDeliveryRate).toFixed(1))
              : null,
        },
      },
    };
  },

  async getMessageActivity(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);
    const channelType = parseChannelFilter(query);
    const rawGroup = typeof query.groupBy === "string" ? query.groupBy : "day";
    const groupBy: ReportGroupBy = (["day", "week", "month"].includes(rawGroup) ? rawGroup : "day") as ReportGroupBy;

    const messages = await prisma.chatMessage.findMany({
      where: {
        isInternalNote: false,
        createdAt: { gte: range.from, lte: range.to },
        conversation: { customerId },
        ...(channelType ? { channelType } : {}),
      },
      select: {
        sender: true,
        channelType: true,
        createdAt: true,
      },
      orderBy: { createdAt: "asc" },
    });

    const seriesMap = new Map<string, { date: string; incoming: number; outgoing: number; total: number }>();
    const tableMap = new Map<
      string,
      { id: string; date: string; channel: string; incoming: number; outgoing: number; total: number }
    >();

    for (const msg of messages) {
      const bucket = getBucketKey(msg.createdAt, groupBy);
      const sEntry = seriesMap.get(bucket) || { date: bucket, incoming: 0, outgoing: 0, total: 0 };
      if (msg.sender === "CUSTOMER") sEntry.incoming += 1;
      else if (msg.sender === "AGENT") sEntry.outgoing += 1;
      sEntry.total += 1;
      seriesMap.set(bucket, sEntry);

      const dayKey = getBucketKey(msg.createdAt, "day");
      const ch = msg.channelType.toLowerCase();
      const tKey = `${dayKey}::${ch}`;
      const tEntry = tableMap.get(tKey) || {
        id: tKey,
        date: dayKey,
        channel: ch,
        incoming: 0,
        outgoing: 0,
        total: 0,
      };
      if (msg.sender === "CUSTOMER") tEntry.incoming += 1;
      else if (msg.sender === "AGENT") tEntry.outgoing += 1;
      tEntry.total += 1;
      tableMap.set(tKey, tEntry);
    }

    const pq = parseTableQuery(query, ACTIVITY_SORT_FIELDS, "date", "desc");
    let rows = Array.from(tableMap.values());

    if (pq.search) {
      const q = pq.search.toLowerCase();
      rows = rows.filter(
        (r) => r.date.toLowerCase().includes(q) || r.channel.toLowerCase().includes(q),
      );
    }

    rows.sort((a, b) => {
      const dir = pq.sortOrder === "asc" ? 1 : -1;
      const field = pq.sortBy as keyof typeof a;
      if (typeof a[field] === "number" && typeof b[field] === "number") {
        return ((a[field] as number) - (b[field] as number)) * dir;
      }
      return String(a[field]).localeCompare(String(b[field])) * dir;
    });

    const totalRecords = rows.length;
    const pagedRows = rows.slice(pq.skip, pq.skip + pq.limit);

    return {
      series: Array.from(seriesMap.values()),
      rows: pagedRows,
      pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords),
    };
  },

  async getConversationsReport(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);
    const channelType = parseChannelFilter(query);

    const grouped = await prisma.conversation.groupBy({
      by: ["status"],
      where: {
        customerId,
        lastMessageTime: { gte: range.from, lte: range.to },
        ...(channelType ? { channelType } : {}),
      },
      _count: { id: true },
    });

    const counts: Record<string, number> = { OPEN: 0, UNREAD: 0, RESOLVED: 0 };
    for (const g of grouped) {
      counts[g.status] = g._count.id;
    }

    const total = counts.OPEN + counts.UNREAD + counts.RESOLVED;

    return {
      total,
      breakdown: [
        { status: "OPEN", label: "Open", count: counts.OPEN },
        { status: "UNREAD", label: "Pending / Unread", count: counts.UNREAD },
        { status: "RESOLVED", label: "Resolved", count: counts.RESOLVED },
      ],
    };
  },

  async getChannelsReport(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);
    const channelType = parseChannelFilter(query);

    const connectedChannels = await prisma.connectedChannel.findMany({
      where: {
        customerId,
        ...(channelType ? { channelType } : {}),
      },
      select: {
        id: true,
        channelType: true,
        name: true,
        status: true,
      },
    });

    const [msgCounts, convCounts] = await Promise.all([
      prisma.chatMessage.groupBy({
        by: ["channelType", "sender"],
        where: {
          isInternalNote: false,
          createdAt: { gte: range.from, lte: range.to },
          conversation: { customerId },
          ...(channelType ? { channelType } : {}),
        },
        _count: { id: true },
      }),
      prisma.conversation.groupBy({
        by: ["channelType"],
        where: {
          customerId,
          lastMessageTime: { gte: range.from, lte: range.to },
          ...(channelType ? { channelType } : {}),
        },
        _count: { id: true },
      }),
    ]);

    const channelMap = new Map<
      SocialChannelType,
      {
        channelType: string;
        name: string;
        status: string;
        incoming: number;
        outgoing: number;
        totalMessages: number;
        conversationsCount: number;
      }
    >();

    for (const ch of connectedChannels) {
      if (!channelMap.has(ch.channelType)) {
        channelMap.set(ch.channelType, {
          channelType: ch.channelType.toLowerCase(),
          name: ch.name,
          status: ch.status.toLowerCase(),
          incoming: 0,
          outgoing: 0,
          totalMessages: 0,
          conversationsCount: 0,
        });
      }
    }

    for (const row of msgCounts) {
      const existing = channelMap.get(row.channelType) || {
        channelType: row.channelType.toLowerCase(),
        name: row.channelType,
        status: "connected",
        incoming: 0,
        outgoing: 0,
        totalMessages: 0,
        conversationsCount: 0,
      };
      if (row.sender === "CUSTOMER") existing.incoming += row._count.id;
      else if (row.sender === "AGENT") existing.outgoing += row._count.id;
      existing.totalMessages += row._count.id;
      channelMap.set(row.channelType, existing);
    }

    for (const row of convCounts) {
      const existing = channelMap.get(row.channelType);
      if (existing) {
        existing.conversationsCount += row._count.id;
      }
    }

    return {
      channels: Array.from(channelMap.values()),
    };
  },

  async getCampaignsReport(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);
    const pq = parseTableQuery(query, CAMPAIGN_SORT_FIELDS, "createdAt", "desc");

    const where: any = {
      customerId,
      createdAt: { gte: range.from, lte: range.to },
    };

    const channel = typeof query.channel === "string" ? query.channel.toLowerCase() : "";
    if (channel && channel !== "all" && ["sms", "whatsapp"].includes(channel)) {
      where.channel = channel;
    }

    const status = typeof query.status === "string" ? query.status.toUpperCase() : "";
    if (status && status !== "ALL" && ["DRAFT", "SCHEDULED", "RUNNING", "COMPLETED", "FAILED"].includes(status)) {
      where.status = status;
    }

    if (pq.search) {
      where.OR = [
        { campaignName: { contains: pq.search, mode: "insensitive" } },
        { channel: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [totalRecords, rows, chartRows] = await Promise.all([
      prisma.campaign.count({ where }),
      prisma.campaign.findMany({
        where,
        orderBy: [{ [pq.sortBy]: pq.sortOrder }, { id: "asc" }],
        skip: pq.skip,
        take: pq.limit,
      }),
      prisma.campaign.findMany({
        where: {
          ...where,
          status: { in: DELIVERABLE_CAMPAIGN_STATUSES },
        },
        orderBy: { createdAt: "desc" },
        take: 8,
        select: {
          id: true,
          campaignName: true,
          channel: true,
          totalRecipients: true,
          delivered: true,
          failed: true,
          pending: true,
          status: true,
        },
      }),
    ]);

    const items = rows.map((c) => {
      const isDeliverable = DELIVERABLE_CAMPAIGN_STATUSES.includes(c.status);
      const sent = isDeliverable ? c.delivered + c.failed : 0;
      const delivered = isDeliverable ? c.delivered : 0;
      const failed = isDeliverable ? c.failed : 0;
      const deliveryRate =
        isDeliverable && c.totalRecipients > 0
          ? Number(((delivered / c.totalRecipients) * 100).toFixed(1))
          : 0;
      return {
        id: c.id,
        campaignName: c.campaignName,
        channel: c.channel,
        totalRecipients: c.totalRecipients,
        sent,
        delivered,
        failed,
        deliveryRate,
        cost: Number(c.cost),
        status: c.status.toLowerCase(),
        createdDate: c.createdAt.toISOString(),
      };
    });

    const chart = chartRows.map((c) => ({
      name: c.campaignName.length > 16 ? `${c.campaignName.slice(0, 15)}…` : c.campaignName,
      totalRecipients: c.totalRecipients,
      delivered: c.delivered,
      failed: c.failed,
      deliveryRate:
        c.totalRecipients > 0 ? Number(((c.delivered / c.totalRecipients) * 100).toFixed(1)) : 0,
    }));

    return {
      chart,
      items,
      pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords),
    };
  },

  async getAgentsReport(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);
    const channelType = parseChannelFilter(query);
    const pq = parseTableQuery(query, AGENT_SORT_FIELDS, "assignedConversations", "desc");

    const members = await prisma.teamMember.findMany({
      where: { customerId },
      select: { id: true, name: true, email: true, role: true, status: true },
    });

    const conversations = await prisma.conversation.findMany({
      where: {
        customerId,
        assignedToId: { not: null },
        lastMessageTime: { gte: range.from, lte: range.to },
        ...(channelType ? { channelType } : {}),
      },
      select: {
        id: true,
        assignedToId: true,
        status: true,
      },
    });

    const convIds = conversations.map((c) => c.id);
    const messages =
      convIds.length > 0
        ? await prisma.chatMessage.findMany({
            where: {
              conversationId: { in: convIds },
              isInternalNote: false,
              createdAt: { gte: range.from, lte: range.to },
            },
            select: {
              conversationId: true,
              sender: true,
              createdAt: true,
            },
            orderBy: [{ conversationId: "asc" }, { createdAt: "asc" }],
          })
        : [];

    const convOwner = new Map<string, string>();
    for (const c of conversations) {
      if (c.assignedToId) convOwner.set(c.id, c.assignedToId);
    }

    const agentStats = new Map<
      string,
      { assigned: number; resolved: number; totalDiffMs: number; pairs: number }
    >();

    for (const m of members) {
      agentStats.set(m.id, { assigned: 0, resolved: 0, totalDiffMs: 0, pairs: 0 });
    }

    for (const c of conversations) {
      if (!c.assignedToId) continue;
      const st = agentStats.get(c.assignedToId);
      if (!st) continue;
      st.assigned += 1;
      if (c.status === "RESOLVED") st.resolved += 1;
    }

    let curConvId: string | null = null;
    let lastCustTime: number | null = null;
    for (const msg of messages) {
      if (msg.sender === "CUSTOMER") {
        if (curConvId !== msg.conversationId || lastCustTime === null) {
          curConvId = msg.conversationId;
          lastCustTime = msg.createdAt.getTime();
        }
      } else if (msg.sender === "AGENT") {
        if (curConvId === msg.conversationId && lastCustTime !== null) {
          const ownerId = convOwner.get(msg.conversationId);
          if (ownerId) {
            const st = agentStats.get(ownerId);
            const diff = msg.createdAt.getTime() - lastCustTime;
            if (st && diff >= 0 && diff <= 7 * 24 * 60 * 60 * 1000) {
              st.totalDiffMs += diff;
              st.pairs += 1;
            }
          }
          lastCustTime = null;
        }
      }
    }

    let rows = members.map((m) => {
      const st = agentStats.get(m.id)!;
      const avgResponseSeconds =
        st.pairs > 0 ? Math.round(st.totalDiffMs / st.pairs / 1000) : null;
      return {
        id: m.id,
        name: m.name,
        email: m.email,
        role: m.role.toLowerCase(),
        status: m.status.toLowerCase(),
        assignedConversations: st.assigned,
        resolvedConversations: st.resolved,
        avgResponseSeconds,
      };
    });

    if (pq.search) {
      const q = pq.search.toLowerCase();
      rows = rows.filter(
        (r) => r.name.toLowerCase().includes(q) || r.email.toLowerCase().includes(q),
      );
    }

    rows.sort((a, b) => {
      const dir = pq.sortOrder === "asc" ? 1 : -1;
      if (pq.sortBy === "name") return a.name.localeCompare(b.name) * dir;
      if (pq.sortBy === "resolvedConversations") {
        return (a.resolvedConversations - b.resolvedConversations) * dir;
      }
      if (pq.sortBy === "avgResponseSeconds") {
        const av = a.avgResponseSeconds ?? Number.MAX_SAFE_INTEGER;
        const bv = b.avgResponseSeconds ?? Number.MAX_SAFE_INTEGER;
        return (av - bv) * dir;
      }
      return (a.assignedConversations - b.assignedConversations) * dir;
    });

    const totalRecords = rows.length;
    const paged = rows.slice(pq.skip, pq.skip + pq.limit);

    return {
      items: paged,
      pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords),
    };
  },

  async getContactsEngagement(customerId: string, query: Record<string, unknown>) {
    const range = resolveReportDateRange(query);
    const rawGroup = typeof query.groupBy === "string" ? query.groupBy : "day";
    const groupBy: ReportGroupBy = (["day", "week", "month"].includes(rawGroup) ? rawGroup : "day") as ReportGroupBy;

    const [contactsInPeriod, conversationsInPeriod, totalContacts, activeIdentifiers] = await Promise.all([
      prisma.contact.findMany({
        where: {
          customerId,
          deletedAt: null,
          createdAt: { gte: range.from, lte: range.to },
        },
        select: { createdAt: true },
        orderBy: { createdAt: "asc" },
      }),
      prisma.conversation.findMany({
        where: {
          customerId,
          lastMessageTime: { gte: range.from, lte: range.to },
        },
        select: { lastMessageTime: true },
        orderBy: { lastMessageTime: "asc" },
      }),
      prisma.contact.count({ where: { customerId, deletedAt: null } }),
      prisma.conversation.findMany({
        where: {
          customerId,
          lastMessageTime: { gte: range.from, lte: range.to },
        },
        distinct: ["customerIdentifier"],
        select: { customerIdentifier: true },
      }),
    ]);

    const trendMap = new Map<string, { date: string; newContacts: number; conversations: number }>();

    for (const c of contactsInPeriod) {
      const key = getBucketKey(c.createdAt, groupBy);
      const entry = trendMap.get(key) || { date: key, newContacts: 0, conversations: 0 };
      entry.newContacts += 1;
      trendMap.set(key, entry);
    }

    for (const conv of conversationsInPeriod) {
      const key = getBucketKey(conv.lastMessageTime, groupBy);
      const entry = trendMap.get(key) || { date: key, newContacts: 0, conversations: 0 };
      entry.conversations += 1;
      trendMap.set(key, entry);
    }

    const trend = Array.from(trendMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    return {
      totalContacts,
      newContacts: contactsInPeriod.length,
      activeContacts: activeIdentifiers.length,
      trend,
    };
  },
};
