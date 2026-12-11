import { Request, Response, NextFunction } from "express";
import { logger } from "../config/logger.js";
import { metaWhatsappWebhookService, MetaWebhookPayload } from "../services/meta-whatsapp-webhook.service.js";

export const metaWhatsappWebhookController = {
  verify(req: Request, res: Response) {
    const mode = typeof req.query["hub.mode"] === "string" ? req.query["hub.mode"] : undefined;
    const verifyToken =
      typeof req.query["hub.verify_token"] === "string" ? req.query["hub.verify_token"] : undefined;
    const challenge =
      typeof req.query["hub.challenge"] === "string" ? req.query["hub.challenge"] : undefined;

    const result = metaWhatsappWebhookService.verifyWebhookChallenge(mode, verifyToken, challenge);
    if (!result.valid) {
      return res.status(403).type("text/plain").send("Forbidden");
    }

    return res.status(200).type("text/plain").send(result.challenge);
  },

  async receive(req: Request, res: Response, next: NextFunction) {
    try {
      const rawBody = (req as Request & { rawBody?: string }).rawBody;
      const signatureHeader = req.header("x-hub-signature-256") || undefined;

      const sigCheck = metaWhatsappWebhookService.verifyMetaSignature(rawBody, signatureHeader);
      if (!sigCheck.valid) {
        return res.status(403).json({ success: false, error: "Invalid webhook signature" });
      }

      const payload = req.body as MetaWebhookPayload;
      if (!payload || payload.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) {
        logger.warn({
          event: "meta_whatsapp_invalid_payload",
          object: payload?.object || null,
        });
        return res.status(400).json({ success: false, error: "Invalid WhatsApp webhook payload" });
      }

      logger.info({
        event: "meta_whatsapp_webhook_received",
        entryCount: payload.entry.length,
      });

      const summary = await metaWhatsappWebhookService.processWebhookPayload(payload);
      return res.status(200).json({ success: true, ...summary });
    } catch (err) {
      logger.error({
        event: "meta_whatsapp_webhook_failed",
        error: err instanceof Error ? err.message : "Unknown error",
      });
      next(err);
    }
  },
};
