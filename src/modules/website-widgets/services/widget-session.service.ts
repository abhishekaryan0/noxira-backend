import type { Request } from "express";
import { prisma } from "../../../config/prisma.js";
import { ApiError } from "../../../utils/api-error.js";
import type { WidgetConfig } from "../validators/widget.validators.js";
import {
  generateOpaqueToken,
  hashToken,
  widgetSecurityService,
} from "./widget-security.service.js";
import { evaluateBusinessHours, widgetConfigService } from "./widget-config.service.js";

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export const widgetSessionService = {
  async bootstrap(
    publicKey: string,
    req: Request,
    input: {
      visitorToken?: string;
      sessionToken?: string;
      identityToken?: string;
      pageUrl?: string;
      referrerUrl?: string;
    },
  ) {
    const widget = await prisma.websiteWidget.findFirst({
      where: { publicKey, deletedAt: null },
      include: { domains: true },
    });
    if (!widget) throw ApiError.notFound("Website widget not found");
    if (widget.status !== "PUBLISHED" || !widget.publishedConfig) {
      throw ApiError.forbidden("Website widget is currently paused or unpublished");
    }

    const host = await widgetSecurityService.assertDomainAllowed(widget, req);
    const verifiedIdentity = widgetSecurityService.verifyIdentityToken(
      widget.identitySecretEnc,
      input.identityToken,
    );

    const now = new Date();
    const userAgent = req.get("user-agent") || undefined;

    // Record installation heartbeat & domain verification
    await prisma.$transaction(async (tx) => {
      await tx.websiteWidgetInstallation.upsert({
        where: { widgetId_domain: { widgetId: widget.id, domain: host } },
        update: {
          installationStatus: "INSTALLED",
          lastHeartbeatAt: now,
        },
        create: {
          widgetId: widget.id,
          domain: host,
          installationStatus: "INSTALLED",
          firstDetectedAt: now,
          lastHeartbeatAt: now,
        },
      });

      if (widget.domainRestricted) {
        await tx.websiteWidgetDomain.updateMany({
          where: { widgetId: widget.id, domain: host },
          data: { verificationStatus: "VERIFIED" },
        });
      }
    });

    // Resolve or create visitor
    let rawVisitorToken = input.visitorToken;
    let visitor = rawVisitorToken
      ? await prisma.websiteWidgetVisitor.findFirst({
          where: {
            widgetId: widget.id,
            visitorTokenHash: hashToken(rawVisitorToken),
          },
        })
      : null;

    if (!visitor && verifiedIdentity?.externalUserId) {
      visitor = await prisma.websiteWidgetVisitor.findFirst({
        where: {
          widgetId: widget.id,
          externalUserId: verifiedIdentity.externalUserId,
        },
      });
    }

    if (!visitor) {
      rawVisitorToken = generateOpaqueToken("vis", 24);
      visitor = await prisma.websiteWidgetVisitor.create({
        data: {
          widgetId: widget.id,
          visitorTokenHash: hashToken(rawVisitorToken),
          externalUserId: verifiedIdentity?.externalUserId,
          name: verifiedIdentity?.name,
          email: verifiedIdentity?.email,
          phone: verifiedIdentity?.phone,
          lastPageUrl: input.pageUrl,
          lastReferrerUrl: input.referrerUrl,
          userAgent,
        },
      });
    } else {
      visitor = await prisma.websiteWidgetVisitor.update({
        where: { id: visitor.id },
        data: {
          lastSeenAt: now,
          lastPageUrl: input.pageUrl || visitor.lastPageUrl,
          lastReferrerUrl: input.referrerUrl || visitor.lastReferrerUrl,
          userAgent: userAgent || visitor.userAgent,
          ...(verifiedIdentity?.name ? { name: verifiedIdentity.name } : {}),
          ...(verifiedIdentity?.email ? { email: verifiedIdentity.email } : {}),
          ...(verifiedIdentity?.phone ? { phone: verifiedIdentity.phone } : {}),
        },
      });
      if (!rawVisitorToken) {
        rawVisitorToken = generateOpaqueToken("vis", 24);
        await prisma.websiteWidgetVisitor.update({
          where: { id: visitor.id },
          data: { visitorTokenHash: hashToken(rawVisitorToken) },
        });
      }
    }

    // Resolve or create session
    let rawSessionToken = input.sessionToken;
    let session = rawSessionToken
      ? await prisma.websiteWidgetSession.findFirst({
          where: {
            widgetId: widget.id,
            visitorId: visitor.id,
            sessionTokenHash: hashToken(rawSessionToken),
            expiresAt: { gt: now },
          },
        })
      : null;

    const nextExpiry = new Date(now.getTime() + SESSION_TTL_MS);
    if (!session) {
      rawSessionToken = generateOpaqueToken("wsess", 24);
      session = await prisma.websiteWidgetSession.create({
        data: {
          widgetId: widget.id,
          visitorId: visitor.id,
          sessionTokenHash: hashToken(rawSessionToken),
          expiresAt: nextExpiry,
          lastActivityAt: now,
        },
      });
    } else {
      session = await prisma.websiteWidgetSession.update({
        where: { id: session.id },
        data: { lastActivityAt: now, expiresAt: nextExpiry },
      });
    }

    await prisma.websiteWidgetEvent.create({
      data: {
        widgetId: widget.id,
        visitorId: visitor.id,
        eventType: "WIDGET_LOADED",
        metadata: { host, pageUrl: input.pageUrl },
      },
    });

    const publicCfg = await widgetConfigService.getPublicConfig(publicKey, req);

    return {
      visitorToken: rawVisitorToken,
      sessionToken: rawSessionToken,
      expiresAt: session.expiresAt.toISOString(),
      visitor: {
        name: visitor.name || null,
        email: visitor.email || null,
        phone: visitor.phone || null,
        customFields: visitor.customFields || null,
        identified: Boolean(visitor.name || visitor.email || visitor.phone),
      },
      ...publicCfg,
    };
  },

  async requireValidSession(publicKey: string, req: Request) {
    const rawSessionToken =
      req.get("x-widget-session") ||
      (typeof req.query.sessionToken === "string" ? req.query.sessionToken : "");

    if (!rawSessionToken) {
      throw ApiError.unauthorized("Widget session token is required");
    }

    const session = await prisma.websiteWidgetSession.findUnique({
      where: { sessionTokenHash: hashToken(rawSessionToken) },
      include: {
        widget: { include: { domains: true } },
        visitor: true,
      },
    });

    if (!session || session.widget.deletedAt || session.widget.publicKey !== publicKey) {
      throw ApiError.unauthorized("Invalid widget session");
    }
    if (session.expiresAt.getTime() <= Date.now()) {
      throw ApiError.unauthorized("Widget session expired");
    }
    if (session.widget.status !== "PUBLISHED" || !session.widget.publishedConfig) {
      throw ApiError.forbidden("Widget is currently inactive");
    }

    await widgetSecurityService.assertDomainAllowed(session.widget, req);

    await prisma.websiteWidgetSession.update({
      where: { id: session.id },
      data: { lastActivityAt: new Date() },
    });

    return session;
  },

  async updateVisitorProfile(
    session: Awaited<ReturnType<typeof this.requireValidSession>>,
    input: {
      name?: string;
      email?: string;
      phone?: string;
      customFields?: Record<string, string>;
      pageUrl?: string;
      referrerUrl?: string;
    },
  ) {
    const config = session.widget.publishedConfig as unknown as WidgetConfig;
    const preChat = config.preChat;
    const availability = evaluateBusinessHours(config);

    const name = input.name?.trim() || "";
    const email = input.email?.trim() || "";
    const phone = input.phone?.trim() || "";

    if (preChat.enabled) {
      if (preChat.nameMode === "required" && !name) {
        throw ApiError.badRequest("Name is required");
      }
      if (preChat.emailMode === "required" && !email) {
        throw ApiError.badRequest("Email is required");
      }
      if (preChat.phoneMode === "required" && !phone) {
        throw ApiError.badRequest("Phone number is required");
      }
      for (const cf of preChat.customFields || []) {
        if (cf.mode === "required" && !input.customFields?.[cf.key]?.trim()) {
          throw ApiError.badRequest(`${cf.label} is required`);
        }
      }
    }

    if (!availability.isOnline && config.offline.requireContactForFollowUp && !email && !phone) {
      throw ApiError.badRequest("Email or phone number is required for follow-up");
    }

    // Upsert Contact in CRM without duplicating
    const customerId = session.widget.customerId;
    const normalizedPhone = phone.replace(/\D/g, "").slice(-10);
    let contactId = session.visitor.contactId;

    if (normalizedPhone.length >= 8) {
      const existingByPhone = await prisma.contact.findFirst({
        where: { customerId, mobile: normalizedPhone, deletedAt: null },
      });
      if (existingByPhone) {
        contactId = existingByPhone.id;
        await prisma.contact.update({
          where: { id: existingByPhone.id },
          data: {
            ...(name ? { name } : {}),
            ...(email ? { email } : {}),
          },
        });
      } else {
        const created = await prisma.contact.create({
          data: {
            customerId,
            name: name || "Website Visitor",
            mobile: normalizedPhone,
            email: email || null,
            groupName: "Website Visitors",
            tags: ["website-chat"],
          },
        });
        contactId = created.id;
      }
    } else if (email) {
      const existingByEmail = await prisma.contact.findFirst({
        where: { customerId, email, deletedAt: null },
      });
      if (existingByEmail) {
        contactId = existingByEmail.id;
      } else {
        const placeholderMobile = `web_${Date.now().toString().slice(-8)}`;
        const created = await prisma.contact.create({
          data: {
            customerId,
            name: name || email.split("@")[0],
            mobile: placeholderMobile,
            email,
            groupName: "Website Visitors",
            tags: ["website-chat"],
          },
        });
        contactId = created.id;
      }
    }

    const updatedVisitor = await prisma.websiteWidgetVisitor.update({
      where: { id: session.visitor.id },
      data: {
        name: name || session.visitor.name,
        email: email || session.visitor.email,
        phone: phone || session.visitor.phone,
        customFields: input.customFields ?? (session.visitor.customFields as any) ?? undefined,
        contactId,
        lastPageUrl: input.pageUrl || session.visitor.lastPageUrl,
        lastReferrerUrl: input.referrerUrl || session.visitor.lastReferrerUrl,
        lastSeenAt: new Date(),
      },
    });

    if (session.conversationId) {
      await prisma.conversation.updateMany({
        where: { id: session.conversationId, customerId },
        data: {
          customerName: updatedVisitor.name || "Website Visitor",
          customerEmail: updatedVisitor.email || undefined,
          ...(phone ? { customerIdentifier: phone } : {}),
        },
      });
    }

    return {
      name: updatedVisitor.name,
      email: updatedVisitor.email,
      phone: updatedVisitor.phone,
      customFields: updatedVisitor.customFields,
      identified: Boolean(updatedVisitor.name || updatedVisitor.email || updatedVisitor.phone),
    };
  },
};
