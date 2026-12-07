import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { ApiError } from "../utils/api-error.js";
import { logger } from "../config/logger.js";
import { env } from "../config/env.js";

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (err instanceof ApiError) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.details ? { details: err.details } : {}),
    });
  }

  if (err instanceof ZodError) {
    return res.status(400).json({
      success: false,
      error: err.issues[0]?.message || "Validation error",
      details: err.issues,
    });
  }

  logger.error({ err }, "Unhandled server error");

  return res.status(500).json({
    success: false,
    error: env.NODE_ENV === "production" ? "Internal server error" : (err as Error)?.message || "Internal server error",
  });
}
