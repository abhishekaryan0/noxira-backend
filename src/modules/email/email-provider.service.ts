import crypto from "crypto";
import nodemailer from "nodemailer";
import type { EmailSendingProviderType } from "@prisma/client";
import { prisma } from "../../config/prisma.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ApiError } from "../../utils/api-error.js";
import { decryptEmailSecret, encryptEmailSecret, htmlToPlainText } from "./email.crypto.js";

export interface PlatformEmailSendInput {
  to: string | string[];
  fromEmail: string;
  fromName?: string;
  replyTo?: string;
  subject: string;
  html: string;
  text?: string;
  headers?: Record<string, string>;
  tags?: Record<string, string>;
  providerConfigId?: string;
}

export interface PlatformEmailSendResult {
  provider: EmailSendingProviderType;
  providerConfigId?: string;
  providerMessageId: string;
}

interface ProviderCredentials {
  apiKey?: string;
  domain?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPass?: string;
  smtpSecure?: boolean;
  webhookSigningKey?: string;
}

function formatFrom(fromEmail: string, fromName?: string): string {
  if (!fromName) return fromEmail;
  const cleanName = fromName.replace(/["<>]/g, "").trim();
  return cleanName ? `"${cleanName}" <${fromEmail}>` : fromEmail;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

async function sendWithAmazonSesV2(
  creds: ProviderCredentials,
  input: PlatformEmailSendInput,
): Promise<string> {
  const region = creds.region || "us-east-1";
  const accessKeyId = creds.accessKeyId || "";
  const secretAccessKey = creds.secretAccessKey || "";
  if (!accessKeyId || !secretAccessKey) {
    throw new Error("Amazon SES credentials are incomplete");
  }

  const host = `email.${region}.amazonaws.com`;
  const endpoint = `https://${host}/v2/email/outbound-emails`;
  const toAddresses = Array.isArray(input.to) ? input.to : [input.to];
  const payload = JSON.stringify({
    FromEmailAddress: formatFrom(input.fromEmail, input.fromName),
    Destination: { ToAddresses: toAddresses },
    ReplyToAddresses: input.replyTo ? [input.replyTo] : undefined,
    Content: {
      Simple: {
        Subject: { Data: input.subject, Charset: "UTF-8" },
        Body: {
          Html: { Data: input.html, Charset: "UTF-8" },
          Text: { Data: input.text || htmlToPlainText(input.html), Charset: "UTF-8" },
        },
        Headers: input.headers
          ? Object.entries(input.headers).map(([Name, Value]) => ({ Name, Value }))
          : undefined,
      },
    },
  });

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const service = "ses";
  const payloadHash = crypto.createHash("sha256").update(payload, "utf8").digest("hex");
  const canonicalHeaders = `content-type:application/json\nhost:${host}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "content-type;host;x-amz-date";
  const canonicalRequest = [
    "POST",
    "/v2/email/outbound-emails",
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    crypto.createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = crypto.createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Amz-Date": amzDate,
      Authorization: authorization,
    },
    body: payload,
  });

  const data = (await res.json().catch(() => ({}))) as { MessageId?: string; message?: string };
  if (!res.ok || !data.MessageId) {
    throw new Error(data.message || `Amazon SES HTTP ${res.status}`);
  }
  return data.MessageId;
}

async function dispatchToProvider(
  provider: EmailSendingProviderType,
  creds: ProviderCredentials,
  input: PlatformEmailSendInput,
): Promise<string> {
  const toList = Array.isArray(input.to) ? input.to : [input.to];
  const textBody = input.text || htmlToPlainText(input.html);

  switch (provider) {
    case "RESEND": {
      if (!creds.apiKey) throw new Error("Resend API key is not configured");
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: formatFrom(input.fromEmail, input.fromName),
          to: toList,
          reply_to: input.replyTo,
          subject: input.subject,
          html: input.html,
          text: textBody,
          headers: input.headers,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (!res.ok || !json.id) {
        throw new Error(json.message || `Resend error HTTP ${res.status}`);
      }
      return json.id;
    }

    case "SENDGRID": {
      if (!creds.apiKey) throw new Error("SendGrid API key is not configured");
      const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${creds.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          personalizations: [{ to: toList.map((email) => ({ email })) }],
          from: { email: input.fromEmail, name: input.fromName },
          reply_to: input.replyTo ? { email: input.replyTo } : undefined,
          subject: input.subject,
          content: [
            { type: "text/plain", value: textBody },
            { type: "text/html", value: input.html },
          ],
          headers: input.headers,
        }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`SendGrid HTTP ${res.status}: ${errText.slice(0, 200)}`);
      }
      return res.headers.get("x-message-id") || `sg_${crypto.randomUUID()}`;
    }

    case "MAILGUN": {
      if (!creds.apiKey || !creds.domain) {
        throw new Error("Mailgun API key and domain are required");
      }
      const form = new URLSearchParams();
      form.set("from", formatFrom(input.fromEmail, input.fromName));
      for (const email of toList) form.append("to", email);
      form.set("subject", input.subject);
      form.set("html", input.html);
      form.set("text", textBody);
      if (input.replyTo) form.set("h:Reply-To", input.replyTo);
      if (input.headers) {
        for (const [k, v] of Object.entries(input.headers)) {
          form.set(`h:${k}`, v);
        }
      }

      const auth = Buffer.from(`api:${creds.apiKey}`).toString("base64");
      const res = await fetch(`https://api.mailgun.net/v3/${encodeURIComponent(creds.domain)}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${auth}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
      if (!res.ok || !json.id) {
        throw new Error(json.message || `Mailgun HTTP ${res.status}`);
      }
      return json.id;
    }

    case "POSTMARK": {
      if (!creds.apiKey) throw new Error("Postmark Server Token is not configured");
      const res = await fetch("https://api.postmarkapp.com/email", {
        method: "POST",
        headers: {
          "X-Postmark-Server-Token": creds.apiKey,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          From: formatFrom(input.fromEmail, input.fromName),
          To: toList.join(","),
          ReplyTo: input.replyTo,
          Subject: input.subject,
          HtmlBody: input.html,
          TextBody: textBody,
          Headers: input.headers
            ? Object.entries(input.headers).map(([Name, Value]) => ({ Name, Value }))
            : undefined,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { MessageID?: string; Message?: string };
      if (!res.ok || !json.MessageID) {
        throw new Error(json.Message || `Postmark HTTP ${res.status}`);
      }
      return json.MessageID;
    }

    case "AMAZON_SES":
      return sendWithAmazonSesV2(creds, input);

    case "CUSTOM_SMTP": {
      if (!creds.smtpHost || !creds.smtpUser || !creds.smtpPass) {
        throw new Error("SMTP host, user, and password are required");
      }
      const transporter = nodemailer.createTransport({
        host: creds.smtpHost,
        port: creds.smtpPort || 587,
        secure: Boolean(creds.smtpSecure ?? (creds.smtpPort === 465)),
        auth: {
          user: creds.smtpUser,
          pass: creds.smtpPass,
        },
      });
      const info = await transporter.sendMail({
        from: formatFrom(input.fromEmail, input.fromName),
        to: toList,
        replyTo: input.replyTo,
        subject: input.subject,
        html: input.html,
        text: textBody,
        headers: input.headers,
      });
      return info.messageId || `smtp_${crypto.randomUUID()}`;
    }
  }
}

function sanitizeProviderRow(row: {
  id: string;
  provider: EmailSendingProviderType;
  name: string;
  isEnabled: boolean;
  isDefault: boolean;
  priority: number;
  fromDomainDefault: string | null;
  dailyLimit: number | null;
  rateLimitPerSecond: number;
  healthStatus: string;
  lastCheckedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    isEnabled: row.isEnabled,
    isDefault: row.isDefault,
    priority: row.priority,
    fromDomainDefault: row.fromDomainDefault,
    dailyLimit: row.dailyLimit,
    rateLimitPerSecond: row.rateLimitPerSecond,
    healthStatus: row.healthStatus,
    lastCheckedAt: row.lastCheckedAt,
    lastError: row.lastError,
    hasCredentials: true,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export const emailProviderService = {
  async listProviders() {
    const rows = await prisma.emailProviderConfig.findMany({
      orderBy: [{ isDefault: "desc" }, { priority: "asc" }, { createdAt: "asc" }],
    });
    return rows.map(sanitizeProviderRow);
  },

  async upsertProvider(input: {
    id?: string;
    provider: EmailSendingProviderType;
    name: string;
    isEnabled?: boolean;
    isDefault?: boolean;
    priority?: number;
    fromDomainDefault?: string;
    dailyLimit?: number | null;
    rateLimitPerSecond?: number;
    credentials?: ProviderCredentials;
  }) {
    if (input.isDefault) {
      await prisma.emailProviderConfig.updateMany({ data: { isDefault: false } });
    }

    if (input.id) {
      const existing = await prisma.emailProviderConfig.findUnique({ where: { id: input.id } });
      if (!existing) throw ApiError.notFound("Email provider configuration not found");

      let encryptedConfig = existing.encryptedConfig;
      if (input.credentials && Object.keys(input.credentials).length > 0) {
        let merged: ProviderCredentials = {};
        try {
          merged = JSON.parse(decryptEmailSecret(existing.encryptedConfig)) as ProviderCredentials;
        } catch {
          merged = {};
        }
        for (const [k, v] of Object.entries(input.credentials)) {
          if (v !== undefined && v !== "") {
            (merged as any)[k] = v;
          }
        }
        encryptedConfig = encryptEmailSecret(JSON.stringify(merged));
      }

      const updated = await prisma.emailProviderConfig.update({
        where: { id: input.id },
        data: {
          provider: input.provider,
          name: input.name.trim(),
          isEnabled: input.isEnabled ?? existing.isEnabled,
          isDefault: input.isDefault ?? existing.isDefault,
          priority: input.priority ?? existing.priority,
          fromDomainDefault: input.fromDomainDefault ?? existing.fromDomainDefault,
          dailyLimit: input.dailyLimit === undefined ? existing.dailyLimit : input.dailyLimit,
          rateLimitPerSecond: input.rateLimitPerSecond ?? existing.rateLimitPerSecond,
          encryptedConfig,
        },
      });
      return sanitizeProviderRow(updated);
    }

    if (!input.credentials || Object.keys(input.credentials).length === 0) {
      throw ApiError.badRequest("Provider credentials are required");
    }

    const created = await prisma.emailProviderConfig.create({
      data: {
        provider: input.provider,
        name: input.name.trim(),
        isEnabled: input.isEnabled ?? true,
        isDefault: input.isDefault ?? false,
        priority: input.priority ?? 100,
        fromDomainDefault: input.fromDomainDefault || null,
        dailyLimit: input.dailyLimit ?? null,
        rateLimitPerSecond: input.rateLimitPerSecond ?? 10,
        encryptedConfig: encryptEmailSecret(JSON.stringify(input.credentials)),
      },
    });
    return sanitizeProviderRow(created);
  },

  async toggleProvider(id: string, isEnabled: boolean) {
    const existing = await prisma.emailProviderConfig.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound("Email provider configuration not found");
    const updated = await prisma.emailProviderConfig.update({
      where: { id },
      data: { isEnabled },
    });
    return sanitizeProviderRow(updated);
  },

  async deleteProvider(id: string) {
    const existing = await prisma.emailProviderConfig.findUnique({ where: { id } });
    if (!existing) throw ApiError.notFound("Email provider configuration not found");
    await prisma.emailProviderConfig.delete({ where: { id } });
    return { deleted: true, id };
  },

  async selectActiveProvider(providerConfigId?: string) {
    if (providerConfigId) {
      const specific = await prisma.emailProviderConfig.findFirst({
        where: { id: providerConfigId, isEnabled: true },
      });
      if (specific) return specific;
    }

    const enabled = await prisma.emailProviderConfig.findMany({
      where: { isEnabled: true },
      orderBy: [{ isDefault: "desc" }, { priority: "asc" }, { createdAt: "asc" }],
    });
    return enabled[0] || null;
  },

  async getDecryptedCredentials(providerConfigId: string): Promise<ProviderCredentials> {
    const row = await prisma.emailProviderConfig.findUnique({ where: { id: providerConfigId } });
    if (!row) throw ApiError.notFound("Email provider not found");
    return JSON.parse(decryptEmailSecret(row.encryptedConfig)) as ProviderCredentials;
  },

  async sendPlatformEmail(input: PlatformEmailSendInput): Promise<PlatformEmailSendResult> {
    const providerRow = await this.selectActiveProvider(input.providerConfigId);
    if (!providerRow) {
      throw ApiError.badRequest(
        "No active platform email sending provider is configured. Ask Superadmin to enable Resend, SendGrid, Mailgun, Postmark, Amazon SES, or SMTP.",
      );
    }

    const creds = JSON.parse(decryptEmailSecret(providerRow.encryptedConfig)) as ProviderCredentials;
    try {
      const providerMessageId = await dispatchToProvider(providerRow.provider, creds, input);
      await prisma.emailProviderConfig
        .update({
          where: { id: providerRow.id },
          data: { healthStatus: "HEALTHY", lastCheckedAt: new Date(), lastError: null },
        })
        .catch(() => {});

      return {
        provider: providerRow.provider,
        providerConfigId: providerRow.id,
        providerMessageId,
      };
    } catch (err: any) {
      const msg = String(err?.message || "Email provider send failure").slice(0, 300);
      await prisma.emailProviderConfig
        .update({
          where: { id: providerRow.id },
          data: { healthStatus: "FAILING", lastCheckedAt: new Date(), lastError: msg },
        })
        .catch(() => {});
      throw ApiError.badRequest(`Email delivery failed via ${providerRow.provider}: ${msg}`);
    }
  },

  async sendSystemEmail(
    input: Omit<PlatformEmailSendInput, "fromEmail"> & { fromEmail?: string },
  ): Promise<PlatformEmailSendResult> {
    const providerRow = await this.selectActiveProvider(input.providerConfigId);
    const domain = providerRow?.fromDomainDefault || "noxira.in";
    const fromEmail = input.fromEmail || `noreply@${domain}`;
    return this.sendPlatformEmail({
      ...input,
      fromEmail,
      fromName: input.fromName || "Noxira",
    });
  },
};

export const transactionalEmailService = {
  isConfigured(): boolean {
    return Boolean(env.SYSTEM_RESEND_API_KEY || (env.SYSTEM_SMTP_HOST && env.SYSTEM_SMTP_USER && env.SYSTEM_SMTP_PASS));
  },

  async sendSystemEmail(input: {
    to: string;
    subject: string;
    html: string;
    text?: string;
    category: "AUTH_OTP" | "PASSWORD_RESET" | "TEAM_INVITE" | "SUBSCRIPTION" | "PAYMENT" | "INVOICE" | "SECURITY";
  }): Promise<{ sent: boolean; messageId?: string; skippedReason?: string }> {
    const fromRaw = env.SYSTEM_EMAIL_FROM || "Noxira <no-reply@noxira.in>";
    const match = fromRaw.match(/^(.*)<([^>]+)>$/);
    const fromName = match ? match[1].replace(/"/g, "").trim() : "Noxira";
    const fromEmail = match ? match[2].trim() : fromRaw.trim();

    try {
      if (env.SYSTEM_RESEND_API_KEY) {
        const messageId = await dispatchToProvider(
          "RESEND",
          { apiKey: env.SYSTEM_RESEND_API_KEY },
          {
            to: input.to,
            fromEmail,
            fromName,
            subject: input.subject,
            html: input.html,
            text: input.text,
          },
        );
        logger.info({ event: "system_transactional_email_sent", category: input.category, provider: "RESEND" });
        return { sent: true, messageId };
      }

      if (env.SYSTEM_SMTP_HOST && env.SYSTEM_SMTP_USER && env.SYSTEM_SMTP_PASS) {
        const messageId = await dispatchToProvider(
          "CUSTOM_SMTP",
          {
            smtpHost: env.SYSTEM_SMTP_HOST,
            smtpPort: env.SYSTEM_SMTP_PORT,
            smtpUser: env.SYSTEM_SMTP_USER,
            smtpPass: env.SYSTEM_SMTP_PASS,
          },
          {
            to: input.to,
            fromEmail,
            fromName,
            subject: input.subject,
            html: input.html,
            text: input.text,
          },
        );
        logger.info({ event: "system_transactional_email_sent", category: input.category, provider: "CUSTOM_SMTP" });
        return { sent: true, messageId };
      }

      logger.info({
        event: "system_transactional_email_skipped",
        category: input.category,
        reason: "system_email_provider_not_configured",
      });
      return { sent: false, skippedReason: "system_email_provider_not_configured" };
    } catch (err: any) {
      logger.error({
        event: "system_transactional_email_failed",
        category: input.category,
        error: err?.message || "Unknown error",
      });
      return { sent: false, skippedReason: err?.message || "send_failed" };
    }
  },
};
