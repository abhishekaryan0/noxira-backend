import { Router } from "express";
import { requireAuth, requireRoles } from "../middleware/auth.middleware.js";
import { switchingController } from "../controllers/switching.controller.js";
import { inboxController } from "../controllers/inbox.controller.js";

const router = Router();

// Public webhook ingress (idempotent)
router.post("/webhooks/dlr/:provider?", switchingController.handleDlrWebhook);
router.post("/webhooks/social/:provider", inboxController.handleSocialWebhook);

// Protected routes
router.use(requireAuth);

router.get("/suppliers", requireRoles("SUPER_ADMIN", "ADMIN"), switchingController.listSuppliers);
router.post("/suppliers", requireRoles("SUPER_ADMIN", "ADMIN"), switchingController.createSupplier);

router.get("/routing-rules", requireRoles("SUPER_ADMIN", "ADMIN"), switchingController.listRoutingRules);
router.post("/routing-rules", requireRoles("SUPER_ADMIN", "ADMIN"), switchingController.createRoutingRule);
router.patch("/routing-rules/:id", requireRoles("SUPER_ADMIN", "ADMIN"), switchingController.updateRoutingRule);
router.delete("/routing-rules/:id", requireRoles("SUPER_ADMIN", "ADMIN"), switchingController.deleteRoutingRule);

router.get("/tickets", switchingController.listTickets);
router.post("/tickets", switchingController.createTicket);
router.post("/tickets/:id/reply", switchingController.replyTicket);

router.get("/admin/audit-logs", requireRoles("SUPER_ADMIN", "ADMIN"), switchingController.getAuditLogs);
router.get("/settings", switchingController.getSettings);
router.put("/settings", requireRoles("SUPER_ADMIN", "ADMIN"), switchingController.updateSetting);

export default router;
