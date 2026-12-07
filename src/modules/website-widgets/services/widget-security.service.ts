import crypto from "node:crypto";
import type { Request } from "express";
import jwt from "jsonwebtoken";
import { env } from "../../../config/env.js";
import { prisma } from "../../../config/prisma.js";
import { ApiError } from "../../../utils/api-error.js";

function getAesKey(): Buffer {
  return crypto.createHash("sha256").update(env.JWT_ACCESS_SECRET).digest();
}

export function encryptSecret(plainText: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptSecret(cipherText: string): string {
  const [ivHex, tagHex, dataHex] = cipherText.split(":");
  if (!ivHex || !tagHex || !dataHex) {
    throw new Error("Invalid encrypted secret format");
  }
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    getAesKey(),
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function generateOpaqueToken(prefix: string, bytes = 24): string {
  return `${prefix}_${crypto.randomBytes(bytes).toString("hex")}`;
}

export function normalizeDomain(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw ApiError.badRequest("Domain cannot be empty");
  }
  let hostname = trimmed;
  try {
    const withProto = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
    const url = new URL(withProto);
    hostname = url.hostname.toLowerCase();
  } catch {
    hostname = trimmed.split("/")[0].split(":")[0].toLowerCase();
  }

  if (
    hostname !== "localhost" &&
    hostname !== "127.0.0.1" &&
    !/^([a-z0-9-]+\.)+[a-z]{2,}$/.test(hostname)
  ) {
    throw ApiError.badRequest(`Invalid hostname: ${raw}`);
  }
  return hostname;
}

export function extractRequestHost(req: Request): string {
  const origin = req.get("origin");
  const referer = req.get("referer");
  const widgetHostHeader = req.get("x-widget-host");
  const candidate = origin || referer || widgetHostHeader || "";
  if (!candidate) return "";
  try {
    const url = new URL(candidate.includes("://") ? candidate : `https://${candidate}`);
    return url.hostname.toLowerCase();
  } catch {
    return candidate.split("/")[0].split(":")[0].toLowerCase();
  }
}

export const widgetSecurityService = {
  async assertDomainAllowed(
    widget: {
      id: string;
      domainRestricted: boolean;
      domains: Array<{ domain: string }>;
    },
    req: Request,
  ): Promise<string> {
    const requestHost = extractRequestHost(req);
    if (!widget.domainRestricted) {
      return requestHost || "unrestricted";
    }

    if (!requestHost) {
      await prisma.websiteWidgetEvent.create({
        data: {
          widgetId: widget.id,
          eventType: "SECURITY_BLOCKED_MISSING_ORIGIN",
          metadata: { ip: req.ip },
        },
      });
      throw ApiError.forbidden("Origin or Referer header is required for this widget");
    }

    const allowed = widget.domains.some((d) => {
      const normalized = d.domain.toLowerCase();
      if (normalized === requestHost) return true;
      if (`www.${normalized}` === requestHost || normalized === `www.${requestHost}`) return true;
      return false;
    });

    if (!allowed) {
      await prisma.websiteWidgetEvent.create({
        data: {
          widgetId: widget.id,
          eventType: "SECURITY_UNAUTHORIZED_DOMAIN",
          metadata: { host: requestHost, ip: req.ip },
        },
      });
      throw ApiError.forbidden(`Domain "${requestHost}" is not authorized for this widget`);
    }

    return requestHost;
  },

  verifyIdentityToken(
    identitySecretEnc: string | null,
    identityToken?: string,
  ): { externalUserId: string; name?: string; email?: string; phone?: string } | null {
    if (!identityToken || !identitySecretEnc) return null;
    try {
      const secret = decryptSecret(identitySecretEnc);
      const decoded = jwt.verify(identityToken, secret) as Record<string, unknown>;
      const externalUserId = String(decoded.sub || decoded.userId || "");
      if (!externalUserId) return null;
      return {
        externalUserId,
        name: typeof decoded.name === "string" ? decoded.name : undefined,
        email: typeof decoded.email === "string" ? decoded.email : undefined,
        phone: typeof decoded.phone === "string" ? decoded.phone : undefined,
      };
    } catch {
      throw ApiError.unauthorized("Invalid visitor identity token");
    }
  },
};
