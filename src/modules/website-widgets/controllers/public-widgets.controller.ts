import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { ApiError } from "../../../utils/api-error.js";
import { sendSuccess } from "../../../utils/api-response.js";
import { realtimeBus } from "../../../utils/realtime-bus.js";
import { widgetConfigService } from "../services/widget-config.service.js";
import { widgetMessageService } from "../services/widget-message.service.js";
import { widgetSessionService } from "../services/widget-session.service.js";
import { publicMessageSchema, publicVisitorSchema } from "../validators/widget.validators.js";

const attachmentUploadSchema = z.object({
  fileName: z.string().min(1).max(120),
  mimeType: z.string().min(3).max(100),
  contentBase64: z.string().min(4).max(7_500_000),
});

export const publicWidgetsController = {
  async getConfig(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await widgetConfigService.getPublicConfig(String(req.params.publicKey), req);
      return sendSuccess(res, data, "Widget config retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async bootstrap(req: Request, res: Response, next: NextFunction) {
    try {
      const data = await widgetSessionService.bootstrap(String(req.params.publicKey), req, {
        visitorToken:
          typeof req.body?.visitorToken === "string"
            ? req.body.visitorToken
            : req.get("x-widget-visitor") || undefined,
        sessionToken:
          typeof req.body?.sessionToken === "string"
            ? req.body.sessionToken
            : req.get("x-widget-session") || undefined,
        identityToken:
          typeof req.body?.identityToken === "string" ? req.body.identityToken : undefined,
        pageUrl: typeof req.body?.pageUrl === "string" ? req.body.pageUrl : undefined,
        referrerUrl: typeof req.body?.referrerUrl === "string" ? req.body.referrerUrl : undefined,
      });
      return sendSuccess(res, data, "Widget bootstrapped");
    } catch (err) {
      return next(err);
    }
  },

  async createSession(req: Request, res: Response, next: NextFunction) {
    return this.bootstrap(req, res, next);
  },

  async upsertVisitor(req: Request, res: Response, next: NextFunction) {
    try {
      const session = await widgetSessionService.requireValidSession(String(req.params.publicKey), req);
      const parsed = publicVisitorSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid visitor details", parsed.error.flatten()));
      }
      const data = await widgetSessionService.updateVisitorProfile(session, parsed.data);
      return sendSuccess(res, data, "Visitor profile saved");
    } catch (err) {
      return next(err);
    }
  },

  async getConversations(req: Request, res: Response, next: NextFunction) {
    try {
      const session = await widgetSessionService.requireValidSession(String(req.params.publicKey), req);
      const data = await widgetMessageService.getConversationMessages(session);
      return sendSuccess(res, data, "Conversation retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async getMessages(req: Request, res: Response, next: NextFunction) {
    try {
      const session = await widgetSessionService.requireValidSession(String(req.params.publicKey), req);
      const data = await widgetMessageService.getConversationMessages(session);
      return sendSuccess(res, data, "Messages retrieved");
    } catch (err) {
      return next(err);
    }
  },

  async sendMessage(req: Request, res: Response, next: NextFunction) {
    try {
      const session = await widgetSessionService.requireValidSession(String(req.params.publicKey), req);
      const parsed = publicMessageSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid message", parsed.error.flatten()));
      }
      const data = await widgetMessageService.sendVisitorMessage(session, parsed.data);
      return sendSuccess(res, data, "Message sent", 201);
    } catch (err) {
      return next(err);
    }
  },

  async uploadAttachment(req: Request, res: Response, next: NextFunction) {
    try {
      const session = await widgetSessionService.requireValidSession(String(req.params.publicKey), req);
      const parsed = attachmentUploadSchema.safeParse(req.body);
      if (!parsed.success) {
        return next(ApiError.badRequest("Invalid attachment payload", parsed.error.flatten()));
      }
      const buffer = Buffer.from(parsed.data.contentBase64, "base64");
      const data = await widgetMessageService.saveAttachment(session, {
        originalname: parsed.data.fileName,
        mimetype: parsed.data.mimeType,
        size: buffer.length,
        buffer,
      });
      return sendSuccess(res, data, "Attachment uploaded", 201);
    } catch (err) {
      return next(err);
    }
  },

  async downloadAttachment(req: Request, res: Response, next: NextFunction) {
    try {
      const session = await widgetSessionService.requireValidSession(String(req.params.publicKey), req);
      const { record, fullPath } = await widgetMessageService.getAttachmentFile(
        String(req.params.publicKey),
        String(req.params.fileId),
        session,
      );
      res.setHeader("Content-Type", record.mimeType);
      res.setHeader("Content-Disposition", `inline; filename="${record.fileName}"`);
      return res.sendFile(fullPath);
    } catch (err) {
      return next(err);
    }
  },

  async streamEvents(req: Request, res: Response, next: NextFunction) {
    try {
      const session = await widgetSessionService.requireValidSession(String(req.params.publicKey), req);

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      const heartbeat = setInterval(() => {
        res.write(`: ping\n\n`);
      }, 25000);

      const unsubscribe = realtimeBus.subscribeWidgetSession(session.id, (evt) => {
        res.write(`event: ${evt.event}\ndata: ${JSON.stringify(evt.payload)}\n\n`);
      });

      req.on("close", () => {
        clearInterval(heartbeat);
        unsubscribe();
        res.end();
      });
    } catch (err) {
      return next(err);
    }
  },
};
