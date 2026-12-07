import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import { encryptSecret } from "../utils/crypto.js";
import { buildPaginationMeta, parseTableQuery } from "../utils/pagination.js";

const SUPPLIER_SORT_FIELDS = ["createdAt", "name", "successRate", "costPerMessage"] as const;
const RULE_SORT_FIELDS = ["priority", "createdAt", "ratePerMsg", "name"] as const;
const TICKET_SORT_FIELDS = ["updatedAt", "createdAt", "priority", "status"] as const;
const AUDIT_SORT_FIELDS = ["createdAt", "action", "resource"] as const;

export const switchingService = {
  async listSuppliers(query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, SUPPLIER_SORT_FIELDS, "createdAt", "desc");
    const where: any = {};
    const channel = typeof query.channel === "string" ? query.channel.toLowerCase() : "";
    if (channel && channel !== "all") where.channel = channel;
    const status = typeof query.status === "string" ? query.status.toLowerCase() : "";
    if (status && status !== "all") where.status = status;
    if (pq.search) {
      where.OR = [
        { name: { contains: pq.search, mode: "insensitive" } },
        { apiEndpoint: { contains: pq.search, mode: "insensitive" } },
      ];
    }
    const [items, totalRecords] = await Promise.all([
      prisma.supplier.findMany({ where, skip: pq.skip, take: pq.take, orderBy: pq.orderBy }),
      prisma.supplier.count({ where }),
    ]);
    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async createSupplier(data: {
    name: string;
    channel: string;
    costPerMessage: number;
    apiEndpoint: string;
    apiKey?: string;
    tps?: number;
  }) {
    return prisma.supplier.create({
      data: {
        name: data.name.trim(),
        channel: data.channel,
        status: "connected",
        costPerMessage: data.costPerMessage,
        apiEndpoint: data.apiEndpoint.trim(),
        encryptedApiKey: data.apiKey ? encryptSecret(data.apiKey) : null,
        tps: data.tps ?? 50,
      },
    });
  },

  async listRoutingRules(query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, RULE_SORT_FIELDS, "priority", "asc");
    const where: any = {};
    const channel = typeof query.channel === "string" ? query.channel.toLowerCase() : "";
    if (channel && channel !== "all") where.channel = channel;
    const status = typeof query.status === "string" ? query.status.toLowerCase() : "";
    if (status && status !== "all") where.status = status;
    if (pq.search) {
      where.OR = [
        { name: { contains: pq.search, mode: "insensitive" } },
        { primarySupplier: { contains: pq.search, mode: "insensitive" } },
      ];
    }
    const [items, totalRecords] = await Promise.all([
      prisma.routingRule.findMany({ where, skip: pq.skip, take: pq.take, orderBy: pq.orderBy }),
      prisma.routingRule.count({ where }),
    ]);
    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async createRoutingRule(data: {
    name: string;
    channel: string;
    messageType: string;
    primarySupplier: string;
    fallbackSupplier: string;
    priority?: number;
    ratePerMsg?: number;
    status?: string;
    condition?: string;
  }) {
    return prisma.routingRule.create({
      data: {
        name: data.name.trim(),
        channel: data.channel,
        messageType: data.messageType,
        primarySupplier: data.primarySupplier,
        fallbackSupplier: data.fallbackSupplier,
        priority: data.priority ?? 1,
        ratePerMsg: data.ratePerMsg ?? 0.14,
        status: data.status || "active",
        condition: data.condition || null,
      },
    });
  },

  async updateRoutingRule(id: string, data: Partial<{ status: string; priority: number; primarySupplier: string; fallbackSupplier: string; ratePerMsg: number }>) {
    return prisma.routingRule.update({ where: { id }, data });
  },

  async deleteRoutingRule(id: string) {
    await prisma.routingRule.delete({ where: { id } });
    return { deleted: true };
  },

  async listTickets(customerId: string | undefined, query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, TICKET_SORT_FIELDS, "updatedAt", "desc");
    const where: any = {};
    if (customerId) where.customerId = customerId;

    const status = typeof query.status === "string" ? query.status.toLowerCase() : "";
    if (status && status !== "all") where.status = status;
    const priority = typeof query.priority === "string" ? query.priority.toLowerCase() : "";
    if (priority && priority !== "all") where.priority = priority;
    const category = typeof query.category === "string" ? query.category : "";
    if (category && category !== "all") where.category = category;

    if (pq.search) {
      where.OR = [
        { subject: { contains: pq.search, mode: "insensitive" } },
        { customerName: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [rows, totalRecords] = await Promise.all([
      prisma.supportTicket.findMany({
        where,
        skip: pq.skip,
        take: pq.take,
        include: { messages: { orderBy: { createdAt: "asc" } } },
        orderBy: pq.orderBy,
      }),
      prisma.supportTicket.count({ where }),
    ]);

    const items = rows.map((t) => ({
      id: t.id,
      customerId: t.customerId,
      customerName: t.customerName,
      subject: t.subject,
      category: t.category,
      priority: t.priority,
      status: t.status,
      createdDate: t.createdAt.toISOString().split("T")[0],
      updatedDate: t.updatedAt.toISOString().split("T")[0],
      messages: t.messages.map((m) => ({
        sender: m.sender,
        senderName: m.senderName,
        message: m.message,
        timestamp: m.createdAt.toISOString(),
      })),
    }));

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async createTicket(customerId: string, data: { subject: string; category: string; priority?: string; message: string }) {
    const customer = await prisma.customerProfile.findFirst({ where: { id: customerId, deletedAt: null } });
    if (!customer) throw ApiError.notFound("Customer not found");

    return prisma.supportTicket.create({
      data: {
        customerId,
        customerName: customer.businessName,
        subject: data.subject.trim(),
        category: data.category,
        priority: data.priority || "medium",
        status: "open",
        messages: {
          create: {
            sender: "customer",
            senderName: customer.ownerName,
            message: data.message,
          },
        },
      },
      include: { messages: true },
    });
  },

  async replyTicket(id: string, customerId: string | undefined, data: { sender: "customer" | "support"; senderName: string; message: string; status?: string }) {
    const ticket = await prisma.supportTicket.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!ticket) throw ApiError.notFound("Ticket not found");

    return prisma.supportTicket.update({
      where: { id },
      data: {
        ...(data.status ? { status: data.status } : {}),
        messages: {
          create: {
            sender: data.sender,
            senderName: data.senderName,
            message: data.message,
          },
        },
      },
      include: { messages: { orderBy: { createdAt: "asc" } } },
    });
  },

  async processDlrWebhook(provider: string, eventId: string, payload: Record<string, unknown>) {
    const existing = await prisma.webhookEvent.findUnique({ where: { eventId } });
    if (existing) {
      return { duplicate: true, event: existing };
    }

    const event = await prisma.webhookEvent.create({
      data: {
        provider,
        eventId,
        payload: payload as any,
        status: "PROCESSED",
        processedAt: new Date(),
      },
    });

    const providerMessageId = typeof payload.messageId === "string" ? payload.messageId : undefined;
    const status = typeof payload.status === "string" ? payload.status.toLowerCase() : undefined;
    if (providerMessageId && status) {
      await prisma.messageLog.updateMany({
        where: { providerMessageId },
        data: { status },
      });
    }

    return { duplicate: false, event };
  },

  async getAuditLogs(query: Record<string, unknown> = {}) {
    const pq = parseTableQuery(query, AUDIT_SORT_FIELDS, "createdAt", "desc");
    const where: any = {};
    if (pq.search) {
      where.OR = [
        { action: { contains: pq.search, mode: "insensitive" } },
        { resource: { contains: pq.search, mode: "insensitive" } },
        { details: { contains: pq.search, mode: "insensitive" } },
      ];
    }
    const [items, totalRecords] = await Promise.all([
      prisma.auditLog.findMany({
        where,
        skip: pq.skip,
        take: pq.take,
        orderBy: pq.orderBy,
        include: { user: { select: { email: true, name: true, role: true } } },
      }),
      prisma.auditLog.count({ where }),
    ]);
    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async getSettings() {
    return prisma.platformSetting.findMany({ orderBy: { key: "asc" } });
  },

  async upsertSetting(key: string, value: unknown) {
    return prisma.platformSetting.upsert({
      where: { key },
      update: { value: value as any },
      create: { key, value: value as any },
    });
  },
};
