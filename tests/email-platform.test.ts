import test from "node:test";
import assert from "node:assert/strict";
import {
  createSignedOAuthState,
  createUnsubscribeToken,
  decryptEmailSecret,
  encryptEmailSecret,
  isValidEmailAddress,
  normalizeEmailAddress,
  sanitizeEmailHtml,
  verifySignedOAuthState,
  verifyUnsubscribeToken,
} from "../src/modules/email/email.crypto.js";
import { renderEmailMergeVariables } from "../src/modules/email/email-campaign.service.js";

test("email secret encryption roundtrip", () => {
  const secret = "refresh_token_super_secret_12345";
  const encrypted = encryptEmailSecret(secret);
  assert.ok(encrypted.startsWith("v1:"));
  assert.notEqual(encrypted, secret);
  assert.equal(decryptEmailSecret(encrypted), secret);
});

test("OAuth signed state verification & tamper rejection", () => {
  const state = createSignedOAuthState({
    customerId: "11111111-1111-4111-8111-111111111111",
    userId: "22222222-2222-4222-8222-222222222222",
    provider: "GMAIL",
    codeVerifier: "verifier-abc",
  });
  const verified = verifySignedOAuthState(state);
  assert.equal(verified.provider, "GMAIL");
  assert.equal(verified.codeVerifier, "verifier-abc");

  const tampered = `${state.slice(0, -3)}xyz`;
  assert.throws(() => verifySignedOAuthState(tampered));
});

test("unsubscribe token roundtrip & tamper rejection", () => {
  const token = createUnsubscribeToken({
    customerId: "11111111-1111-4111-8111-111111111111",
    email: " User@Example.com ",
    broadcastId: "33333333-3333-4333-8333-333333333333",
  });
  const decoded = verifyUnsubscribeToken(token);
  assert.equal(decoded.email, "user@example.com");
  assert.equal(decoded.broadcastId, "33333333-3333-4333-8333-333333333333");

  assert.throws(() => verifyUnsubscribeToken(`${token}tampered`));
});

test("sanitizeEmailHtml removes unsafe scripts and event handlers", () => {
  const dirty = `<div onclick="alert(1)"><script>steal()</script><a href="javascript:alert(2)">Bad</a><a href="https://noxira.in">Good</a></div>`;
  const clean = sanitizeEmailHtml(dirty);
  assert.equal(clean.includes("<script"), false);
  assert.equal(clean.includes("onclick"), false);
  assert.equal(clean.includes("javascript:"), false);
  assert.equal(clean.includes("https://noxira.in"), true);
});

test("renderEmailMergeVariables handles fallbacks and values", () => {
  const tpl = "Hi {{first_name|there}}, welcome to {{company_name|Noxira}}! ({{missing_var}})";
  const rendered1 = renderEmailMergeVariables(tpl, { first_name: "Aarav", company_name: "Acme Corp" });
  assert.equal(rendered1, "Hi Aarav, welcome to Acme Corp! ()");

  const rendered2 = renderEmailMergeVariables(tpl, { first_name: "", company_name: null });
  assert.equal(rendered2, "Hi there, welcome to Noxira! ()");
});

test("email normalization and validation", () => {
  assert.equal(normalizeEmailAddress("  Test@Noxira.IN "), "test@noxira.in");
  assert.equal(isValidEmailAddress("valid.user+tag@company.co"), true);
  assert.equal(isValidEmailAddress("not-an-email"), false);
});
