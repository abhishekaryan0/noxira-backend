import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { bootstrapController } from "../controllers/bootstrap.controller.js";

const router = Router();
router.get("/", requireAuth, bootstrapController.getBootstrap);

export default router;
