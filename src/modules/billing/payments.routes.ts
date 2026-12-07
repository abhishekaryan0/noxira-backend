import { Router } from "express";
import { requireAuth } from "../../middleware/auth.middleware.js";
import { requirePermissions } from "../../middleware/rbac.middleware.js";
import { paymentsController } from "./payments.controller.js";

export const paymentsRouter = Router();

paymentsRouter.post("/webhook", paymentsController.handleWebhook);
paymentsRouter.post("/quote", requireAuth, requirePermissions("billing.view"), paymentsController.getQuote);
paymentsRouter.post("/create-order", requireAuth, requirePermissions("billing.manage"), paymentsController.createOrder);
paymentsRouter.post("/verify", requireAuth, requirePermissions("billing.manage"), paymentsController.verifyPayment);
