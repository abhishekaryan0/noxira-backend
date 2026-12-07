import { Api, TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { computeCheck } from "telegram/Password.js";
import { prisma } from "../../config/prisma.js";
import { logger } from "../../config/logger.js";
import { ApiError } from "../../utils/api-error.js";
import { channelsService } from "../../services/channels.service.js";
import { entitlementService } from "../billing/entitlement.service.js";
import {
  TELEGRAM_SESSION_ENCRYPTION_VERSION,
  decryptTelegramSession,
  encryptTelegramSession,
  getTelegramApiConfig,
  hashPhoneNumber,
  maskPhoneNumber,
  normalizePhoneNumber,
  parseTelegramError,
} from "./telegram-crypto.js";
import { telegramWorkerService } from "./telegram-worker.service.js";

const AUTH_ATTEMPT_TTL_MS = 15 * 60 * 1000;
const MAX_VERIFICATION_ATTEMPTS = 5;

interface EncryptedAuthState {
  phoneNumber: string;
  tempSession: string;
  phoneCodeHash: string;
}

function serializeAuthState(state: EncryptedAuthState): string {
  return encryptTelegramSession(JSON.stringify(state));
}

function parseAuthState(encrypted: string): EncryptedAuthState {
  const raw = decryptTelegramSession(encrypted);
  return JSON.parse(raw) as EncryptedAuthState;
}

async function assertTelegramEntitlement(customerId: string): Promise<void> {
  const entitlements = await entitlementService.getWorkspaceEntitlements(customerId).catch(() => null);
  if (!entitlements) return;

  if (entitlements.features["channels.telegram.personal"] === false) {
    throw new ApiError(
      403,
      "Personal Telegram account connections are not included in your current plan. Please upgrade to enable this feature.",
    );
  }

  const maxLimit = entitlements.limits["channels.telegram.personal.max"];
  if (maxLimit && !maxLimit.isUnlimited && typeof maxLimit.limit === "number") {
    const activeCount = await prisma.connectedChannel.count({
      where: {
        customerId,
        channelType: "TELEGRAM",
        connectionType: "PERSONAL",
        status: { in: ["CONNECTED", "SYNCING"] },
      },
    });
    if (activeCount >= maxLimit.limit) {
      throw new ApiError(
        403,
        `Your plan allows up to ${maxLimit.limit} personal Telegram account${maxLimit.limit === 1 ? "" : "s"}. Disconnect an existing account or upgrade your plan.`,
      );
    }
  }
}

async function createTempClient(sessionString = ""): Promise<TelegramClient> {
  const { apiId, apiHash } = getTelegramApiConfig();
  const client = new TelegramClient(new StringSession(sessionString), apiId, apiHash, {
    connectionRetries: 3,
  });
  (client as any).setLogLevel?.("warn");
  await client.connect();
  return client;
}

async function finalizeAuthorizedClient(params: {
  customerId: string;
  userId: string;
  attemptId: string;
  phoneNumber: string;
  client: TelegramClient;
}) {
  const me = (await params.client.getMe()) as Api.User;
  const telegramUserId = String(me.id);
  const telegramUsername = me.username ? `@${me.username}` : null;
  const displayName =
    [me.firstName, me.lastName].filter(Boolean).join(" ").trim() ||
    telegramUsername ||
    maskPhoneNumber(params.phoneNumber);

  // Check for duplicate active connection in this workspace
  const existing = await prisma.connectedChannel.findFirst({
    where: {
      customerId: params.customerId,
      channelType: "TELEGRAM",
      connectionType: "PERSONAL",
      OR: [{ telegramUserId }, { identifier: params.phoneNumber }],
    },
  });

  if (existing && existing.status === "CONNECTED") {
    await params.client.disconnect().catch(() => undefined);
    throw new ApiError(409, "This Telegram account is already connected to your workspace.");
  }

  // Best-effort profile photo fetch (small inline base64 data URI)
  let profileImage: string | null = existing?.profileImage || null;
  try {
    const photoBuffer = await params.client.downloadProfilePhoto(me, { isBig: false });
    if (Buffer.isBuffer(photoBuffer) && photoBuffer.length > 0 && photoBuffer.length <= 200_000) {
      profileImage = `data:image/jpeg;base64,${photoBuffer.toString("base64")}`;
    }
  } catch {
    // Non-fatal if avatar download fails
  }

  const savedSession = String((params.client.session.save() as unknown as string) || "");
  if (!savedSession) {
    throw new ApiError(500, "Failed to persist Telegram session.");
  }
  const encryptedSession = encryptTelegramSession(savedSession);

  const channel = existing
    ? await prisma.connectedChannel.update({
        where: { id: existing.id },
        data: {
          name: displayName,
          username: telegramUsername,
          identifier: params.phoneNumber,
          telegramUserId,
          telegramUsername,
          profileImage,
          status: "CONNECTED",
          connectionType: "PERSONAL",
          encryptedSession,
          sessionEncryptionVersion: TELEGRAM_SESSION_ENCRYPTION_VERSION,
          syncStatus: "SYNCING",
          lastError: null,
          disconnectedAt: null,
          connectedAt: new Date(),
          lastSyncAt: new Date(),
        },
        include: {
          teamAccess: { include: { team: { select: { id: true, name: true } } } },
        },
      })
    : await prisma.connectedChannel.create({
        data: {
          customerId: params.customerId,
          channelType: "TELEGRAM",
          connectionType: "PERSONAL",
          name: displayName,
          username: telegramUsername,
          identifier: params.phoneNumber,
          telegramUserId,
          telegramUsername,
          profileImage,
          status: "CONNECTED",
          encryptedSession,
          sessionEncryptionVersion: TELEGRAM_SESSION_ENCRYPTION_VERSION,
          syncStatus: "SYNCING",
          webhookStatus: "HEALTHY",
        },
        include: {
          teamAccess: { include: { team: { select: { id: true, name: true } } } },
        },
      });

  // Wipe ephemeral auth state once connected
  await prisma.telegramAuthAttempt.update({
    where: { id: params.attemptId },
    data: {
      state: "COMPLETED",
      encryptedAuthState: "",
    },
  });

  logger.info(
    {
      event: "telegram_personal_connected",
      customerId: params.customerId,
      userId: params.userId,
      channelId: channel.id,
      phoneMasked: maskPhoneNumber(params.phoneNumber),
    },
    "Connected personal Telegram account",
  );

  // Hand off live GramJS client to the worker pool
  await telegramWorkerService.attachChannelClient(channel.id, params.client);

  return channelsService.sanitizeChannel(channel);
}

export const telegramAuthService = {
  async startAuth(customerId: string, userId: string, rawPhone: string) {
    await assertTelegramEntitlement(customerId);
    const phoneNumber = normalizePhoneNumber(rawPhone);
    const phoneHash = hashPhoneNumber(phoneNumber);
    const phoneMasked = maskPhoneNumber(phoneNumber);

    const duplicate = await prisma.connectedChannel.findFirst({
      where: {
        customerId,
        channelType: "TELEGRAM",
        connectionType: "PERSONAL",
        identifier: phoneNumber,
        status: "CONNECTED",
      },
      select: { id: true },
    });

    if (duplicate) {
      throw new ApiError(409, "This Telegram phone number is already connected to your workspace.");
    }

    const { apiId, apiHash } = getTelegramApiConfig();
    const client = await createTempClient();

    try {
      const sent = await client.sendCode({ apiId, apiHash }, phoneNumber);
      const tempSession = String((client.session.save() as unknown as string) || "");

      const attempt = await prisma.telegramAuthAttempt.create({
        data: {
          customerId,
          userId,
          phoneMasked,
          phoneHash,
          encryptedAuthState: serializeAuthState({
            phoneNumber,
            tempSession,
            phoneCodeHash: sent.phoneCodeHash,
          }),
          state: "CODE_SENT",
          expiresAt: new Date(Date.now() + AUTH_ATTEMPT_TTL_MS),
        },
      });

      logger.info(
        { event: "telegram_auth_code_sent", customerId, userId, attemptId: attempt.id, phoneMasked },
        "Telegram verification code requested",
      );

      return {
        attemptId: attempt.id,
        phoneMasked,
        expiresAt: attempt.expiresAt.toISOString(),
        status: "CODE_SENT" as const,
      };
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const parsed = parseTelegramError(err);
      throw new ApiError(parsed.status, parsed.message);
    } finally {
      await client.disconnect().catch(() => undefined);
    }
  },

  async verifyCode(customerId: string, userId: string, attemptId: string, rawCode: string) {
    const phoneCode = rawCode.replace(/\s+/g, "").trim();
    if (!/^\d{4,8}$/.test(phoneCode)) {
      throw new ApiError(400, "Please enter a valid numeric verification code.");
    }

    const attempt = await prisma.telegramAuthAttempt.findFirst({
      where: { id: attemptId, customerId },
    });
    if (!attempt) {
      throw new ApiError(404, "Verification session not found. Please start again.");
    }
    if (attempt.expiresAt.getTime() <= Date.now()) {
      await prisma.telegramAuthAttempt.update({ where: { id: attempt.id }, data: { state: "EXPIRED" } });
      throw new ApiError(400, "Verification session expired. Please request a new code.");
    }
    if (attempt.state !== "CODE_SENT") {
      throw new ApiError(400, "This verification step is no longer active.");
    }
    if (attempt.attemptsCount >= MAX_VERIFICATION_ATTEMPTS) {
      await prisma.telegramAuthAttempt.update({ where: { id: attempt.id }, data: { state: "FAILED" } });
      throw new ApiError(429, "Too many invalid attempts. Please request a new verification code.");
    }

    const state = parseAuthState(attempt.encryptedAuthState);
    const client = await createTempClient(state.tempSession);
    let handedOff = false;

    try {
      await client.invoke(
        new Api.auth.SignIn({
          phoneNumber: state.phoneNumber,
          phoneCodeHash: state.phoneCodeHash,
          phoneCode,
        }),
      );

      handedOff = true;
      const channel = await finalizeAuthorizedClient({
        customerId,
        userId,
        attemptId: attempt.id,
        phoneNumber: state.phoneNumber,
        client,
      });

      return {
        status: "CONNECTED" as const,
        channel,
      };
    } catch (err) {
      const parsed = parseTelegramError(err);
      if (parsed.code === "SESSION_PASSWORD_NEEDED") {
        const pwInfo = await client.invoke(new Api.account.GetPassword()).catch(() => null);
        const updatedSession = String((client.session.save() as unknown as string) || state.tempSession);

        await prisma.telegramAuthAttempt.update({
          where: { id: attempt.id },
          data: {
            state: "PASSWORD_REQUIRED",
            passwordHint: pwInfo?.hint || null,
            encryptedAuthState: serializeAuthState({
              ...state,
              tempSession: updatedSession,
            }),
          },
        });

        return {
          status: "PASSWORD_REQUIRED" as const,
          attemptId: attempt.id,
          passwordHint: pwInfo?.hint || null,
        };
      }

      await prisma.telegramAuthAttempt.update({
        where: { id: attempt.id },
        data: { attemptsCount: { increment: 1 } },
      });

      if (err instanceof ApiError) throw err;
      throw new ApiError(parsed.status, parsed.message);
    } finally {
      if (!handedOff) {
        await client.disconnect().catch(() => undefined);
      }
    }
  },

  async verifyPassword(customerId: string, userId: string, attemptId: string, password: string) {
    if (!password) {
      throw new ApiError(400, "Two-step verification password is required.");
    }

    const attempt = await prisma.telegramAuthAttempt.findFirst({
      where: { id: attemptId, customerId },
    });
    if (!attempt) {
      throw new ApiError(404, "Verification session not found. Please start again.");
    }
    if (attempt.expiresAt.getTime() <= Date.now()) {
      await prisma.telegramAuthAttempt.update({ where: { id: attempt.id }, data: { state: "EXPIRED" } });
      throw new ApiError(400, "Verification session expired. Please start again.");
    }
    if (attempt.state !== "PASSWORD_REQUIRED") {
      throw new ApiError(400, "Two-step verification is not pending for this session.");
    }
    if (attempt.attemptsCount >= MAX_VERIFICATION_ATTEMPTS) {
      await prisma.telegramAuthAttempt.update({ where: { id: attempt.id }, data: { state: "FAILED" } });
      throw new ApiError(429, "Too many failed attempts. Please start a new login session.");
    }

    const state = parseAuthState(attempt.encryptedAuthState);
    const client = await createTempClient(state.tempSession);
    let handedOff = false;

    try {
      const passwordInfo = await client.invoke(new Api.account.GetPassword());
      const passwordSrp = await computeCheck(passwordInfo, password);
      await client.invoke(new Api.auth.CheckPassword({ password: passwordSrp }));

      handedOff = true;
      const channel = await finalizeAuthorizedClient({
        customerId,
        userId,
        attemptId: attempt.id,
        phoneNumber: state.phoneNumber,
        client,
      });

      return {
        status: "CONNECTED" as const,
        channel,
      };
    } catch (err) {
      await prisma.telegramAuthAttempt.update({
        where: { id: attempt.id },
        data: { attemptsCount: { increment: 1 } },
      });

      if (err instanceof ApiError) throw err;
      const parsed = parseTelegramError(err);
      throw new ApiError(parsed.status, parsed.message);
    } finally {
      if (!handedOff) {
        await client.disconnect().catch(() => undefined);
      }
    }
  },
};
