import { Router } from "express";
import { requireAuth, requireRoles } from "../middleware/auth.middleware.js";
import { customersController } from "../controllers/customers.controller.js";

const router = Router();

router.use(requireAuth);

router.get("/", customersController.list);
router.post("/", requireRoles("SUPER_ADMIN", "ADMIN"), customersController.create);
router.get("/agencies", requireRoles("SUPER_ADMIN", "ADMIN"), customersController.listAgencies);
router.get("/:id", customersController.getById);
router.patch("/:id/status", requireRoles("SUPER_ADMIN", "ADMIN"), customersController.updateStatus);
router.post("/:id/wallet-adjust", requireRoles("SUPER_ADMIN", "ADMIN"), customersController.adjustWallet);

export default router;
