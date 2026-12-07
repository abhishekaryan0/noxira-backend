import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { billingService } from "../services/billing.service.js";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { ApiError } from "../utils/api-error.js";
import { sendSuccess } from "../utils/api-response.js";
import { sendPaginated } from "../utils/pagination.js";

export const billingController = {
  async recharge(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          amount: z.coerce.number().min(100).max(1000000),
          paymentMethod: z.enum(["UPI", "Net Banking", "Credit Card", "Debit Card"]).default("UPI"),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const result = await billingService.rechargeWallet(customerId, input.amount, input.paymentMethod);
      return sendSuccess(res, result, "Wallet recharged", 201);
    } catch (err) {
      next(err);
    }
  },

  async listTransactions(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await billingService.listTransactions(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Transactions retrieved");
    } catch (err) {
      next(err);
    }
  },

  async listInvoices(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await billingService.listInvoices(customerId, req.query as Record<string, unknown>);
      return sendPaginated(res, result.items, result.pagination, "Invoices retrieved");
    } catch (err) {
      next(err);
    }
  },

  async listPricing(_req: Request, res: Response, next: NextFunction) {
    try {
      const items = await billingService.listPricing();
      return sendSuccess(res, items, "Pricing retrieved");
    } catch (err) {
      next(err);
    }
  },

  async updatePricing(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z.object({ type: z.string().min(2), sellingPrice: z.coerce.number().positive() }).parse(req.body);
      const updated = await billingService.updatePricing(input.type, input.sellingPrice);
      return sendSuccess(res, updated, "Pricing updated");
    } catch (err) {
      next(err);
    }
  },
};
