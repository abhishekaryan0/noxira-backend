import crypto from "crypto";
import dns from "node:dns/promises";
import type { EmailDomainStatus, EmailSuppressionReason } from "@prisma/client";
import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../utils/api-error.js";
import { emailProviderService } from "./email-provider.service.js";
import { ensureStarterEmailTemplates } from "./email-starter-templates.js";
import {
  isValidEmailAddress,
  normalizeEmailAddress,
  sanitizeEmailHtml,
  verifyUnsubscribeToken,
} from "./email.crypto.js";

function normalizeDomain(domain: string): string {
  return String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
}

function isValidDomain(domain: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain);
}

export const emailDomainService = {
  async listDomains(customerId: string) {
    return prisma.emailSenderDomain.findMany({
      where: { customerId },
      include: {
        providerConfig: { select: { id: true, name: true, provider: true } },
      },
      orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }],
    });
  },

  async addDomain(customerId: string, rawDomain: string) {
    const domain = normalizeDomain(rawDomain);
    if (!isValidDomain(domain)) {
      throw ApiError.badRequest("Please enter a valid domain name (e.g. company.com)");
    }

    const existing = await prisma.emailSenderDomain.findUnique({
      where: { customerId_domain: { customerId, domain } },
    });
    if (existing) {
      throw ApiError.conflict(`Domain "${domain}" is already added to this workspace.`);
    }

    const provider = await emailProviderService.selectActiveProvider();
    const token = `noxira-verify=${crypto.randomBytes(12).toString("hex")}`;

    const spfRecord = {
      type: "TXT",
      host: domain,
      value: "v=spf1 include:_spf.noxira.in ~all",
    };
    const dkimRecords = [
      {
        type: "TXT",
        host: `noxira._domainkey.${domain}`,
        value: `v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A${crypto.randomBytes(16).toString("base64")}`,
      },
    ];
    const dmarcRecord = {
      type: "TXT",
      host: `_dmarc.${domain}`,
      value: `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`,
    };
    const returnPathRecord = {
      type: "TXT",
      host: `_noxira-verify.${domain}`,
      value: token,
    };

    const existingCount = await prisma.emailSenderDomain.count({ where: { customerId } });

    return prisma.emailSenderDomain.create({
      data: {
        customerId,
        providerConfigId: provider?.id || null,
        domain,
        status: "PENDING",
        spfRecord,
        dkimRecords,
        dmarcRecord,
        returnPathRecord,
        verificationToken: token,
        isDefault: existingCount === 0,
      },
    });
  },

  async verifyDomain(customerId: string, domainId: string) {
    const record = await prisma.emailSenderDomain.findFirst({
      where: { id: domainId, customerId },
    });
    if (!record) throw ApiError.notFound("Sender domain not found");

    let spfOk = false;
    let verifyTxtOk = false;
    let dmarcOk = false;
    const errors: string[] = [];

    try {
      const rootTxt = await dns.resolveTxt(record.domain);
      const flat = rootTxt.map((parts) => parts.join(""));
      spfOk = flat.some((t) => t.toLowerCase().includes("v=spf1"));
      if (!spfOk) errors.push("Missing SPF TXT record (v=spf1) on root domain");
    } catch {
      errors.push(`Could not resolve TXT records for ${record.domain}`);
    }

    if (record.verificationToken) {
      try {
        const verifyTxt = await dns.resolveTxt(`_noxira-verify.${record.domain}`);
        const flat = verifyTxt.map((parts) => parts.join(""));
        verifyTxtOk = flat.some((t) => t.includes(record.verificationToken!));
        if (!verifyTxtOk) errors.push(`Verification TXT record not found at _noxira-verify.${record.domain}`);
      } catch {
        errors.push(`Verification TXT record not found at _noxira-verify.${record.domain}`);
      }
    }

    try {
      const dmarcTxt = await dns.resolveTxt(`_dmarc.${record.domain}`);
      const flat = dmarcTxt.map((parts) => parts.join(""));
      dmarcOk = flat.some((t) => t.toLowerCase().includes("v=dmarc1"));
    } catch {
      // DMARC is recommended
    }

    let status: EmailDomainStatus = "FAILED";
    if (spfOk && verifyTxtOk) {
      status = dmarcOk ? "VERIFIED" : "NEEDS_ATTENTION";
    } else if (spfOk || verifyTxtOk) {
      status = "PENDING";
    }

    return prisma.emailSenderDomain.update({
      where: { id: record.id },
      data: {
        status,
        lastVerifiedAt: new Date(),
        lastError: errors.length > 0 ? errors.join("; ").slice(0, 400) : null,
      },
    });
  },

  async setDefaultDomain(customerId: string, domainId: string) {
    const record = await prisma.emailSenderDomain.findFirst({
      where: { id: domainId, customerId },
    });
    if (!record) throw ApiError.notFound("Sender domain not found");

    await prisma.$transaction([
      prisma.emailSenderDomain.updateMany({
        where: { customerId },
        data: { isDefault: false },
      }),
      prisma.emailSenderDomain.update({
        where: { id: domainId },
        data: { isDefault: true },
      }),
    ]);

    return prisma.emailSenderDomain.findUnique({ where: { id: domainId } });
  },

  async deleteDomain(customerId: string, domainId: string) {
    const record = await prisma.emailSenderDomain.findFirst({
      where: { id: domainId, customerId },
    });
    if (!record) throw ApiError.notFound("Sender domain not found");
    await prisma.emailSenderDomain.delete({ where: { id: domainId } });
    return { deleted: true, id: domainId };
  },

  // Email Templates
  async listTemplates(customerId: string) {
    await ensureStarterEmailTemplates();
    return prisma.emailTemplate.findMany({
      where: { OR: [{ customerId }, { isSystem: true }] },
      orderBy: [{ isSystem: "asc" }, { lastUsedAt: "desc" }, { updatedAt: "desc" }],
    });
  },

  async createTemplate(
    customerId: string,
    input: {
      name: string;
      category?: string;
      subject: string;
      preheader?: string;
      htmlContent: string;
      textContent?: string;
      blocksJson?: unknown;
    },
  ) {
    return prisma.emailTemplate.create({
      data: {
        customerId,
        name: input.name.trim(),
        category: input.category?.trim() || "Marketing",
        subject: input.subject.trim(),
        preheader: input.preheader?.trim() || null,
        htmlContent: sanitizeEmailHtml(input.htmlContent),
        textContent: input.textContent?.trim() || null,
        blocksJson: input.blocksJson !== undefined ? (input.blocksJson as any) : undefined,
        isSystem: false,
      },
    });
  },

  async updateTemplate(
    customerId: string,
    id: string,
    input: Partial<{
      name: string;
      category: string;
      subject: string;
      preheader: string;
      htmlContent: string;
      textContent: string;
      blocksJson: unknown;
      lastUsedAt: Date | null;
    }>,
  ) {
    const existing = await prisma.emailTemplate.findFirst({ where: { id, customerId } });
    if (!existing) throw ApiError.notFound("Email template not found");

    return prisma.emailTemplate.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name.trim() } : {}),
        ...(input.category !== undefined ? { category: input.category.trim() } : {}),
        ...(input.subject !== undefined ? { subject: input.subject.trim() } : {}),
        ...(input.preheader !== undefined ? { preheader: input.preheader.trim() || null } : {}),
        ...(input.htmlContent !== undefined ? { htmlContent: sanitizeEmailHtml(input.htmlContent) } : {}),
        ...(input.textContent !== undefined ? { textContent: input.textContent.trim() || null } : {}),
        ...(input.blocksJson !== undefined ? { blocksJson: input.blocksJson as any } : {}),
        ...(input.lastUsedAt !== undefined ? { lastUsedAt: input.lastUsedAt } : {}),
      },
    });
  },

  async duplicateTemplate(customerId: string, id: string) {
    const existing = await prisma.emailTemplate.findFirst({
      where: { id, OR: [{ customerId }, { isSystem: true }] },
    });
    if (!existing) throw ApiError.notFound("Email template not found");

    return prisma.emailTemplate.create({
      data: {
        customerId,
        name: `${existing.name} (Copy)`,
        category: existing.category,
        subject: existing.subject,
        preheader: existing.preheader,
        htmlContent: existing.htmlContent,
        textContent: existing.textContent,
        blocksJson: existing.blocksJson ?? undefined,
        isSystem: false,
      },
    });
  },

  async deleteTemplate(customerId: string, id: string) {
    const existing = await prisma.emailTemplate.findFirst({ where: { id, customerId } });
    if (!existing) throw ApiError.notFound("Email template not found");
    await prisma.emailTemplate.delete({ where: { id } });
    return { deleted: true, id };
  },

  // Suppression & Unsubscribe
  async listSuppressions(customerId: string) {
    return prisma.emailSuppression.findMany({
      where: { customerId },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
  },

  async addSuppression(
    customerId: string,
    rawEmail: string,
    reason: EmailSuppressionReason,
    source?: string,
    details?: string,
  ) {
    const email = normalizeEmailAddress(rawEmail);
    if (!isValidEmailAddress(email)) {
      throw ApiError.badRequest("Invalid email address");
    }

    const [suppression] = await prisma.$transaction([
      prisma.emailSuppression.upsert({
        where: { customerId_email: { customerId, email } },
        update: { reason, source: source || null, details: details || null },
        create: { customerId, email, reason, source: source || null, details: details || null },
      }),
      prisma.contact.updateMany({
        where: { customerId, email },
        data: {
          ...(reason === "UNSUBSCRIBED" || reason === "SPAM_COMPLAINT"
            ? { emailConsent: false, emailUnsubscribedAt: new Date() }
            : {}),
          ...(reason === "HARD_BOUNCE" ? { emailBounceStatus: "HARD_BOUNCE" } : {}),
        },
      }),
    ]);

    return suppression;
  },

  async removeSuppression(customerId: string, rawEmail: string) {
    const email = normalizeEmailAddress(rawEmail);
    await prisma.emailSuppression.deleteMany({ where: { customerId, email } });
    return { removed: true, email };
  },

  async processPublicUnsubscribe(token: string) {
    const payload = verifyUnsubscribeToken(token);
    await this.addSuppression(
      payload.customerId,
      payload.email,
      "UNSUBSCRIBED",
      "unsubscribe_link",
      payload.broadcastId ? `Broadcast ${payload.broadcastId}` : undefined,
    );

    if (payload.broadcastId) {
      await prisma.emailCampaignRecipient
        .updateMany({
          where: { broadcastId: payload.broadcastId, email: payload.email },
          data: { status: "UNSUBSCRIBED", unsubscribedAt: new Date() },
        })
        .catch(() => {});
    }

    return {
      unsubscribed: true,
      email: payload.email,
    };
  },
};
