import crypto from "crypto";
import type { EmailDeliveryEventType, EmailSuppressionReason } from "@prisma/client";
import { prisma } from "../../config/prisma.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ApiError } from "../../utils/api-error.js";
import { entitlementService } from "../billing/entitlement.service.js";
import { usageMeteringService } from "../billing/usage-metering.service.js";
import { emailProviderService } from "./email-provider.service.js";
import { emailDomainService } from "./email-domain.service.js";
import { emailWorkspaceService } from "./email-workspace.service.js";
import {
  createUnsubscribeToken,
  htmlToPlainText,
  isValidEmailAddress,
  normalizeEmailAddress,
  sanitizeEmailHtml,
} from "./email.crypto.js";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function renderEmailMergeVariables(
  template: string,
  vars: Record<string, string | null | undefined>,
): string {
  return String(template || "").replace(/\{\{\s*([a-zA-Z0-9_]+)(?:\|([^}]*))?\s*\}\}/g, (_m, key, fallback) => {
    const k = String(key).toLowerCase();
    const raw = vars[key] ?? vars[k];
    if (raw !== undefined && raw !== null && String(raw).trim() !== "") {
      return String(raw);
    }
    return fallback !== undefined ? String(fallback) : "";
  });
}

let emailCampaignSchedulerTimer: NodeJS.Timeout | null = null;
let emailCampaignSchedulerRunning = false;

function buildUnsubscribeFooter(unsubscribeUrl: string): string {
  return `<div style="margin-top:28px;padding-top:16px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;text-align:center;">
    You received this email because you subscribed to updates.
    <a href="${unsubscribeUrl}" style="color:#2563eb;text-decoration:underline;">Unsubscribe</a>
  </div>`;
}

export const emailCampaignService = {
  async assertVerifiedSenderForCustomer(customerId: string, fromEmail: string) {
    const cleanEmail = normalizeEmailAddress(fromEmail);
    if (!isValidEmailAddress(cleanEmail)) {
      throw ApiError.badRequest("Please provide a valid sender email address");
    }
    const domain = cleanEmail.split("@")[1];

    const verifiedDomain = await prisma.emailSenderDomain.findFirst({
      where: {
        customerId,
        domain,
        status: { in: ["VERIFIED", "NEEDS_ATTENTION"] },
      },
    });
    if (verifiedDomain) {
      return { email: cleanEmail, domainRecord: verifiedDomain };
    }

    // Also allow if customer has an active connected email mailbox with this exact address
    const connectedMailbox = await prisma.emailMailboxState.findFirst({
      where: {
        customerId,
        emailAddress: cleanEmail,
        channel: { status: "CONNECTED" },
      },
    });
    if (connectedMailbox) {
      return { email: cleanEmail, domainRecord: null };
    }

    throw ApiError.badRequest(
      `Sender domain "${domain}" is not verified. Verify your sender domain in Email Settings or use a connected mailbox.`,
    );
  },

  async sendTestEmail(
    customerId: string,
    input: {
      toEmail: string;
      fromEmail: string;
      fromName?: string;
      replyTo?: string;
      subject: string;
      htmlContent: string;
    },
  ) {
    await entitlementService.requireFeature(customerId, "email.campaigns.enabled");
    const to = normalizeEmailAddress(input.toEmail);
    if (!isValidEmailAddress(to)) {
      throw ApiError.badRequest("Valid recipient test email address is required");
    }

    const sender = await this.assertVerifiedSenderForCustomer(customerId, input.fromEmail);
    const sanitized = sanitizeEmailHtml(input.htmlContent);

    const res = await emailProviderService.sendPlatformEmail({
      to,
      fromEmail: sender.email,
      fromName: input.fromName,
      replyTo: input.replyTo,
      subject: `[TEST] ${input.subject.trim()}`,
      html: sanitized,
      text: htmlToPlainText(sanitized),
      providerConfigId: sender.domainRecord?.providerConfigId || undefined,
    });

    return { sent: true, provider: res.provider, providerMessageId: res.providerMessageId };
  },

  async resolveEligibleAudience(
    customerId: string,
    input: {
      audienceType: "ALL" | "FILTERED" | "MANUAL";
      groupId?: string | null;
      segmentId?: string | null;
      selectedContactIds?: string[];
      excludeGroupId?: string | null;
      excludeSegmentId?: string | null;
    },
  ) {
    let segmentContactIds: string[] | null = null;
    if (input.audienceType === "FILTERED" && input.segmentId) {
      const seg = await emailWorkspaceService.evaluateSegmentById(customerId, input.segmentId);
      segmentContactIds = seg.contactIds;
    }

    const whereContacts: any = {
      customerId,
      deletedAt: null,
      emailConsent: true,
      emailUnsubscribedAt: null,
      isDnd: false,
      email: { not: null },
    };

    if (input.audienceType === "FILTERED") {
      if (segmentContactIds !== null) {
        whereContacts.id = { in: segmentContactIds.length > 0 ? segmentContactIds : ["__none__"] };
      } else if (input.groupId) {
        whereContacts.groupId = input.groupId;
      }
    } else if (input.audienceType === "MANUAL") {
      const ids = input.selectedContactIds || [];
      whereContacts.id = { in: ids.length > 0 ? ids : ["__none__"] };
    }

    const [contacts, suppressions] = await Promise.all([
      prisma.contact.findMany({
        where: whereContacts,
        select: { id: true, name: true, email: true, groupId: true, emailBounceStatus: true },
      }),
      prisma.emailSuppression.findMany({
        where: { customerId },
        select: { email: true },
      }),
    ]);

    const excludedContactIds = new Set<string>();
    if (input.excludeSegmentId) {
      const exSeg = await emailWorkspaceService.evaluateSegmentById(customerId, input.excludeSegmentId).catch(() => null);
      if (exSeg) exSeg.contactIds.forEach((id) => excludedContactIds.add(id));
    }

    const suppressedSet = new Set(suppressions.map((s) => normalizeEmailAddress(s.email)));
    const eligibleMap = new Map<string, { contactId: string; name: string; email: string }>();
    let excludedCount = 0;

    for (const c of contacts) {
      if (excludedContactIds.has(c.id)) {
        excludedCount++;
        continue;
      }
      if (input.excludeGroupId && c.groupId === input.excludeGroupId) {
        excludedCount++;
        continue;
      }
      if (c.emailBounceStatus === "HARD_BOUNCE") {
        excludedCount++;
        continue;
      }
      const email = normalizeEmailAddress(c.email || "");
      if (!isValidEmailAddress(email) || suppressedSet.has(email)) {
        excludedCount++;
        continue;
      }
      if (!eligibleMap.has(email)) {
        eligibleMap.set(email, { contactId: c.id, name: c.name, email });
      }
    }

    return {
      recipients: [...eligibleMap.values()],
      excludedCount,
      totalMatchedBeforeSuppression: contacts.length,
    };
  },

  async previewAudience(
    customerId: string,
    input: {
      audienceType: "ALL" | "FILTERED" | "MANUAL";
      groupId?: string | null;
      segmentId?: string | null;
      selectedContactIds?: string[];
      excludeGroupId?: string | null;
      excludeSegmentId?: string | null;
    },
  ) {
    const resolved = await this.resolveEligibleAudience(customerId, input);
    return {
      eligibleCount: resolved.recipients.length,
      excludedCount: resolved.excludedCount,
      totalMatchedBeforeSuppression: resolved.totalMatchedBeforeSuppression,
      sample: resolved.recipients.slice(0, 15),
    };
  },

  async listEmailCampaigns(customerId: string) {
    return prisma.broadcastCampaign.findMany({
      where: {
        customerId,
        channels: { has: "EMAIL" },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
  },

  async updateDraftCampaign(
    customerId: string,
    broadcastId: string,
    input: Partial<{
      campaignName: string;
      emailSubject: string;
      emailPreheader: string;
      emailSenderName: string;
      emailFromAddress: string;
      emailReplyTo: string;
      emailHtmlContent: string;
      emailTemplateId: string;
      audienceType: "ALL" | "FILTERED" | "MANUAL";
      audienceFilter: Record<string, unknown>;
      selectedContactIds: string[];
      deliveryType: "NOW" | "SCHEDULED";
      scheduledTime: string | null;
      batchSize: number;
      batchIntervalSeconds: number;
    }>,
  ) {
    const existing = await prisma.broadcastCampaign.findFirst({
      where: { id: broadcastId, customerId },
    });
    if (!existing) throw ApiError.notFound("Campaign not found");
    if (!["DRAFT", "SCHEDULED", "PAUSED"].includes(existing.status)) {
      throw ApiError.badRequest(`Cannot edit campaign in ${existing.status} status`);
    }

    return prisma.broadcastCampaign.update({
      where: { id: broadcastId },
      data: {
        ...(input.campaignName !== undefined ? { campaignName: input.campaignName.trim() } : {}),
        ...(input.emailSubject !== undefined ? { emailSubject: input.emailSubject.trim() } : {}),
        ...(input.emailPreheader !== undefined ? { emailPreheader: input.emailPreheader.trim() || null } : {}),
        ...(input.emailSenderName !== undefined ? { emailSenderName: input.emailSenderName.trim() || null } : {}),
        ...(input.emailFromAddress !== undefined ? { emailFromAddress: normalizeEmailAddress(input.emailFromAddress) } : {}),
        ...(input.emailReplyTo !== undefined ? { emailReplyTo: input.emailReplyTo.trim() || null } : {}),
        ...(input.emailHtmlContent !== undefined
          ? {
              emailHtmlContent: sanitizeEmailHtml(input.emailHtmlContent),
              messageContent: htmlToPlainText(input.emailHtmlContent).slice(0, 1000) || "Email campaign",
            }
          : {}),
        ...(input.emailTemplateId !== undefined ? { emailTemplateId: input.emailTemplateId || null } : {}),
        ...(input.audienceType !== undefined ? { audienceType: input.audienceType } : {}),
        ...(input.audienceFilter !== undefined ? { audienceFilter: input.audienceFilter as any } : {}),
        ...(input.selectedContactIds !== undefined ? { selectedContactIds: input.selectedContactIds } : {}),
        ...(input.deliveryType !== undefined ? { deliveryType: input.deliveryType } : {}),
        ...(input.scheduledTime !== undefined
          ? { scheduledTime: input.scheduledTime ? new Date(input.scheduledTime) : null }
          : {}),
        ...(input.batchSize !== undefined ? { batchSize: input.batchSize } : {}),
        ...(input.batchIntervalSeconds !== undefined ? { batchIntervalSeconds: input.batchIntervalSeconds } : {}),
      },
    });
  },

  async pauseCampaign(customerId: string, broadcastId: string) {
    const campaign = await prisma.broadcastCampaign.findFirst({ where: { id: broadcastId, customerId } });
    if (!campaign) throw ApiError.notFound("Campaign not found");
    if (!["SENDING", "SCHEDULED"].includes(campaign.status)) {
      throw ApiError.badRequest("Only sending or scheduled campaigns can be paused");
    }
    return prisma.broadcastCampaign.update({
      where: { id: broadcastId },
      data: { status: "PAUSED" },
    });
  },

  async resumeCampaign(customerId: string, broadcastId: string) {
    const campaign = await prisma.broadcastCampaign.findFirst({ where: { id: broadcastId, customerId } });
    if (!campaign) throw ApiError.notFound("Campaign not found");
    if (campaign.status !== "PAUSED") {
      throw ApiError.badRequest("Only paused campaigns can be resumed");
    }
    if (!campaign.emailFromAddress) throw ApiError.badRequest("Campaign has no sender email");
    const sender = await this.assertVerifiedSenderForCustomer(customerId, campaign.emailFromAddress);
    const updated = await prisma.broadcastCampaign.update({
      where: { id: broadcastId },
      data: { status: "SENDING" },
    });
    void this.processCampaignQueue(
      customerId,
      broadcastId,
      sender.email,
      sender.domainRecord?.providerConfigId || undefined,
    );
    return updated;
  },

  async cancelCampaign(customerId: string, broadcastId: string) {
    const campaign = await prisma.broadcastCampaign.findFirst({ where: { id: broadcastId, customerId } });
    if (!campaign) throw ApiError.notFound("Campaign not found");
    if (["COMPLETED", "CANCELLED"].includes(campaign.status)) {
      throw ApiError.badRequest(`Campaign is already ${campaign.status}`);
    }
    const [updated] = await prisma.$transaction([
      prisma.broadcastCampaign.update({
        where: { id: broadcastId },
        data: { status: "CANCELLED", completedDate: new Date(), queued: 0 },
      }),
      prisma.emailSendJob.updateMany({
        where: { broadcastId, status: { in: ["PENDING", "RETRY"] } },
        data: { status: "CANCELLED" },
      }),
    ]);
    return updated;
  },

  async duplicateCampaign(customerId: string, broadcastId: string) {
    const existing = await prisma.broadcastCampaign.findFirst({ where: { id: broadcastId, customerId } });
    if (!existing) throw ApiError.notFound("Campaign not found");
    return prisma.broadcastCampaign.create({
      data: {
        customerId,
        campaignName: `${existing.campaignName} (Copy)`,
        channels: existing.channels,
        audienceType: existing.audienceType,
        audienceFilter: existing.audienceFilter ?? undefined,
        selectedContactIds: existing.selectedContactIds,
        messageContent: existing.messageContent,
        emailSubject: existing.emailSubject,
        emailPreheader: existing.emailPreheader,
        emailSenderName: existing.emailSenderName,
        emailFromAddress: existing.emailFromAddress,
        emailReplyTo: existing.emailReplyTo,
        emailHtmlContent: existing.emailHtmlContent,
        emailTemplateId: existing.emailTemplateId,
        senderDomainId: existing.senderDomainId,
        deliveryType: "NOW",
        batchSize: existing.batchSize,
        batchIntervalSeconds: existing.batchIntervalSeconds,
        status: "DRAFT",
      },
    });
  },

  async getCampaignRecipients(
    customerId: string,
    broadcastId: string,
    options?: { status?: string; search?: string; limit?: number },
  ) {
    const campaign = await prisma.broadcastCampaign.findFirst({
      where: { id: broadcastId, customerId },
      select: { id: true },
    });
    if (!campaign) throw ApiError.notFound("Campaign not found");
    const where: any = { broadcastId, customerId };
    if (options?.status && options.status !== "ALL") {
      where.status = options.status;
    }
    if (options?.search) {
      where.OR = [
        { email: { contains: options.search.trim(), mode: "insensitive" } },
        { name: { contains: options.search.trim(), mode: "insensitive" } },
      ];
    }
    return prisma.emailCampaignRecipient.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      take: Math.min(options?.limit || 200, 500),
    });
  },

  async exportCampaignRecipientsCsv(customerId: string, broadcastId: string) {
    const campaign = await prisma.broadcastCampaign.findFirst({
      where: { id: broadcastId, customerId },
      select: { id: true, campaignName: true },
    });
    if (!campaign) throw ApiError.notFound("Campaign not found");
    const rows = await prisma.emailCampaignRecipient.findMany({
      where: { broadcastId, customerId },
      orderBy: { createdAt: "asc" },
      take: 10000,
    });
    const escape = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const header = ["Email", "Name", "Status", "Sent At", "Delivered At", "Opened At", "Clicked At", "Bounced At", "Unsubscribed At", "Error"].join(",");
    const lines = rows.map((r) =>
      [
        escape(r.email),
        escape(r.name),
        escape(r.status),
        escape(r.sentAt?.toISOString()),
        escape(r.deliveredAt?.toISOString()),
        escape(r.openedAt?.toISOString()),
        escape(r.clickedAt?.toISOString()),
        escape(r.bouncedAt?.toISOString()),
        escape(r.unsubscribedAt?.toISOString()),
        escape(r.errorMessage),
      ].join(","),
    );
    return {
      filename: `${campaign.campaignName.replace(/[^a-z0-9-_]+/gi, "-").toLowerCase()}-report.csv`,
      csv: [header, ...lines].join("\n"),
    };
  },

  async launchEmailBroadcast(customerId: string, broadcastId: string) {
    await entitlementService.requireFeature(customerId, "email.campaigns.enabled");

    const campaign = await prisma.broadcastCampaign.findFirst({
      where: { id: broadcastId, customerId },
    });
    if (!campaign) throw ApiError.notFound("Broadcast campaign not found");
    if (!campaign.emailFromAddress || !campaign.emailSubject) {
      throw ApiError.badRequest("Email sender address and subject are required for an email campaign");
    }

    const sender = await this.assertVerifiedSenderForCustomer(customerId, campaign.emailFromAddress);
    const filter = (campaign.audienceFilter || {}) as {
      groupId?: string;
      segmentId?: string;
      excludeGroupId?: string;
      excludeSegmentId?: string;
    };

    const resolved = await this.resolveEligibleAudience(customerId, {
      audienceType: campaign.audienceType,
      groupId: filter.groupId,
      segmentId: filter.segmentId,
      selectedContactIds: campaign.selectedContactIds,
      excludeGroupId: filter.excludeGroupId,
      excludeSegmentId: filter.excludeSegmentId,
    });

    const recipients = resolved.recipients;
    const excludedCount = resolved.excludedCount;
    if (recipients.length === 0) {
      throw ApiError.badRequest("No eligible email contacts found (all contacts lack email consent, are suppressed, or have no valid email).");
    }

    // Enforce monthly email send allowance
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const sentThisMonth = await prisma.emailCampaignRecipient.count({
      where: {
        customerId,
        createdAt: { gte: monthStart },
        status: { in: ["SENT", "DELIVERED", "OPENED", "CLICKED"] },
      },
    });
    await entitlementService.enforceLimit(
      customerId,
      "email.sends.monthly",
      recipients.length,
      undefined,
      sentThisMonth,
    );

    await prisma.emailCampaignRecipient.createMany({
      data: recipients.map((r) => ({
        broadcastId: campaign.id,
        customerId,
        contactId: r.contactId,
        email: r.email,
        name: r.name,
        status: "QUEUED",
      })),
      skipDuplicates: true,
    });

    if (campaign.emailTemplateId) {
      await prisma.emailTemplate
        .updateMany({
          where: { id: campaign.emailTemplateId, customerId },
          data: { lastUsedAt: new Date() },
        })
        .catch(() => {});
    }

    await prisma.broadcastCampaign.update({
      where: { id: campaign.id },
      data: {
        status: "SENDING",
        targetCount: recipients.length,
        excludedCount,
        queued: recipients.length,
        startedDate: new Date(),
      },
    });

    // Enqueue durable job record + trigger async processor
    await prisma.emailSendJob.upsert({
      where: { broadcastId: campaign.id },
      create: {
        customerId,
        broadcastId: campaign.id,
        fromEmail: sender.email,
        providerId: sender.domainRecord?.providerConfigId || null,
        status: "PROCESSING",
        nextRunAt: new Date(),
        lockedAt: new Date(),
      },
      update: {
        fromEmail: sender.email,
        providerId: sender.domainRecord?.providerConfigId || null,
        status: "PROCESSING",
        nextRunAt: new Date(),
        lockedAt: new Date(),
      },
    });

    // Dispatch asynchronously in rate-limited batches (never blocking HTTP request)
    void this.processCampaignQueue(
      customerId,
      campaign.id,
      sender.email,
      sender.domainRecord?.providerConfigId || undefined,
    );

    return {
      broadcastId: campaign.id,
      queued: recipients.length,
      excludedCount,
      status: "SENDING",
    };
  },

  async processCampaignQueue(
    customerId: string,
    broadcastId: string,
    fromEmail: string,
    providerConfigId?: string,
  ) {
    try {
      const campaign = await prisma.broadcastCampaign.findUnique({ where: { id: broadcastId } });
      if (!campaign) return;

      const batchSize = Math.max(5, Math.min(campaign.batchSize || 25, 100));
      const delayMs = Math.max(250, (campaign.batchIntervalSeconds || 1) * 1000);
      const baseApi = env.PUBLIC_API_URL || "https://api.noxira.in";
      const sanitizedBaseHtml = sanitizeEmailHtml(campaign.emailHtmlContent || campaign.messageContent);

      let sentCount = 0;
      let failedCount = 0;

      while (true) {
        const current = await prisma.broadcastCampaign.findUnique({
          where: { id: broadcastId },
          select: { status: true },
        });
        if (!current || current.status === "PAUSED" || current.status === "FAILED" || current.status === "CANCELLED") {
          break;
        }

        const batch = await prisma.emailCampaignRecipient.findMany({
          where: { broadcastId, status: "QUEUED" },
          take: batchSize,
        });
        if (batch.length === 0) break;

        for (const rec of batch) {
          try {
            // Independently enforce entitlement and remaining monthly quota before every send in worker
            await entitlementService.requireFeature(customerId, "email.campaigns.enabled");
            await entitlementService.enforceLimit(customerId, "email.sends.monthly", 1);

            const unsubToken = createUnsubscribeToken({
              customerId,
              email: rec.email,
              broadcastId,
            });
            const unsubUrl = `${baseApi}/api/v1/public/email/unsubscribe?token=${encodeURIComponent(unsubToken)}`;
            const firstName = String(rec.name || "").trim().split(/\s+/)[0] || "";
            const renderedBody = renderEmailMergeVariables(sanitizedBaseHtml, {
              name: rec.name || "there",
              first_name: firstName || "there",
              email: rec.email,
              company_name: campaign.emailSenderName || "Noxira",
              unsubscribe_url: unsubUrl,
            });
            const personalizedHtml = `${renderedBody}${buildUnsubscribeFooter(unsubUrl)}`;

            const result = await emailProviderService.sendPlatformEmail({
              to: rec.email,
              fromEmail,
              fromName: campaign.emailSenderName || undefined,
              replyTo: campaign.emailReplyTo || fromEmail,
              subject: campaign.emailSubject || campaign.campaignName,
              html: personalizedHtml,
              text: htmlToPlainText(personalizedHtml),
              headers: {
                "List-Unsubscribe": `<${unsubUrl}>`,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
              },
              providerConfigId,
            });

            await prisma.emailCampaignRecipient.update({
              where: { id: rec.id },
              data: {
                status: "SENT",
                providerMessageId: result.providerMessageId,
                sentAt: new Date(),
              },
            });

            // Idempotent usage metering
            await usageMeteringService
              .recordEvent({
                workspaceId: customerId,
                usageType: "EMAIL_CAMPAIGN_SEND",
                quantity: 1,
                sourceModule: "email_campaign",
                sourceRecordId: broadcastId,
                idempotencyKey: `email_campaign:${broadcastId}:${rec.id}`,
                metadata: { provider: result.provider, providerMessageId: result.providerMessageId },
                enforceQuota: false,
              })
              .catch(() => {});

            sentCount++;
          } catch (err: any) {
            failedCount++;
            await prisma.emailCampaignRecipient.update({
              where: { id: rec.id },
              data: {
                status: "FAILED",
                errorMessage: String(err?.message || "Send failed").slice(0, 300),
              },
            });
          }
        }

        const remaining = await prisma.emailCampaignRecipient.count({
          where: { broadcastId, status: "QUEUED" },
        });
        await prisma.broadcastCampaign.update({
          where: { id: broadcastId },
          data: {
            sent: sentCount,
            failed: failedCount,
            queued: remaining,
          },
        });

        if (remaining > 0) await sleep(delayMs);
      }

      const finalRemaining = await prisma.emailCampaignRecipient.count({
        where: { broadcastId, status: "QUEUED" },
      });
      if (finalRemaining === 0) {
        const total = sentCount + failedCount;
        await prisma.broadcastCampaign.update({
          where: { id: broadcastId },
          data: {
            status: "COMPLETED",
            completedDate: new Date(),
            queued: 0,
            deliveryRate: total > 0 ? Number(((sentCount / total) * 100).toFixed(2)) : 0,
          },
        });
      }
    } catch (err: any) {
      logger.error({ event: "email_campaign_queue_failed", broadcastId, error: err?.message });
    }
  },

  async getCampaignAnalytics(customerId: string, broadcastId: string) {
    const campaign = await prisma.broadcastCampaign.findFirst({
      where: { id: broadcastId, customerId },
    });
    if (!campaign) throw ApiError.notFound("Campaign not found");

    const recipients = await prisma.emailCampaignRecipient.findMany({
      where: { broadcastId, customerId },
      orderBy: { updatedAt: "desc" },
      take: 200,
    });

    const [queued, sent, delivered, opened, clicked, bounced, unsubscribed, failed] = await Promise.all([
      prisma.emailCampaignRecipient.count({ where: { broadcastId, status: "QUEUED" } }),
      prisma.emailCampaignRecipient.count({ where: { broadcastId, sentAt: { not: null } } }),
      prisma.emailCampaignRecipient.count({ where: { broadcastId, deliveredAt: { not: null } } }),
      prisma.emailCampaignRecipient.count({ where: { broadcastId, openedAt: { not: null } } }),
      prisma.emailCampaignRecipient.count({ where: { broadcastId, clickedAt: { not: null } } }),
      prisma.emailCampaignRecipient.count({ where: { broadcastId, bouncedAt: { not: null } } }),
      prisma.emailCampaignRecipient.count({ where: { broadcastId, unsubscribedAt: { not: null } } }),
      prisma.emailCampaignRecipient.count({ where: { broadcastId, status: "FAILED" } }),
    ]);

    return {
      campaign,
      metrics: {
        totalRecipients: campaign.targetCount,
        queued,
        sent,
        delivered,
        opened,
        clicked,
        bounced,
        unsubscribed,
        failed,
        openTrackingNote:
          "Opens are estimated via tracking pixels and may be affected by mail client image proxying.",
      },
      recipients,
    };
  },

  async ingestProviderDeliveryEvent(input: {
    provider: string;
    providerEventId: string;
    eventType: EmailDeliveryEventType;
    recipientEmail: string;
    providerMessageId?: string;
    payload?: unknown;
  }) {
    const recipientEmail = normalizeEmailAddress(input.recipientEmail);
    const recipient = input.providerMessageId
      ? await prisma.emailCampaignRecipient.findFirst({
          where: { providerMessageId: input.providerMessageId },
        })
      : null;

    try {
      await prisma.emailDeliveryEvent.create({
        data: {
          customerId: recipient?.customerId || null,
          broadcastId: recipient?.broadcastId || null,
          provider: input.provider.toUpperCase(),
          providerEventId: input.providerEventId,
          eventType: input.eventType,
          recipientEmail,
          providerMessageId: input.providerMessageId || null,
          payload: input.payload as any,
        },
      });
    } catch (err: any) {
      if (err?.code === "P2002") {
        return { deduplicated: true };
      }
      throw err;
    }

    if (recipient) {
      const now = new Date();
      const updateData: any = {};
      if (input.eventType === "DELIVERED") {
        updateData.status = "DELIVERED";
        updateData.deliveredAt = now;
      } else if (input.eventType === "OPENED") {
        updateData.openedAt = now;
      } else if (input.eventType === "CLICKED") {
        updateData.clickedAt = now;
      } else if (input.eventType === "BOUNCED" || input.eventType === "REJECTED") {
        updateData.status = "BOUNCED";
        updateData.bouncedAt = now;
      } else if (input.eventType === "UNSUBSCRIBED" || input.eventType === "COMPLAINED") {
        updateData.status = "UNSUBSCRIBED";
        updateData.unsubscribedAt = now;
      }

      if (Object.keys(updateData).length > 0) {
        await prisma.emailCampaignRecipient.update({
          where: { id: recipient.id },
          data: updateData,
        });
      }

      if (input.eventType === "DELIVERED") {
        await prisma.broadcastCampaign.update({
          where: { id: recipient.broadcastId },
          data: { delivered: { increment: 1 } },
        });
      } else if (input.eventType === "BOUNCED" || input.eventType === "REJECTED") {
        await prisma.broadcastCampaign.update({
          where: { id: recipient.broadcastId },
          data: { failed: { increment: 1 } },
        });
      }

      const reasonMap: Partial<Record<EmailDeliveryEventType, EmailSuppressionReason>> = {
        BOUNCED: "HARD_BOUNCE",
        COMPLAINED: "SPAM_COMPLAINT",
        UNSUBSCRIBED: "UNSUBSCRIBED",
      };
      const suppressionReason = reasonMap[input.eventType];
      if (suppressionReason) {
        await emailDomainService
          .addSuppression(
            recipient.customerId,
            recipientEmail,
            suppressionReason,
            `${input.provider.toLowerCase()}_webhook`,
            `Event ${input.providerEventId}`,
          )
          .catch(() => {});

        if (recipient.contactId) {
          await prisma.contact
            .updateMany({
              where: { id: recipient.contactId, customerId: recipient.customerId },
              data: {
                ...(input.eventType === "UNSUBSCRIBED" || input.eventType === "COMPLAINED"
                  ? { emailUnsubscribedAt: new Date(), emailConsent: false }
                  : {}),
                ...(input.eventType === "BOUNCED" ? { emailBounceStatus: "HARD_BOUNCE" } : {}),
              },
            })
            .catch(() => {});
        }

        // Bounce / complaint safety auto-pause threshold:
        // If at least 5 bounces/complaints and >= 8% of sent messages, pause an active SENDING campaign.
        if (input.eventType === "BOUNCED" || input.eventType === "COMPLAINED") {
          const [sentTotal, badTotal] = await Promise.all([
            prisma.emailCampaignRecipient.count({
              where: { broadcastId: recipient.broadcastId, sentAt: { not: null } },
            }),
            prisma.emailCampaignRecipient.count({
              where: {
                broadcastId: recipient.broadcastId,
                status: { in: ["BOUNCED", "UNSUBSCRIBED"] },
              },
            }),
          ]);
          if (sentTotal > 0 && badTotal >= 5 && badTotal / sentTotal >= 0.08) {
            await prisma.broadcastCampaign
              .updateMany({
                where: { id: recipient.broadcastId, status: "SENDING" },
                data: { status: "PAUSED" },
              })
              .catch(() => {});
          }
        }
      }
    }

    return { deduplicated: false, eventType: input.eventType };
  },

  async processScheduledCampaigns() {
    const due = await prisma.broadcastCampaign.findMany({
      where: {
        status: "SCHEDULED",
        channels: { has: "EMAIL" },
        scheduledTime: { lte: new Date() },
      },
      take: 10,
    });
    for (const camp of due) {
      try {
        await this.launchEmailBroadcast(camp.customerId, camp.id);
      } catch (err: any) {
        logger.error({ event: "scheduled_email_campaign_failed", broadcastId: camp.id, error: err?.message });
        await prisma.broadcastCampaign
          .update({
            where: { id: camp.id },
            data: { status: "FAILED" },
          })
          .catch(() => {});
      }
    }
  },

  async processDueSendJobs() {
    const jobs = await prisma.emailSendJob.findMany({
      where: {
        status: { in: ["PENDING", "RETRY"] },
        nextRunAt: { lte: new Date() },
      },
      orderBy: { nextRunAt: "asc" },
      take: 10,
    });

    for (const job of jobs) {
      await prisma.emailSendJob.update({
        where: { id: job.id },
        data: { status: "PROCESSING", lockedAt: new Date(), attempts: { increment: 1 } },
      });
      try {
        const camp = await prisma.broadcastCampaign.findUnique({ where: { id: job.broadcastId } });
        if (camp && camp.status === "SENDING" && (job.fromEmail || camp.emailFromAddress)) {
          await this.processCampaignQueue(
            job.customerId,
            job.broadcastId,
            job.fromEmail || camp.emailFromAddress!,
            job.providerId || undefined,
          );
        }
        await prisma.emailSendJob.update({
          where: { id: job.id },
          data: { status: "COMPLETED", completedAt: new Date(), lastError: null },
        });
      } catch (err: any) {
        const nextAttempts = job.attempts + 1;
        const backoffMinutes = Math.pow(2, nextAttempts) * 1;
        await prisma.emailSendJob.update({
          where: { id: job.id },
          data: {
            status: nextAttempts >= job.maxAttempts ? "FAILED" : "RETRY",
            lastError: String(err?.message || "Job failed").slice(0, 500),
            nextRunAt: new Date(Date.now() + backoffMinutes * 60_000),
          },
        });
      }
    }
  },

  startEmailCampaignScheduler() {
    if (emailCampaignSchedulerTimer) return;
    const tick = async () => {
      if (emailCampaignSchedulerRunning) return;
      emailCampaignSchedulerRunning = true;
      try {
        await this.processScheduledCampaigns();
        await this.processDueSendJobs();
      } catch (err: any) {
        logger.error({ event: "email_campaign_scheduler_error", error: err?.message });
      } finally {
        emailCampaignSchedulerRunning = false;
      }
    };
    emailCampaignSchedulerTimer = setInterval(() => {
      void tick();
    }, 30_000);
    if (typeof emailCampaignSchedulerTimer.unref === "function") {
      emailCampaignSchedulerTimer.unref();
    }
    logger.info({ event: "email_campaign_scheduler_started", intervalMs: 30_000 });
  },

  stopEmailCampaignScheduler() {
    if (emailCampaignSchedulerTimer) {
      clearInterval(emailCampaignSchedulerTimer);
      emailCampaignSchedulerTimer = null;
    }
  },
};
