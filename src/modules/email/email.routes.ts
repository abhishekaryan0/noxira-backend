import crypto from "crypto";
import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import type { EmailDeliveryEventType, EmailSendingProviderType } from "@prisma/client";
import { requireAuth, requireRoles, resolveTenantCustomerId } from "../../middleware/auth.middleware.js";
import { sendSuccess } from "../../utils/api-response.js";
import { ApiError } from "../../utils/api-error.js";
import { env } from "../../config/env.js";
import { prisma } from "../../config/prisma.js";
import { emailMailboxService } from "./email-mailbox.service.js";
import { emailDomainService } from "./email-domain.service.js";
import { emailCampaignService } from "./email-campaign.service.js";
import { emailProviderService } from "./email-provider.service.js";
import { emailWorkspaceService } from "./email-workspace.service.js";
import { emailTransactionalService } from "./email-transactional.service.js";
import { sanitizeEmailHtml } from "./email.crypto.js";

function frontendChannelsUrl(query: string): string {
  const base = (env.FRONTEND_URL || "http://localhost:3000").replace(/\/$/, "");
  return `${base}/channels${query}`;
}

export const emailChannelRouter = Router();

// Public OAuth callbacks (authenticated via HMAC-signed state with customerId + userId + PKCE)
emailChannelRouter.get("/oauth/google/callback", async (req: Request, res: Response) => {
  try {
    const code = String(req.query.code || "");
    const state = String(req.query.state || "");
    const error = String(req.query.error || "");
    if (error) {
      return res.redirect(frontendChannelsUrl(`?emailError=${encodeURIComponent(error)}`));
    }
    if (!code || !state) {
      return res.redirect(frontendChannelsUrl(`?emailError=${encodeURIComponent("Missing OAuth code or state")}`));
    }
    await emailMailboxService.handleGmailCallback(code, state);
    return res.redirect(frontendChannelsUrl("?emailConnected=gmail"));
  } catch (err: any) {
    return res.redirect(frontendChannelsUrl(`?emailError=${encodeURIComponent(err?.message || "Gmail connection failed")}`));
  }
});

emailChannelRouter.get("/oauth/microsoft/callback", async (req: Request, res: Response) => {
  try {
    const code = String(req.query.code || "");
    const state = String(req.query.state || "");
    const error = String(req.query.error_description || req.query.error || "");
    if (error) {
      return res.redirect(frontendChannelsUrl(`?emailError=${encodeURIComponent(error)}`));
    }
    if (!code || !state) {
      return res.redirect(frontendChannelsUrl(`?emailError=${encodeURIComponent("Missing OAuth code or state")}`));
    }
    await emailMailboxService.handleMicrosoftCallback(code, state);
    return res.redirect(frontendChannelsUrl("?emailConnected=microsoft"));
  } catch (err: any) {
    return res.redirect(
      frontendChannelsUrl(`?emailError=${encodeURIComponent(err?.message || "Microsoft 365 connection failed")}`),
    );
  }
});

// Authenticated Client Mailbox Routes
emailChannelRouter.use(requireAuth);

emailChannelRouter.get("/mailboxes", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const items = await emailMailboxService.listMailboxes(customerId);
    return sendSuccess(res, items);
  } catch (err) {
    next(err);
  }
});

emailChannelRouter.get("/oauth/google/url", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const data = await emailMailboxService.getGmailAuthUrl(customerId, req.user!.id);
    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
});

emailChannelRouter.get("/oauth/microsoft/url", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const data = await emailMailboxService.getMicrosoftAuthUrl(customerId, req.user!.id);
    return sendSuccess(res, data);
  } catch (err) {
    next(err);
  }
});

emailChannelRouter.post("/imap-smtp", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        emailAddress: z.string().email(),
        displayName: z.string().max(120).optional(),
        username: z.string().min(1),
        appPassword: z.string().min(1),
        imapHost: z.string().min(1),
        imapPort: z.coerce.number().int().min(1).max(65535),
        imapEncryption: z.enum(["SSL_TLS", "STARTTLS", "NONE"]).default("SSL_TLS"),
        smtpHost: z.string().min(1),
        smtpPort: z.coerce.number().int().min(1).max(65535),
        smtpEncryption: z.enum(["SSL_TLS", "STARTTLS", "NONE"]).default("STARTTLS"),
      })
      .parse(req.body);
    const data = await emailMailboxService.connectImapSmtp(customerId, input);
    return sendSuccess(res, { id: data.channel.id, emailAddress: data.mailbox.emailAddress }, "Email mailbox connected", 201);
  } catch (err) {
    next(err);
  }
});

emailChannelRouter.post("/mailboxes/:channelId/sync", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const owned = await prisma.connectedChannel.findFirst({
      where: { id: String(req.params.channelId), customerId, channelType: "EMAIL" },
    });
    if (!owned) throw ApiError.notFound("Email mailbox not found");
    const result = await emailMailboxService.syncMailboxById(owned.id);
    return sendSuccess(res, result, "Mailbox synchronized");
  } catch (err) {
    next(err);
  }
});

emailChannelRouter.patch("/mailboxes/:channelId/signature", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const { signatureHtml } = z.object({ signatureHtml: z.string().max(5000) }).parse(req.body);
    const updated = await emailMailboxService.updateSignature(customerId, String(req.params.channelId), signatureHtml);
    return sendSuccess(res, { signatureHtml: updated.signatureHtml }, "Signature updated");
  } catch (err) {
    next(err);
  }
});

emailChannelRouter.delete("/mailboxes/:channelId", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const result = await emailMailboxService.disconnectMailbox(customerId, String(req.params.channelId));
    return sendSuccess(res, result, "Email mailbox disconnected");
  } catch (err) {
    next(err);
  }
});

// Client Email Domains, Templates, Suppressions & Campaigns
export const emailWorkspaceRouter = Router();
emailWorkspaceRouter.use(requireAuth);

emailWorkspaceRouter.get("/domains", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailDomainService.listDomains(customerId));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/domains", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const { domain } = z.object({ domain: z.string().min(3).max(190) }).parse(req.body);
    const created = await emailDomainService.addDomain(customerId, domain);
    return sendSuccess(res, created, "Sender domain added", 201);
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/domains/:id/verify", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const verified = await emailDomainService.verifyDomain(customerId, String(req.params.id));
    return sendSuccess(res, verified, "Domain DNS verification checked");
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.patch("/domains/:id/default", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailDomainService.setDefaultDomain(customerId, String(req.params.id)));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.delete("/domains/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailDomainService.deleteDomain(customerId, String(req.params.id)));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/templates", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailDomainService.listTemplates(customerId));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/templates", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        name: z.string().min(1).max(120),
        category: z.string().max(60).optional(),
        subject: z.string().min(1).max(200),
        preheader: z.string().max(240).optional(),
        htmlContent: z.string().min(1).max(100000),
        textContent: z.string().max(50000).optional(),
        blocksJson: z.any().optional(),
      })
      .parse(req.body);
    return sendSuccess(res, await emailDomainService.createTemplate(customerId, input), "Template created", 201);
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.patch("/templates/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        name: z.string().min(1).max(120).optional(),
        category: z.string().max(60).optional(),
        subject: z.string().min(1).max(200).optional(),
        preheader: z.string().max(240).optional(),
        htmlContent: z.string().min(1).max(100000).optional(),
        textContent: z.string().max(50000).optional(),
        blocksJson: z.any().optional(),
      })
      .parse(req.body);
    return sendSuccess(res, await emailDomainService.updateTemplate(customerId, String(req.params.id), input));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/templates/:id/duplicate", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailDomainService.duplicateTemplate(customerId, String(req.params.id)), "Duplicated", 201);
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.delete("/templates/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailDomainService.deleteTemplate(customerId, String(req.params.id)));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/suppressions", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailDomainService.listSuppressions(customerId));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/suppressions", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        email: z.string().email(),
        reason: z.enum(["UNSUBSCRIBED", "HARD_BOUNCE", "SOFT_BOUNCE", "SPAM_COMPLAINT", "MANUAL"]).default("MANUAL"),
        details: z.string().max(300).optional(),
      })
      .parse(req.body);
    return sendSuccess(
      res,
      await emailDomainService.addSuppression(customerId, input.email, input.reason, "manual", input.details),
      "Email suppressed",
      201,
    );
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.delete("/suppressions/:email", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailDomainService.removeSuppression(customerId, decodeURIComponent(String(req.params.email))));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/overview", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailWorkspaceService.getEmailOverview(customerId));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/usage", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailWorkspaceService.getEmailUsage(customerId));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/brand-config", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailWorkspaceService.getBrandConfig(customerId));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.put("/brand-config", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        businessName: z.string().max(160).optional(),
        logoUrl: z.string().max(500).optional().nullable(),
        primaryColor: z.string().max(20).optional(),
        accentColor: z.string().max(20).optional(),
        defaultFromName: z.string().max(120).optional(),
        defaultFromEmail: z.string().email().optional().or(z.literal("")),
        defaultReplyTo: z.string().email().optional().or(z.literal("")),
        footerText: z.string().max(600).optional(),
        websiteUrl: z.string().max(300).optional(),
        trackOpens: z.boolean().optional(),
        trackClicks: z.boolean().optional(),
      })
      .parse(req.body);
    return sendSuccess(res, await emailWorkspaceService.upsertBrandConfig(customerId, input), "Brand settings saved");
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/segments", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailWorkspaceService.listSegments(customerId));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/segments", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        name: z.string().min(1).max(120),
        description: z.string().max(300).optional(),
        logic: z.enum(["AND", "OR"]).default("AND"),
        rules: z
          .array(
            z.object({
              field: z.enum(["tag", "groupId", "emailConsent", "emailBounceStatus", "contactSource", "createdAfter"]),
              operator: z.enum(["equals", "contains", "isTrue", "isFalse", "isEmpty"]),
              value: z.string().optional(),
            }),
          )
          .min(1),
      })
      .parse(req.body);
    return sendSuccess(
      res,
      await emailWorkspaceService.createSegment(customerId, {
        name: input.name,
        description: input.description,
        rulesJson: { logic: input.logic, rules: input.rules },
      }),
      "Segment created",
      201,
    );
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.delete("/segments/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailWorkspaceService.deleteSegment(customerId, String(req.params.id)));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/segments/:id/evaluate", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailWorkspaceService.evaluateSegmentById(customerId, String(req.params.id)));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/contacts/import-csv", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        csvText: z.string().min(1).max(2_000_000),
        groupName: z.string().max(100).optional(),
        tags: z.array(z.string().max(40)).optional(),
        consentConfirmed: z.boolean(),
        consentSource: z.string().max(120).optional(),
        consentEvidence: z.string().max(400).optional(),
      })
      .parse(req.body);

    const lines = input.csvText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2) {
      throw ApiError.badRequest("CSV must include a header row and at least one contact row");
    }
    const headers = lines[0].split(",").map((h) => h.trim().toLowerCase().replace(/^"|"$/g, ""));
    const emailIdx = headers.findIndex((h) => h === "email" || h === "email_address");
    const nameIdx = headers.findIndex((h) => h === "name" || h === "full_name" || h === "first_name");
    const mobileIdx = headers.findIndex((h) => h === "mobile" || h === "phone");
    if (emailIdx === -1) {
      throw ApiError.badRequest("CSV header must include an 'email' column");
    }

    const rows = lines.slice(1).map((line) => {
      const cols = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
      return {
        email: cols[emailIdx] || "",
        name: nameIdx >= 0 ? cols[nameIdx] || "" : "",
        mobile: mobileIdx >= 0 ? cols[mobileIdx] || undefined : undefined,
        groupName: input.groupName,
        tags: input.tags,
      };
    });

    return sendSuccess(
      res,
      await emailWorkspaceService.importEmailContactsCsv(customerId, {
        rows,
        marketingConsented: input.consentConfirmed,
        consentSource: input.consentSource || "csv_import",
        consentEvidence: input.consentEvidence,
      }),
      "CSV import complete",
    );
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/campaigns", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailCampaignService.listEmailCampaigns(customerId));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/campaigns/preview-audience", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        audienceType: z.enum(["ALL", "FILTERED", "MANUAL"]).default("ALL"),
        groupId: z.string().uuid().optional().nullable(),
        segmentId: z.string().uuid().optional().nullable(),
        selectedContactIds: z.array(z.string().uuid()).optional(),
        excludeGroupId: z.string().uuid().optional().nullable(),
        excludeSegmentId: z.string().uuid().optional().nullable(),
      })
      .parse(req.body);
    return sendSuccess(res, await emailCampaignService.previewAudience(customerId, input));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/campaigns/test", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        toEmail: z.string().email(),
        fromEmail: z.string().email(),
        fromName: z.string().max(120).optional(),
        replyTo: z.string().email().optional(),
        subject: z.string().min(1).max(200),
        htmlContent: z.string().min(1).max(100000),
      })
      .parse(req.body);
    const result = await emailCampaignService.sendTestEmail(customerId, input);
    return sendSuccess(res, result, "Test email sent");
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/campaigns", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const { entitlementService } = await import("../billing/entitlement.service.js");
    await entitlementService.requireFeature(customerId, "email.campaigns.enabled");
    const input = z
      .object({
        campaignName: z.string().min(2).max(140),
        emailSubject: z.string().min(1).max(200),
        emailPreheader: z.string().max(240).optional(),
        emailSenderName: z.string().max(120).optional(),
        emailFromAddress: z.string().email(),
        emailReplyTo: z.string().email().optional(),
        emailHtmlContent: z.string().min(1).max(100000),
        emailTemplateId: z.string().uuid().optional(),
        audienceType: z.enum(["ALL", "FILTERED", "MANUAL"]).default("ALL"),
        groupId: z.string().uuid().optional(),
        segmentId: z.string().uuid().optional(),
        excludeGroupId: z.string().uuid().optional(),
        excludeSegmentId: z.string().uuid().optional(),
        selectedContactIds: z.array(z.string().uuid()).optional(),
        deliveryType: z.enum(["NOW", "SCHEDULED"]).default("NOW"),
        scheduledTime: z.string().optional(),
        saveAsDraft: z.boolean().optional(),
        batchSize: z.coerce.number().int().min(5).max(100).optional(),
        batchIntervalSeconds: z.coerce.number().int().min(1).max(60).optional(),
      })
      .parse(req.body);

    const customer = await prisma.customerProfile.findUnique({
      where: { id: customerId },
      select: { businessName: true },
    });

    const sanitizedHtml = sanitizeEmailHtml(input.emailHtmlContent);
    const audienceFilter: Record<string, string> = {};
    if (input.groupId) audienceFilter.groupId = input.groupId;
    if (input.segmentId) audienceFilter.segmentId = input.segmentId;
    if (input.excludeGroupId) audienceFilter.excludeGroupId = input.excludeGroupId;
    if (input.excludeSegmentId) audienceFilter.excludeSegmentId = input.excludeSegmentId;

    const campaign = await prisma.broadcastCampaign.create({
      data: {
        customerId,
        customerName: customer?.businessName || null,
        campaignName: input.campaignName.trim(),
        channels: ["EMAIL"],
        selectedChannelIds: [],
        audienceType: input.audienceType,
        audienceFilter: Object.keys(audienceFilter).length > 0 ? audienceFilter : undefined,
        selectedContactIds: input.selectedContactIds || [],
        messageContent: sanitizedHtml,
        emailSubject: input.emailSubject.trim(),
        emailPreheader: input.emailPreheader?.trim() || null,
        emailSenderName: input.emailSenderName?.trim() || customer?.businessName || null,
        emailFromAddress: input.emailFromAddress.trim().toLowerCase(),
        emailReplyTo: input.emailReplyTo?.trim().toLowerCase() || null,
        emailHtmlContent: sanitizedHtml,
        emailTemplateId: input.emailTemplateId || null,
        deliveryType: input.deliveryType,
        scheduledTime: input.scheduledTime ? new Date(input.scheduledTime) : null,
        batchSize: input.batchSize ?? 25,
        batchIntervalSeconds: input.batchIntervalSeconds ?? 1,
        status: input.saveAsDraft ? "DRAFT" : input.deliveryType === "SCHEDULED" ? "SCHEDULED" : "DRAFT",
      },
    });

    if (!input.saveAsDraft && input.deliveryType === "NOW") {
      const launchResult = await emailCampaignService.launchEmailBroadcast(customerId, campaign.id);
      return sendSuccess(res, { campaign, launchResult }, "Email campaign queued for delivery", 201);
    }

    return sendSuccess(res, { campaign }, input.saveAsDraft ? "Campaign saved as draft" : "Email campaign scheduled", 201);
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.patch("/campaigns/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const input = z
      .object({
        campaignName: z.string().min(2).max(140).optional(),
        emailSubject: z.string().min(1).max(200).optional(),
        emailPreheader: z.string().max(240).optional(),
        emailSenderName: z.string().max(120).optional(),
        emailFromAddress: z.string().email().optional(),
        emailReplyTo: z.string().email().optional(),
        emailHtmlContent: z.string().min(1).max(100000).optional(),
        emailTemplateId: z.string().uuid().optional(),
        audienceType: z.enum(["ALL", "FILTERED", "MANUAL"]).optional(),
        audienceFilter: z.record(z.any()).optional(),
        selectedContactIds: z.array(z.string().uuid()).optional(),
        deliveryType: z.enum(["NOW", "SCHEDULED"]).optional(),
        scheduledTime: z.string().nullable().optional(),
        batchSize: z.coerce.number().int().min(5).max(100).optional(),
        batchIntervalSeconds: z.coerce.number().int().min(1).max(60).optional(),
      })
      .parse(req.body);
    return sendSuccess(res, await emailCampaignService.updateDraftCampaign(customerId, String(req.params.id), input));
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/campaigns/:id/launch", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailCampaignService.launchEmailBroadcast(customerId, String(req.params.id)), "Campaign launched");
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/campaigns/:id/pause", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailCampaignService.pauseCampaign(customerId, String(req.params.id)), "Campaign paused");
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/campaigns/:id/resume", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailCampaignService.resumeCampaign(customerId, String(req.params.id)), "Campaign resumed");
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/campaigns/:id/cancel", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailCampaignService.cancelCampaign(customerId, String(req.params.id)), "Campaign cancelled");
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.post("/campaigns/:id/duplicate", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailCampaignService.duplicateCampaign(customerId, String(req.params.id)), "Campaign duplicated", 201);
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/campaigns/:id/recipients", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(
      res,
      await emailCampaignService.getCampaignRecipients(customerId, String(req.params.id), {
        status: req.query.status ? String(req.query.status) : undefined,
        search: req.query.search ? String(req.query.search) : undefined,
      }),
    );
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/campaigns/:id/export", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    const result = await emailCampaignService.exportCampaignRecipientsCsv(customerId, String(req.params.id));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
    return res.send(result.csv);
  } catch (err) {
    next(err);
  }
});

emailWorkspaceRouter.get("/campaigns/:id/analytics", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = resolveTenantCustomerId(req);
    if (!customerId) throw ApiError.badRequest("Workspace customerId required");
    return sendSuccess(res, await emailCampaignService.getCampaignAnalytics(customerId, String(req.params.id)));
  } catch (err) {
    next(err);
  }
});

// Public Unsubscribe Route
export const publicEmailRouter = Router();

publicEmailRouter.get("/unsubscribe", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = String(req.query.token || "");
    const result = await emailDomainService.processPublicUnsubscribe(token);
    res
      .status(200)
      .type("text/html")
      .send(
        `<!doctype html><html><body style="font-family:sans-serif;max-width:480px;margin:60px auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;"><h2>Unsubscribed</h2><p>${result.email} has been unsubscribed from future promotional emails.</p></body></html>`,
      );
  } catch (err) {
    next(err);
  }
});

publicEmailRouter.post("/unsubscribe", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const token = String(req.query.token || req.body?.token || "");
    const result = await emailDomainService.processPublicUnsubscribe(token);
    return sendSuccess(res, result, "Unsubscribed successfully");
  } catch (err) {
    next(err);
  }
});

// Provider Delivery Webhook Route
export const emailWebhookRouter = Router();

emailWebhookRouter.post("/:provider", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const provider = String(req.params.provider || "").toUpperCase();
    const rawBody = (req as Request & { rawBody?: string }).rawBody || JSON.stringify(req.body || {});
    if (env.EMAIL_WEBHOOK_SECRET) {
      const supplied = req.header("x-noxira-email-signature") || req.header("svix-signature") || "";
      const expected = crypto.createHmac("sha256", env.EMAIL_WEBHOOK_SECRET).update(rawBody, "utf8").digest("hex");
      const a = Buffer.from(supplied.replace(/^sha256=/, ""), "utf8");
      const b = Buffer.from(expected, "utf8");
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return res.status(403).json({ success: false, error: "Invalid email webhook signature" });
      }
    }

    const body = req.body as any;
    const rawType = String(body?.type || body?.event || "").toLowerCase();
    const mapEvent = (): EmailDeliveryEventType | null => {
      if (rawType.includes("delivered")) return "DELIVERED";
      if (rawType.includes("bounce")) return "BOUNCED";
      if (rawType.includes("complaint") || rawType.includes("spam")) return "COMPLAINED";
      if (rawType.includes("unsubscribe")) return "UNSUBSCRIBED";
      if (rawType.includes("open")) return "OPENED";
      if (rawType.includes("click")) return "CLICKED";
      if (rawType.includes("defer")) return "DEFERRED";
      if (rawType.includes("reject") || rawType.includes("drop")) return "REJECTED";
      if (rawType.includes("sent")) return "SENT";
      return null;
    };

    const eventType = mapEvent();
    const recipientEmail = String(body?.data?.to?.[0] || body?.email || body?.recipient || "");
    const providerMessageId = String(body?.data?.email_id || body?.sg_message_id || body?.MessageID || body?.messageId || "");
    const providerEventId = String(body?.id || body?.eventId || `${provider}:${providerMessageId}:${rawType}:${body?.timestamp || Date.now()}`);

    if (!eventType || !recipientEmail) {
      return sendSuccess(res, { ignored: true });
    }

    const result = await emailCampaignService.ingestProviderDeliveryEvent({
      provider,
      providerEventId,
      eventType,
      recipientEmail,
      providerMessageId: providerMessageId || undefined,
      payload: body,
    });
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
});

// Superadmin Email Provider & Governance Routes
export const adminEmailRouter = Router();
adminEmailRouter.use(requireAuth, requireRoles("SUPER_ADMIN", "ADMIN"));

adminEmailRouter.get("/providers", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    return sendSuccess(res, await emailProviderService.listProviders());
  } catch (err) {
    next(err);
  }
});

adminEmailRouter.post("/providers", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = z
      .object({
        id: z.string().uuid().optional(),
        provider: z.enum(["RESEND", "SENDGRID", "MAILGUN", "AMAZON_SES", "POSTMARK", "CUSTOM_SMTP"]),
        name: z.string().min(2).max(100),
        isEnabled: z.boolean().optional(),
        isDefault: z.boolean().optional(),
        priority: z.coerce.number().int().min(1).max(1000).optional(),
        fromDomainDefault: z.string().max(150).optional(),
        dailyLimit: z.coerce.number().int().positive().nullable().optional(),
        rateLimitPerSecond: z.coerce.number().int().min(1).max(500).optional(),
        credentials: z.record(z.any()).optional(),
      })
      .parse(req.body);
    const saved = await emailProviderService.upsertProvider({
      ...input,
      provider: input.provider as EmailSendingProviderType,
    });
    return sendSuccess(res, saved, "Email provider saved", input.id ? 200 : 201);
  } catch (err) {
    next(err);
  }
});

adminEmailRouter.patch("/providers/:id/toggle", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { isEnabled } = z.object({ isEnabled: z.boolean() }).parse(req.body);
    return sendSuccess(res, await emailProviderService.toggleProvider(String(req.params.id), isEnabled));
  } catch (err) {
    next(err);
  }
});

adminEmailRouter.delete("/providers/:id", async (req: Request, res: Response, next: NextFunction) => {
  try {
    return sendSuccess(res, await emailProviderService.deleteProvider(String(req.params.id)));
  } catch (err) {
    next(err);
  }
});

adminEmailRouter.get("/overview", async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const [
      providers,
      connectedMailboxes,
      domains,
      recentEvents,
      failedRecipients,
      workspacesWithEmailEnabled,
      monthlyEmailUsageAgg,
      providerCostAgg,
    ] = await Promise.all([
      emailProviderService.listProviders(),
      prisma.connectedChannel.count({ where: { channelType: "EMAIL", status: "CONNECTED" } }),
      prisma.emailSenderDomain.findMany({
        include: { customer: { select: { id: true, businessName: true } } },
        orderBy: { updatedAt: "desc" },
        take: 25,
      }),
      prisma.emailDeliveryEvent.groupBy({
        by: ["eventType"],
        _count: { _all: true },
      }),
      prisma.emailCampaignRecipient.findMany({
        where: { status: { in: ["FAILED", "BOUNCED"] } },
        orderBy: { updatedAt: "desc" },
        take: 20,
        select: { id: true, email: true, status: true, errorMessage: true, updatedAt: true, customerId: true },
      }),
      prisma.subscription.count({
        where: {
          status: { in: ["TRIAL", "ACTIVE", "PAST_DUE", "GRACE_PERIOD"] },
          planVersion: {
            features: { some: { featureKey: "channels.email", enabled: true } },
          },
        },
      }),
      prisma.usageEvent.aggregate({
        where: { usageType: "EMAIL_CAMPAIGN_SEND", occurredAt: { gte: monthStart } },
        _sum: { quantity: true },
      }),
      prisma.providerCost.aggregate({
        where: { channel: "email", createdAt: { gte: monthStart } },
        _sum: { providerCost: true, customerCharge: true, taxAmount: true },
      }),
    ]);

    return sendSuccess(res, {
      providers,
      connectedMailboxes,
      workspacesWithEmailEnabled,
      monthlyEmailUsage: Number(monthlyEmailUsageAgg._sum.quantity || 0),
      providerCostSummary: {
        providerCost: Number(providerCostAgg._sum.providerCost || 0),
        customerCharge: Number(providerCostAgg._sum.customerCharge || 0),
        taxAmount: Number(providerCostAgg._sum.taxAmount || 0),
      },
      domains,
      eventCounts: recentEvents.reduce<Record<string, number>>((acc, row) => {
        acc[row.eventType] = row._count._all;
        return acc;
      }, {}),
      failedRecipients,
    });
  } catch (err) {
    next(err);
  }
});

adminEmailRouter.get("/transactional-logs", async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = req.query.customerId ? String(req.query.customerId) : undefined;
    return sendSuccess(res, await emailTransactionalService.listLogs(customerId));
  } catch (err) {
    next(err);
  }
});
