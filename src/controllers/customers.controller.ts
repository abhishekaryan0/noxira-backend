import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { customersService } from "../services/customers.service.js";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { sendSuccess } from "../utils/api-response.js";
import { sendPaginated } from "../utils/pagination.js";

const createCustomerSchema = z.object({
  businessName: z.string().min(2).max(100),
  ownerName: z.string().min(2).max(100),
  email: z.string().email(),
  mobile: z.string().min(8).max(20),
  password: z.string().min(6).optional(),
  businessCategory: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  gstin: z.string().optional(),
  dltEntityId: z.string().optional(),
  initialWallet: z.coerce.number().min(0).optional(),
  planKey: z.string().optional(),
  billingInterval: z.enum(["MONTHLY", "ANNUAL", "CUSTOM"]).optional(),
  subscriptionMode: z.enum(["TRIAL", "ACTIVE", "COMPLIMENTARY"]).optional(),
});

export const customersController = {
  async list(req: Request, res: Response, next: NextFunction) {
    try {
      const isAdmin = req.user!.role === "SUPER_ADMIN" || req.user!.role === "ADMIN";
      const result = await customersService.list({
        isAdmin,
        customerId: req.user!.customerId,
        query: req.query as Record<string, unknown>,
      });
      return sendPaginated(res, result.items, result.pagination, "Customers retrieved");
    } catch (err) {
      next(err);
    }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const input = createCustomerSchema.parse(req.body);
      const result = await customersService.create(input);
      return sendSuccess(res, result, "Customer onboarded", 201);
    } catch (err) {
      next(err);
    }
  },

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const targetId = resolveTenantCustomerId(req, String(req.params.id)) || String(req.params.id);
      const customer = await customersService.getById(targetId);
      return sendSuccess(res, customer, "Customer retrieved");
    } catch (err) {
      next(err);
    }
  },

  async updateStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const { status } = z.object({ status: z.enum(["ACTIVE", "SUSPENDED", "PENDING"]) }).parse(req.body);
      const updated = await customersService.updateStatus(String(req.params.id), status);
      return sendSuccess(res, updated, "Customer status updated");
    } catch (err) {
      next(err);
    }
  },

  async adjustWallet(req: Request, res: Response, next: NextFunction) {
    try {
      const { amount, type, description } = z
        .object({
          amount: z.coerce.number().positive(),
          type: z.enum(["credit", "debit"]),
          description: z.string().optional(),
        })
        .parse(req.body);
      const result = await customersService.adjustWallet(String(req.params.id), amount, type, description);
      return sendSuccess(res, result, "Wallet adjusted");
    } catch (err) {
      next(err);
    }
  },

  async listAgencies(req: Request, res: Response, next: NextFunction) {
    try {
      const result = await customersService.listAgencies(req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Agencies retrieved");
    } catch (err) {
      next(err);
    }
  },
};
