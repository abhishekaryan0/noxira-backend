export class ApiError extends Error {
  public readonly statusCode: number;
  public readonly code?: string;
  public readonly details?: unknown;

  constructor(statusCode: number, message: string, details?: unknown, code?: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, ApiError.prototype);
  }

  static badRequest(message: string, details?: unknown, code?: string) {
    return new ApiError(400, message, details, code);
  }

  static unauthorized(message = "Authentication required", code?: string, details?: unknown) {
    return new ApiError(401, message, details, code);
  }

  static forbidden(message = "You do not have permission to perform this action", details?: unknown, code?: string) {
    return new ApiError(403, message, details, code);
  }

  static paymentRequired(message: string, details?: unknown, code = "PAYMENT_REQUIRED") {
    return new ApiError(402, message, details, code);
  }

  static planLimitReached(params: {
    feature: string;
    limit: number | null;
    currentUsage: number;
    requested: number;
    message: string;
  }) {
    return new ApiError(403, params.message, params, "PLAN_LIMIT_REACHED");
  }

  static featureLocked(feature: string, message: string) {
    return new ApiError(403, message, { feature }, "FEATURE_LOCKED");
  }

  static notFound(message = "Resource not found") {
    return new ApiError(404, message);
  }

  static conflict(message: string, code?: string) {
    return new ApiError(409, message, undefined, code);
  }

  static tooManyRequests(message = "Too many requests. Please try again later.", details?: unknown, code?: string) {
    return new ApiError(429, message, details, code);
  }
}
