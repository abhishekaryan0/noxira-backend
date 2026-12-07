import type { Request, Response } from "express";
import { z } from "zod";
import { prisma } from "../../config/prisma.js";
import { logger } from "../../config/logger.js";
import { inboxService } from "../../services/inbox.service.js";
import { decryptBotSecret, verifyWebhookSecretHeader } from "./telegram-bot.crypto.js";

const telegramUpdateSchema = z
  .object({
    update_id: z.number().int().nonnegative(),
    message: z.record(z.any()).optional(),
    edited_message: z.record(z.any()).optional(),
  })
  .passthrough();

interface ExtractedBotAttachment {
  type: "image" | "file" | "video" | "audio" | "voice";
  name: string;
  mimeType?: string;
  size?: number;
  telegramFileId?: string;
}

export function extractBotMessagePayload(msg: Record<string, any>): {
  content: string;
  attachments: ExtractedBotAttachment[];
} {
  const attachments: ExtractedBotAttachment[] = [];

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    attachments.push({
      type: "image",
      name: `telegram-photo-${msg.message_id}.jpg`,
      mimeType: "image/jpeg",
      size: typeof largest.file_size === "number" ? largest.file_size : undefined,
      telegramFileId: largest.file_id,
    });
  } else if (msg.document) {
    attachments.push({
      type: msg.document.mime_type?.startsWith("image/") ? "image" : "file",
      name: msg.document.file_name || `telegram-document-${msg.message_id}`,
      mimeType: msg.document.mime_type || "application/octet-stream",
      size: typeof msg.document.file_size === "number" ? msg.document.file_size : undefined,
      telegramFileId: msg.document.file_id,
    });
  } else if (msg.video) {
    attachments.push({
      type: "video",
      name: msg.video.file_name || `telegram-video-${msg.message_id}.mp4`,
      mimeType: msg.video.mime_type || "video/mp4",
      size: typeof msg.video.file_size === "number" ? msg.video.file_size : undefined,
      telegramFileId: msg.video.file_id,
    });
  } else if (msg.audio) {
    attachments.push({
      type: "audio",
      name: msg.audio.file_name || msg.audio.title || `telegram-audio-${msg.message_id}.mp3`,
      mimeType: msg.audio.mime_type || "audio/mpeg",
      size: typeof msg.audio.file_size === "number" ? msg.audio.file_size : undefined,
      telegramFileId: msg.audio.file_id,
    });
  } else if (msg.voice) {
    attachments.push({
      type: "voice",
      name: `telegram-voice-${msg.message_id}.ogg`,
      mimeType: msg.voice.mime_type || "audio/ogg",
      size: typeof msg.voice.file_size === "number" ? msg.voice.file_size : undefined,
      telegramFileId: msg.voice.file_id,
    });
  }

  const text = String(msg.text || msg.caption || "").trim();
  const content =
    text ||
    (attachments.length > 0
      ? `[${attachments[0].type}: ${attachments[0].name}]`
      : "[Unsupported Telegram message]");

  return { content, attachments };
}

export async function processTelegramBotUpdate(
  channel: { id: string; identifier: string },
  update: z.infer<typeof telegramUpdateSchema>,
) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.chat) return;

  // Prioritize private 1:1 conversations
  if (msg.chat.type !== "private") return;
  if (msg.from?.is_bot) return;

  const chatId = String(msg.chat.id);
  const messageId = String(msg.message_id || update.update_id);
  const providerMessageId = `tgbot:${channel.id}:${chatId}:${messageId}`;

  const firstName = msg.from?.first_name || msg.chat.first_name || "";
  const lastName = msg.from?.last_name || msg.chat.last_name || "";
  const username = msg.from?.username || msg.chat.username || "";
  const senderName =
    [firstName, lastName].filter(Boolean).join(" ").trim() ||
    (username ? `@${username}` : `Telegram User ${chatId}`);

  const { content, attachments } = extractBotMessagePayload(msg);

  await inboxService.ingestIncomingMessage({
    channelId: channel.id,
    channelType: "TELEGRAM",
    providerAccountId: channel.identifier,
    providerMessageId,
    senderIdentifier: chatId,
    senderName,
    content,
    attachments: attachments.length > 0 ? attachments : undefined,
  });

  await prisma.connectedChannel.update({
    where: { id: channel.id },
    data: { lastWebhookAt: new Date(), lastSyncAt: new Date(), webhookStatus: "HEALTHY", lastError: null },
  });
}

export async function handleTelegramBotWebhook(req: Request, res: Response) {
  const connectionIdentifier = String(req.params.connectionIdentifier || "").trim();
  if (!connectionIdentifier) {
    return res.status(400).json({ ok: false, error: "Invalid connection identifier" });
  }

  const channel = await prisma.connectedChannel.findFirst({
    where: {
      connectionIdentifier,
      channelType: "TELEGRAM",
      connectionType: "TELEGRAM_BOT",
    },
    select: {
      id: true,
      identifier: true,
      status: true,
      encryptedWebhookSecret: true,
    },
  });

  if (!channel || channel.status === "DISCONNECTED" || !channel.encryptedWebhookSecret) {
    return res.status(404).json({ ok: false, error: "Active Telegram bot connection not found" });
  }

  let expectedSecret: string;
  try {
    expectedSecret = decryptBotSecret(channel.encryptedWebhookSecret);
  } catch {
    return res.status(401).json({ ok: false, error: "Invalid webhook configuration" });
  }

  const providedSecret = req.header("x-telegram-bot-api-secret-token");
  if (!verifyWebhookSecretHeader(providedSecret, expectedSecret)) {
    return res.status(401).json({ ok: false, error: "Unauthorized webhook secret" });
  }

  const parsed = telegramUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ ok: false, error: "Invalid Telegram update payload" });
  }

  const update = parsed.data;

  try {
    await prisma.telegramWebhookUpdate.create({
      data: {
        channelId: channel.id,
        updateId: BigInt(update.update_id),
      },
    });
  } catch (err: any) {
    if (err?.code === "P2002") {
      return res.status(200).json({ ok: true, deduplicated: true });
    }
    logger.error({ channelId: channel.id, err: err?.message }, "Failed to record Telegram webhook update");
    return res.status(500).json({ ok: false });
  }

  // Acknowledge Telegram immediately, process message ingestion asynchronously
  res.status(200).json({ ok: true });

  setImmediate(() => {
    void processTelegramBotUpdate({ id: channel.id, identifier: channel.identifier }, update).catch((err) => {
      logger.error(
        { channelId: channel.id, updateId: update.update_id, err: (err as Error).message },
        "Failed to process Telegram bot update",
      );
    });
  });
}
