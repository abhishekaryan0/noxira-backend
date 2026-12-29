import crypto from "crypto";
import nodemailer from "nodemailer";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import type { ConnectedChannel, EmailMailboxProvider, EmailMailboxState, Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma.js";
import { env } from "../../config/env.js";
import { logger } from "../../config/logger.js";
import { ApiError } from "../../utils/api-error.js";
import { realtimeBus } from "../../utils/realtime-bus.js";
import { notificationService } from "../notifications/notification.service.js";
import { entitlementService } from "../billing/entitlement.service.js";
import {
  createSignedOAuthState,
  decryptEmailSecret,
  encryptEmailSecret,
  generatePkcePair,
  htmlToPlainText,
  isValidEmailAddress,
  normalizeEmailAddress,
  sanitizeEmailHtml,
  verifySignedOAuthState,
} from "./email.crypto.js";

interface OAuthTokenBundle {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
  scope?: string;
}

interface ImapSmtpCredentials {
  username: string;
  password: string;
  imapHost: string;
  imapPort: number;
  imapEncryption: "SSL_TLS" | "STARTTLS" | "NONE";
  smtpHost: string;
  smtpPort: number;
  smtpEncryption: "SSL_TLS" | "STARTTLS" | "NONE";
}

export interface OutboundMailboxEmailInput {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html: string;
  text?: string;
  inReplyTo?: string;
  references?: string;
  threadId?: string;
  attachments?: Array<{ filename: string; contentType: string; contentBase64: string }>;
}

export interface InboundNormalizedEmail {
  providerMessageId: string;
  providerThreadId?: string;
  rfcMessageId?: string;
  inReplyTo?: string;
  referencesHeader?: string;
  fromAddress: string;
  fromName?: string;
  toAddresses: string[];
  ccAddresses?: string[];
  subject: string;
  htmlBody?: string;
  textBody?: string;
  folder?: string;
  receivedAt?: Date;
  attachments?: Array<{ name: string; contentType: string; sizeBytes: number }>;
}

function parseAddressHeader(raw?: string | null): { address: string; name?: string } {
  const str = String(raw || "").trim();
  const match = str.match(/^(.*)<([^>]+)>$/);
  if (match) {
    return {
      name: match[1].replace(/^["']|["']$/g, "").trim() || undefined,
      address: normalizeEmailAddress(match[2]),
    };
  }
  return { address: normalizeEmailAddress(str) };
}

function parseAddressList(raw?: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((part) => parseAddressHeader(part).address)
    .filter((email) => isValidEmailAddress(email));
}

function buildMimeRaw(input: {
  fromEmail: string;
  fromName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html: string;
  text: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
}): string {
  const boundary = `noxira_${crypto.randomBytes(12).toString("hex")}`;
  const fromHeader = input.fromName
    ? `"${input.fromName.replace(/["<>]/g, "")}" <${input.fromEmail}>`
    : input.fromEmail;

  const lines: string[] = [
    `From: ${fromHeader}`,
    `To: ${input.to.join(", ")}`,
    ...(input.cc && input.cc.length > 0 ? [`Cc: ${input.cc.join(", ")}`] : []),
    ...(input.bcc && input.bcc.length > 0 ? [`Bcc: ${input.bcc.join(", ")}`] : []),
    `Subject: =?UTF-8?B?${Buffer.from(input.subject, "utf8").toString("base64")}?=`,
    `Message-ID: ${input.messageId}`,
    ...(input.inReplyTo ? [`In-Reply-To: ${input.inReplyTo}`] : []),
    ...(input.references ? [`References: ${input.references}`] : []),
    `MIME-Version: 1.0`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    "",
    Buffer.from(input.text, "utf8").toString("base64"),
    "",
    `--${boundary}`,
    `Content-Type: text/html; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
    "",
    Buffer.from(input.html, "utf8").toString("base64"),
    "",
    `--${boundary}--`,
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

function decodeBase64Url(data?: string): string {
  if (!data) return "";
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

function extractGmailParts(payload: any): {
  htmlBody?: string;
  textBody?: string;
  attachments: Array<{ name: string; contentType: string; sizeBytes: number }>;
} {
  let htmlBody: string | undefined;
  let textBody: string | undefined;
  const attachments: Array<{ name: string; contentType: string; sizeBytes: number }> = [];

  function walk(part: any) {
    if (!part) return;
    const mime = String(part.mimeType || "").toLowerCase();
    if (part.filename && part.body?.attachmentId) {
      attachments.push({
        name: String(part.filename),
        contentType: mime || "application/octet-stream",
        sizeBytes: Number(part.body?.size || 0),
      });
    } else if (mime === "text/html" && part.body?.data && !htmlBody) {
      htmlBody = decodeBase64Url(part.body.data);
    } else if (mime === "text/plain" && part.body?.data && !textBody) {
      textBody = decodeBase64Url(part.body.data);
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child);
    }
  }
  walk(payload);
  return { htmlBody, textBody, attachments };
}

let syncTimer: NodeJS.Timeout | null = null;
const activeSyncChannels = new Set<string>();

export const emailMailboxService = {
  async assertEmailMailboxEntitlement(customerId: string, existingChannelId?: string) {
    await entitlementService.requireFeature(customerId, "channels.email");
    if (existingChannelId) return;

    const currentCount = await prisma.connectedChannel.count({
      where: {
        customerId,
        channelType: "EMAIL",
        status: { not: "DISCONNECTED" },
      },
    });
    await entitlementService.enforceLimit(customerId, "channels.email.max", 1, undefined, currentCount);
  },

  async assertMailboxNotOwnedElsewhere(customerId: string, emailAddress: string) {
    const normalized = normalizeEmailAddress(emailAddress);
    const conflict = await prisma.emailMailboxState.findFirst({
      where: {
        emailAddress: normalized,
        customerId: { not: customerId },
        channel: { status: { not: "DISCONNECTED" } },
      },
      select: { id: true },
    });
    if (conflict) {
      throw ApiError.conflict(
        `Email address "${normalized}" is already connected to another Noxira workspace.`,
      );
    }
  },

  async listMailboxes(customerId: string) {
    const channels = await prisma.connectedChannel.findMany({
      where: { customerId, channelType: "EMAIL" },
      include: { emailMailbox: true },
      orderBy: { createdAt: "desc" },
    });

    return channels.map((ch) => ({
      id: ch.id,
      name: ch.name,
      emailAddress: ch.emailMailbox?.emailAddress || ch.identifier,
      displayName: ch.emailMailbox?.displayName || ch.name,
      provider: ch.emailMailbox?.provider || (ch.connectionType as EmailMailboxProvider),
      status: ch.status,
      webhookStatus: ch.webhookStatus,
      sendEnabled: ch.emailMailbox?.sendEnabled ?? true,
      receiveEnabled: ch.emailMailbox?.receiveEnabled ?? true,
      lastSyncAt: ch.emailMailbox?.lastSuccessfulSyncAt || ch.lastSyncAt,
      lastSyncError: ch.emailMailbox?.lastSyncError || ch.lastError,
      signatureHtml: ch.emailMailbox?.signatureHtml || null,
      imapHost: ch.emailMailbox?.imapHost || null,
      smtpHost: ch.emailMailbox?.smtpHost || null,
      connectedAt: ch.connectedAt,
    }));
  },

  async getGmailAuthUrl(customerId: string, userId: string) {
    await this.assertEmailMailboxEntitlement(customerId);
    if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GOOGLE_OAUTH_REDIRECT_URI) {
      throw ApiError.badRequest(
        "Google OAuth is not configured on the server (GOOGLE_OAUTH_CLIENT_ID / SECRET / REDIRECT_URI missing).",
      );
    }

    const { codeVerifier, codeChallenge } = generatePkcePair();
    const state = createSignedOAuthState({
      customerId,
      userId,
      provider: "GMAIL",
      codeVerifier,
    });

    const params = new URLSearchParams({
      client_id: env.GOOGLE_OAUTH_CLIENT_ID,
      redirect_uri: env.GOOGLE_OAUTH_REDIRECT_URI,
      response_type: "code",
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      scope: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
        "https://www.googleapis.com/auth/userinfo.email",
        "https://www.googleapis.com/auth/userinfo.profile",
      ].join(" "),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });

    return {
      provider: "GMAIL",
      url: `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
    };
  },

  async handleGmailCallback(code: string, stateRaw: string) {
    const state = verifySignedOAuthState(stateRaw);
    if (state.provider !== "GMAIL") {
      throw ApiError.badRequest("OAuth provider mismatch");
    }

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_OAUTH_CLIENT_ID,
        client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
        redirect_uri: env.GOOGLE_OAUTH_REDIRECT_URI,
        grant_type: "authorization_code",
        code_verifier: state.codeVerifier,
      }).toString(),
    });

    const tokenData = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    };

    if (!tokenRes.ok || !tokenData.access_token) {
      throw ApiError.badRequest(tokenData.error_description || tokenData.error || "Google OAuth token exchange failed");
    }

    const profileRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const profile = (await profileRes.json().catch(() => ({}))) as {
      email?: string;
      name?: string;
      picture?: string;
    };
    const emailAddress = normalizeEmailAddress(profile.email || "");
    if (!isValidEmailAddress(emailAddress)) {
      throw ApiError.badRequest("Could not retrieve verified email address from Google");
    }

    await this.assertMailboxNotOwnedElsewhere(state.customerId, emailAddress);

    const existingChannel = await prisma.connectedChannel.findFirst({
      where: {
        customerId: state.customerId,
        channelType: "EMAIL",
        identifier: emailAddress,
      },
      include: { emailMailbox: true },
    });
    await this.assertEmailMailboxEntitlement(state.customerId, existingChannel?.id);

    let existingTokens: Partial<OAuthTokenBundle> = {};
    if (existingChannel?.encryptedCredentials) {
      try {
        existingTokens = JSON.parse(decryptEmailSecret(existingChannel.encryptedCredentials));
      } catch {
        existingTokens = {};
      }
    }

    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + tokenData.expires_in * 1000)
      : new Date(Date.now() + 3500 * 1000);

    const bundle: OAuthTokenBundle = {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || existingTokens.refreshToken,
      expiresAt: expiresAt.toISOString(),
      scope: tokenData.scope,
    };

    const gmailProfileRes = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const gmailProfile = (await gmailProfileRes.json().catch(() => ({}))) as { historyId?: string };

    const channel = existingChannel
      ? await prisma.connectedChannel.update({
          where: { id: existingChannel.id },
          data: {
            name: profile.name ? `${profile.name} (${emailAddress})` : emailAddress,
            username: emailAddress,
            profileImage: profile.picture || existingChannel.profileImage,
            status: "CONNECTED",
            connectionType: "GMAIL",
            encryptedCredentials: encryptEmailSecret(JSON.stringify(bundle)),
            lastError: null,
            disconnectedAt: null,
            webhookStatus: "HEALTHY",
            lastSyncAt: new Date(),
          },
        })
      : await prisma.connectedChannel.create({
          data: {
            customerId: state.customerId,
            channelType: "EMAIL",
            name: profile.name ? `${profile.name} (${emailAddress})` : emailAddress,
            username: emailAddress,
            identifier: emailAddress,
            profileImage: profile.picture || null,
            status: "CONNECTED",
            connectionType: "GMAIL",
            connectionIdentifier: `email:gmail:${state.customerId}:${emailAddress}`,
            encryptedCredentials: encryptEmailSecret(JSON.stringify(bundle)),
            webhookStatus: "HEALTHY",
          },
        });

    const mailbox = await prisma.emailMailboxState.upsert({
      where: { channelId: channel.id },
      update: {
        provider: "GMAIL",
        emailAddress,
        displayName: profile.name || emailAddress,
        tokenExpiresAt: expiresAt,
        scopes: (tokenData.scope || "").split(/\s+/).filter(Boolean),
        historyId: gmailProfile.historyId || existingChannel?.emailMailbox?.historyId || null,
        sendEnabled: true,
        receiveEnabled: true,
        lastSyncError: null,
      },
      create: {
        channelId: channel.id,
        customerId: state.customerId,
        provider: "GMAIL",
        emailAddress,
        displayName: profile.name || emailAddress,
        tokenExpiresAt: expiresAt,
        scopes: (tokenData.scope || "").split(/\s+/).filter(Boolean),
        historyId: gmailProfile.historyId || null,
        sendEnabled: true,
        receiveEnabled: true,
      },
    });

    logger.info({ event: "email_gmail_connected", customerId: state.customerId, channelId: channel.id });
    void this.syncMailboxById(channel.id).catch(() => {});
    return { channel, mailbox };
  },

  async getMicrosoftAuthUrl(customerId: string, userId: string) {
    await this.assertEmailMailboxEntitlement(customerId);
    if (
      !env.MICROSOFT_OAUTH_CLIENT_ID ||
      !env.MICROSOFT_OAUTH_CLIENT_SECRET ||
      !env.MICROSOFT_OAUTH_REDIRECT_URI
    ) {
      throw ApiError.badRequest(
        "Microsoft OAuth is not configured on the server (MICROSOFT_OAUTH_CLIENT_ID / SECRET / REDIRECT_URI missing).",
      );
    }

    const { codeVerifier, codeChallenge } = generatePkcePair();
    const state = createSignedOAuthState({
      customerId,
      userId,
      provider: "MICROSOFT",
      codeVerifier,
    });
    const tenant = env.MICROSOFT_OAUTH_TENANT_ID || "common";
    const params = new URLSearchParams({
      client_id: env.MICROSOFT_OAUTH_CLIENT_ID,
      response_type: "code",
      redirect_uri: env.MICROSOFT_OAUTH_REDIRECT_URI,
      response_mode: "query",
      scope: "offline_access User.Read Mail.Read Mail.Send",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });

    return {
      provider: "MICROSOFT",
      url: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize?${params.toString()}`,
    };
  },

  async handleMicrosoftCallback(code: string, stateRaw: string) {
    const state = verifySignedOAuthState(stateRaw);
    if (state.provider !== "MICROSOFT") {
      throw ApiError.badRequest("OAuth provider mismatch");
    }

    const tenant = env.MICROSOFT_OAUTH_TENANT_ID || "common";
    const tokenRes = await fetch(
      `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: env.MICROSOFT_OAUTH_CLIENT_ID,
          client_secret: env.MICROSOFT_OAUTH_CLIENT_SECRET,
          code,
          redirect_uri: env.MICROSOFT_OAUTH_REDIRECT_URI,
          grant_type: "authorization_code",
          code_verifier: state.codeVerifier,
        }).toString(),
      },
    );

    const tokenData = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error_description?: string;
    };

    if (!tokenRes.ok || !tokenData.access_token) {
      throw ApiError.badRequest(tokenData.error_description || "Microsoft OAuth token exchange failed");
    }

    const meRes = await fetch("https://graph.microsoft.com/v1.0/me", {
      headers: { Authorization: `Bearer ${tokenData.access_token}` },
    });
    const me = (await meRes.json().catch(() => ({}))) as {
      mail?: string;
      userPrincipalName?: string;
      displayName?: string;
    };
    const emailAddress = normalizeEmailAddress(me.mail || me.userPrincipalName || "");
    if (!isValidEmailAddress(emailAddress)) {
      throw ApiError.badRequest("Could not retrieve email address from Microsoft Graph");
    }

    await this.assertMailboxNotOwnedElsewhere(state.customerId, emailAddress);

    const existingChannel = await prisma.connectedChannel.findFirst({
      where: { customerId: state.customerId, channelType: "EMAIL", identifier: emailAddress },
      include: { emailMailbox: true },
    });
    await this.assertEmailMailboxEntitlement(state.customerId, existingChannel?.id);

    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + tokenData.expires_in * 1000)
      : new Date(Date.now() + 3500 * 1000);

    const bundle: OAuthTokenBundle = {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAt: expiresAt.toISOString(),
      scope: tokenData.scope,
    };

    const channel = existingChannel
      ? await prisma.connectedChannel.update({
          where: { id: existingChannel.id },
          data: {
            name: me.displayName ? `${me.displayName} (${emailAddress})` : emailAddress,
            username: emailAddress,
            status: "CONNECTED",
            connectionType: "MICROSOFT",
            encryptedCredentials: encryptEmailSecret(JSON.stringify(bundle)),
            lastError: null,
            disconnectedAt: null,
            webhookStatus: "HEALTHY",
            lastSyncAt: new Date(),
          },
        })
      : await prisma.connectedChannel.create({
          data: {
            customerId: state.customerId,
            channelType: "EMAIL",
            name: me.displayName ? `${me.displayName} (${emailAddress})` : emailAddress,
            username: emailAddress,
            identifier: emailAddress,
            status: "CONNECTED",
            connectionType: "MICROSOFT",
            connectionIdentifier: `email:microsoft:${state.customerId}:${emailAddress}`,
            encryptedCredentials: encryptEmailSecret(JSON.stringify(bundle)),
            webhookStatus: "HEALTHY",
          },
        });

    const mailbox = await prisma.emailMailboxState.upsert({
      where: { channelId: channel.id },
      update: {
        provider: "MICROSOFT",
        emailAddress,
        displayName: me.displayName || emailAddress,
        tokenExpiresAt: expiresAt,
        scopes: (tokenData.scope || "").split(/\s+/).filter(Boolean),
        sendEnabled: true,
        receiveEnabled: true,
        lastSyncError: null,
      },
      create: {
        channelId: channel.id,
        customerId: state.customerId,
        provider: "MICROSOFT",
        emailAddress,
        displayName: me.displayName || emailAddress,
        tokenExpiresAt: expiresAt,
        scopes: (tokenData.scope || "").split(/\s+/).filter(Boolean),
        sendEnabled: true,
        receiveEnabled: true,
      },
    });

    logger.info({ event: "email_microsoft_connected", customerId: state.customerId, channelId: channel.id });
    void this.syncMailboxById(channel.id).catch(() => {});
    return { channel, mailbox };
  },

  async connectImapSmtp(
    customerId: string,
    input: {
      emailAddress: string;
      displayName?: string;
      username: string;
      appPassword: string;
      imapHost: string;
      imapPort: number;
      imapEncryption: "SSL_TLS" | "STARTTLS" | "NONE";
      smtpHost: string;
      smtpPort: number;
      smtpEncryption: "SSL_TLS" | "STARTTLS" | "NONE";
    },
  ) {
    const emailAddress = normalizeEmailAddress(input.emailAddress);
    if (!isValidEmailAddress(emailAddress)) {
      throw ApiError.badRequest("Please enter a valid email address");
    }

    await this.assertMailboxNotOwnedElsewhere(customerId, emailAddress);

    const existingChannel = await prisma.connectedChannel.findFirst({
      where: { customerId, channelType: "EMAIL", identifier: emailAddress },
    });
    await this.assertEmailMailboxEntitlement(customerId, existingChannel?.id);

    // 1. Validate IMAP connection before saving
    const imapClient = new ImapFlow({
      host: input.imapHost.trim(),
      port: input.imapPort,
      secure: input.imapEncryption === "SSL_TLS",
      auth: { user: input.username.trim(), pass: input.appPassword },
      logger: false,
      tls: { rejectUnauthorized: true },
    });
    try {
      await imapClient.connect();
      await imapClient.logout();
    } catch (err: any) {
      throw ApiError.badRequest(`IMAP verification failed: ${err?.message || "Cannot connect to IMAP server"}`);
    }

    // 2. Validate SMTP connection before saving
    const transporter = nodemailer.createTransport({
      host: input.smtpHost.trim(),
      port: input.smtpPort,
      secure: input.smtpEncryption === "SSL_TLS",
      requireTLS: input.smtpEncryption === "STARTTLS",
      auth: { user: input.username.trim(), pass: input.appPassword },
    });
    try {
      await transporter.verify();
    } catch (err: any) {
      throw ApiError.badRequest(`SMTP verification failed: ${err?.message || "Cannot authenticate with SMTP server"}`);
    }

    const creds: ImapSmtpCredentials = {
      username: input.username.trim(),
      password: input.appPassword,
      imapHost: input.imapHost.trim(),
      imapPort: input.imapPort,
      imapEncryption: input.imapEncryption,
      smtpHost: input.smtpHost.trim(),
      smtpPort: input.smtpPort,
      smtpEncryption: input.smtpEncryption,
    };

    const channel = existingChannel
      ? await prisma.connectedChannel.update({
          where: { id: existingChannel.id },
          data: {
            name: input.displayName?.trim() || emailAddress,
            username: input.username.trim(),
            status: "CONNECTED",
            connectionType: "IMAP_SMTP",
            encryptedCredentials: encryptEmailSecret(JSON.stringify(creds)),
            lastError: null,
            disconnectedAt: null,
            webhookStatus: "HEALTHY",
            lastSyncAt: new Date(),
          },
        })
      : await prisma.connectedChannel.create({
          data: {
            customerId,
            channelType: "EMAIL",
            name: input.displayName?.trim() || emailAddress,
            username: input.username.trim(),
            identifier: emailAddress,
            status: "CONNECTED",
            connectionType: "IMAP_SMTP",
            connectionIdentifier: `email:imap:${customerId}:${emailAddress}`,
            encryptedCredentials: encryptEmailSecret(JSON.stringify(creds)),
            webhookStatus: "HEALTHY",
          },
        });

    const mailbox = await prisma.emailMailboxState.upsert({
      where: { channelId: channel.id },
      update: {
        provider: "IMAP_SMTP",
        emailAddress,
        displayName: input.displayName?.trim() || emailAddress,
        imapHost: creds.imapHost,
        imapPort: creds.imapPort,
        imapEncryption: creds.imapEncryption,
        smtpHost: creds.smtpHost,
        smtpPort: creds.smtpPort,
        smtpEncryption: creds.smtpEncryption,
        sendEnabled: true,
        receiveEnabled: true,
        lastSyncError: null,
      },
      create: {
        channelId: channel.id,
        customerId,
        provider: "IMAP_SMTP",
        emailAddress,
        displayName: input.displayName?.trim() || emailAddress,
        imapHost: creds.imapHost,
        imapPort: creds.imapPort,
        imapEncryption: creds.imapEncryption,
        smtpHost: creds.smtpHost,
        smtpPort: creds.smtpPort,
        smtpEncryption: creds.smtpEncryption,
        sendEnabled: true,
        receiveEnabled: true,
      },
    });

    logger.info({ event: "email_imap_smtp_connected", customerId, channelId: channel.id });
    void this.syncMailboxById(channel.id).catch(() => {});
    return { channel, mailbox };
  },

  async disconnectMailbox(customerId: string, channelId: string) {
    const channel = await prisma.connectedChannel.findFirst({
      where: { id: channelId, customerId, channelType: "EMAIL" },
      include: { emailMailbox: true },
    });
    if (!channel) throw ApiError.notFound("Email mailbox not found");

    if (channel.emailMailbox?.provider === "GMAIL" && channel.encryptedCredentials) {
      try {
        const bundle = JSON.parse(decryptEmailSecret(channel.encryptedCredentials)) as OAuthTokenBundle;
        const tokenToRevoke = bundle.refreshToken || bundle.accessToken;
        if (tokenToRevoke) {
          await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(tokenToRevoke)}`, {
            method: "POST",
          }).catch(() => {});
        }
      } catch {
        // Ignore revocation errors
      }
    }

    await prisma.$transaction([
      prisma.connectedChannel.update({
        where: { id: channel.id },
        data: {
          status: "DISCONNECTED",
          disconnectedAt: new Date(),
          encryptedCredentials: null,
        },
      }),
      ...(channel.emailMailbox
        ? [
            prisma.emailMailboxState.update({
              where: { id: channel.emailMailbox.id },
              data: { sendEnabled: false, receiveEnabled: false },
            }),
          ]
        : []),
    ]);

    return { disconnected: true, channelId: channel.id };
  },

  async updateSignature(customerId: string, channelId: string, signatureHtml: string) {
    const mailbox = await prisma.emailMailboxState.findFirst({
      where: { channelId, customerId },
    });
    if (!mailbox) throw ApiError.notFound("Email mailbox not found");
    const sanitized = sanitizeEmailHtml(signatureHtml);
    return prisma.emailMailboxState.update({
      where: { id: mailbox.id },
      data: { signatureHtml: sanitized },
    });
  },

  async refreshOAuthTokenIfNeeded(channel: ConnectedChannel, mailbox: EmailMailboxState): Promise<string> {
    if (!channel.encryptedCredentials) {
      throw ApiError.badRequest("Mailbox credentials missing. Please reconnect the email account.");
    }
    const bundle = JSON.parse(decryptEmailSecret(channel.encryptedCredentials)) as OAuthTokenBundle;
    const expiresMs = bundle.expiresAt ? new Date(bundle.expiresAt).getTime() : 0;
    if (bundle.accessToken && expiresMs > Date.now() + 5 * 60 * 1000) {
      return bundle.accessToken;
    }

    if (!bundle.refreshToken) {
      await this.markReconnectRequired(channel.id, mailbox.id, "OAuth refresh token missing; reconnection required.");
      throw ApiError.badRequest("Email authorization expired. Please reconnect your mailbox.");
    }

    if (mailbox.provider === "GMAIL") {
      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: env.GOOGLE_OAUTH_CLIENT_ID,
          client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET,
          refresh_token: bundle.refreshToken,
          grant_type: "refresh_token",
        }).toString(),
      });
      const json = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        expires_in?: number;
        error_description?: string;
      };
      if (!res.ok || !json.access_token) {
        await this.markReconnectRequired(channel.id, mailbox.id, json.error_description || "Google token refresh failed");
        throw ApiError.badRequest("Gmail authorization expired. Please reconnect your mailbox.");
      }
      const nextExpires = new Date(Date.now() + (json.expires_in || 3500) * 1000);
      const nextBundle: OAuthTokenBundle = {
        ...bundle,
        accessToken: json.access_token,
        expiresAt: nextExpires.toISOString(),
      };
      await prisma.$transaction([
        prisma.connectedChannel.update({
          where: { id: channel.id },
          data: { encryptedCredentials: encryptEmailSecret(JSON.stringify(nextBundle)) },
        }),
        prisma.emailMailboxState.update({
          where: { id: mailbox.id },
          data: { tokenExpiresAt: nextExpires, lastSyncError: null },
        }),
      ]);
      return json.access_token;
    }

    if (mailbox.provider === "MICROSOFT") {
      const tenant = env.MICROSOFT_OAUTH_TENANT_ID || "common";
      const res = await fetch(
        `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: env.MICROSOFT_OAUTH_CLIENT_ID,
            client_secret: env.MICROSOFT_OAUTH_CLIENT_SECRET,
            refresh_token: bundle.refreshToken,
            grant_type: "refresh_token",
            scope: "offline_access User.Read Mail.Read Mail.Send",
          }).toString(),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error_description?: string;
      };
      if (!res.ok || !json.access_token) {
        await this.markReconnectRequired(channel.id, mailbox.id, json.error_description || "Microsoft token refresh failed");
        throw ApiError.badRequest("Microsoft 365 authorization expired. Please reconnect your mailbox.");
      }
      const nextExpires = new Date(Date.now() + (json.expires_in || 3500) * 1000);
      const nextBundle: OAuthTokenBundle = {
        ...bundle,
        accessToken: json.access_token,
        refreshToken: json.refresh_token || bundle.refreshToken,
        expiresAt: nextExpires.toISOString(),
      };
      await prisma.$transaction([
        prisma.connectedChannel.update({
          where: { id: channel.id },
          data: { encryptedCredentials: encryptEmailSecret(JSON.stringify(nextBundle)) },
        }),
        prisma.emailMailboxState.update({
          where: { id: mailbox.id },
          data: { tokenExpiresAt: nextExpires, lastSyncError: null },
        }),
      ]);
      return json.access_token;
    }

    throw ApiError.badRequest("Unsupported OAuth provider");
  },

  async markReconnectRequired(channelId: string, mailboxId: string, reason: string) {
    await prisma.$transaction([
      prisma.connectedChannel.update({
        where: { id: channelId },
        data: { status: "RECONNECT_REQUIRED", webhookStatus: "FAILING", lastError: reason.slice(0, 300) },
      }),
      prisma.emailMailboxState.update({
        where: { id: mailboxId },
        data: { lastSyncError: reason.slice(0, 300) },
      }),
    ]);
  },

  async sendMailboxEmail(
    customerId: string,
    channelId: string,
    input: OutboundMailboxEmailInput,
  ): Promise<{ providerMessageId: string; rfcMessageId: string; htmlBody: string; textBody: string }> {
    await entitlementService.requireFeature(customerId, "channels.email");

    const channel = await prisma.connectedChannel.findFirst({
      where: { id: channelId, customerId, channelType: "EMAIL" },
      include: { emailMailbox: true },
    });
    if (!channel || !channel.emailMailbox || channel.status !== "CONNECTED") {
      throw ApiError.badRequest("Selected email mailbox is not connected. Please reconnect it first.");
    }

    const mailbox = channel.emailMailbox;
    const sanitizedHtml = sanitizeEmailHtml(input.html);
    const fullHtml = mailbox.signatureHtml
      ? `${sanitizedHtml}<br/><div data-noxira-signature="true">${mailbox.signatureHtml}</div>`
      : sanitizedHtml;
    const textBody = input.text?.trim() || htmlToPlainText(fullHtml);
    const domainPart = mailbox.emailAddress.split("@")[1] || "noxira.in";
    const rfcMessageId = `<${crypto.randomUUID()}@${domainPart}>`;

    if (mailbox.provider === "GMAIL") {
      const accessToken = await this.refreshOAuthTokenIfNeeded(channel, mailbox);
      const raw = buildMimeRaw({
        fromEmail: mailbox.emailAddress,
        fromName: mailbox.displayName || undefined,
        to: input.to,
        cc: input.cc,
        bcc: input.bcc,
        subject: input.subject,
        html: fullHtml,
        text: textBody,
        messageId: rfcMessageId,
        inReplyTo: input.inReplyTo,
        references: input.references,
      });

      const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          raw,
          ...(input.threadId ? { threadId: input.threadId } : {}),
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
      if (!res.ok || !json.id) {
        throw ApiError.badRequest(json.error?.message || `Gmail send failed (HTTP ${res.status})`);
      }
      return { providerMessageId: json.id, rfcMessageId, htmlBody: fullHtml, textBody };
    }

    if (mailbox.provider === "MICROSOFT") {
      const accessToken = await this.refreshOAuthTokenIfNeeded(channel, mailbox);
      const res = await fetch("https://graph.microsoft.com/v1.0/me/sendMail", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          message: {
            subject: input.subject,
            body: { contentType: "HTML", content: fullHtml },
            toRecipients: input.to.map((address) => ({ emailAddress: { address } })),
            ccRecipients: (input.cc || []).map((address) => ({ emailAddress: { address } })),
            bccRecipients: (input.bcc || []).map((address) => ({ emailAddress: { address } })),
            internetMessageHeaders: [
              ...(input.inReplyTo ? [{ name: "In-Reply-To", value: input.inReplyTo }] : []),
              ...(input.references ? [{ name: "References", value: input.references }] : []),
            ],
          },
          saveToSentItems: true,
        }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw ApiError.badRequest(`Microsoft Graph send failed: ${errText.slice(0, 200)}`);
      }
      return {
        providerMessageId: `ms_${crypto.randomUUID()}`,
        rfcMessageId,
        htmlBody: fullHtml,
        textBody,
      };
    }

    if (!channel.encryptedCredentials) {
      throw ApiError.badRequest("SMTP credentials missing");
    }
    const creds = JSON.parse(decryptEmailSecret(channel.encryptedCredentials)) as ImapSmtpCredentials;
    const transporter = nodemailer.createTransport({
      host: creds.smtpHost,
      port: creds.smtpPort,
      secure: creds.smtpEncryption === "SSL_TLS",
      requireTLS: creds.smtpEncryption === "STARTTLS",
      auth: { user: creds.username, pass: creds.password },
    });

    const info = await transporter.sendMail({
      from: mailbox.displayName ? `"${mailbox.displayName}" <${mailbox.emailAddress}>` : mailbox.emailAddress,
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      subject: input.subject,
      html: fullHtml,
      text: textBody,
      messageId: rfcMessageId,
      inReplyTo: input.inReplyTo,
      references: input.references,
      attachments: input.attachments?.map((a) => ({
        filename: a.filename,
        contentType: a.contentType,
        content: Buffer.from(a.contentBase64, "base64"),
      })),
    });

    return {
      providerMessageId: info.messageId || rfcMessageId,
      rfcMessageId: info.messageId || rfcMessageId,
      htmlBody: fullHtml,
      textBody,
    };
  },

  async ingestInboundEmail(
    channel: ConnectedChannel,
    mailbox: EmailMailboxState,
    email: InboundNormalizedEmail,
  ) {
    const fromEmail = normalizeEmailAddress(email.fromAddress);
    if (!isValidEmailAddress(fromEmail) || fromEmail === mailbox.emailAddress) {
      return { deduplicated: true, skippedSelf: fromEmail === mailbox.emailAddress };
    }

    const existingMeta = await prisma.emailMessageMetadata.findFirst({
      where: {
        channelId: channel.id,
        OR: [
          { providerMessageId: email.providerMessageId },
          ...(email.rfcMessageId ? [{ rfcMessageId: email.rfcMessageId }] : []),
        ],
      },
      select: { id: true, conversationId: true },
    });
    if (existingMeta) {
      return { deduplicated: true, conversationId: existingMeta.conversationId };
    }

    const existingChat = await prisma.chatMessage.findUnique({
      where: { providerMessageId: email.providerMessageId },
      select: { id: true, conversationId: true },
    });
    if (existingChat) {
      return { deduplicated: true, conversationId: existingChat.conversationId };
    }

    const sanitizedHtml = email.htmlBody ? sanitizeEmailHtml(email.htmlBody) : undefined;
    const plainBody = (email.textBody || (sanitizedHtml ? htmlToPlainText(sanitizedHtml) : "")).trim() || "(No body)";
    const previewText = `${email.subject ? `[${email.subject}] ` : ""}${plainBody}`.slice(0, 280);

    // Thread resolution: match providerThreadId, inReplyTo, or open conversation from sender
    let conversationId: string | null = null;
    if (email.providerThreadId) {
      const threadMatch = await prisma.emailMessageMetadata.findFirst({
        where: { channelId: channel.id, providerThreadId: email.providerThreadId },
        orderBy: { createdAt: "desc" },
        select: { conversationId: true },
      });
      conversationId = threadMatch?.conversationId || null;
    }
    if (!conversationId && email.inReplyTo) {
      const replyMatch = await prisma.emailMessageMetadata.findFirst({
        where: { channelId: channel.id, rfcMessageId: email.inReplyTo },
        select: { conversationId: true },
      });
      conversationId = replyMatch?.conversationId || null;
    }
    if (!conversationId) {
      const openConv = await prisma.conversation.findFirst({
        where: {
          customerId: channel.customerId,
          channelId: channel.id,
          customerIdentifier: fromEmail,
          status: { in: ["OPEN", "UNREAD"] },
        },
        orderBy: { lastMessageTime: "desc" },
        select: { id: true },
      });
      conversationId = openConv?.id || null;
    }

    const defaultTeamAccess = await prisma.channelTeamAccess.findFirst({
      where: { channelConnectionId: channel.id, isDefaultRoutingTeam: true },
      include: { team: { select: { id: true, name: true } } },
    });

    const created = await prisma.$transaction(async (tx) => {
      let conv = conversationId
        ? await tx.conversation.update({
            where: { id: conversationId },
            data: {
              lastMessage: previewText,
              lastMessageTime: email.receivedAt || new Date(),
              lastMessageSender: "CUSTOMER",
              unreadCount: { increment: 1 },
              status: "UNREAD",
            },
          })
        : await tx.conversation.create({
            data: {
              customerId: channel.customerId,
              channelId: channel.id,
              channelType: "EMAIL",
              customerName: email.fromName || fromEmail,
              customerIdentifier: fromEmail,
              customerEmail: fromEmail,
              status: "UNREAD",
              assignedTeamId: channel.defaultRoutingTeamId || defaultTeamAccess?.team.id || null,
              assignedTeamName: defaultTeamAccess?.team.name || null,
              metadata: {
                subject: email.subject,
                providerThreadId: email.providerThreadId || null,
                mailboxEmail: mailbox.emailAddress,
              } as Prisma.InputJsonValue,
              lastMessage: previewText,
              lastMessageTime: email.receivedAt || new Date(),
              lastMessageSender: "CUSTOMER",
              unreadCount: 1,
            },
          });

      const chatMsg = await tx.chatMessage.create({
        data: {
          customerId: channel.customerId,
          conversationId: conv.id,
          channelId: channel.id,
          providerMessageId: email.providerMessageId,
          sender: "CUSTOMER",
          senderName: email.fromName || fromEmail,
          content: plainBody,
          status: "DELIVERED",
          channelType: "EMAIL",
          attachments: email.attachments && email.attachments.length > 0 ? (email.attachments as any) : undefined,
        },
      });

      await tx.emailMessageMetadata.create({
        data: {
          chatMessageId: chatMsg.id,
          customerId: channel.customerId,
          conversationId: conv.id,
          channelId: channel.id,
          direction: "INBOUND",
          fromAddress: fromEmail,
          fromName: email.fromName || null,
          toAddresses: email.toAddresses,
          ccAddresses: email.ccAddresses || [],
          bccAddresses: [],
          subject: email.subject || "(No Subject)",
          htmlBody: sanitizedHtml || null,
          textBody: plainBody,
          rfcMessageId: email.rfcMessageId || null,
          inReplyTo: email.inReplyTo || null,
          referencesHeader: email.referencesHeader || null,
          providerThreadId: email.providerThreadId || null,
          providerMessageId: email.providerMessageId,
          folder: email.folder || "INBOX",
        },
      });

      // Upsert or update Contact's lastEmailActivityAt without overwriting WhatsApp/SMS consent
      const existingContact = await tx.contact.findFirst({
        where: { customerId: channel.customerId, email: fromEmail, deletedAt: null },
      });
      if (existingContact) {
        await tx.contact.update({
          where: { id: existingContact.id },
          data: { lastEmailActivityAt: new Date() },
        });
      }

      return { conv, chatMsg };
    });

    realtimeBus.emitInboxEvent(channel.customerId, "message", {
      conversationId: created.conv.id,
      message: created.chatMsg,
    });

    if (created.conv.assignedToId) {
      void prisma.teamMember
        .findUnique({ where: { id: created.conv.assignedToId }, select: { userId: true } })
        .then((tm) => {
          if (tm?.userId) {
            return notificationService.notifyUser({
              customerId: channel.customerId,
              recipientUserId: tm.userId,
              type: "NEW_MESSAGE",
              title: "New customer email",
              description: `${email.fromName || fromEmail}: ${email.subject || "(No Subject)"}`,
              entityType: "conversation",
              entityId: created.conv.id,
              dedupeKey: `msg:${created.chatMsg.id}`,
            });
          }
          return null;
        })
        .catch(() => {});
    }

    return { deduplicated: false, conversationId: created.conv.id, messageId: created.chatMsg.id };
  },

  async syncMailboxById(channelId: string): Promise<{ synced: number }> {
    if (activeSyncChannels.has(channelId)) return { synced: 0 };
    activeSyncChannels.add(channelId);
    try {
      const channel = await prisma.connectedChannel.findFirst({
        where: { id: channelId, channelType: "EMAIL", status: "CONNECTED" },
        include: { emailMailbox: true },
      });
      if (!channel || !channel.emailMailbox || !channel.emailMailbox.receiveEnabled) {
        return { synced: 0 };
      }

      // Respect active subscription & Email entitlement in background sync worker (preserve historical data)
      try {
        await entitlementService.requireFeature(channel.customerId, "channels.email");
      } catch {
        return { synced: 0 };
      }

      const mailbox = channel.emailMailbox;
      await prisma.emailMailboxState.update({
        where: { id: mailbox.id },
        data: { lastSyncAttemptAt: new Date() },
      });

      let synced = 0;

      if (mailbox.provider === "GMAIL") {
        const accessToken = await this.refreshOAuthTokenIfNeeded(channel, mailbox);
        let messageIds: string[] = [];
        let latestHistoryId = mailbox.historyId;

        if (mailbox.historyId) {
          const histRes = await fetch(
            `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(mailbox.historyId)}&historyTypes=messageAdded`,
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          if (histRes.ok) {
            const histJson = (await histRes.json()) as {
              historyId?: string;
              history?: Array<{ messagesAdded?: Array<{ message?: { id?: string } }> }>;
            };
            latestHistoryId = histJson.historyId || latestHistoryId;
            for (const h of histJson.history || []) {
              for (const added of h.messagesAdded || []) {
                if (added.message?.id) messageIds.push(added.message.id);
              }
            }
          }
        }

        if (messageIds.length === 0 && !mailbox.lastSuccessfulSyncAt) {
          const listRes = await fetch(
            "https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=15&q=in:inbox",
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          if (listRes.ok) {
            const listJson = (await listRes.json()) as { messages?: Array<{ id: string }> };
            messageIds = (listJson.messages || []).map((m) => m.id);
          }
        }

        for (const msgId of [...new Set(messageIds)].slice(0, 25)) {
          const msgRes = await fetch(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}?format=full`,
            { headers: { Authorization: `Bearer ${accessToken}` } },
          );
          if (!msgRes.ok) continue;
          const msg = (await msgRes.json()) as any;
          const headers = new Map<string, string>();
          for (const h of msg.payload?.headers || []) {
            if (h.name && h.value) headers.set(String(h.name).toLowerCase(), String(h.value));
          }
          const from = parseAddressHeader(headers.get("from"));
          const parts = extractGmailParts(msg.payload);
          const res = await this.ingestInboundEmail(channel, mailbox, {
            providerMessageId: `gmail:${msg.id}`,
            providerThreadId: msg.threadId ? `gmail_thread:${msg.threadId}` : undefined,
            rfcMessageId: headers.get("message-id"),
            inReplyTo: headers.get("in-reply-to"),
            referencesHeader: headers.get("references"),
            fromAddress: from.address,
            fromName: from.name,
            toAddresses: parseAddressList(headers.get("to")),
            ccAddresses: parseAddressList(headers.get("cc")),
            subject: headers.get("subject") || "(No Subject)",
            htmlBody: parts.htmlBody,
            textBody: parts.textBody || msg.snippet,
            receivedAt: msg.internalDate ? new Date(Number(msg.internalDate)) : new Date(),
            attachments: parts.attachments,
          });
          if (!res.deduplicated) synced++;
        }

        await prisma.emailMailboxState.update({
          where: { id: mailbox.id },
          data: {
            historyId: latestHistoryId,
            lastSuccessfulSyncAt: new Date(),
            lastSyncError: null,
          },
        });
      } else if (mailbox.provider === "MICROSOFT") {
        const accessToken = await this.refreshOAuthTokenIfNeeded(channel, mailbox);
        const url =
          mailbox.deltaLink ||
          "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$top=15&$select=id,conversationId,internetMessageId,subject,body,bodyPreview,from,toRecipients,ccRecipients,receivedDateTime";
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (res.ok) {
          const json = (await res.json()) as {
            value?: Array<any>;
            "@odata.deltaLink"?: string;
          };
          for (const m of json.value || []) {
            const fromEmail = normalizeEmailAddress(m.from?.emailAddress?.address || "");
            if (!fromEmail) continue;
            const resIngest = await this.ingestInboundEmail(channel, mailbox, {
              providerMessageId: `ms:${m.id}`,
              providerThreadId: m.conversationId ? `ms_thread:${m.conversationId}` : undefined,
              rfcMessageId: m.internetMessageId,
              fromAddress: fromEmail,
              fromName: m.from?.emailAddress?.name,
              toAddresses: (m.toRecipients || []).map((r: any) => normalizeEmailAddress(r.emailAddress?.address || "")),
              ccAddresses: (m.ccRecipients || []).map((r: any) => normalizeEmailAddress(r.emailAddress?.address || "")),
              subject: m.subject || "(No Subject)",
              htmlBody: m.body?.contentType === "html" ? m.body?.content : undefined,
              textBody: m.body?.contentType === "text" ? m.body?.content : m.bodyPreview,
              receivedAt: m.receivedDateTime ? new Date(m.receivedDateTime) : new Date(),
            });
            if (!resIngest.deduplicated) synced++;
          }
          await prisma.emailMailboxState.update({
            where: { id: mailbox.id },
            data: {
              deltaLink: json["@odata.deltaLink"] || mailbox.deltaLink,
              lastSuccessfulSyncAt: new Date(),
              lastSyncError: null,
            },
          });
        }
      } else if (mailbox.provider === "IMAP_SMTP" && channel.encryptedCredentials) {
        const creds = JSON.parse(decryptEmailSecret(channel.encryptedCredentials)) as ImapSmtpCredentials;
        const client = new ImapFlow({
          host: creds.imapHost,
          port: creds.imapPort,
          secure: creds.imapEncryption === "SSL_TLS",
          auth: { user: creds.username, pass: creds.password },
          logger: false,
        });
        try {
          await client.connect();
          const lock = await client.getMailboxLock(mailbox.syncFolder || "INBOX");
          try {
            const startUid = mailbox.imapLastUid ? Number(mailbox.imapLastUid) + 1 : 1;
            const total = client.mailbox && typeof client.mailbox !== "boolean" ? client.mailbox.exists : 0;
            if (total > 0) {
              const range = mailbox.imapLastUid ? `${startUid}:*` : `${Math.max(1, total - 14)}:*`;
              let maxUid = Number(mailbox.imapLastUid || 0);
              for await (const msg of client.fetch(range, { uid: true, source: true }, { uid: Boolean(mailbox.imapLastUid) })) {
                if (msg.uid > maxUid) maxUid = msg.uid;
                if (!msg.source) continue;
                const parsed = await simpleParser(msg.source);
                const fromVal = parsed.from?.value?.[0];
                if (!fromVal?.address) continue;
                const toVals = Array.isArray(parsed.to)
                  ? parsed.to.flatMap((t) => t.value.map((v) => v.address || ""))
                  : parsed.to?.value.map((v) => v.address || "") || [];
                const ccVals = Array.isArray(parsed.cc)
                  ? parsed.cc.flatMap((c) => c.value.map((v) => v.address || ""))
                  : parsed.cc?.value.map((v) => v.address || "") || [];
                const resIngest = await this.ingestInboundEmail(channel, mailbox, {
                  providerMessageId: `imap:${channel.id}:${msg.uid}`,
                  rfcMessageId: parsed.messageId,
                  inReplyTo: typeof parsed.inReplyTo === "string" ? parsed.inReplyTo : undefined,
                  referencesHeader: Array.isArray(parsed.references) ? parsed.references.join(" ") : parsed.references,
                  fromAddress: fromVal.address,
                  fromName: fromVal.name,
                  toAddresses: toVals.filter(Boolean).map(normalizeEmailAddress),
                  ccAddresses: ccVals.filter(Boolean).map(normalizeEmailAddress),
                  subject: parsed.subject || "(No Subject)",
                  htmlBody: typeof parsed.html === "string" ? parsed.html : undefined,
                  textBody: parsed.text || undefined,
                  receivedAt: parsed.date || new Date(),
                  attachments: (parsed.attachments || []).map((a) => ({
                    name: a.filename || "attachment",
                    contentType: a.contentType || "application/octet-stream",
                    sizeBytes: a.size || 0,
                  })),
                });
                if (!resIngest.deduplicated) synced++;
              }
              await prisma.emailMailboxState.update({
                where: { id: mailbox.id },
                data: {
                  imapLastUid: BigInt(maxUid),
                  lastSuccessfulSyncAt: new Date(),
                  lastSyncError: null,
                },
              });
            }
          } finally {
            lock.release();
          }
          await client.logout();
        } catch (err: any) {
          await client.logout().catch(() => {});
          throw err;
        }
      }

      await prisma.connectedChannel.update({
        where: { id: channel.id },
        data: { lastSyncAt: new Date(), webhookStatus: "HEALTHY", lastError: null },
      });

      return { synced };
    } catch (err: any) {
      logger.error({ event: "email_mailbox_sync_error", channelId, error: err?.message || "Unknown" });
      await prisma.emailMailboxState
        .updateMany({
          where: { channelId },
          data: { lastSyncError: String(err?.message || "Sync failed").slice(0, 300) },
        })
        .catch(() => {});
      return { synced: 0 };
    } finally {
      activeSyncChannels.delete(channelId);
    }
  },

  startEmailSyncWorker() {
    if (syncTimer) return;
    syncTimer = setInterval(async () => {
      try {
        const mailboxes = await prisma.emailMailboxState.findMany({
          where: {
            receiveEnabled: true,
            channel: { status: "CONNECTED" },
          },
          select: { channelId: true },
          take: 25,
        });
        for (const m of mailboxes) {
          await this.syncMailboxById(m.channelId);
        }
      } catch (err: any) {
        logger.error({ event: "email_sync_worker_tick_error", error: err?.message });
      }
    }, 60_000);
    logger.info("Email mailbox incremental sync worker started");
  },

  stopEmailSyncWorker() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
  },
};
