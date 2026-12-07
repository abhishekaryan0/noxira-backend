import { Router } from "express";
import { requireAuth, requireRoles } from "../middleware/auth.middleware.js";
import { requireAnyPermission, requirePermissions } from "../middleware/rbac.middleware.js";
import { campaignsController } from "../controllers/campaigns.controller.js";

const router = Router();
router.use(requireAuth);

router.get("/", requirePermissions("campaigns.view"), campaignsController.list);
router.post("/", requirePermissions("campaigns.manage"), campaignsController.create);

router.get("/broadcasts", requirePermissions("campaigns.view"), campaignsController.listBroadcasts);
router.post("/broadcasts", requirePermissions("campaigns.manage"), campaignsController.createBroadcast);
router.post("/broadcasts/:id/pause", requirePermissions("campaigns.manage"), campaignsController.pauseBroadcast);
router.post("/broadcasts/:id/resume", requirePermissions("campaigns.manage"), campaignsController.resumeBroadcast);
router.delete("/broadcasts/:id", requirePermissions("campaigns.manage"), campaignsController.deleteBroadcast);

router.get("/templates", requireAnyPermission("campaigns.view", "inbox.reply"), campaignsController.listTemplates);
router.post("/templates", requirePermissions("campaigns.manage"), campaignsController.createTemplate);
router.patch("/templates/:id/status", requireRoles("SUPER_ADMIN", "ADMIN"), campaignsController.updateTemplateStatus);

router.get("/headers", requirePermissions("campaigns.view"), campaignsController.listHeaders);
router.post("/headers", requirePermissions("campaigns.manage"), campaignsController.createHeader);
router.patch("/headers/:id/status", requireRoles("SUPER_ADMIN", "ADMIN"), campaignsController.updateHeaderStatus);

export default router;
