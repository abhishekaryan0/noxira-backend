import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { BRAND_SLOTS, brandService, type BrandSlot } from "./brand.service.js";
import { sendSuccess } from "../../utils/api-response.js";
import { ApiError } from "../../utils/api-error.js";

const slotEnum = z.enum(BRAND_SLOTS);

const updateTextSchema = z.object({
  applicationName: z.string().min(2).max(60).optional(),
  applicationTagline: z.string().min(2).max(120).optional(),
  supportEmail: z.string().email().max(120).optional(),
});

const uploadSchema = z.object({
  slot: slotEnum,
  fileName: z.string().min(1).max(120),
  mimeType: z.string().min(3).max(100),
  contentBase64: z.string().min(8).max(4_000_000),
});

const removeBgSchema = z.object({
  assetId: z.string().uuid(),
});

const acceptBgSchema = z.object({
  slot: slotEnum,
  processedAssetId: z.string().uuid(),
});

export const brandController = {
  async getPublicBrand(_req: Request, res: Response, next: NextFunction) {
    try {
      const config = await brandService.getPublicBrandConfig();
      res.setHeader("Cache-Control", "public, max-age=15, stale-while-revalidate=30");
      return sendSuccess(res, config);
    } catch (err) {
      return next(err);
    }
  },

  async serveAsset(req: Request, res: Response, next: NextFunction) {
    try {
      const storageKey = String(req.params.storageKey || "");
      const { filePath, mimeType } = await brandService.getAssetFile(storageKey);
      res.setHeader("Content-Type", mimeType);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("X-Content-Type-Options", "nosniff");
      return res.sendFile(filePath);
    } catch (err) {
      return next(err);
    }
  },

  async updateTextSettings(req: Request, res: Response, next: NextFunction) {
    try {
      const parsed = updateTextSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid brand settings payload", parsed.error.flatten()));
      }
      const config = await brandService.updateBrandTextSettings(parsed.data, req.user!.id);
      return sendSuccess(res, config, "Brand settings updated");
    } catch (err) {
      return next(err);
    }
  },

  async uploadAsset(req: Request, res: Response, next: NextFunction) {
    try {
      const parsed = uploadSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid upload payload", parsed.error.flatten()));
      }
      const result = await brandService.uploadBrandAsset(
        parsed.data.slot,
        {
          fileName: parsed.data.fileName,
          mimeType: parsed.data.mimeType,
          contentBase64: parsed.data.contentBase64,
        },
        req.user!.id,
      );
      return sendSuccess(res, result, "Brand logo uploaded", 201);
    } catch (err) {
      return next(err);
    }
  },

  async removeBackground(req: Request, res: Response, next: NextFunction) {
    try {
      const parsed = removeBgSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid background removal request", parsed.error.flatten()));
      }
      const result = await brandService.removeBackground(parsed.data.assetId, req.user!.id);
      return sendSuccess(res, result, "Background removed");
    } catch (err) {
      return next(err);
    }
  },

  async acceptBackground(req: Request, res: Response, next: NextFunction) {
    try {
      const parsed = acceptBgSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid payload", parsed.error.flatten()));
      }
      const config = await brandService.acceptProcessedAsset(
        parsed.data.slot,
        parsed.data.processedAssetId,
        req.user!.id,
      );
      return sendSuccess(res, config, "Transparent logo applied");
    } catch (err) {
      return next(err);
    }
  },

  async clearSlot(req: Request, res: Response, next: NextFunction) {
    try {
      const parsed = slotEnum.safeParse(req.params.slot);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid brand slot"));
      }
      const config = await brandService.clearBrandSlot(parsed.data as BrandSlot, req.user!.id);
      return sendSuccess(res, config, "Logo removed from slot");
    } catch (err) {
      return next(err);
    }
  },

  async resetDefaults(req: Request, res: Response, next: NextFunction) {
    try {
      const config = await brandService.resetToDefaults(req.user!.id);
      return sendSuccess(res, config, "Brand settings reset to default Noxira branding");
    } catch (err) {
      return next(err);
    }
  },
};
