import { Router } from "express";
import { requireAuth } from "../../../middleware/auth.middleware.js";
import { requirePermissions } from "../../../middleware/rbac.middleware.js";
import { clientWidgetsController } from "../controllers/client-widgets.controller.js";

const router = Router();
router.use(requireAuth, requirePermissions("widgets.manage"));

router.get("/", clientWidgetsController.list);
router.post("/", clientWidgetsController.create);
router.get("/:id", clientWidgetsController.getById);
router.patch("/:id/config", clientWidgetsController.updateConfig);
router.get("/:id/preview", clientWidgetsController.preview);
router.post("/:id/publish", clientWidgetsController.publish);
router.post("/:id/discard", clientWidgetsController.discard);
router.post("/:id/pause", clientWidgetsController.pause);
router.delete("/:id", clientWidgetsController.remove);
router.put("/:id/domains", clientWidgetsController.updateDomains);
router.get("/:id/installation", clientWidgetsController.installation);
router.post("/:id/test", clientWidgetsController.testInstallation);
router.get("/:id/analytics", clientWidgetsController.analytics);

export default router;
