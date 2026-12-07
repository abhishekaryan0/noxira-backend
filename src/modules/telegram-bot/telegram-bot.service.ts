import type { RoutingStrategy } from "@prisma/client";
import { prisma } from "../../config/prisma.js";
import { logger } from "../../config/logger.js";
import { ApiError } from "../../utils/api-error.js";
import { sanitizeChannel } from "../../services/channels.service.js";
import { entitlementService } from "../billing/entitlement.service.js";
import { telegramBotApi } from "./telegram-bot.api.js";
import {
  buildBotWebhookUrl,
  decryptBotSecret,
  encryptBotSecret,
  generateConnectionIdentifier,
  generateWebhookSecret,
  validateBotTokenFormat,
} from "./telegram-bot.crypto.js";

async function assertTelegramBotEntitlement(customerId: string, excludeChannelId?: string) {
  const entitlements = await entitlementService.getWorkspaceEntitlements(customerId).catch(() => null);
  if (!entitlements) return;

  const botFeature =
    entitlements.features["channels.telegram.bot"] ?? entitlements.features["channels.telegram"];
  if (botFeature === false) {
    throw new ApiError(
      403,
      "Telegram Bot integration is not included in your current plan. Please upgrade to enable Telegram Bots.",
    );
  }

  const maxLimit =
    entitlements.limits["channels.telegram.bot.max"] ?? entitlements.limits["channels.telegram.max"];

  if (maxLimit && !maxLimit.isUnlimited && typeof maxLimit.limit === "number") {
    const activeCount = await prisma.connectedChannel.count({
      where: {
        customerId,
        channelType: "TELEGRAM",
        connectionType: "TELEGRAM_BOT",
        status: { in: ["CONNECTED", "SYNCING"] },
        ...(excludeChannelId ? { id: { not: excludeChannelId } } : {}),
      },
    });
    if (activeCount >= maxLimit.limit) {
      throw new ApiError(
        403,
        `Your plan allows up to ${maxLimit.limit} connected Telegram Bot${maxLimit.limit === 1 ? "" : "s"}. Disconnect an existing bot or upgrade your plan.`,
      );
    }
  }
}

export const telegramBotService = {
  async inspectToken(customerId: string, rawToken: string) {
    const token = validateBotTokenFormat(rawToken);
    const bot = await telegramBotApi.getMe(token);
    if (!bot.is_bot) {
      throw new ApiError(400, "Provided token does not belong to a Telegram bot.");
    }

    const botId = String(bot.id);
    const existingSameWorkspace = await prisma.connectedChannel.findFirst({
      where: {
        customerId,
        channelType: "TELEGRAM",
        connectionType: "TELEGRAM_BOT",
        telegramBotId: botId,
      },
      select: { id: true, status: true, name: true },
    });

    if (existingSameWorkspace && existingSameWorkspace.status === "CONNECTED") {
      throw new ApiError(
        409,
        `Bot @${bot.username || botId} is already connected in this workspace as "${existingSameWorkspace.name}".`,
      );
    }

    const existingOtherWorkspace = await prisma.connectedChannel.findFirst({
      where: {
        customerId: { not: customerId },
        channelType: "TELEGRAM",
        connectionType: "TELEGRAM_BOT",
        telegramBotId: botId,
        status: { not: "DISCONNECTED" },
      },
      select: { id: true },
    });

    if (existingOtherWorkspace) {
      throw new ApiError(
        409,
        "This Telegram bot is already connected to another Noxira workspace. Disconnect it there first.",
      );
    }

    const webhookInfo = await telegramBotApi.getWebhookInfo(token);
    const existingUrl = (webhookInfo.url || "").trim();
    const hasExternalWebhook =
      Boolean(existingUrl) && !existingUrl.includes("/api/webhooks/telegram/bot/");

    return {
      bot: {
        id: botId,
        firstName: bot.first_name,
        username: bot.username || null,
        botLink: bot.username ? `https://t.me/${bot.username}` : null,
        canJoinGroups: Boolean(bot.can_join_groups),
        canReadAllGroupMessages: Boolean(bot.can_read_all_group_messages),
        supportsInlineQueries: Boolean(bot.supports_inline_queries),
      },
      existingWebhook: {
        url: existingUrl || null,
        hasExternalWebhook,
        pendingUpdateCount: webhookInfo.pending_update_count || 0,
      },
    };
  },

  async connectBot(
    customerId: string,
    userId: string,
    input: {
      token: string;
      internalName?: string;
      confirmReplaceWebhook?: boolean;
      teamIds?: string[];
      defaultRoutingTeamId?: string | null;
      routingStrategy?: RoutingStrategy;
      fallbackOrigin?: string;
    },
  ) {
    const token = validateBotTokenFormat(input.token);
    const bot = await telegramBotApi.getMe(token);
    if (!bot.is_bot) {
      throw new ApiError(400, "Provided token does not belong to a Telegram bot.");
    }

    const botId = String(bot.id);
    const existingSameWorkspace = await prisma.connectedChannel.findFirst({
      where: {
        customerId,
        channelType: "TELEGRAM",
        connectionType: "TELEGRAM_BOT",
        telegramBotId: botId,
      },
    });

    if (existingSameWorkspace && existingSameWorkspace.status === "CONNECTED") {
      throw new ApiError(409, `Bot @${bot.username || botId} is already connected to this workspace.`);
    }

    const existingOtherWorkspace = await prisma.connectedChannel.findFirst({
      where: {
        customerId: { not: customerId },
        channelType: "TELEGRAM",
        connectionType: "TELEGRAM_BOT",
        telegramBotId: botId,
        status: { not: "DISCONNECTED" },
      },
      select: { id: true },
    });

    if (existingOtherWorkspace) {
      throw new ApiError(409, "This Telegram bot is already connected to another Noxira workspace.");
    }

    await assertTelegramBotEntitlement(customerId, existingSameWorkspace?.id);

    const currentWebhook = await telegramBotApi.getWebhookInfo(token);
    const currentUrl = (currentWebhook.url || "").trim();
    const isExternalWebhook =
      Boolean(currentUrl) && !currentUrl.includes("/api/webhooks/telegram/bot/");

    if (isExternalWebhook && !input.confirmReplaceWebhook) {
      throw new ApiError(
        409,
        "This bot already has an active webhook pointing to another service. Confirm webhook replacement to proceed.",
      );
    }

    const connectionIdentifier =
      existingSameWorkspace?.connectionIdentifier || generateConnectionIdentifier();
    const webhookSecret = generateWebhookSecret();
    const webhookUrl = buildBotWebhookUrl(connectionIdentifier, input.fallbackOrigin);

    await telegramBotApi.setWebhook(token, {
      url: webhookUrl,
      secret_token: webhookSecret,
      allowed_updates: ["message", "edited_message"],
      drop_pending_updates: false,
    });

    const verifiedWebhook = await telegramBotApi.getWebhookInfo(token);
    if (verifiedWebhook.url !== webhookUrl) {
      throw new ApiError(502, "Webhook registration could not be verified with Telegram.");
    }

    const botUsernameHandle = bot.username ? `@${bot.username}` : null;
    const displayName = (input.internalName || "").trim() || bot.first_name || botUsernameHandle || `Bot ${botId}`;
    const encryptedBotToken = encryptBotSecret(token);
    const encryptedWebhookSecret = encryptBotSecret(webhookSecret);

    const channel = existingSameWorkspace
      ? await prisma.connectedChannel.update({
          where: { id: existingSameWorkspace.id },
          data: {
            name: displayName,
            username: botUsernameHandle,
            identifier: botUsernameHandle || botId,
            connectionType: "TELEGRAM_BOT",
            connectionIdentifier,
            telegramBotId: botId,
            telegramBotUsername: bot.username || null,
            botDisplayName: bot.first_name,
            encryptedBotToken,
            encryptedWebhookSecret,
            webhookUrl,
            webhookStatus: "HEALTHY",
            webhookPendingCount: verifiedWebhook.pending_update_count || 0,
            webhookLastErrorDate: verifiedWebhook.last_error_date
              ? new Date(verifiedWebhook.last_error_date * 1000)
              : null,
            status: "CONNECTED",
            syncStatus: "ACTIVE",
            lastError: verifiedWebhook.last_error_message || null,
            disconnectedAt: null,
            connectedAt: new Date(),
            lastSyncAt: new Date(),
            ...(input.routingStrategy ? { routingStrategy: input.routingStrategy } : {}),
          },
          include: {
            teamAccess: { include: { team: { select: { id: true, name: true } } } },
          },
        })
      : await prisma.connectedChannel.create({
          data: {
            customerId,
            channelType: "TELEGRAM",
            connectionType: "TELEGRAM_BOT",
            connectionIdentifier,
            name: displayName,
            username: botUsernameHandle,
            identifier: botUsernameHandle || botId,
            telegramBotId: botId,
            telegramBotUsername: bot.username || null,
            botDisplayName: bot.first_name,
            encryptedBotToken,
            encryptedWebhookSecret,
            webhookUrl,
            webhookStatus: "HEALTHY",
            webhookPendingCount: verifiedWebhook.pending_update_count || 0,
            status: "CONNECTED",
            syncStatus: "ACTIVE",
            routingStrategy: input.routingStrategy || "MANUAL",
          },
          include: {
            teamAccess: { include: { team: { select: { id: true, name: true } } } },
          },
        });

    if (input.teamIds && input.teamIds.length > 0) {
      const validTeams = await prisma.team.findMany({
        where: { id: { in: input.teamIds }, customerId },
        select: { id: true },
      });
      const defaultTeamId =
        input.defaultRoutingTeamId && validTeams.some((t) => t.id === input.defaultRoutingTeamId)
          ? input.defaultRoutingTeamId
          : validTeams[0]?.id || null;

      await prisma.$transaction(async (tx) => {
        await tx.channelTeamAccess.deleteMany({ where: { channelConnectionId: channel.id } });
        for (const t of validTeams) {
          await tx.channelTeamAccess.create({
            data: {
              customerId,
              channelConnectionId: channel.id,
              teamId: t.id,
              isDefaultRoutingTeam: t.id === defaultTeamId,
              grantedByUserId: userId,
            },
          });
        }
        if (defaultTeamId) {
          await tx.connectedChannel.update({
            where: { id: channel.id },
            data: { defaultRoutingTeamId: defaultTeamId },
          });
        }
      });
    }

    const reloaded = await prisma.connectedChannel.findUnique({
      where: { id: channel.id },
      include: {
        teamAccess: { include: { team: { select: { id: true, name: true } } } },
      },
    });

    logger.info(
      {
        event: "telegram_bot_connected",
        customerId,
        userId,
        channelId: channel.id,
        telegramBotId: botId,
        telegramBotUsername: bot.username || null,
      },
      "Connected Telegram Bot",
    );

    return sanitizeChannel(reloaded!);
  },

  async listBots(customerId: string) {
    const items = await prisma.connectedChannel.findMany({
      where: {
        customerId,
        channelType: "TELEGRAM",
        connectionType: "TELEGRAM_BOT",
      },
      include: {
        teamAccess: {
          include: { team: { select: { id: true, name: true } } },
          orderBy: { createdAt: "asc" },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return items.map(sanitizeChannel);
  },

  async renameBot(customerId: string, channelId: string, internalName: string) {
    const cleanName = internalName.trim();
    if (!cleanName) throw new ApiError(400, "Internal connection name cannot be empty.");

    const existing = await prisma.connectedChannel.findFirst({
      where: { id: channelId, customerId, channelType: "TELEGRAM", connectionType: "TELEGRAM_BOT" },
    });
    if (!existing) throw ApiError.notFound("Telegram bot connection not found.");

    const updated = await prisma.connectedChannel.update({
      where: { id: channelId },
      data: { name: cleanName },
      include: { teamAccess: { include: { team: { select: { id: true, name: true } } } } },
    });

    return sanitizeChannel(updated);
  },

  async refreshWebhookHealth(customerId: string, channelId: string) {
    const channel = await prisma.connectedChannel.findFirst({
      where: { id: channelId, customerId, channelType: "TELEGRAM", connectionType: "TELEGRAM_BOT" },
    });
    if (!channel) throw ApiError.notFound("Telegram bot connection not found.");
    if (!channel.encryptedBotToken) {
      throw new ApiError(400, "Bot token is no longer stored. Reconnect the bot to restore health checks.");
    }

    const token = decryptBotSecret(channel.encryptedBotToken);
    const [me, info] = await Promise.all([
      telegramBotApi.getMe(token),
      telegramBotApi.getWebhookInfo(token),
    ]);

    const urlMatches = Boolean(channel.webhookUrl) && info.url === channel.webhookUrl;
    const webhookStatus = !urlMatches
      ? "FAILING"
      : info.last_error_message
      ? "DELAYED"
      : "HEALTHY";

    const updated = await prisma.connectedChannel.update({
      where: { id: channelId },
      data: {
        botDisplayName: me.first_name,
        telegramBotUsername: me.username || channel.telegramBotUsername,
        webhookStatus,
        webhookPendingCount: info.pending_update_count || 0,
        webhookLastErrorDate: info.last_error_date ? new Date(info.last_error_date * 1000) : null,
        lastError: !urlMatches
          ? `Webhook URL mismatch (Telegram reports: ${info.url || "none"})`
          : info.last_error_message || null,
        lastSyncAt: new Date(),
      },
      include: { teamAccess: { include: { team: { select: { id: true, name: true } } } } },
    });

    return {
      channel: sanitizeChannel(updated),
      health: {
        botId: String(me.id),
        botUsername: me.username || null,
        webhookUrl: info.url || null,
        expectedWebhookUrl: channel.webhookUrl,
        urlMatches,
        pendingUpdateCount: info.pending_update_count || 0,
        lastErrorDate: info.last_error_date ? new Date(info.last_error_date * 1000).toISOString() : null,
        lastErrorMessage: info.last_error_message || null,
        lastWebhookAt: updated.lastWebhookAt?.toISOString() || null,
      },
    };
  },

  async reconnectWebhook(customerId: string, channelId: string, fallbackOrigin?: string) {
    const channel = await prisma.connectedChannel.findFirst({
      where: { id: channelId, customerId, channelType: "TELEGRAM", connectionType: "TELEGRAM_BOT" },
    });
    if (!channel) throw ApiError.notFound("Telegram bot connection not found.");
    if (!channel.encryptedBotToken) {
      throw new ApiError(400, "Bot token was cleared on disconnect. Connect the bot again with its token.");
    }

    await assertTelegramBotEntitlement(customerId, channel.id);

    const token = decryptBotSecret(channel.encryptedBotToken);
    const connectionIdentifier = channel.connectionIdentifier || generateConnectionIdentifier();
    const webhookSecret = generateWebhookSecret();
    const webhookUrl = buildBotWebhookUrl(connectionIdentifier, fallbackOrigin);

    await telegramBotApi.setWebhook(token, {
      url: webhookUrl,
      secret_token: webhookSecret,
      allowed_updates: ["message", "edited_message"],
      drop_pending_updates: false,
    });

    const verified = await telegramBotApi.getWebhookInfo(token);
    if (verified.url !== webhookUrl) {
      throw new ApiError(502, "Webhook verification failed after setWebhook.");
    }

    const updated = await prisma.connectedChannel.update({
      where: { id: channelId },
      data: {
        connectionIdentifier,
        encryptedWebhookSecret: encryptBotSecret(webhookSecret),
        webhookUrl,
        webhookStatus: "HEALTHY",
        webhookPendingCount: verified.pending_update_count || 0,
        status: "CONNECTED",
        syncStatus: "ACTIVE",
        lastError: null,
        lastSyncAt: new Date(),
      },
      include: { teamAccess: { include: { team: { select: { id: true, name: true } } } } },
    });

    return sanitizeChannel(updated);
  },

  async disconnectBot(customerId: string, channelId: string) {
    const channel = await prisma.connectedChannel.findFirst({
      where: { id: channelId, customerId, channelType: "TELEGRAM", connectionType: "TELEGRAM_BOT" },
    });
    if (!channel) throw ApiError.notFound("Telegram bot connection not found.");

    // Remove Noxira webhook only if Telegram still points to this Noxira webhook URL
    if (channel.encryptedBotToken && channel.webhookUrl) {
      try {
        const token = decryptBotSecret(channel.encryptedBotToken);
        const info = await telegramBotApi.getWebhookInfo(token);
        if (info.url === channel.webhookUrl) {
          await telegramBotApi.deleteWebhook(token, false);
        }
      } catch (err) {
        logger.warn({ channelId, err: (err as Error).message }, "Non-fatal error cleaning up Telegram webhook on disconnect");
      }
    }

    const updated = await prisma.connectedChannel.update({
      where: { id: channelId },
      data: {
        status: "DISCONNECTED",
        syncStatus: "DISCONNECTED",
        webhookStatus: "HEALTHY",
        encryptedBotToken: null,
        encryptedWebhookSecret: null,
        disconnectedAt: new Date(),
        lastError: null,
      },
      include: { teamAccess: { include: { team: { select: { id: true, name: true } } } } },
    });

    logger.info({ event: "telegram_bot_disconnected", customerId, channelId }, "Disconnected Telegram Bot");
    return sanitizeChannel(updated);
  },

  async sendBotReply(params: {
    channelId: string;
    chatId: string;
    content: string;
    attachments?: Array<{ type?: string; url?: string; name?: string }>;
  }): Promise<{ providerMessageId: string }> {
    const channel = await prisma.connectedChannel.findUnique({
      where: { id: params.channelId },
      select: {
        id: true,
        channelType: true,
        connectionType: true,
        status: true,
        encryptedBotToken: true,
      },
    });

    if (!channel || channel.channelType !== "TELEGRAM" || channel.connectionType !== "TELEGRAM_BOT") {
      throw new ApiError(404, "Originating Telegram bot channel not found.");
    }
    if (channel.status === "DISCONNECTED" || !channel.encryptedBotToken) {
      throw new ApiError(400, "This Telegram bot is disconnected. Reconnect it before replying.");
    }

    const token = decryptBotSecret(channel.encryptedBotToken);
    const firstMedia = params.attachments?.find((a) => Boolean(a?.url && /^https?:\/\//i.test(a.url)));

    let sent;
    if (firstMedia?.url) {
      const mediaType = (firstMedia.type || "").toLowerCase();
      if (mediaType === "image") {
        sent = await telegramBotApi.sendPhoto(token, {
          chat_id: params.chatId,
          photo: firstMedia.url,
          caption: params.content || undefined,
        });
      } else if (mediaType === "video") {
        sent = await telegramBotApi.sendVideo(token, {
          chat_id: params.chatId,
          video: firstMedia.url,
          caption: params.content || undefined,
        });
      } else if (mediaType === "audio") {
        sent = await telegramBotApi.sendAudio(token, {
          chat_id: params.chatId,
          audio: firstMedia.url,
          caption: params.content || undefined,
        });
      } else if (mediaType === "voice") {
        sent = await telegramBotApi.sendVoice(token, {
          chat_id: params.chatId,
          voice: firstMedia.url,
          caption: params.content || undefined,
        });
      } else {
        sent = await telegramBotApi.sendDocument(token, {
          chat_id: params.chatId,
          document: firstMedia.url,
          caption: params.content || undefined,
        });
      }
    } else {
      sent = await telegramBotApi.sendMessage(token, {
        chat_id: params.chatId,
        text: params.content,
      });
    }

    await prisma.connectedChannel.update({
      where: { id: channel.id },
      data: { lastSyncAt: new Date(), lastError: null },
    });

    return {
      providerMessageId: `tgbot:${channel.id}:${params.chatId}:${sent.message_id}`,
    };
  },

  async listAdminBots() {
    const bots = await prisma.connectedChannel.findMany({
      where: {
        channelType: "TELEGRAM",
        connectionType: "TELEGRAM_BOT",
      },
      include: {
        customer: { select: { id: true, businessName: true } },
      },
      orderBy: { createdAt: "desc" },
    });

    return bots.map((b) => ({
      ...sanitizeChannel(b),
      workspaceName: b.customer.businessName,
    }));
  },
};
