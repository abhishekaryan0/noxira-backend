import { Router } from "express";
import { requireAuth, resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { requireAnyPermission, requirePermissions } from "../middleware/rbac.middleware.js";
import { requireFeature } from "../middleware/entitlement.middleware.js";
import { inboxController } from "../controllers/inbox.controller.js";
import { realtimeBus } from "../utils/realtime-bus.js";

const router = Router();
router.use(requireAuth);

router.get("/inbox/events", (req, res) => {
  const customerId = resolveTenantCustomerId(
    req,
    typeof req.query.customerId === "string" ? req.query.customerId : undefined,
  );
  if (!customerId) {
    return res.status(400).json({ success: false, error: "Customer context required" });
  }
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  const heartbeat = setInterval(() => {
    res.write(`: ping\n\n`);
  }, 25000);

  const unsubscribe = realtimeBus.subscribeInbox(customerId, (evt) => {
    res.write(`event: ${evt.event}\ndata: ${JSON.stringify(evt.payload)}\n\n`);
  });

  req.on("close", () => {
    clearInterval(heartbeat);
    unsubscribe();
    res.end();
  });
});

router.get("/conversations", inboxController.listConversations);
router.get("/conversations/:id/details", inboxController.getConversationDetails);
router.get("/conversations/:id/messages", inboxController.getMessages);
router.post("/conversations/:id/read", inboxController.markAsRead);
router.post("/conversations/:id/messages", requireFeature("inbox.enabled"), inboxController.sendMessage);
router.post("/conversations/:id/messages/:messageId/retry", requireFeature("inbox.enabled"), inboxController.retryMessage);
router.patch("/conversations/:id/status", requirePermissions("inbox.resolve"), inboxController.updateStatus);
router.patch("/conversations/:id/assign", requirePermissions("inbox.assign"), requireFeature("team.assignment"), inboxController.assignAgent);
router.patch("/conversations/:id/priority", requirePermissions("inbox.assign"), inboxController.updatePriority);
router.patch("/conversations/:id/contact", requirePermissions("inbox.reply"), inboxController.updateContactDetails);
router.patch("/conversations/:id/tags", inboxController.updateTags);
router.post("/conversations/:id/notes", inboxController.addNote);
router.patch("/conversations/:id/notes/:noteId", requirePermissions("inbox.reply"), inboxController.updateNote);
router.delete("/conversations/:id/notes/:noteId", requirePermissions("inbox.reply"), inboxController.deleteNote);

router.get("/saved-replies", inboxController.listSavedReplies);
router.get("/saved-replies/:id", inboxController.getSavedReply);
router.post("/saved-replies", requireAnyPermission("inbox.assign", "organization.manage", "campaigns.manage"), inboxController.createSavedReply);
router.patch("/saved-replies/:id", requireAnyPermission("inbox.assign", "organization.manage", "campaigns.manage"), inboxController.updateSavedReply);
router.delete("/saved-replies/:id", requireAnyPermission("inbox.assign", "organization.manage", "campaigns.manage"), inboxController.deleteSavedReply);

router.get("/teams", inboxController.listTeam);
router.post("/teams", inboxController.addTeamMember);
router.patch("/teams/:id/status", inboxController.updateTeamStatus);

export default router;
