import test from "node:test";
import assert from "node:assert/strict";
import { encryptSecret, decryptSecret, sha256 } from "../src/utils/crypto.js";

test("encryptSecret and decryptSecret round-trip", () => {
  const secret = "meta_waba_token_123456";
  const encrypted = encryptSecret(secret);
  assert.notEqual(encrypted, secret);
  assert.equal(decryptSecret(encrypted), secret);
});

test("sha256 produces deterministic 64-char hex digest", () => {
  const hash1 = sha256("A7B9K2");
  const hash2 = sha256("A7B9K2");
  assert.equal(hash1.length, 64);
  assert.equal(hash1, hash2);
});
