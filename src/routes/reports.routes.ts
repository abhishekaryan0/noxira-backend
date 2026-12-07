import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireAnyPermission } from "../middleware/rbac.middleware.js";
import { requireFeature } from "../middleware/entitlement.middleware.js";
import { reportsController } from "../controllers/reports.controller.js";

const router = Router();
router.use(requireAuth, requireAnyPermission("reports.view_organization", "reports.view_team"));

router.get("/overview", requireFeature("analytics.basic"), reportsController.overview);
router.get("/message-activity", requireFeature("analytics.basic"), reportsController.messageActivity);
router.get("/conversations", requireFeature("analytics.basic"), reportsController.conversations);
router.get("/channels", requireFeature("analytics.advanced"), reportsController.channels);
router.get("/campaigns", requireFeature("analytics.advanced"), reportsController.campaigns);
router.get("/agents", requireFeature("analytics.advanced"), reportsController.agents);
router.get("/contacts", requireFeature("analytics.advanced"), reportsController.contacts);

export default router;
