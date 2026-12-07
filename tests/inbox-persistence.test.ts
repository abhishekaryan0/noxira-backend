import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { prisma } from "../src/config/prisma.js";
import { inboxService } from "../src/services/inbox.service.js";

test("inboxService persists outgoing messages, prevents clientMessageId duplicates, preserves FAILED sends, and retrieves full history", async () => {
  // Find any existing workspace & connected channel (or create ephemeral test records and clean up)
  const customer = await prisma.customerProfile.findFirst({ select: { id: true } });
  if (!customer) return; // Skip cleanly if DB has no seeded workspace

  const channel = await prisma.connectedChannel.create({
    data: {
      customerId: customer.id,
      channelType: "TELEGRAM",
      connectionType: "TELEGRAM_BOT",
      connectionIdentifier: `test_tgbot_${crypto.randomBytes(6).toString("hex")}`,
      name: "Persistence Audit Test Bot",
      identifier: `@audit_test_${Date.now()}_bot`,
      status: "DISCONNECTED",
    },
  });

  const conv = await prisma.conversation.create({
    data: {
      customerId: customer.id,
      channelId: channel.id,
      channelType: "TELEGRAM",
      customerName: "Audit Contact",
      customerIdentifier: "999888777",
      status: "OPEN",
      lastMessage: "Initial",
      unreadCount: 1,
    },
  });

  try {
    // 1. Disconnected Telegram bot should preserve FAILED message with errorReason in PostgreSQL
    const clientMsgId1 = `audit-${crypto.randomUUID()}`;
    const failedMsg = await inboxService.sendMessage(conv.id, customer.id, {
      content: "Hi",
      senderName: "Audit Agent",
      clientMessageId: clientMsgId1,
    });

    assert.equal(failedMsg.status, "FAILED");
    assert.ok(failedMsg.errorReason && failedMsg.errorReason.length > 0);
    assert.equal(failedMsg.conversationId, conv.id);
    assert.equal(failedMsg.customerId, customer.id);
    assert.equal(failedMsg.channelId, channel.id);

    // 2. Non-bot channel (e.g. WHATSAPP) persists SENT and updates conversation preview
    const waChannel = await prisma.connectedChannel.create({
      data: {
        customerId: customer.id,
        channelType: "WHATSAPP",
        connectionType: "DEFAULT",
        name: "Persistence Audit WA",
        identifier: `+9199999${Math.floor(10000 + Math.random() * 89999)}`,
        status: "CONNECTED",
      },
    });
    const waConv = await prisma.conversation.create({
      data: {
        customerId: customer.id,
        channelId: waChannel.id,
        channelType: "WHATSAPP",
        customerName: "WA Audit Contact",
        customerIdentifier: "+919800000001",
        status: "OPEN",
        unreadCount: 2,
      },
    });

    try {
      const clientMsgId2 = `audit-wa-${crypto.randomUUID()}`;
      const sentMsg = await inboxService.sendMessage(waConv.id, customer.id, {
        content: "Hi",
        senderName: "Audit Agent",
        clientMessageId: clientMsgId2,
      });

      assert.equal(sentMsg.status, "SENT");
      assert.equal(sentMsg.content, "Hi");

      // Idempotency: duplicate clientMessageId returns same row
      const dupMsg = await inboxService.sendMessage(waConv.id, customer.id, {
        content: "Hi",
        senderName: "Audit Agent",
        clientMessageId: clientMsgId2,
      });
      assert.equal(dupMsg.id, sentMsg.id);

      // Conversation preview updated in DB
      const reloadedConv = await prisma.conversation.findUnique({ where: { id: waConv.id } });
      assert.equal(reloadedConv?.lastMessage, "Hi");
      assert.equal(reloadedConv?.lastMessageSender, "AGENT");
      assert.equal(reloadedConv?.unreadCount, 0);

      // History API returns persisted message
      const history = await inboxService.listConversationMessages(waConv.id, customer.id, { page: 1, limit: 50 });
      assert.equal(history.items.length, 1);
      assert.equal(history.items[0].id, sentMsg.id);
      assert.equal(history.items[0].content, "Hi");
    } finally {
      await prisma.conversation.delete({ where: { id: waConv.id } }).catch(() => undefined);
      await prisma.connectedChannel.delete({ where: { id: waChannel.id } }).catch(() => undefined);
    }

    // History API also returns FAILED messages so nothing disappears on refresh
    const failedHistory = await inboxService.listConversationMessages(conv.id, customer.id, { page: 1, limit: 50 });
    assert.equal(failedHistory.items.length, 1);
    assert.equal(failedHistory.items[0].status, "FAILED");
  } finally {
    await prisma.conversation.delete({ where: { id: conv.id } }).catch(() => undefined);
    await prisma.connectedChannel.delete({ where: { id: channel.id } }).catch(() => undefined);
  }
});
