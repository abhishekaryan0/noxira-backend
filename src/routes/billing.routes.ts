import { Router } from "express";
import { requireAuth, requireRoles } from "../middleware/auth.middleware.js";
import { requirePermissions } from "../middleware/rbac.middleware.js";
import { billingController } from "../controllers/billing.controller.js";

const router = Router();
router.use(requireAuth);

router.post("/wallet/recharge", requirePermissions("billing.manage"), billingController.recharge);
router.get("/wallet/transactions", requirePermissions("billing.view"), billingController.listTransactions);
router.get("/invoices", requirePermissions("billing.view"), billingController.listInvoices);
router.get("/pricing", requirePermissions("billing.view"), billingController.listPricing);
router.patch("/pricing", requireRoles("SUPER_ADMIN", "ADMIN"), billingController.updatePricing);

export default router;
