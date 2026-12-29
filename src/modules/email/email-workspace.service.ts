import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { entitlementService } from "../billing/entitlement.service.js";
import { isValidEmailAddress, normalizeEmailAddress } from "./email.crypto.js";

export interface SegmentRule {
  field: "tag" | "groupId" | "emailConsent" | "emailBounceStatus" | "contactSource" | "createdAfter";
  operator: "equals" | "contains" | "isTrue" | "isFalse" | "isEmpty";
  value?: string;
}

export interface SegmentRuleGroup {
  logic: "AND" | "OR";
  rules: SegmentRule[];
}

function buildPrismaRuleClause(rule: SegmentRule): Record<string, any> | null {
  switch (rule.field) {
    case "tag":
      return rule.value ? { tags: { has: rule.value.trim() } } : null;
    case "groupId":
      return rule.value ? { groupId: rule.value.trim() } : null;
    case "emailConsent":
      return { emailConsent: rule.operator !== "isFalse" };
    case "emailBounceStatus":
      if (rule.operator === "isEmpty") return { emailBounceStatus: null };
      return rule.value ? { emailBounceStatus: rule.value.trim() } : null;
    case "contactSource":
      return rule.value
        ? { contactSource: { contains: rule.value.trim(), mode: "insensitive" } }
        : null;
    case "createdAfter": {
      if (!rule.value) return null;
      const dt = new Date(rule.value);
      return Number.isNaN(dt.getTime()) ? null : { createdAt: { gte: dt } };
    }
    default:
      return null;
  }
}

export const emailWorkspaceService = {
  async getBrandConfig(customerId: string) {
    const existing = await prisma.emailBrandConfig.findUnique({ where: { customerId } });
    if (existing) return existing;

    const customer = await prisma.customerProfile.findUnique({
      where: { id: customerId },
      select: { businessName: true, email: true },
    });
    return {
      customerId,
      businessName: customer?.businessName || "",
      logoUrl: null,
      primaryColor: "#2563EB",
      accentColor: "#0D9488",
      defaultFromName: customer?.businessName || "",
      defaultFromEmail: customer?.email || "",
      defaultReplyTo: customer?.email || "",
      footerText: "",
      websiteUrl: "",
      socialLinks: {},
      trackOpens: true,
      trackClicks: true,
    };
  },

  async upsertBrandConfig(
    customerId: string,
    input: {
      businessName?: string;
      logoUrl?: string | null;
      primaryColor?: string;
      accentColor?: string;
      defaultFromName?: string;
      defaultFromEmail?: string;
      defaultReplyTo?: string;
      footerText?: string;
      websiteUrl?: string;
      socialLinks?: Record<string, string>;
      trackOpens?: boolean;
      trackClicks?: boolean;
    },
  ) {
    return prisma.emailBrandConfig.upsert({
      where: { customerId },
      update: {
        ...(input.businessName !== undefined ? { businessName: input.businessName.trim() } : {}),
        ...(input.logoUrl !== undefined ? { logoUrl: input.logoUrl || null } : {}),
        ...(input.primaryColor !== undefined ? { primaryColor: input.primaryColor } : {}),
        ...(input.accentColor !== undefined ? { accentColor: input.accentColor } : {}),
        ...(input.defaultFromName !== undefined ? { defaultFromName: input.defaultFromName.trim() } : {}),
        ...(input.defaultFromEmail !== undefined ? { defaultFromEmail: input.defaultFromEmail.trim().toLowerCase() } : {}),
        ...(input.defaultReplyTo !== undefined ? { defaultReplyTo: input.defaultReplyTo.trim().toLowerCase() } : {}),
        ...(input.footerText !== undefined ? { footerText: input.footerText } : {}),
        ...(input.websiteUrl !== undefined ? { websiteUrl: input.websiteUrl } : {}),
        ...(input.socialLinks !== undefined ? { socialLinks: input.socialLinks as any } : {}),
        ...(input.trackOpens !== undefined ? { trackOpens: input.trackOpens } : {}),
        ...(input.trackClicks !== undefined ? { trackClicks: input.trackClicks } : {}),
      },
      create: {
        customerId,
        businessName: input.businessName?.trim() || null,
        logoUrl: input.logoUrl || null,
        primaryColor: input.primaryColor || "#2563EB",
        accentColor: input.accentColor || "#0D9488",
        defaultFromName: input.defaultFromName?.trim() || null,
        defaultFromEmail: input.defaultFromEmail?.trim().toLowerCase() || null,
        defaultReplyTo: input.defaultReplyTo?.trim().toLowerCase() || null,
        footerText: input.footerText || null,
        websiteUrl: input.websiteUrl || null,
        socialLinks: (input.socialLinks || {}) as any,
        trackOpens: input.trackOpens ?? true,
        trackClicks: input.trackClicks ?? true,
      },
    });
  },

  async listSegments(customerId: string) {
    return prisma.emailSegment.findMany({
      where: { customerId },
      orderBy: { createdAt: "desc" },
    });
  },

  async createSegment(
    customerId: string,
    input: { name: string; description?: string; rulesJson: SegmentRuleGroup },
  ) {
    return prisma.emailSegment.create({
      data: {
        customerId,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        rulesJson: input.rulesJson as any,
      },
    });
  },

  async deleteSegment(customerId: string, id: string) {
    const seg = await prisma.emailSegment.findFirst({ where: { id, customerId } });
    if (!seg) throw ApiError.notFound("Segment not found");
    await prisma.emailSegment.delete({ where: { id } });
    return { deleted: true };
  },

  async evaluateSegment(customerId: string, rulesJson: SegmentRuleGroup) {
    const clauses = (rulesJson.rules || [])
      .map(buildPrismaRuleClause)
      .filter((c): c is Record<string, any> => c !== null);

    const suppressed = await prisma.emailSuppression.findMany({
      where: { customerId },
      select: { email: true },
    });
    const suppressedSet = new Set(suppressed.map((s) => s.email.toLowerCase()));

    const where: Record<string, any> = {
      customerId,
      deletedAt: null,
      isDnd: false,
      emailConsent: true,
      email: { not: null },
      ...(clauses.length > 0
        ? rulesJson.logic === "OR"
          ? { OR: clauses }
          : { AND: clauses }
        : {}),
    };

    const contacts = await prisma.contact.findMany({
      where,
      select: { id: true, name: true, email: true, groupName: true, tags: true },
      take: 5000,
    });

    const eligible = contacts.filter(
      (c) => c.email && isValidEmailAddress(c.email) && !suppressedSet.has(c.email.toLowerCase()),
    );

    return {
      totalMatched: contacts.length,
      eligibleCount: eligible.length,
      suppressedExcluded: contacts.length - eligible.length,
      contactIds: eligible.map((c) => c.id),
      sample: eligible.slice(0, 10),
    };
  },

  async evaluateSegmentById(customerId: string, segmentId: string) {
    const segment = await prisma.emailSegment.findFirst({
      where: { id: segmentId, customerId },
    });
    if (!segment) throw ApiError.notFound("Segment not found");
    return this.evaluateSegment(customerId, segment.rulesJson as unknown as SegmentRuleGroup);
  },

  async importEmailContactsCsv(
    customerId: string,
    input: {
      rows: Array<{
        name: string;
        email: string;
        mobile?: string;
        groupName?: string;
        tags?: string[];
      }>;
      marketingConsented: boolean;
      consentSource: string;
      consentEvidence?: string;
    },
  ) {
    let created = 0;
    let updated = 0;
    let invalid = 0;
    let duplicates = 0;
    const seenEmails = new Set<string>();
    const invalidRows: Array<{ email: string; reason: string }> = [];

    for (const row of input.rows) {
      const cleanEmail = normalizeEmailAddress(row.email || "");
      if (!isValidEmailAddress(cleanEmail)) {
        invalid++;
        invalidRows.push({ email: row.email || "(empty)", reason: "Invalid email format" });
        continue;
      }
      if (seenEmails.has(cleanEmail)) {
        duplicates++;
        continue;
      }
      seenEmails.add(cleanEmail);

      const existing = await prisma.contact.findFirst({
        where: { customerId, email: cleanEmail, deletedAt: null },
      });

      if (existing) {
        await prisma.contact.update({
          where: { id: existing.id },
          data: {
            name: row.name?.trim() || existing.name,
            ...(input.marketingConsented && !existing.emailUnsubscribedAt
              ? {
                  emailConsent: true,
                  emailConsentSource: input.consentSource,
                  emailConsentAt: new Date(),
                  emailConsentEvidence: input.consentEvidence || null,
                }
              : {}),
            ...(row.tags?.length
              ? { tags: Array.from(new Set([...existing.tags, ...row.tags])) }
              : {}),
          },
        });
        updated++;
      } else {
        const syntheticMobile =
          row.mobile?.trim() || `email:${cleanEmail.slice(0, 24)}:${Date.now().toString().slice(-4)}`;
        await prisma.contact.create({
          data: {
            customerId,
            name: row.name?.trim() || cleanEmail.split("@")[0],
            email: cleanEmail,
            mobile: syntheticMobile,
            groupName: row.groupName?.trim() || "Email Subscribers",
            tags: row.tags || [],
            emailConsent: Boolean(input.marketingConsented),
            emailConsentSource: input.consentSource,
            emailConsentAt: input.marketingConsented ? new Date() : null,
            emailConsentEvidence: input.consentEvidence || null,
            contactSource: input.consentSource || "csv_import",
          },
        });
        created++;
      }
    }

    return { created, updated, invalid, duplicates, invalidRows: invalidRows.slice(0, 20) };
  },

  async getEmailOverview(customerId: string) {
    const [campaigns, domains, mailboxes, providers, suppressionCount] = await Promise.all([
      prisma.broadcastCampaign.findMany({
        where: { customerId, channels: { has: "EMAIL" } },
        orderBy: { createdAt: "desc" },
        take: 25,
        select: {
          id: true,
          campaignName: true,
          emailSubject: true,
          status: true,
          targetCount: true,
          sent: true,
          delivered: true,
          failed: true,
          deliveryRate: true,
          scheduledTime: true,
          createdAt: true,
        },
      }),
      prisma.emailSenderDomain.findMany({
        where: { customerId },
        select: { id: true, domain: true, status: true, isDefault: true, lastVerifiedAt: true },
      }),
      prisma.emailMailboxState.findMany({
        where: { customerId },
        select: { id: true, emailAddress: true, provider: true, lastSuccessfulSyncAt: true },
      }),
      prisma.emailProviderConfig.findMany({
        where: { isEnabled: true },
        select: { id: true, provider: true, name: true, isDefault: true, healthStatus: true },
      }),
      prisma.emailSuppression.count({ where: { customerId } }),
    ]);

    const campaignIds = campaigns.map((c) => c.id);
    const eventCounts =
      campaignIds.length > 0
        ? await prisma.emailDeliveryEvent.groupBy({
            by: ["eventType"],
            where: { customerId, broadcastId: { in: campaignIds } },
            _count: { _all: true },
          })
        : [];

    const eventMap: Record<string, number> = {};
    for (const row of eventCounts) {
      eventMap[row.eventType] = row._count._all;
    }

    const totalSent = campaigns.reduce((acc, c) => acc + c.sent, 0);
    const totalDelivered = eventMap.DELIVERED || campaigns.reduce((acc, c) => acc + c.delivered, 0);
    const totalBounced = eventMap.BOUNCED || 0;
    const totalClicked = eventMap.CLICKED || 0;

    return {
      metrics: {
        totalCampaigns: campaigns.length,
        draftCampaigns: campaigns.filter((c) => c.status === "DRAFT").length,
        scheduledCampaigns: campaigns.filter((c) => c.status === "SCHEDULED").length,
        emailsSent: totalSent,
        emailsDelivered: totalDelivered,
        bounced: totalBounced,
        clicked: totalClicked,
        bounceRate: totalSent > 0 ? Number(((totalBounced / totalSent) * 100).toFixed(2)) : 0,
        clickRate: totalDelivered > 0 ? Number(((totalClicked / totalDelivered) * 100).toFixed(2)) : 0,
        suppressions: suppressionCount,
      },
      recentCampaigns: campaigns.slice(0, 8),
      domains,
      mailboxes,
      activeProvider: providers.find((p) => p.isDefault) || providers[0] || null,
    };
  },

  async getEmailUsage(customerId: string) {
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const [mailboxesUsed, sendsUsed, entitlements, campaignsEnabled] =
      await Promise.all([
        prisma.connectedChannel.count({
          where: { customerId, channelType: "EMAIL", status: { not: "DISCONNECTED" } },
        }),
        prisma.emailCampaignRecipient.count({
          where: {
            customerId,
            sentAt: { gte: startOfMonth },
            status: { in: ["SENT", "DELIVERED", "BOUNCED"] },
          },
        }),
        entitlementService.getWorkspaceEntitlements(customerId).catch(() => null),
        entitlementService
          .requireFeature(customerId, "email.campaigns.enabled")
          .then(() => true)
          .catch(() => false),
      ]);

    const mailboxLimit = entitlements?.limits?.["channels.email.max"]?.limit ?? 0;
    const monthlySendLimit = entitlements?.limits?.["email.sends.monthly"]?.limit ?? 0;

    return {
      campaignsEnabled,
      mailboxesUsed,
      mailboxLimit,
      sendsUsedThisMonth: sendsUsed,
      monthlySendLimit,
      remainingSendsThisMonth: Math.max(0, (monthlySendLimit || 0) - sendsUsed),
    };
  },
};
