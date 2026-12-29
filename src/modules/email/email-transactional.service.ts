import { prisma } from "../../config/prisma.js";
import { logger } from "../../config/logger.js";
import { emailProviderService } from "./email-provider.service.js";
import { htmlToPlainText, normalizeEmailAddress } from "./email.crypto.js";

export type TransactionalTemplateKey =
  | "password_reset"
  | "email_verification"
  | "team_invitation"
  | "security_alert"
  | "billing_notification";

function renderTransactionalTemplate(
  key: TransactionalTemplateKey,
  vars: Record<string, string>,
): { subject: string; html: string } {
  const name = vars.name || "there";
  switch (key) {
    case "password_reset":
      return {
        subject: "Reset your Noxira password",
        html: `<p>Hi ${name},</p><p>Use the link below to reset your Noxira password:</p><p><a href="${vars.resetUrl || "#"}">Reset Password</a></p><p>If you did not request this, you can safely ignore this email.</p>`,
      };
    case "email_verification":
      return {
        subject: "Verify your Noxira email address",
        html: `<p>Hi ${name},</p><p>Please verify your email address by opening:</p><p><a href="${vars.verifyUrl || "#"}">Verify Email</a></p>`,
      };
    case "team_invitation":
      return {
        subject: `You're invited to join ${vars.workspaceName || "Noxira"}`,
        html: `<p>Hi ${name},</p><p>${vars.inviterName || "Your team"} invited you to join <strong>${vars.workspaceName || "Noxira"}</strong> as ${vars.role || "Agent"}.</p><p><a href="${vars.inviteUrl || "#"}">Accept Invitation</a></p>`,
      };
    case "security_alert":
      return {
        subject: vars.subject || "Security alert for your Noxira account",
        html: `<p>Hi ${name},</p><p>${vars.message || "A security event occurred on your Noxira account."}</p>`,
      };
    case "billing_notification":
      return {
        subject: vars.subject || "Noxira billing & subscription update",
        html: `<p>Hi ${name},</p><p>${vars.message || "There is an update to your Noxira subscription or wallet."}</p>`,
      };
  }
}

export const emailTransactionalService = {
  async sendTransactional(input: {
    customerId?: string;
    templateKey: TransactionalTemplateKey;
    toEmail: string;
    variables: Record<string, string>;
    idempotencyKey?: string;
  }) {
    const to = normalizeEmailAddress(input.toEmail);
    if (input.idempotencyKey) {
      const existing = await prisma.transactionalEmailLog.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (existing && existing.status === "SENT") {
        return { deduplicated: true, log: existing };
      }
    }

    const rendered = renderTransactionalTemplate(input.templateKey, input.variables);
    let lastError = "";

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await emailProviderService.sendSystemEmail({
          to,
          subject: rendered.subject,
          html: rendered.html,
          text: htmlToPlainText(rendered.html),
        });

        const log = await prisma.transactionalEmailLog.create({
          data: {
            customerId: input.customerId || null,
            templateKey: input.templateKey,
            toEmail: to,
            subject: rendered.subject,
            provider: res.provider,
            providerMessageId: res.providerMessageId,
            status: "SENT",
            idempotencyKey: input.idempotencyKey || null,
          },
        });
        return { deduplicated: false, log };
      } catch (err: any) {
        lastError = String(err?.message || "Transactional send failed").slice(0, 300);
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, attempt * 400));
        }
      }
    }

    logger.error({ to, templateKey: input.templateKey, lastError }, "Transactional email failed");
    const failedLog = await prisma.transactionalEmailLog.create({
      data: {
        customerId: input.customerId || null,
        templateKey: input.templateKey,
        toEmail: to,
        subject: rendered.subject,
        status: "FAILED",
        errorMessage: lastError,
        idempotencyKey: input.idempotencyKey || null,
      },
    });
    return { deduplicated: false, log: failedLog };
  },

  async listLogs(customerId?: string) {
    return prisma.transactionalEmailLog.findMany({
      where: customerId ? { customerId } : {},
      orderBy: { createdAt: "desc" },
      take: 50,
    });
  },
};
