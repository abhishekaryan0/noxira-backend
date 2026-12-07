import { Router } from "express";
import { brandController } from "./brand.controller.js";
import { requireAuth, requireRoles } from "../../middleware/auth.middleware.js";

export const publicBrandRouter = Router();
publicBrandRouter.get("/", brandController.getPublicBrand);
publicBrandRouter.get("/assets/:storageKey", brandController.serveAsset);

export const adminBrandRouter = Router();
adminBrandRouter.use(requireAuth, requireRoles("SUPER_ADMIN"));
adminBrandRouter.put("/", brandController.updateTextSettings);
adminBrandRouter.post("/upload", brandController.uploadAsset);
adminBrandRouter.post("/remove-background", brandController.removeBackground);
adminBrandRouter.post("/accept-background", brandController.acceptBackground);
adminBrandRouter.delete("/slot/:slot", brandController.clearSlot);
adminBrandRouter.post("/reset", brandController.resetDefaults);
