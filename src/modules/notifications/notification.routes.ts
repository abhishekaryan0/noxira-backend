import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware.js";
import { notificationController } from "./notification.controller.js";

const router = Router();
router.use(requireAuth);

router.get("/", notificationController.list);
router.get("/unread-count", notificationController.unreadCount);
router.get("/events", notificationController.events);
router.patch("/:id/read", notificationController.markRead);
router.post("/mark-all-read", notificationController.markAllRead);

export default router;
