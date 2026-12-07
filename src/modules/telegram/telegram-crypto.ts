import crypto from "crypto";
import { env, isProd } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ApiError } from "../../utils/api-error.js";

export const TELEGRAM_SESSION_ENCRYPTION_VERSION = 1;

export interface TelegramApiConfig {
  apiId: number;
  apiHash: string;
}

export function hasTelegramApiConfig(): boolean {
  const apiId = Number(env.TELEGRAM_API_ID);
  return Number.isInteger(apiId) && apiId > 0 && Boolean(env.TELEGRAM_API_HASH?.trim());
}

export function getTelegramApiConfig(): TelegramApiConfig {
  const apiId = Number(env.TELEGRAM_API_ID);
  const apiHash = (env.TELEGRAM_API_HASH || "").trim();

  if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash) {
    throw new ApiError(
      503,
      "Telegram MTProto API credentials are not configured on the server. Set TELEGRAM_API_ID and TELEGRAM_API_HASH.",
    );
  }

  return { apiId, apiHash };
}

function getRawEncryptionSecret(): string {
  const configured = (env.TELEGRAM_SESSION_ENCRYPTION_KEY || "").trim();
  if (configured) {
    if (configured.length < 16) {
      throw new ApiError(500, "TELEGRAM_SESSION_ENCRYPTION_KEY must be at least 16 characters long.");
    }
    return configured;
  }

  if (isProd && hasTelegramApiConfig()) {
    throw new ApiError(
      500,
      "TELEGRAM_SESSION_ENCRYPTION_KEY is required in production when Telegram integration is enabled.",
    );
  }

  return env.CREDENTIALS_ENCRYPTION_KEY;
}

function deriveAesKey(): Buffer {
  return crypto.createHash("sha256").update(getRawEncryptionSecret()).digest();
}

export function validateTelegramEnvOnStartup(): void {
  const hasId = Boolean((env.TELEGRAM_API_ID || "").trim());
  const hasHash = Boolean((env.TELEGRAM_API_HASH || "").trim());
  const hasKey = Boolean((env.TELEGRAM_SESSION_ENCRYPTION_KEY || "").trim());

  if (!hasId || !hasHash) {
    logger.warn(
      "Telegram MTProto credentials (TELEGRAM_API_ID / TELEGRAM_API_HASH) are not configured. Personal Telegram connection endpoints will remain unavailable until configured.",
    );
    return;
  }

  const parsedId = Number(env.TELEGRAM_API_ID);
  if (!Number.isInteger(parsedId) || parsedId <= 0) {
    logger.error("Invalid TELEGRAM_API_ID configured: must be a positive integer.");
  }

  if (!hasKey) {
    logger.warn(
      "TELEGRAM_SESSION_ENCRYPTION_KEY is not set; falling back to CREDENTIALS_ENCRYPTION_KEY in non-production.",
    );
  } else if (env.TELEGRAM_SESSION_ENCRYPTION_KEY.trim().length < 16) {
    logger.error("TELEGRAM_SESSION_ENCRYPTION_KEY must be at least 16 characters.");
  }
}

export function encryptTelegramSession(plainText: string): string {
  if (!plainText) {
    throw new Error("Cannot encrypt empty Telegram session payload");
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveAesKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v${TELEGRAM_SESSION_ENCRYPTION_VERSION}:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptTelegramSession(cipherText: string): string {
  const parts = cipherText.split(":");
  let ivHex: string;
  let tagHex: string;
  let dataHex: string;

  if (parts.length === 4 && parts[0] === `v${TELEGRAM_SESSION_ENCRYPTION_VERSION}`) {
    [, ivHex, tagHex, dataHex] = parts;
  } else if (parts.length === 3) {
    [ivHex, tagHex, dataHex] = parts;
  } else {
    throw new Error("Invalid encrypted Telegram session format");
  }

  const decipher = crypto.createDecipheriv("aes-256-gcm", deriveAesKey(), Buffer.from(ivHex, "hex"));
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataHex, "hex")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function normalizePhoneNumber(rawPhone: string): string {
  const cleaned = rawPhone.replace(/[\s\-().]/g, "").trim();
  const normalized = cleaned.startsWith("00") ? `+${cleaned.slice(2)}` : cleaned;
  if (!/^\+[1-9]\d{6,14}$/.test(normalized)) {
    throw new ApiError(
      400,
      "Please enter a valid international phone number including country code (e.g. +919876543210).",
    );
  }
  return normalized;
}

export function maskPhoneNumber(e164: string): string {
  if (e164.length <= 6) return `${e164.slice(0, 2)}••••`;
  return `${e164.slice(0, 3)}${"•".repeat(Math.max(4, e164.length - 7))}${e164.slice(-4)}`;
}

export function hashPhoneNumber(e164: string): string {
  return crypto.createHash("sha256").update(e164).digest("hex");
}

export function parseTelegramError(err: unknown): { code: string; status: number; message: string; retryAfter?: number } {
  const rawMessage = String((err as any)?.errorMessage || (err as any)?.message || err || "");

  const floodMatch = rawMessage.match(/FLOOD_WAIT_(\d+)/i) || rawMessage.match(/wait of (\d+) seconds/i);
  if (floodMatch) {
    const seconds = Number(floodMatch[1]) || 60;
    return {
      code: "FLOOD_WAIT",
      status: 429,
      retryAfter: seconds,
      message: `Telegram rate limit reached. Please wait ${seconds} seconds before trying again.`,
    };
  }

  if (rawMessage.includes("SESSION_PASSWORD_NEEDED")) {
    return {
      code: "SESSION_PASSWORD_NEEDED",
      status: 200,
      message: "Two-step verification password is required.",
    };
  }

  if (rawMessage.includes("PHONE_NUMBER_INVALID")) {
    return {
      code: "PHONE_NUMBER_INVALID",
      status: 400,
      message: "The phone number is invalid. Please check the country code and digits.",
    };
  }

  if (rawMessage.includes("PHONE_NUMBER_BANNED")) {
    return {
      code: "PHONE_NUMBER_BANNED",
      status: 403,
      message: "This Telegram phone number is restricted or banned by Telegram.",
    };
  }

  if (rawMessage.includes("PHONE_CODE_INVALID")) {
    return {
      code: "PHONE_CODE_INVALID",
      status: 400,
      message: "Invalid verification code. Please check the code sent to your Telegram app.",
    };
  }

  if (rawMessage.includes("PHONE_CODE_EXPIRED")) {
    return {
      code: "PHONE_CODE_EXPIRED",
      status: 400,
      message: "Verification code has expired. Please request a new code.",
    };
  }

  if (rawMessage.includes("PASSWORD_HASH_INVALID")) {
    return {
      code: "PASSWORD_HASH_INVALID",
      status: 400,
      message: "Incorrect two-step verification password. Please try again.",
    };
  }

  if (rawMessage.includes("AUTH_KEY_UNREGISTERED") || rawMessage.includes("SESSION_REVOKED")) {
    return {
      code: "SESSION_REVOKED",
      status: 401,
      message: "Telegram session was revoked. Please reconnect your Telegram account.",
    };
  }

  return {
    code: "TELEGRAM_AUTH_FAILED",
    status: 502,
    message: "Unable to complete Telegram request. Please try again shortly.",
  };
}
