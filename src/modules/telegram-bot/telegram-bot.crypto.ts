import crypto from "crypto";
import { env } from "../../config/env.js";
import { ApiError } from "../../utils/api-error.js";

const BOT_ENCRYPTION_VERSION = 1;

function deriveBotEncryptionKey(): Buffer {
  const secret = (env.TELEGRAM_BOT_ENCRYPTION_KEY || "").trim() || env.CREDENTIALS_ENCRYPTION_KEY;
  return crypto.createHash("sha256").update(secret).digest();
}

export function encryptBotSecret(plainText: string): string {
  if (!plainText) {
    throw new Error("Cannot encrypt empty Telegram bot secret");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveBotEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${BOT_ENCRYPTION_VERSION}:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptBotSecret(cipherText: string): string {
  const parts = cipherText.split(":");
  if (parts.length !== 4 || parts[0] !== `v${BOT_ENCRYPTION_VERSION}`) {
    throw new Error("Invalid encrypted Telegram bot secret format");
  }
  const [, ivHex, tagHex, dataHex] = parts;
  const decipher = crypto.createDecipheriv("aes-256-gcm", deriveBotEncryptionKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function generateConnectionIdentifier(): string {
  return `tgbot_${crypto.randomBytes(12).toString("hex")}`;
}

export function generateWebhookSecret(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function verifyWebhookSecretHeader(provided: string | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function buildBotWebhookUrl(connectionIdentifier: string, fallbackOrigin?: string): string {
  const configured = (env.PUBLIC_API_URL || "").trim().replace(/\/+$/, "");
  const base = configured || (fallbackOrigin || "").trim().replace(/\/+$/, "");

  if (!base || !base.startsWith("https://")) {
    throw new ApiError(
      400,
      "Telegram Bot webhooks require an HTTPS public API URL. Set PUBLIC_API_URL=https://your-api-domain in backend/.env.",
    );
  }

  return `${base}/api/webhooks/telegram/bot/${encodeURIComponent(connectionIdentifier)}`;
}

export function validateBotTokenFormat(token: string): string {
  const cleaned = token.trim();
  if (!/^\d{5,15}:[A-Za-z0-9_-]{20,}$/.test(cleaned)) {
    throw new ApiError(400, "Invalid BotFather token format. Expected format: 123456789:ABCdef...");
  }
  return cleaned;
}
