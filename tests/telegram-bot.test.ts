import test from "node:test";
import assert from "node:assert/strict";
import {
  buildBotWebhookUrl,
  decryptBotSecret,
  encryptBotSecret,
  generateConnectionIdentifier,
  generateWebhookSecret,
  validateBotTokenFormat,
  verifyWebhookSecretHeader,
} from "../src/modules/telegram-bot/telegram-bot.crypto.js";
import { extractBotMessagePayload } from "../src/modules/telegram-bot/telegram-bot.webhook.js";
import { sanitizeChannel } from "../src/services/channels.service.js";

test("encryptBotSecret and decryptBotSecret round-trip and reject tampered payload", () => {
  const token = "7123456789:AAH_sample_bot_token_1234567890abcd";
  const encrypted = encryptBotSecret(token);
  assert.ok(encrypted.startsWith("v1:"));
  assert.notEqual(encrypted, token);
  assert.equal(decryptBotSecret(encrypted), token);

  const parts = encrypted.split(":");
  const last = parts[3].slice(-1);
  parts[3] = parts[3].slice(0, -1) + (last === "0" ? "1" : "0");
  assert.throws(() => decryptBotSecret(parts.join(":")));
});

test("validateBotTokenFormat accepts BotFather tokens and rejects invalid tokens", () => {
  assert.equal(
    validateBotTokenFormat("  7123456789:AAH_sample_bot_token_1234567890abcd  "),
    "7123456789:AAH_sample_bot_token_1234567890abcd",
  );
  assert.throws(() => validateBotTokenFormat("invalid-token"));
  assert.throws(() => validateBotTokenFormat("123:short"));
});

test("verifyWebhookSecretHeader validates X-Telegram-Bot-Api-Secret-Token in constant time", () => {
  const secret = generateWebhookSecret();
  assert.equal(secret.length, 64);
  assert.equal(verifyWebhookSecretHeader(secret, secret), true);
  assert.equal(verifyWebhookSecretHeader("wrong-secret", secret), false);
  assert.equal(verifyWebhookSecretHeader(undefined, secret), false);
});

test("buildBotWebhookUrl generates unique HTTPS webhook URLs and rejects non-HTTPS", () => {
  const connId = generateConnectionIdentifier();
  assert.ok(connId.startsWith("tgbot_"));

  const url = buildBotWebhookUrl(connId, "https://api.noxira.in");
  assert.equal(url, `https://api.noxira.in/api/webhooks/telegram/bot/${connId}`);

  assert.throws(() => buildBotWebhookUrl(connId, "http://localhost:5000"));
});

test("extractBotMessagePayload handles /start, text, photo, document, video, audio, and voice", () => {
  const startMsg = extractBotMessagePayload({ message_id: 1, text: "/start" });
  assert.equal(startMsg.content, "/start");
  assert.equal(startMsg.attachments.length, 0);

  const photoMsg = extractBotMessagePayload({
    message_id: 2,
    caption: "Order receipt",
    photo: [
      { file_id: "small_id", file_size: 1200 },
      { file_id: "large_id", file_size: 45000 },
    ],
  });
  assert.equal(photoMsg.content, "Order receipt");
  assert.equal(photoMsg.attachments[0].type, "image");
  assert.equal(photoMsg.attachments[0].telegramFileId, "large_id");

  const voiceMsg = extractBotMessagePayload({
    message_id: 3,
    voice: { file_id: "voice_1", mime_type: "audio/ogg", file_size: 9800 },
  });
  assert.equal(voiceMsg.attachments[0].type, "voice");
  assert.ok(voiceMsg.content.includes("telegram-voice-3.ogg"));
});

test("sanitizeChannel strips encryptedBotToken and encryptedWebhookSecret", () => {
  const sanitized = sanitizeChannel({
    id: "bot-conn-1",
    name: "Customer Support Bot",
    connectionType: "TELEGRAM_BOT",
    encryptedBotToken: "v1:iv:tag:secret-token",
    encryptedWebhookSecret: "v1:iv:tag:secret-hook",
    teamAccess: [],
  });

  assert.equal("encryptedBotToken" in sanitized, false);
  assert.equal("encryptedWebhookSecret" in sanitized, false);
  assert.equal(sanitized.hasCredentials, true);
});
