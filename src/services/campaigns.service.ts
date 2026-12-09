import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import { buildPaginationMeta, parseTableQuery } from "../utils/pagination.js";
import { entitlementService } from "../modules/billing/entitlement.service.js";
import { usageMeteringService } from "../modules/billing/usage-metering.service.js";
import { notificationService } from "../modules/notifications/notification.service.js";
import type {
  BroadcastAudienceType,
  BroadcastDeliveryType,
  BroadcastSendingSpeed,
  BroadcastStatus,
  CampaignStatus,
  HeaderStatus,
  SocialChannelType,
} from "@prisma/client";

const CAMPAIGN_SORT_FIELDS = ["createdAt", "campaignName", "totalRecipients", "cost", "status"] as const;
const BROADCAST_SORT_FIELDS = ["createdAt", "campaignName", "targetCount", "deliveryRate", "status"] as const;
const TEMPLATE_SORT_FIELDS = ["createdAt", "name", "channel", "approvalStatus"] as const;
const HEADER_SORT_FIELDS = ["createdAt", "header", "status"] as const;

export const campaignsService = {
  async list(customerId: string | undefined, query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, CAMPAIGN_SORT_FIELDS, "createdAt", "desc");
    const where: any = {};
    if (customerId) where.customerId = customerId;

    const channel = typeof query.channel === "string" ? query.channel.toLowerCase() : "";
    if (channel && channel !== "all") where.channel = channel;

    const status = typeof query.status === "string" ? query.status.toUpperCase() : "";
    if (status && status !== "ALL" && ["DRAFT", "SCHEDULED", "RUNNING", "COMPLETED", "FAILED"].includes(status)) {
      where.status = status;
    }

    const messageType = typeof query.messageType === "string" ? query.messageType.toLowerCase() : "";
    if (messageType && messageType !== "all") where.messageType = messageType;

    if (pq.dateFrom || pq.dateTo) {
      where.createdAt = {
        ...(pq.dateFrom ? { gte: pq.dateFrom } : {}),
        ...(pq.dateTo ? { lte: pq.dateTo } : {}),
      };
    }

    if (pq.search) {
      where.OR = [
        { campaignName: { contains: pq.search, mode: "insensitive" } },
        { customerName: { contains: pq.search, mode: "insensitive" } },
        { messageContent: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [rows, totalRecords] = await Promise.all([
      prisma.campaign.findMany({ where, skip: pq.skip, take: pq.take, orderBy: pq.orderBy }),
      prisma.campaign.count({ where }),
    ]);

    const items = rows.map((c) => ({
      id: c.id,
      campaignName: c.campaignName,
      customerId: c.customerId,
      customerName: c.customerName,
      channel: c.channel,
      messageType: c.messageType,
      totalRecipients: c.totalRecipients,
      delivered: c.delivered,
      failed: c.failed,
      pending: c.pending,
      cost: Number(c.cost),
      status: c.status.toLowerCase(),
      createdDate: c.createdAt.toISOString().split("T")[0],
      scheduledDate: c.scheduledDate?.toISOString(),
      messageContent: c.messageContent,
      senderId: c.senderId || undefined,
      templateId: c.templateId || undefined,
      templateName: c.templateName || undefined,
      mediaUrl: c.mediaUrl || undefined,
    }));

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async create(customerId: string, data: {
    campaignName: string;
    channel: string;
    messageType: string;
    totalRecipients: number;
    cost: number;
    messageContent: string;
    senderId?: string;
    templateId?: string;
    templateName?: string;
    mediaUrl?: string;
    status?: string;
    scheduledDate?: string;
  }) {
    const customer = await prisma.customerProfile.findFirst({ where: { id: customerId, deletedAt: null } });
    if (!customer) throw ApiError.notFound("Customer profile not found");

    const cost = Number(data.cost);
    const balance = Number(customer.walletBalance);
    if (cost > 0 && balance < cost) {
      throw ApiError.badRequest("Insufficient wallet balance for this campaign");
    }

    const statusUpper = (data.status || "COMPLETED").toUpperCase() as CampaignStatus;

    return prisma.$transaction(async (tx) => {
      const campaign = await tx.campaign.create({
        data: {
          customerId,
          customerName: customer.businessName,
          campaignName: data.campaignName.trim(),
          channel: data.channel,
          messageType: data.messageType,
          senderId: data.senderId || null,
          templateId: data.templateId || null,
          templateName: data.templateName || null,
          messageContent: data.messageContent,
          mediaUrl: data.mediaUrl || null,
          totalRecipients: data.totalRecipients,
          delivered: statusUpper === "COMPLETED" ? data.totalRecipients : 0,
          pending: statusUpper === "SCHEDULED" ? data.totalRecipients : 0,
          failed: 0,
          cost,
          status: statusUpper,
          scheduledDate: data.scheduledDate ? new Date(data.scheduledDate) : null,
        },
      });

      if (cost > 0) {
        const nextBalance = balance - cost;
        await tx.customerProfile.update({
          where: { id: customerId },
          data: {
            walletBalance: nextBalance,
            totalMessages: { increment: data.totalRecipients },
          },
        });
        await tx.walletTransaction.create({
          data: {
            customerId,
            type: data.channel === "whatsapp" ? "WHATSAPP_DEDUCTION" : "SMS_DEDUCTION",
            amount: cost,
            previousBalance: balance,
            newBalance: nextBalance,
            reference: `CAMP-${campaign.id.slice(0, 8).toUpperCase()}`,
            description: `Campaign: ${data.campaignName}`,
            channel: data.channel,
          },
        });
      }

      return campaign;
    });
  },

  async listBroadcasts(customerId: string | undefined, query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, BROADCAST_SORT_FIELDS, "createdAt", "desc");
    const where: any = {};
    if (customerId) where.customerId = customerId;

    const status = typeof query.status === "string" ? query.status.toUpperCase() : "";
    if (status && status !== "ALL" && ["DRAFT", "SCHEDULED", "SENDING", "COMPLETED", "PAUSED", "FAILED"].includes(status)) {
      where.status = status;
    }

    const channel = typeof query.channel === "string" ? query.channel.toUpperCase() : "";
    if (channel && channel !== "ALL" && ["WHATSAPP", "MESSENGER", "INSTAGRAM", "TELEGRAM"].includes(channel)) {
      where.channels = { has: channel as SocialChannelType };
    }

    if (pq.dateFrom || pq.dateTo) {
      where.createdAt = {
        ...(pq.dateFrom ? { gte: pq.dateFrom } : {}),
        ...(pq.dateTo ? { lte: pq.dateTo } : {}),
      };
    }

    if (pq.search) {
      where.OR = [
        { campaignName: { contains: pq.search, mode: "insensitive" } },
        { description: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [items, totalRecords] = await Promise.all([
      prisma.broadcastCampaign.findMany({
        where,
        skip: pq.skip,
        take: pq.take,
        include: { timeline: { orderBy: { timestamp: "desc" } } },
        orderBy: pq.orderBy,
      }),
      prisma.broadcastCampaign.count({ where }),
    ]);

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async createBroadcast(
    customerId: string,
    data: {
      campaignName: string;
      description?: string;
      channels: string[];
      selectedChannelIds: string[];
      audienceType: string;
      targetCount: number;
      excludedCount?: number;
      audienceFilter?: unknown;
      selectedContactIds?: string[];
      messageContent: string;
      fallbackValues?: unknown;
      attachments?: unknown;
      deliveryType: string;
      scheduledTime?: string;
      sendingSpeed?: string;
      batchIntervalSeconds?: number;
      batchSize?: number;
      respect24hWindow?: boolean;
    },
    actor?: {
      workspaceRole?: string;
      permissions?: string[];
      teamIds?: string[];
    },
  ) {
    const customer = await prisma.customerProfile.findFirst({ where: { id: customerId, deletedAt: null } });
    if (!customer) throw ApiError.notFound("Customer profile not found");
    if (customer.accountStatus === "SUSPENDED") {
      throw ApiError.forbidden("Workspace is currently suspended and cannot send broadcasts");
    }

    const uniqueChannelIds = Array.from(new Set(data.selectedChannelIds.filter(Boolean)));
    if (uniqueChannelIds.length === 0) {
      throw ApiError.badRequest("Select at least one active connected channel for this broadcast");
    }

    const dbChannels = await prisma.connectedChannel.findMany({
      where: {
        id: { in: uniqueChannelIds },
        customerId,
      },
      include: {
        teamAccess: { select: { teamId: true } },
      },
    });

    if (dbChannels.length !== uniqueChannelIds.length) {
      throw ApiError.forbidden("One or more selected channels do not belong to your workspace or were not found");
    }

    const isRestrictedRole =
      actor?.workspaceRole === "AGENT" ||
      (actor?.workspaceRole === "MANAGER" && !(actor?.permissions || []).includes("channels.view"));
    const actorTeamSet = new Set(actor?.teamIds || []);

    const broadcastCapableTypes = new Set<SocialChannelType>([
      "WHATSAPP",
      "INSTAGRAM",
      "MESSENGER",
      "TELEGRAM",
    ]);

    for (const ch of dbChannels) {
      if (ch.status !== "CONNECTED" || ch.disconnectedAt) {
        throw ApiError.badRequest(
          `Channel "${ch.name}" is currently ${ch.status.toLowerCase().replace(/_/g, " ")}. Reconnect it before launching a broadcast.`,
        );
      }
      if (!broadcastCapableTypes.has(ch.channelType)) {
        throw ApiError.badRequest(`Channel "${ch.name}" (${ch.channelType}) does not support outbound broadcasts.`);
      }
      if (ch.channelType === "TELEGRAM" && ch.connectionType === "PERSONAL" && !ch.encryptedSession) {
        throw ApiError.badRequest(
          `Telegram Personal account "${ch.name}" does not have an active session. Please reconnect it first.`,
        );
      }
      if (isRestrictedRole) {
        const hasTeamAccess = ch.teamAccess.some((ta) => actorTeamSet.has(ta.teamId));
        if (!hasTeamAccess) {
          throw ApiError.forbidden(`You do not have team access to broadcast from channel "${ch.name}".`);
        }
      }
    }

    const derivedChannelTypes = Array.from(new Set(dbChannels.map((c) => c.channelType)));

    // Enforce broadcast feature access and monthly campaign & recipient allowances
    await entitlementService.requireFeature(customerId, "broadcasts.enabled");
    await entitlementService.enforceLimit(customerId, "broadcasts.monthly", 1);
    if (data.targetCount > 0) {
      await entitlementService.enforceLimit(customerId, "broadcast_recipients.monthly", data.targetCount);
    }

    const isScheduled = data.deliveryType === "scheduled";
    const status: BroadcastStatus = isScheduled ? "SCHEDULED" : "SENDING";

    const broadcast = await prisma.broadcastCampaign.create({
      data: {
        customerId,
        customerName: customer.businessName,
        campaignName: data.campaignName.trim(),
        description: data.description || null,
        channels: derivedChannelTypes,
        selectedChannelIds: uniqueChannelIds,
        audienceType: data.audienceType.toUpperCase() as BroadcastAudienceType,
        targetCount: data.targetCount,
        excludedCount: data.excludedCount || 0,
        audienceFilter: data.audienceFilter ? (data.audienceFilter as any) : undefined,
        selectedContactIds: data.selectedContactIds || [],
        messageContent: data.messageContent,
        fallbackValues: data.fallbackValues ? (data.fallbackValues as any) : undefined,
        attachments: data.attachments ? (data.attachments as any) : undefined,
        deliveryType: data.deliveryType.toUpperCase() as BroadcastDeliveryType,
        scheduledTime: data.scheduledTime ? new Date(data.scheduledTime) : null,
        sendingSpeed: (data.sendingSpeed || "NORMAL").toUpperCase() as BroadcastSendingSpeed,
        batchIntervalSeconds: data.batchIntervalSeconds ?? 5,
        batchSize: data.batchSize ?? 50,
        respect24hWindow: data.respect24hWindow ?? true,
        status,
        queued: data.targetCount,
        timeline: {
          create: {
            event: isScheduled ? "Broadcast Scheduled" : "Broadcast Queued",
            details: `Targeting ${data.targetCount} recipients across ${data.channels.join(", ")}`,
            type: "INFO",
          },
        },
      },
      include: { timeline: true },
    });

    // Record idempotent usage events (campaign + accepted recipients)
    await usageMeteringService.recordEvent({
      workspaceId: customerId,
      usageType: "BROADCAST_CAMPAIGN",
      quantity: 1,
      sourceModule: "broadcasts",
      sourceRecordId: broadcast.id,
      idempotencyKey: `broadcast-camp:${broadcast.id}`,
    });
    if (data.targetCount > 0) {
      await usageMeteringService.recordEvent({
        workspaceId: customerId,
        usageType: "BROADCAST_RECIPIENT",
        quantity: data.targetCount,
        sourceModule: "broadcasts",
        sourceRecordId: broadcast.id,
        idempotencyKey: `broadcast-rec:${broadcast.id}`,
      });
    }

    void notificationService.notifyWorkspaceOwner({
      customerId,
      type: "CAMPAIGN",
      title: isScheduled ? "Broadcast scheduled" : "Broadcast queued",
      description: `"${broadcast.campaignName}" (${data.targetCount} recipients) is ${isScheduled ? "scheduled" : "queued for delivery"}.`,
      entityType: "campaign",
      entityId: broadcast.id,
      dedupeKey: `campaign-created:${broadcast.id}`,
    });

    return broadcast;
  },

  async updateBroadcastStatus(id: string, customerId: string | undefined, status: BroadcastStatus, eventLabel: string) {
    const existing = await prisma.broadcastCampaign.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Broadcast campaign not found");

    return prisma.broadcastCampaign.update({
      where: { id },
      data: {
        status,
        timeline: {
          create: {
            event: eventLabel,
            details: `Status changed to ${status}`,
            type: status === "PAUSED" ? "WARNING" : "INFO",
          },
        },
      },
      include: { timeline: true },
    });
  },

  async deleteBroadcast(id: string, customerId: string | undefined) {
    const existing = await prisma.broadcastCampaign.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Broadcast campaign not found");
    await prisma.broadcastCampaign.delete({ where: { id } });
    return { deleted: true };
  },

  async listTemplates(customerId: string | undefined, query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, TEMPLATE_SORT_FIELDS, "createdAt", "desc");
    const where: any = {};
    if (customerId) where.OR = [{ customerId }, { customerId: null }];

    const channel = typeof query.channel === "string" ? query.channel.toLowerCase() : "";
    if (channel && channel !== "all") where.channel = channel;

    const status = typeof query.status === "string" ? query.status.toLowerCase() : "";
    if (status && status !== "all") where.approvalStatus = status;

    const category = typeof query.category === "string" ? query.category.toLowerCase() : "";
    if (category && category !== "all") where.category = category;

    if (pq.search) {
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { name: { contains: pq.search, mode: "insensitive" } },
            { content: { contains: pq.search, mode: "insensitive" } },
          ],
        },
      ];
    }

    const [rows, totalRecords] = await Promise.all([
      prisma.template.findMany({ where, skip: pq.skip, take: pq.take, orderBy: pq.orderBy }),
      prisma.template.count({ where }),
    ]);

    const items = rows.map((t) => ({
      id: t.id,
      name: t.name,
      channel: t.channel,
      category: t.category,
      language: t.language,
      approvalStatus: t.approvalStatus,
      createdDate: t.createdAt.toISOString().split("T")[0],
      content: t.content,
      senderId: t.senderHeader || undefined,
      dltTemplateId: t.dltTemplateId || undefined,
      metaTemplateId: t.metaTemplateId || undefined,
      buttons: t.buttons || undefined,
    }));

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async createTemplate(customerId: string | undefined, data: {
    name: string;
    channel: string;
    category: string;
    language?: string;
    content: string;
    dltTemplateId?: string;
    metaTemplateId?: string;
    senderHeader?: string;
    variables?: string[];
    buttons?: unknown;
  }) {
    return prisma.template.create({
      data: {
        customerId: customerId || null,
        name: data.name.trim(),
        channel: data.channel,
        category: data.category,
        language: data.language || "English",
        content: data.content,
        dltTemplateId: data.dltTemplateId || null,
        metaTemplateId: data.metaTemplateId || null,
        senderHeader: data.senderHeader || null,
        approvalStatus: "pending",
        variables: data.variables || [],
        buttons: data.buttons ? (data.buttons as any) : undefined,
      },
    });
  },

  async updateTemplateStatus(id: string, approvalStatus: string) {
    return prisma.template.update({
      where: { id },
      data: { approvalStatus },
    });
  },

  async listHeaders(customerId: string | undefined, query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, HEADER_SORT_FIELDS, "createdAt", "desc");
    const where: any = {};
    if (customerId) where.customerId = customerId;

    const status = typeof query.status === "string" ? query.status.toUpperCase() : "";
    if (status && status !== "ALL" && ["APPROVED", "PENDING", "REJECTED"].includes(status)) {
      where.status = status;
    }

    if (pq.search) {
      where.OR = [
        { header: { contains: pq.search, mode: "insensitive" } },
        { customerName: { contains: pq.search, mode: "insensitive" } },
        { dltEntityId: { contains: pq.search } },
      ];
    }

    const [items, totalRecords] = await Promise.all([
      prisma.senderHeader.findMany({ where, skip: pq.skip, take: pq.take, orderBy: pq.orderBy }),
      prisma.senderHeader.count({ where }),
    ]);

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async createHeader(customerId: string, data: {
    header: string;
    category: string;
    dltEntityId?: string;
    dltOperator: string;
    description?: string;
  }) {
    const customer = await prisma.customerProfile.findFirst({ where: { id: customerId, deletedAt: null } });
    if (!customer) throw ApiError.notFound("Customer not found");

    return prisma.senderHeader.create({
      data: {
        customerId,
        customerName: customer.businessName,
        header: data.header.toUpperCase().trim(),
        category: data.category,
        dltEntityId: data.dltEntityId || customer.dltEntityId,
        dltOperator: data.dltOperator,
        description: data.description || null,
        status: "PENDING",
      },
    });
  },

  async updateHeaderStatus(id: string, status: string) {
    return prisma.senderHeader.update({
      where: { id },
      data: { status: status.toUpperCase() as HeaderStatus },
    });
  },
};
