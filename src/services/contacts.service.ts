import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import { buildPaginationMeta, parseTableQuery } from "../utils/pagination.js";
import { entitlementService } from "../modules/billing/entitlement.service.js";

const CONTACT_SORT_FIELDS = ["createdAt", "name", "mobile", "groupName"] as const;

export const contactsService = {
  async list(customerId: string | undefined, query: Record<string, unknown>) {
    const pq = parseTableQuery(query, CONTACT_SORT_FIELDS, "createdAt", "desc");
    const where: any = { deletedAt: null };

    if (customerId) where.customerId = customerId;

    const group = typeof query.group === "string" ? query.group.trim() : "";
    if (group && group !== "all") where.groupName = group;

    const tag = typeof query.tag === "string" ? query.tag.trim() : "";
    if (tag && tag !== "all") where.tags = { has: tag };

    const dnd = typeof query.isDnd === "string" ? query.isDnd : "";
    if (dnd === "true") where.isDnd = true;
    else if (dnd === "false") where.isDnd = false;

    const channel = typeof query.channel === "string" ? query.channel.toLowerCase() : "";
    if (channel === "sms") where.smsConsent = true;
    else if (channel === "whatsapp") where.whatsappConsent = true;

    if (pq.dateFrom || pq.dateTo) {
      where.createdAt = {
        ...(pq.dateFrom ? { gte: pq.dateFrom } : {}),
        ...(pq.dateTo ? { lte: pq.dateTo } : {}),
      };
    }

    if (pq.search) {
      where.OR = [
        { name: { contains: pq.search, mode: "insensitive" } },
        { mobile: { contains: pq.search } },
        { email: { contains: pq.search, mode: "insensitive" } },
        { groupName: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [rows, totalRecords] = await Promise.all([
      prisma.contact.findMany({ where, skip: pq.skip, take: pq.take, orderBy: pq.orderBy }),
      prisma.contact.count({ where }),
    ]);

    const items = rows.map((c) => ({
      id: c.id,
      customerId: c.customerId,
      name: c.name,
      mobile: c.mobile,
      email: c.email || "",
      group: c.groupName,
      tags: c.tags,
      smsConsent: c.smsConsent,
      whatsappConsent: c.whatsappConsent,
      dateAdded: c.createdAt.toISOString().split("T")[0],
      isDnd: c.isDnd,
    }));

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async create(customerId: string, data: {
    name: string;
    mobile: string;
    email?: string;
    group?: string;
    tags?: string[];
    smsConsent?: boolean;
    whatsappConsent?: boolean;
    isDnd?: boolean;
  }) {
    await entitlementService.requireFeature(customerId, "contacts.enabled");
    const existingContact = await prisma.contact.findUnique({
      where: { customerId_mobile: { customerId, mobile: data.mobile.trim() } },
      select: { id: true, deletedAt: true },
    });
    if (!existingContact || existingContact.deletedAt) {
      await entitlementService.enforceLimit(customerId, "contacts.max", 1);
    }

    const groupName = data.group || "Regular Customers";
    const group = await prisma.contactGroup.findFirst({ where: { customerId, name: groupName } });

    return prisma.contact.upsert({
      where: { customerId_mobile: { customerId, mobile: data.mobile.trim() } },
      update: {
        name: data.name.trim(),
        email: data.email || null,
        groupId: group?.id || null,
        groupName,
        tags: data.tags || [],
        smsConsent: data.smsConsent ?? true,
        whatsappConsent: data.whatsappConsent ?? true,
        isDnd: data.isDnd ?? false,
        deletedAt: null,
      },
      create: {
        customerId,
        groupId: group?.id || null,
        groupName,
        name: data.name.trim(),
        mobile: data.mobile.trim(),
        email: data.email || null,
        tags: data.tags || [],
        smsConsent: data.smsConsent ?? true,
        whatsappConsent: data.whatsappConsent ?? true,
        isDnd: data.isDnd ?? false,
      },
    });
  },

  async bulkImport(customerId: string, contacts: Array<{
    name: string;
    mobile: string;
    email?: string;
    group?: string;
    tags?: string[];
    smsConsent?: boolean;
    whatsappConsent?: boolean;
    isDnd?: boolean;
  }>) {
    let imported = 0;
    for (const c of contacts) {
      if (!c.mobile) continue;
      await this.create(customerId, c);
      imported++;
    }
    return { imported };
  },

  async update(id: string, customerId: string | undefined, data: Partial<{
    name: string;
    mobile: string;
    email: string;
    group: string;
    tags: string[];
    smsConsent: boolean;
    whatsappConsent: boolean;
    isDnd: boolean;
  }>) {
    const existing = await prisma.contact.findFirst({
      where: { id, deletedAt: null, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Contact not found");

    return prisma.contact.update({
      where: { id },
      data: {
        ...(data.name !== undefined ? { name: data.name } : {}),
        ...(data.mobile !== undefined ? { mobile: data.mobile } : {}),
        ...(data.email !== undefined ? { email: data.email || null } : {}),
        ...(data.group !== undefined ? { groupName: data.group } : {}),
        ...(data.tags !== undefined ? { tags: data.tags } : {}),
        ...(data.smsConsent !== undefined ? { smsConsent: data.smsConsent } : {}),
        ...(data.whatsappConsent !== undefined ? { whatsappConsent: data.whatsappConsent } : {}),
        ...(data.isDnd !== undefined ? { isDnd: data.isDnd } : {}),
      },
    });
  },

  async remove(id: string, customerId: string | undefined) {
    const existing = await prisma.contact.findFirst({
      where: { id, deletedAt: null, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Contact not found");

    await prisma.contact.update({ where: { id }, data: { deletedAt: new Date() } });
    return { deleted: true };
  },

  async listGroups(customerId?: string) {
    return prisma.contactGroup.findMany({
      where: customerId ? { customerId } : {},
      include: { _count: { select: { contacts: true } } },
      orderBy: { createdAt: "desc" },
    });
  },

  async createGroup(customerId: string, data: { name: string; description?: string }) {
    return prisma.contactGroup.create({
      data: {
        customerId,
        name: data.name.trim(),
        description: data.description || null,
      },
    });
  },

  async deleteGroup(id: string, customerId?: string) {
    const existing = await prisma.contactGroup.findFirst({
      where: { id, ...(customerId ? { customerId } : {}) },
    });
    if (!existing) throw ApiError.notFound("Contact group not found");
    await prisma.contactGroup.delete({ where: { id } });
    return { deleted: true };
  },
};
