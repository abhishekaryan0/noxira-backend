# Smsunmukt Backend API

Production Node.js + Express + Prisma + PostgreSQL backend for the Smsunmukt enterprise messaging and unified inbox platform.

## Architecture

- **Framework:** Express.js + TypeScript
- **ORM & Database:** Prisma ORM + PostgreSQL (`prisma/schema.prisma`)
- **Auth & Security:** JWT access/refresh tokens (`HttpOnly` cookies + Bearer), `bcrypt` password hashing, single-use distorted SVG CAPTCHA (`CaptchaChallenge`), account lockout after 5 failed attempts, `helmet`, `cors`, `express-rate-limit`, AES-256-GCM credential encryption, and `AuditLog`.
- **Logging:** Pino structured JSON logging with secret redaction.

## Setup Instructions

1. Copy `.env.example` to `.env` and configure `DATABASE_URL`, `CORS_ORIGIN`, and secrets:
   ```bash
   cp .env.example .env
   ```
2. Install dependencies and generate Prisma Client:
   ```bash
   npm install
   npx prisma generate
   ```
3. Run PostgreSQL migrations:
   ```bash
   npx prisma migrate deploy
   ```
4. Seed initial Superadmin account and default pricing tiers:
   ```bash
   npm run prisma:seed
   ```
5. Start development or production server:
   ```bash
   npm run dev
   # or
   npm run build && npm start
   ```

## API Endpoints (`/api/v1`)

- **Health:** `GET /api/v1/health`
- **Auth:** `GET /api/v1/auth/captcha`, `POST /api/v1/auth/login`, `POST /api/v1/auth/refresh`, `POST /api/v1/auth/logout`, `GET /api/v1/auth/me`, `POST /api/v1/auth/forgot-password`, `POST /api/v1/auth/reset-password`
- **Bootstrap:** `GET /api/v1/bootstrap`
- **Customers & Agencies:** `GET/POST /api/v1/customers`, `GET /api/v1/customers/:id`, `PATCH /api/v1/customers/:id/status`, `POST /api/v1/customers/:id/wallet-adjust`, `GET /api/v1/customers/agencies`
- **Contacts & Groups:** `GET/POST /api/v1/contacts`, `POST /api/v1/contacts/bulk`, `PATCH/DELETE /api/v1/contacts/:id`, `GET/POST /api/v1/contacts/groups`, `DELETE /api/v1/contacts/groups/:id`
- **Channels:** `GET/POST /api/v1/channels`, `PATCH /api/v1/channels/:id/status`, `GET/PUT /api/v1/channels/whatsapp/profile`
- **Inbox & Teams:** `GET /api/v1/conversations`, `POST /api/v1/conversations/:id/messages`, `PATCH /api/v1/conversations/:id/status|assign|tags`, `POST /api/v1/conversations/:id/notes`, `GET/POST/DELETE /api/v1/saved-replies`, `GET/POST/PATCH /api/v1/teams`
- **Campaigns, Broadcasts, Templates, Headers:** `GET/POST /api/v1/campaigns`, `GET/POST /api/v1/campaigns/broadcasts`, `POST /api/v1/campaigns/broadcasts/:id/pause|resume`, `DELETE /api/v1/campaigns/broadcasts/:id`, `GET/POST /api/v1/campaigns/templates`, `GET/POST /api/v1/campaigns/headers`
- **Billing:** `POST /api/v1/wallet/recharge`, `GET /api/v1/wallet/transactions`, `GET /api/v1/invoices`, `GET/PATCH /api/v1/pricing`
- **Switching, Tickets, Webhooks & Admin:** `GET/POST /api/v1/suppliers`, `GET/POST/PATCH/DELETE /api/v1/routing-rules`, `GET/POST /api/v1/tickets`, `POST /api/v1/tickets/:id/reply`, `POST /api/v1/webhooks/dlr/:provider?`, `GET /api/v1/admin/audit-logs`, `GET/PUT /api/v1/settings`
