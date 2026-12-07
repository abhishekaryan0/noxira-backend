import { Router } from "express";
import rateLimit from "express-rate-limit";
import { publicWidgetsController } from "../controllers/public-widgets.controller.js";

const router = Router();

const bootstrapLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Too many widget bootstrap requests. Please wait." },
});

const messageLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: "Message rate limit exceeded. Please slow down." },
});

router.get("/:publicKey/config", bootstrapLimiter, publicWidgetsController.getConfig);
router.post("/:publicKey/bootstrap", bootstrapLimiter, publicWidgetsController.bootstrap);
router.post("/:publicKey/sessions", bootstrapLimiter, publicWidgetsController.createSession);
router.post("/:publicKey/visitors", bootstrapLimiter, publicWidgetsController.upsertVisitor);
router.get("/:publicKey/conversations", publicWidgetsController.getConversations);
router.get("/:publicKey/messages", publicWidgetsController.getMessages);
router.post("/:publicKey/messages", messageLimiter, publicWidgetsController.sendMessage);
router.post("/:publicKey/attachments", messageLimiter, publicWidgetsController.uploadAttachment);
router.get("/:publicKey/attachments/:fileId", publicWidgetsController.downloadAttachment);
router.get("/:publicKey/events", publicWidgetsController.streamEvents);

export default router;
