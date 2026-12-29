import test from "node:test";
import assert from "node:assert/strict";
import http from "http";
import crypto from "crypto";
import { AddressInfo } from "net";
import {
  createSignedOAuthState,
  createUnsubscribeToken,
  decryptEmailSecret,
  encryptEmailSecret,
  generatePkcePair,
  htmlToPlainText,
  isValidEmailAddress,
  sanitizeEmailHtml,
  verifySignedOAuthState,
  verifyUnsubscribeToken,
} from "../src/modules/email/email.crypto.js";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";

test("encryptEmailSecret and decryptEmailSecret round-trip and reject tampered ciphertext", () => {
  const secret = JSON.stringify({ accessToken: "ya29.test", refreshToken: "1//test" });
  const encrypted = encryptEmailSecret(secret);
  assert.ok(encrypted.startsWith("v1:"));
  assert.notEqual(encrypted, secret);
  assert.equal(decryptEmailSecret(encrypted), secret);

  const tampered = encrypted.slice(0, -1) + (encrypted.endsWith("0") ? "1" : "0");
  assert.throws(() => decryptEmailSecret(tampered));
});

test("OAuth state signing and PKCE validation reject tampered state", () => {
  const pkce = generatePkcePair();
  assert.ok(pkce.codeVerifier.length >= 32);
  assert.ok(pkce.codeChallenge.length >= 32);

  const state = createSignedOAuthState({
    customerId: "11111111-1111-1111-1111-111111111111",
    userId: "22222222-2222-2222-2222-222222222222",
    provider: "GMAIL",
    codeVerifier: pkce.codeVerifier,
  });

  const verified = verifySignedOAuthState(state);
  assert.equal(verified.provider, "GMAIL");
  assert.equal(verified.codeVerifier, pkce.codeVerifier);

  assert.throws(() => verifySignedOAuthState(state + "x"));
});

test("unsubscribe token signing and email HTML sanitization strip dangerous tags", () => {
  const token = createUnsubscribeToken({
    customerId: "11111111-1111-1111-1111-111111111111",
    email: "User@Example.COM",
    broadcastId: "33333333-3333-3333-3333-333333333333",
  });
  const parsed = verifyUnsubscribeToken(token);
  assert.equal(parsed.email, "user@example.com");
  assert.throws(() => verifyUnsubscribeToken("bad.token"));

  const dirty = `<p onclick="alert(1)">Hello</p><script>steal()</script><a href="javascript:alert(1)">Bad</a><a href="https://noxira.in">Good</a>`;
  const clean = sanitizeEmailHtml(dirty);
  assert.ok(!clean.includes("<script"));
  assert.ok(!clean.includes("onclick"));
  assert.ok(!clean.includes("javascript:"));
  assert.ok(clean.includes("https://noxira.in"));
  assert.equal(htmlToPlainText("<p>Hi<br/>There</p>"), "Hi\nThere");
  assert.equal(isValidEmailAddress("support@noxira.in"), true);
  assert.equal(isValidEmailAddress("not-an-email"), false);
});

test("Email webhook rejects invalid signature when EMAIL_WEBHOOK_SECRET is configured", async () => {
  const prevSecret = env.EMAIL_WEBHOOK_SECRET;
  (env as any).EMAIL_WEBHOOK_SECRET = "email_webhook_test_secret";

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  try {
    const body = JSON.stringify({ type: "email.delivered", data: { to: ["test@example.com"] } });
    const badRes = await fetch(`http://127.0.0.1:${port}/api/v1/webhooks/email/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-noxira-email-signature": "bad" },
      body,
    });
    assert.equal(badRes.status, 403);

    const okBody = JSON.stringify({ type: "ping" });
    const goodSig = crypto.createHmac("sha256", env.EMAIL_WEBHOOK_SECRET).update(okBody, "utf8").digest("hex");
    const okRes = await fetch(`http://127.0.0.1:${port}/api/v1/webhooks/email/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-noxira-email-signature": goodSig },
      body: okBody,
    });
    assert.equal(okRes.status, 200);
  } finally {
    (env as any).EMAIL_WEBHOOK_SECRET = prevSecret;
    server.close();
  }
});
