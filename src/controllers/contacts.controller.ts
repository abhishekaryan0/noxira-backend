import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { contactsService } from "../services/contacts.service.js";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { ApiError } from "../utils/api-error.js";
import { sendSuccess } from "../utils/api-response.js";
import { sendPaginated } from "../utils/pagination.js";

const contactInputSchema = z.object({
  name: z.string().min(1).max(100),
  mobile: z.string().min(8).max(20),
  email: z.string().email().optional().or(z.literal("")),
  group: z.string().optional(),
  tags: z.array(z.string()).optional(),
  smsConsent: z.boolean().optional(),
  whatsappConsent: z.boolean().optional(),
  isDnd: z.boolean().optional(),
  customerId: z.string().optional(),
});

export const contactsController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(
        req,
        typeof req.query.customerId === "string" ? req.query.customerId : undefined,
      );
      const result = await contactsService.list(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Contacts retrieved");
    } catch (err) {
      next(err);
    }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const input = contactInputSchema.parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const contact = await contactsService.create(customerId, input);
      return sendSuccess(res, contact, "Contact saved", 201);
    } catch (err) {
      next(err);
    }
  },

  async bulkImport(req: Request, res: Response, next: NextFunction) {
    try {
      const body = z
        .object({
          customerId: z.string().optional(),
          contacts: z.array(contactInputSchema).min(1).max(2000),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, body.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const result = await contactsService.bulkImport(customerId, body.contacts);
      return sendSuccess(res, result, "Contacts imported", 201);
    } catch (err) {
      next(err);
    }
  },

  async update(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const input = contactInputSchema.partial().parse(req.body);
      const updated = await contactsService.update(String(req.params.id), customerId, input);
      return sendSuccess(res, updated, "Contact updated");
    } catch (err) {
      next(err);
    }
  },

  async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await contactsService.remove(String(req.params.id), customerId);
      return sendSuccess(res, result, "Contact deleted");
    } catch (err) {
      next(err);
    }
  },

  async listGroups(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(
        req,
        typeof req.query.customerId === "string" ? req.query.customerId : undefined,
      );
      const groups = await contactsService.listGroups(customerId);
      return sendSuccess(res, groups, "Contact groups retrieved");
    } catch (err) {
      next(err);
    }
  },

  async createGroup(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({ name: z.string().min(1).max(80), description: z.string().optional(), customerId: z.string().optional() })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const group = await contactsService.createGroup(customerId, input);
      return sendSuccess(res, group, "Contact group created", 201);
    } catch (err) {
      next(err);
    }
  },

  async deleteGroup(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await contactsService.deleteGroup(String(req.params.id), customerId);
      return sendSuccess(res, result, "Contact group deleted");
    } catch (err) {
      next(err);
    }
  },
};
