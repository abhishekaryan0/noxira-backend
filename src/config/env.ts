import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(5000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  FRONTEND_URL: z.string().url().optional(),
  COOKIE_DOMAIN: z.string().optional(),
  JWT_ACCESS_SECRET: z.string().min(16, "JWT_ACCESS_SECRET must be at least 16 chars"),
  JWT_REFRESH_SECRET: z.string().min(16, "JWT_REFRESH_SECRET must be at least 16 chars"),
  COOKIE_SECRET: z.string().min(16).default("smsunmukt_cookie_secret_key_2026"),
  CREDENTIALS_ENCRYPTION_KEY: z.string().min(16).default("smsunmukt_aes256_credentials_key!"),
  ACCESS_TOKEN_EXPIRES_IN: z.string().default("15m"),
  REFRESH_TOKEN_EXPIRES_IN: z.string().default("7d"),
  ADMIN_EMAIL: z.string().email().default("admin@noxira.in"),
  ADMIN_PASSWORD: z.string().min(6).default("Admin@2026"),
  ADMIN_NAME: z.string().default("Super Administrator"),
  REMOVE_BG_API_KEY: z.string().optional(),
  RAZORPAY_KEY_ID: z.string().optional().default(""),
  RAZORPAY_KEY_SECRET: z.string().optional().default(""),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional().default(""),
  RAZORPAY_ENVIRONMENT: z.enum(["test", "live"]).default("test"),
  TELEGRAM_API_ID: z.string().optional().default(""),
  TELEGRAM_API_HASH: z.string().optional().default(""),
  TELEGRAM_SESSION_ENCRYPTION_KEY: z.string().optional().default(""),
  TELEGRAM_BOT_ENCRYPTION_KEY: z.string().optional().default(""),
  PUBLIC_API_URL: z.string().optional().default(""),
  META_WHATSAPP_VERIFY_TOKEN: z.string().optional().default(""),
  META_APP_SECRET: z.string().optional().default(""),
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional().default(""),
  GOOGLE_OAUTH_REDIRECT_URI: z.string().optional().default(""),
  MICROSOFT_OAUTH_CLIENT_ID: z.string().optional().default(""),
  MICROSOFT_OAUTH_CLIENT_SECRET: z.string().optional().default(""),
  MICROSOFT_OAUTH_REDIRECT_URI: z.string().optional().default(""),
  MICROSOFT_OAUTH_TENANT_ID: z.string().optional().default("common"),
  EMAIL_WEBHOOK_SECRET: z.string().optional().default(""),
  SYSTEM_EMAIL_FROM: z.string().optional().default("Noxira <no-reply@noxira.in>"),
  SYSTEM_RESEND_API_KEY: z.string().optional().default(""),
  SYSTEM_SMTP_HOST: z.string().optional().default(""),
  SYSTEM_SMTP_PORT: z.coerce.number().int().positive().optional().default(587),
  SYSTEM_SMTP_USER: z.string().optional().default(""),
  SYSTEM_SMTP_PASS: z.string().optional().default(""),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid environment variables:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === "production";
