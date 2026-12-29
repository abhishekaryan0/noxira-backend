import crypto from "crypto";
import sanitizeHtml from "sanitize-html";
import { env } from "../../config/env.js";
import { ApiError } from "../../utils/api-error.js";

function deriveKey(purpose: string): Buffer {
  return crypto
    .createHash("sha256")
    .update(`${env.CREDENTIALS_ENCRYPTION_KEY}:${purpose}`, "utf8")
    .digest();
}

export function encryptEmailSecret(plainText: string): string {
  const key = deriveKey("email-secret-v1");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptEmailSecret(payload: string): string {
  const parts = String(payload || "").split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted email secret format");
  }
  const key = deriveKey("email-secret-v1");
  const iv = Buffer.from(parts[1], "hex");
  const tag = Buffer.from(parts[2], "hex");
  const data = Buffer.from(parts[3], "hex");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export interface OAuthStatePayload {
  customerId: string;
  userId: string;
  provider: "GMAIL" | "MICROSOFT";
  codeVerifier: string;
  nonce: string;
  exp: number;
}

export function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

export function createSignedOAuthState(payload: Omit<OAuthStatePayload, "nonce" | "exp">): string {
  const full: OAuthStatePayload = {
    ...payload,
    nonce: crypto.randomBytes(12).toString("hex"),
    exp: Date.now() + 15 * 60 * 1000,
  };
  const body = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", deriveKey("oauth-state"))
    .update(body, "utf8")
    .digest("base64url");
  return `${body}.${sig}`;
}

export function verifySignedOAuthState(state: string): OAuthStatePayload {
  const parts = String(state || "").split(".");
  if (parts.length !== 2) {
    throw ApiError.badRequest("Invalid OAuth state parameter");
  }
  const [body, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", deriveKey("oauth-state"))
    .update(body, "utf8")
    .digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw ApiError.badRequest("OAuth state signature verification failed");
  }
  const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as OAuthStatePayload;
  if (!parsed.exp || parsed.exp < Date.now()) {
    throw ApiError.badRequest("OAuth state has expired. Please restart the connection flow.");
  }
  return parsed;
}

export interface UnsubscribeTokenPayload {
  customerId: string;
  email: string;
  broadcastId?: string;
}

export function createUnsubscribeToken(payload: UnsubscribeTokenPayload): string {
  const body = Buffer.from(
    JSON.stringify({
      c: payload.customerId,
      e: normalizeEmailAddress(payload.email),
      b: payload.broadcastId || undefined,
    }),
    "utf8",
  ).toString("base64url");
  const sig = crypto
    .createHmac("sha256", deriveKey("email-unsubscribe"))
    .update(body, "utf8")
    .digest("base64url");
  return `${body}.${sig}`;
}

export function verifyUnsubscribeToken(token: string): UnsubscribeTokenPayload {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) {
    throw ApiError.badRequest("Invalid unsubscribe token");
  }
  const [body, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", deriveKey("email-unsubscribe"))
    .update(body, "utf8")
    .digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw ApiError.badRequest("Invalid or tampered unsubscribe token");
  }
  const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
    c: string;
    e: string;
    b?: string;
  };
  return {
    customerId: parsed.c,
    email: normalizeEmailAddress(parsed.e),
    broadcastId: parsed.b,
  };
}

export function normalizeEmailAddress(email: string): string {
  return String(email || "").trim().toLowerCase();
}

export function isValidEmailAddress(email: string): boolean {
  const normalized = normalizeEmailAddress(email);
  if (!normalized || normalized.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized);
}

export function sanitizeEmailHtml(html: string): string {
  return sanitizeHtml(String(html || ""), {
    allowedTags: [
      "a",
      "b",
      "blockquote",
      "br",
      "caption",
      "code",
      "div",
      "em",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "hr",
      "i",
      "img",
      "li",
      "ol",
      "p",
      "pre",
      "span",
      "strong",
      "table",
      "tbody",
      "td",
      "th",
      "thead",
      "tr",
      "u",
      "ul",
    ],
    allowedAttributes: {
      "*": ["style", "align", "valign", "width", "height", "bgcolor", "cellpadding", "cellspacing", "border"],
      a: ["href", "target", "rel", "title"],
      img: ["src", "alt", "title", "width", "height"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowProtocolRelative: false,
  });
}

export function htmlToPlainText(html: string): string {
  return String(html || "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<\/(p|div|h[1-6]|tr|li|blockquote)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
