import { Router } from "express";
import { requireAuth, requireRoles } from "../../middleware/auth.middleware.js";
import { requirePermissions } from "../../middleware/rbac.middleware.js";
import { subscriptionController } from "./subscription.controller.js";

export const publicPlansRouter = Router();
publicPlansRouter.get("/plans", subscriptionController.listPublicPlans);
publicPlansRouter.get("/add-ons", subscriptionController.listPublicAddOns);

export const paymentWebhookRouter = Router();
paymentWebhookRouter.post("/:provider", subscriptionController.handlePaymentWebhook);

export const workspaceSubscriptionRouter = Router();
workspaceSubscriptionRouter.use(requireAuth);

workspaceSubscriptionRouter.get("/overview", requirePermissions("billing.view"), subscriptionController.getWorkspaceOverview);
workspaceSubscriptionRouter.get("/entitlements", subscriptionController.getEntitlements);
workspaceSubscriptionRouter.post("/initiate", requirePermissions("billing.manage"), subscriptionController.initiateSubscription);
workspaceSubscriptionRouter.post("/verify-payment", requirePermissions("billing.manage"), subscriptionController.verifyPayment);
workspaceSubscriptionRouter.post("/upgrade", requirePermissions("billing.manage"), subscriptionController.upgradeSubscription);
workspaceSubscriptionRouter.post("/downgrade", requirePermissions("billing.manage"), subscriptionController.downgradeSubscription);
workspaceSubscriptionRouter.post("/cancel", requirePermissions("billing.manage"), subscriptionController.cancelSubscription);
workspaceSubscriptionRouter.post("/add-ons", requirePermissions("billing.manage"), subscriptionController.purchaseAddOn);
workspaceSubscriptionRouter.get("/usage", requirePermissions("billing.view"), subscriptionController.getUsageDashboard);
workspaceSubscriptionRouter.get("/wallet", requirePermissions("billing.view"), subscriptionController.getWallet);
workspaceSubscriptionRouter.patch("/wallet/settings", requirePermissions("billing.manage"), subscriptionController.updateWalletSettings);
workspaceSubscriptionRouter.post("/wallet/recharge", requirePermissions("billing.manage"), subscriptionController.initiateWalletRecharge);
workspaceSubscriptionRouter.get("/invoices/:id/pdf", requirePermissions("billing.view"), subscriptionController.downloadInvoicePdf);
workspaceSubscriptionRouter.get("/payment-methods", requirePermissions("billing.view"), subscriptionController.listPaymentMethods);
workspaceSubscriptionRouter.put("/billing-address", requirePermissions("billing.manage"), subscriptionController.upsertBillingAddress);
workspaceSubscriptionRouter.post("/notifications/:id/read", requirePermissions("billing.view"), subscriptionController.markNotificationRead);

export const adminBillingRouter = Router();
adminBillingRouter.use(requireAuth, requireRoles("SUPER_ADMIN", "ADMIN"));

adminBillingRouter.get("/plans", subscriptionController.adminListPlans);
adminBillingRouter.get("/plans/:id", subscriptionController.adminGetPlanDetail);
adminBillingRouter.post("/plans", subscriptionController.adminCreatePlan);
adminBillingRouter.patch("/plans/:id", subscriptionController.adminUpdatePlan);
adminBillingRouter.post("/plans/:id/duplicate", subscriptionController.adminDuplicatePlan);
adminBillingRouter.patch("/plans/:id/status", subscriptionController.adminSetPlanStatus);
adminBillingRouter.delete("/plans/:id", subscriptionController.adminDeletePlan);
adminBillingRouter.post("/plans/:id/migrate-version", subscriptionController.adminMigratePlanVersion);

adminBillingRouter.get("/add-ons", subscriptionController.adminListAddOns);
adminBillingRouter.post("/add-ons", subscriptionController.adminCreateAddOn);
adminBillingRouter.patch("/add-ons/:id", subscriptionController.adminUpdateAddOn);

adminBillingRouter.get("/overview", subscriptionController.adminOverview);
adminBillingRouter.get("/customers", subscriptionController.adminCustomerSubscriptions);
adminBillingRouter.get("/provider-costs", subscriptionController.adminProviderCosts);
adminBillingRouter.post("/customers/:customerId/assign-plan", subscriptionController.adminAssignCustomerPlan);
adminBillingRouter.post("/customers/:customerId/status", subscriptionController.adminSetCustomerSubscriptionStatus);
adminBillingRouter.get("/customers/:customerId/overrides", subscriptionController.adminListCustomerOverrides);
adminBillingRouter.post("/customers/:customerId/overrides", subscriptionController.adminSetCustomerOverride);
adminBillingRouter.delete("/customers/:customerId/overrides/:key", subscriptionController.adminRemoveCustomerOverride);
adminBillingRouter.post("/customers/:customerId/wallet-adjustment", subscriptionController.adminWalletAdjustment);
adminBillingRouter.get("/tax-configs", subscriptionController.adminListTaxConfigs);
adminBillingRouter.get("/usage-pricing", subscriptionController.adminListUsagePricing);
adminBillingRouter.post("/usage-pricing", subscriptionController.adminCreateUsagePricing);
adminBillingRouter.patch("/usage-pricing/:id", subscriptionController.adminUpdateUsagePricing);
adminBillingRouter.post("/run-lifecycle-jobs", subscriptionController.adminRunLifecycleJobs);

adminBillingRouter.get("/dashboard-metrics", subscriptionController.adminDashboardMetrics);
adminBillingRouter.get("/customers/:customerId/detail", subscriptionController.adminCustomerDetail);
adminBillingRouter.post("/customers/:customerId/extend-trial", subscriptionController.adminExtendTrial);
adminBillingRouter.get("/payments-invoices", subscriptionController.adminPaymentsAndInvoices);
adminBillingRouter.post("/payments/:paymentId/reconcile", subscriptionController.adminReconcilePayment);
adminBillingRouter.post("/payments/:paymentId/refund", subscriptionController.adminRefundPayment);
adminBillingRouter.get("/audit-logs", subscriptionController.adminAuditLogs);
adminBillingRouter.get("/settings", subscriptionController.adminGetPlatformSettings);
adminBillingRouter.put("/settings", subscriptionController.adminUpdatePlatformSettings);
