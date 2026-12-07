import test from "node:test";
import assert from "node:assert/strict";
import {
  TELEGRAM_SESSION_ENCRYPTION_VERSION,
  decryptTelegramSession,
  encryptTelegramSession,
  maskPhoneNumber,
  normalizePhoneNumber,
  parseTelegramError,
} from "../src/modules/telegram/telegram-crypto.js";
import { sanitizeChannel } from "../src/services/channels.service.js";

test("encryptTelegramSession and decryptTelegramSession round-trip with version prefix and unique IVs", () => {
  const session = "1BVtsOHoBu_sample_gramjs_string_session_payload_998877";
  const encryptedA = encryptTelegramSession(session);
  const encryptedB = encryptTelegramSession(session);

  assert.ok(encryptedA.startsWith(`v${TELEGRAM_SESSION_ENCRYPTION_VERSION}:`));
  assert.notEqual(encryptedA, session);
  assert.notEqual(encryptedA, encryptedB);
  assert.equal(decryptTelegramSession(encryptedA), session);
  assert.equal(decryptTelegramSession(encryptedB), session);
});

test("decryptTelegramSession rejects tampered ciphertext", () => {
  const encrypted = encryptTelegramSession("1BVtsOHoBu_valid_session");
  const parts = encrypted.split(":");
  const lastChar = parts[3].slice(-1);
  parts[3] = parts[3].slice(0, -1) + (lastChar === "a" ? "b" : "a");

  assert.throws(() => decryptTelegramSession(parts.join(":")));
});

test("normalizePhoneNumber validates and formats E.164 international phone numbers", () => {
  assert.equal(normalizePhoneNumber("+91 98765-43210"), "+919876543210");
  assert.equal(normalizePhoneNumber("0044 7700 900077"), "+447700900077");
  assert.throws(() => normalizePhoneNumber("9876543210"));
  assert.throws(() => normalizePhoneNumber("+0123456"));
});

test("maskPhoneNumber redacts middle digits", () => {
  const masked = maskPhoneNumber("+919876543210");
  assert.ok(masked.startsWith("+91"));
  assert.ok(masked.endsWith("3210"));
  assert.ok(!masked.includes("987654"));
});

test("parseTelegramError maps MTProto errors cleanly without leaking internal secrets", () => {
  const flood = parseTelegramError({ errorMessage: "FLOOD_WAIT_42" });
  assert.equal(flood.code, "FLOOD_WAIT");
  assert.equal(flood.status, 429);
  assert.equal(flood.retryAfter, 42);

  const twoFa = parseTelegramError({ errorMessage: "SESSION_PASSWORD_NEEDED" });
  assert.equal(twoFa.code, "SESSION_PASSWORD_NEEDED");
  assert.equal(twoFa.status, 200);

  const badCode = parseTelegramError({ errorMessage: "PHONE_CODE_INVALID" });
  assert.equal(badCode.code, "PHONE_CODE_INVALID");
  assert.equal(badCode.status, 400);

  const badPass = parseTelegramError({ errorMessage: "PASSWORD_HASH_INVALID" });
  assert.equal(badPass.code, "PASSWORD_HASH_INVALID");
  assert.equal(badPass.status, 400);

  const revoked = parseTelegramError({ errorMessage: "SESSION_REVOKED" });
  assert.equal(revoked.code, "SESSION_REVOKED");
  assert.equal(revoked.status, 401);
});

test("sanitizeChannel strips encryptedCredentials and encryptedSession from API payloads", () => {
  const sanitized = sanitizeChannel({
    id: "chan-1",
    name: "Personal Telegram",
    encryptedCredentials: "secret-creds",
    encryptedSession: "v1:iv:tag:secret-session",
    teamAccess: [
      {
        teamId: "team-1",
        isDefaultRoutingTeam: true,
        team: { id: "team-1", name: "Sales" },
      },
    ],
  });

  assert.equal("encryptedCredentials" in sanitized, false);
  assert.equal("encryptedSession" in sanitized, false);
  assert.equal(sanitized.hasCredentials, true);
  assert.equal(sanitized.defaultRoutingTeamName, "Sales");
});
