# Noxira Subscription & Billing Setup Guide

## 1. Environment Variables (`backend/.env`)

```env
# Payment Gateway Configuration (Razorpay)
PAYMENT_GATEWAY_PROVIDER=razorpay
RAZORPAY_KEY_ID=rzp_test_xxxxxxxxxxxxx
RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxxxx
RAZORPAY_WEBHOOK_SECRET=xxxxxxxxxxxxxxxxxxxxxx

# Tax / GST Configuration
NOXIRA_HOME_STATE=Karnataka
```

## 2. Database Migration & Seed

When PostgreSQL is running, apply the schema migration and seed the 5 default plans (Starter, Growth, Professional, Business, Enterprise), default add-ons, tax configurations, and usage pricing:

```bash
cd backend
npx prisma migrate dev --name subscription_billing
npx prisma db seed
```

## 3. Payment Gateway Webhooks

Configure your Razorpay dashboard webhook URL to point to:

```
POST https://<your-api-domain>/api/v1/webhooks/payments/razorpay
```

Enable events:
- `payment.captured`
- `payment.failed`

All webhooks are verified via HMAC-SHA256 (`x-razorpay-signature`) and processed idempotently via `payment_webhook_events.event_id`.
