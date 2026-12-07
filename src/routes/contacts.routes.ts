import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requirePermissions } from "../middleware/rbac.middleware.js";
import { contactsController } from "../controllers/contacts.controller.js";

const router = Router();
router.use(requireAuth);

router.get("/groups", requirePermissions("contacts.view"), contactsController.listGroups);
router.post("/groups", requirePermissions("contacts.manage"), contactsController.createGroup);
router.delete("/groups/:id", requirePermissions("contacts.manage"), contactsController.deleteGroup);

router.get("/", requirePermissions("contacts.view"), contactsController.list);
router.post("/", requirePermissions("contacts.manage"), contactsController.create);
router.post("/bulk", requirePermissions("contacts.manage"), contactsController.bulkImport);
router.patch("/:id", requirePermissions("contacts.manage"), contactsController.update);
router.delete("/:id", requirePermissions("contacts.manage"), contactsController.remove);

export default router;
