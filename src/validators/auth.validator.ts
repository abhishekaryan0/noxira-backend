import { z } from "zod";

export const loginValidator = z.object({
  email: z.string().trim().min(1, "Email or mobile number is required").max(120),
  password: z.string().min(1, "Password is required").max(128),
  captchaId: z.string().uuid("Invalid CAPTCHA challenge ID"),
  captchaCode: z.string().trim().min(4, "Security code is required").max(12),
  rememberMe: z.boolean().optional().default(true),
});

export const forgotPasswordValidator = z.object({
  email: z.string().trim().email("Valid email address is required"),
});

export const resetPasswordValidator = z.object({
  token: z.string().min(16, "Invalid reset token"),
  newPassword: z.string().min(8, "Password must be at least 8 characters").max(128),
});
