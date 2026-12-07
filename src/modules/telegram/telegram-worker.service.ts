import { Api, TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage, type NewMessageEvent } from "telegram/events/index.js";
import { prisma } from "../../config/prisma.js";
import { logger } from "../../config/logger.js";
import { ApiError } from "../../utils/api-error.js";
import { inboxService } from "../../services/inbox.service.js";
import {
  decryptTelegramSession,
  getTelegramApiConfig,
  hasTelegramApiConfig,
  parseTelegramError,
  validateTelegramEnvOnStartup,
} from "./telegram-crypto.js";

interface ActiveTelegramWorker {
  channelId: string;
  customerId: string;
  identifier: string;
  client: TelegramClient;
  syncing: boolean;
}

const activeWorkers = new Map<string, ActiveTelegramWorker>();

function buildSenderDisplayName(user: Api.User | null | undefined, fallbackId: string): string {
  if (!user) return `Telegram User ${fallbackId}`;
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  if (fullName) return fullName;
  if (user.username) return `@${user.username}`;
  if (user.phone) return `+${user.phone}`;
  return `Telegram User ${fallbackId}`;
}

function extractAttachmentsFromMessage(msg: Api.Message): Array<{ type: string; name?: string; mimeType?: string; size?: number }> {
  const attachments: Array<{ type: string; name?: string; mimeType?: string; size?: number }> = [];
  if (!msg.media) return attachments;

  if (msg.media instanceof Api.MessageMediaPhoto) {
    attachments.push({ type: "image", name: `telegram-photo-${msg.id}.jpg`, mimeType: "image/jpeg" });
  } else if (msg.media instanceof Api.MessageMediaDocument && msg.media.document instanceof Api.Document) {
    const doc = msg.media.document;
    const fileAttr = doc.attributes.find((a) => a instanceof Api.DocumentAttributeFilename) as
      | Api.DocumentAttributeFilename
      | undefined;
    const isVoice = doc.attributes.some((a) => a instanceof Api.DocumentAttributeAudio && a.voice);
    const isVideo = doc.attributes.some((a) => a instanceof Api.DocumentAttributeVideo);

    attachments.push({
      type: isVoice ? "voice" : isVideo ? "video" : doc.mimeType?.startsWith("image/") ? "image" : "file",
      name: fileAttr?.fileName || `telegram-file-${msg.id}`,
      mimeType: doc.mimeType || "application/octet-stream",
      size: Number(doc.size || 0),
    });
  }

  return attachments;
}

function buildMessageText(msg: Api.Message, attachments: Array<{ type: string; name?: string }>): string {
  const text = (msg.message || "").trim();
  if (text) return text;
  if (attachments.length > 0) {
    const first = attachments[0];
    return `[${first.type}${first.name ? `: ${first.name}` : ""}]`;
  }
  return "[Unsupported Telegram message]";
}

async function ingestTelegramMessage(
  worker: ActiveTelegramWorker,
  msg: Api.Message,
  peerUser: Api.User | null,
): Promise<void> {
  if (!msg || !msg.id) return;
  const peerIdObj = msg.peerId;
  if (!(peerIdObj instanceof Api.PeerUser)) {
    // Scope to private 1:1 personal conversations only
    return;
  }

  const peerUserId = String(peerIdObj.userId);
  // Skip Telegram official service notifications (e.g. 777000 login codes) and bots
  if (peerUserId === "777000" || peerUser?.bot || peerUser?.support) {
    return;
  }
  const providerMessageId = `telegram:${worker.channelId}:${msg.id}`;

  const existing = await prisma.chatMessage.findFirst({
    where: { providerMessageId },
    select: { id: true },
  });
  if (existing) return;

  const attachments = extractAttachmentsFromMessage(msg);
  const content = buildMessageText(msg, attachments);
  const contactName = buildSenderDisplayName(peerUser, peerUserId);
  const contactHandle = peerUser?.username ? `@${peerUser.username}` : peerUser?.phone ? `+${peerUser.phone}` : peerUserId;

  if (msg.out) {
    // Outgoing message sent from user's own Telegram client: record as AGENT message in matching conversation if not already saved
    const conv = await prisma.conversation.findFirst({
      where: {
        customerId: worker.customerId,
        channelId: worker.channelId,
        customerIdentifier: { in: [peerUserId, contactHandle] },
      },
    });
    if (!conv) return;

    await prisma.$transaction(async (tx) => {
      await tx.chatMessage.create({
        data: {
          conversationId: conv.id,
          sender: "AGENT",
          senderName: "Telegram Account",
          content,
          status: "DELIVERED",
          channelType: "TELEGRAM",
          providerMessageId,
          attachments: attachments.length > 0 ? (attachments as any) : undefined,
          createdAt: msg.date ? new Date(msg.date * 1000) : new Date(),
        },
      });
      await tx.conversation.update({
        where: { id: conv.id },
        data: {
          lastMessage: content,
          lastMessageTime: msg.date ? new Date(msg.date * 1000) : new Date(),
          lastMessageSender: "AGENT",
        },
      });
    });
    return;
  }

  await inboxService.ingestIncomingMessage({
    channelType: "TELEGRAM",
    providerAccountId: worker.identifier,
    providerMessageId,
    senderIdentifier: peerUserId,
    senderName: contactName,
    content,
  });
}

export const telegramWorkerService = {
  getActiveWorkerCount(): number {
    return activeWorkers.size;
  },

  isChannelActive(channelId: string): boolean {
    return activeWorkers.has(channelId);
  },

  async startTelegramWorkers(): Promise<void> {
    validateTelegramEnvOnStartup();
    if (!hasTelegramApiConfig()) return;

    const channels = await prisma.connectedChannel.findMany({
      where: {
        channelType: "TELEGRAM",
        connectionType: "PERSONAL",
        status: { in: ["CONNECTED", "SYNCING"] },
        encryptedSession: { not: null },
      },
      select: { id: true, customerId: true },
    });

    if (channels.length === 0) return;

    logger.info({ count: channels.length }, "Restoring personal Telegram MTProto workers");
    for (const ch of channels) {
      await this.attachChannelClient(ch.id).catch((err) => {
        logger.warn({ channelId: ch.id, err: (err as Error).message }, "Failed to restore Telegram worker on startup");
      });
    }
  },

  async stopTelegramWorkers(): Promise<void> {
    const workers = Array.from(activeWorkers.values());
    activeWorkers.clear();
    await Promise.allSettled(
      workers.map(async (w) => {
        try {
          await w.client.disconnect();
        } catch {
          // Ignore disconnect errors on shutdown
        }
      }),
    );
  },

  async attachChannelClient(channelId: string, existingClient?: TelegramClient): Promise<void> {
    const channel = await prisma.connectedChannel.findUnique({
      where: { id: channelId },
    });
    if (!channel || channel.channelType !== "TELEGRAM" || channel.connectionType !== "PERSONAL") {
      return;
    }
    if (!channel.encryptedSession) {
      await prisma.connectedChannel.update({
        where: { id: channelId },
        data: { status: "RECONNECT_REQUIRED", syncStatus: "RECONNECT_REQUIRED", lastError: "Missing encrypted session" },
      });
      return;
    }

    if (activeWorkers.has(channelId)) {
      const old = activeWorkers.get(channelId)!;
      if (old.client !== existingClient) {
        await old.client.disconnect().catch(() => undefined);
      }
      activeWorkers.delete(channelId);
    }

    const { apiId, apiHash } = getTelegramApiConfig();
    let client = existingClient;

    try {
      if (!client) {
        const sessionString = decryptTelegramSession(channel.encryptedSession);
        client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
          connectionRetries: 4,
        });
        (client as any).setLogLevel?.("warn");
        await client.connect();
      }

      const authorized = await client.checkAuthorization();
      if (!authorized) {
        await client.disconnect().catch(() => undefined);
        await prisma.connectedChannel.update({
          where: { id: channelId },
          data: {
            status: "RECONNECT_REQUIRED",
            syncStatus: "RECONNECT_REQUIRED",
            lastError: "Telegram session expired or revoked. Please reconnect.",
          },
        });
        return;
      }

      const worker: ActiveTelegramWorker = {
        channelId: channel.id,
        customerId: channel.customerId,
        identifier: channel.identifier,
        client,
        syncing: false,
      };
      activeWorkers.set(channelId, worker);

      client.addEventHandler(async (event: NewMessageEvent) => {
        try {
          if (!event.isPrivate) return;
          const msg = event.message;
          const sender = (await msg.getSender().catch(() => null)) as Api.User | null;
          const chat = (await msg.getChat().catch(() => null)) as Api.User | null;
          const peerUser = msg.out ? chat : sender || chat;
          await ingestTelegramMessage(worker, msg, peerUser);
        } catch (err) {
          logger.error({ channelId, err: (err as Error).message }, "Error processing incoming Telegram message");
        }
      }, new NewMessage({}));

      await prisma.connectedChannel.update({
        where: { id: channelId },
        data: { status: "CONNECTED", syncStatus: "ACTIVE", lastSyncAt: new Date(), lastError: null },
      });

      // Kick off initial/incremental private chat sync in background
      void this.syncRecentDialogs(channelId).catch((err) => {
        logger.warn({ channelId, err: (err as Error).message }, "Background Telegram dialog sync failed");
      });
    } catch (err) {
      const parsed = parseTelegramError(err);
      await prisma.connectedChannel.update({
        where: { id: channelId },
        data: {
          status: parsed.code === "SESSION_REVOKED" ? "RECONNECT_REQUIRED" : "RECONNECT_REQUIRED",
          syncStatus: "ERROR",
          lastError: parsed.message,
        },
      });
      throw err;
    }
  },

  async syncRecentDialogs(channelId: string, dialogLimit = 30): Promise<{ syncedMessages: number }> {
    const worker = activeWorkers.get(channelId);
    if (!worker || worker.syncing) return { syncedMessages: 0 };

    worker.syncing = true;
    let syncedMessages = 0;

    try {
      await prisma.connectedChannel.update({
        where: { id: channelId },
        data: { syncStatus: "SYNCING" },
      });

      const dialogs = await worker.client.getDialogs({ limit: dialogLimit });
      for (const dialog of dialogs) {
        if (!dialog.isUser) continue;
        const entity = dialog.entity;
        if (!(entity instanceof Api.User) || entity.bot) continue;

        const messages = await worker.client.getMessages(entity, { limit: 10 });
        for (const msg of [...messages].reverse()) {
          if (msg instanceof Api.Message) {
            await ingestTelegramMessage(worker, msg, entity);
            syncedMessages += 1;
          }
        }
      }

      await prisma.connectedChannel.update({
        where: { id: channelId },
        data: { syncStatus: "ACTIVE", lastSyncAt: new Date(), lastError: null },
      });

      return { syncedMessages };
    } catch (err) {
      await prisma.connectedChannel.update({
        where: { id: channelId },
        data: { syncStatus: "ERROR", lastError: (err as Error).message },
      });
      return { syncedMessages };
    } finally {
      worker.syncing = false;
    }
  },

  async sendPersonalMessage(params: {
    channelId: string;
    recipientIdentifier: string;
    content: string;
  }): Promise<{ providerMessageId: string }> {
    let worker = activeWorkers.get(params.channelId);
    if (!worker) {
      await this.attachChannelClient(params.channelId);
      worker = activeWorkers.get(params.channelId);
    }

    if (!worker) {
      throw new ApiError(503, "Telegram personal account is not connected. Please reconnect the channel.");
    }

    try {
      const targetPeer = /^\d+$/.test(params.recipientIdentifier)
        ? Number(params.recipientIdentifier)
        : params.recipientIdentifier;

      let sent;
      try {
        sent = await worker.client.sendMessage(targetPeer as any, {
          message: params.content,
        });
      } catch (firstErr) {
        // If GramJS entity cache is cold after restart, refresh dialogs once and retry
        if (/entity|peer/i.test(String((firstErr as any)?.message || ""))) {
          await worker.client.getDialogs({ limit: 50 }).catch(() => undefined);
          sent = await worker.client.sendMessage(targetPeer as any, {
            message: params.content,
          });
        } else {
          throw firstErr;
        }
      }

      return {
        providerMessageId: `telegram:${params.channelId}:${sent.id}`,
      };
    } catch (err) {
      const parsed = parseTelegramError(err);
      if (parsed.code === "SESSION_REVOKED") {
        await prisma.connectedChannel.update({
          where: { id: params.channelId },
          data: { status: "RECONNECT_REQUIRED", syncStatus: "RECONNECT_REQUIRED", lastError: parsed.message },
        });
      }
      throw new ApiError(parsed.status, parsed.message);
    }
  },

  async disconnectChannel(channelId: string, revokeRemote = false): Promise<void> {
    const worker = activeWorkers.get(channelId);
    if (worker) {
      activeWorkers.delete(channelId);
      if (revokeRemote) {
        await worker.client.invoke(new Api.auth.LogOut()).catch(() => undefined);
      }
      await worker.client.disconnect().catch(() => undefined);
    }

    await prisma.connectedChannel.update({
      where: { id: channelId },
      data: {
        status: "DISCONNECTED",
        syncStatus: "DISCONNECTED",
        encryptedSession: null,
        disconnectedAt: new Date(),
        lastError: null,
      },
    });
  },
};
