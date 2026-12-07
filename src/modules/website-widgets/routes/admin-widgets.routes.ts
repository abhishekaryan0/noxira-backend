import { Router } from "express";
import { requireAuth, requireRoles } from "../../../middleware/auth.middleware.js";
import { adminWidgetsController } from "../controllers/admin-widgets.controller.js";

const router = Router();
router.use(requireAuth, requireRoles("SUPER_ADMIN", "ADMIN"));

router.get("/", adminWidgetsController.list);
router.get("/settings", adminWidgetsController.getSettings);
router.patch("/settings", adminWidgetsController.updateSettings);
router.post("/:id/pause", adminWidgetsController.togglePolicyPause);
router.get("/:id/events", adminWidgetsController.getSecurityEvents);

export default router;
