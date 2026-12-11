import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import http from "http";
import { AddressInfo } from "net";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { prisma } from "../src/config/prisma.js";

function signBody(rawBody: string, secret: string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}

async function requestHttp(
  baseUrl: string,
  method: "GET" | "POST",
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body,
  });
  return { status: res.status, text: await res.text() };
}

test("Meta WhatsApp webhook GET & POST verification and inbox integration", async () => {
  const prevVerifyToken = env.META_WHATSAPP_VERIFY_TOKEN;
  const prevAppSecret = env.META_APP_SECRET;
  (env as any).META_WHATSAPP_VERIFY_TOKEN = "noxira_meta_webhook_2026_secure";
  (env as any).META_APP_SECRET = "test_meta_app_secret_123456";

  const app = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Look up an existing customer profile for multi-account / inbox persistence test
  const customer = await prisma.customerProfile.findFirst({ select: { id: true } });
  const testPhoneId1 = `test_wa_pnid_1_${Date.now()}`;
  const testPhoneId2 = `test_wa_pnid_2_${Date.now()}`;
  const createdChannelIds: string[] = [];
  const createdConversationIds: string[] = [];
  const createdEventIds: string[] = [];

  try {
    // 1. GET valid verification
    const validGet = await requestHttp(
      baseUrl,
      "GET",
      "/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=noxira_meta_webhook_2026_secure&hub.challenge=test_challenge_123",
    );
    assert.equal(validGet.status, 200);
    assert.equal(validGet.text, "test_challenge_123");

    // 2. GET API-prefixed alias verification
    const validAliasGet = await requestHttp(
      baseUrl,
      "GET",
      "/api/v1/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=noxira_meta_webhook_2026_secure&hub.challenge=alias_ok",
    );
    assert.equal(validAliasGet.status, 200);
    assert.equal(validAliasGet.text, "alias_ok");

    // 3. GET invalid token -> 403
    const invalidGet = await requestHttp(
      baseUrl,
      "GET",
      "/webhooks/meta/whatsapp?hub.mode=subscribe&hub.verify_token=wrong_token&hub.challenge=test_challenge_123",
    );
    assert.equal(invalidGet.status, 403);

    // 4. POST invalid signature -> 403
    const unknownPayload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba_unknown",
          changes: [
            {
              field: "messages",
              value: {
                messaging_product: "whatsapp",
                metadata: { phone_number_id: "unknown_pnid_999" },
              },
            },
          ],
        },
      ],
    });
    const invalidSigPost = await requestHttp(baseUrl, "POST", "/webhooks/meta/whatsapp", unknownPayload, {
      "X-Hub-Signature-256": "sha256=deadbeef",
    });
    assert.equal(invalidSigPost.status, 403);

    // 5. POST unknown WhatsApp number with valid signature -> 200 & unknownAccounts=1
    const validUnknownPost = await requestHttp(baseUrl, "POST", "/webhooks/meta/whatsapp", unknownPayload, {
      "X-Hub-Signature-256": signBody(unknownPayload, env.META_APP_SECRET),
    });
    assert.equal(validUnknownPost.status, 200);
    const unknownJson = JSON.parse(validUnknownPost.text);
    assert.equal(unknownJson.unknownAccounts, 1);

    if (customer) {
      // Create two connected WhatsApp channels to verify multi-account routing
      const ch1 = await prisma.connectedChannel.create({
        data: {
          customerId: customer.id,
          channelType: "WHATSAPP",
          name: "Test WA Support",
          identifier: testPhoneId1,
          connectionIdentifier: testPhoneId1,
          status: "CONNECTED",
        },
      });
      const ch2 = await prisma.connectedChannel.create({
        data: {
          customerId: customer.id,
          channelType: "WHATSAPP",
          name: "Test WA Sales",
          identifier: testPhoneId2,
          connectionIdentifier: testPhoneId2,
          status: "CONNECTED",
        },
      });
      createdChannelIds.push(ch1.id, ch2.id);

      const textMsgId = `wamid.test.text.${Date.now()}`;
      const mediaMsgId = `wamid.test.media.${Date.now()}`;
      createdEventIds.push(`msg:${textMsgId}`, `msg:${mediaMsgId}`);

      const msgPayload = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba_1",
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: { display_phone_number: "919999999991", phone_number_id: testPhoneId1 },
                  contacts: [{ wa_id: "919876543210", profile: { name: "Test User" } }],
                  messages: [
                    {
                      from: "919876543210",
                      id: textMsgId,
                      timestamp: "1733900000",
                      type: "text",
                      text: { body: "Hello from Meta webhook test" },
                    },
                  ],
                },
              },
            ],
          },
          {
            id: "waba_2",
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: { display_phone_number: "919999999992", phone_number_id: testPhoneId2 },
                  contacts: [{ wa_id: "919876543211", profile: { name: "Media User" } }],
                  messages: [
                    {
                      from: "919876543211",
                      id: mediaMsgId,
                      timestamp: "1733900001",
                      type: "image",
                      image: { id: "media_123", mime_type: "image/jpeg", caption: "Order receipt" },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

      const msgRes = await requestHttp(baseUrl, "POST", "/webhooks/meta/whatsapp", msgPayload, {
        "X-Hub-Signature-256": signBody(msgPayload, env.META_APP_SECRET),
      });
      assert.equal(msgRes.status, 200);
      const msgJson = JSON.parse(msgRes.text);
      assert.equal(msgJson.messagesProcessed, 2);

      // Duplicate webhook event -> deduplicated
      const dupRes = await requestHttp(baseUrl, "POST", "/webhooks/meta/whatsapp", msgPayload, {
        "X-Hub-Signature-256": signBody(msgPayload, env.META_APP_SECRET),
      });
      assert.equal(dupRes.status, 200);
      const dupJson = JSON.parse(dupRes.text);
      assert.equal(dupJson.messagesDeduplicated, 2);
      assert.equal(dupJson.messagesProcessed, 0);

      // Verify messages landed in separate channel conversations
      const stored1 = await prisma.chatMessage.findUnique({
        where: { providerMessageId: textMsgId },
        include: { conversation: true },
      });
      const stored2 = await prisma.chatMessage.findUnique({
        where: { providerMessageId: mediaMsgId },
        include: { conversation: true },
      });
      assert.ok(stored1);
      assert.ok(stored2);
      assert.equal(stored1.conversation.channelId, ch1.id);
      assert.equal(stored2.conversation.channelId, ch2.id);
      assert.equal(stored2.content, "[Image] Order receipt");
      createdConversationIds.push(stored1.conversationId, stored2.conversationId);

      // Status updates: delivered -> read -> failed
      const stDeliveredKey = `status:${textMsgId}:DELIVERED:1733900010`;
      const stReadKey = `status:${textMsgId}:READ:1733900020`;
      const stFailedKey = `status:${mediaMsgId}:FAILED:1733900030`;
      createdEventIds.push(stDeliveredKey, stReadKey, stFailedKey);

      const statusPayload = JSON.stringify({
        object: "whatsapp_business_account",
        entry: [
          {
            id: "waba_1",
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: { phone_number_id: testPhoneId1 },
                  statuses: [
                    { id: textMsgId, status: "delivered", timestamp: "1733900010", recipient_id: "919876543210" },
                    { id: textMsgId, status: "read", timestamp: "1733900020", recipient_id: "919876543210" },
                  ],
                },
              },
            ],
          },
          {
            id: "waba_2",
            changes: [
              {
                field: "messages",
                value: {
                  messaging_product: "whatsapp",
                  metadata: { phone_number_id: testPhoneId2 },
                  statuses: [
                    {
                      id: mediaMsgId,
                      status: "failed",
                      timestamp: "1733900030",
                      recipient_id: "919876543211",
                      errors: [{ code: 131047, title: "Re-engagement message" }],
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

      const statusRes = await requestHttp(baseUrl, "POST", "/webhooks/meta/whatsapp", statusPayload, {
        "X-Hub-Signature-256": signBody(statusPayload, env.META_APP_SECRET),
      });
      assert.equal(statusRes.status, 200);
      const statusJson = JSON.parse(statusRes.text);
      assert.equal(statusJson.statusesProcessed, 3);

      const updated1 = await prisma.chatMessage.findUnique({ where: { id: stored1.id } });
      const updated2 = await prisma.chatMessage.findUnique({ where: { id: stored2.id } });
      assert.equal(updated1?.status, "READ");
      assert.equal(updated2?.status, "FAILED");
      assert.equal(updated2?.errorReason, "Re-engagement message");
    }
  } finally {
    if (createdEventIds.length) {
      await prisma.webhookEvent.deleteMany({ where: { eventId: { in: createdEventIds } } }).catch(() => {});
    }
    if (createdConversationIds.length) {
      await prisma.conversation.deleteMany({ where: { id: { in: createdConversationIds } } }).catch(() => {});
    }
    if (createdChannelIds.length) {
      await prisma.connectedChannel.deleteMany({ where: { id: { in: createdChannelIds } } }).catch(() => {});
    }
    (env as any).META_WHATSAPP_VERIFY_TOKEN = prevVerifyToken;
    (env as any).META_APP_SECRET = prevAppSecret;
    server.close();
  }
});
