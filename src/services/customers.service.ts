import bcrypt from "bcrypt";
import crypto from "crypto";
import { prisma } from "../config/prisma.js";
import { ApiError } from "../utils/api-error.js";
import { buildPaginationMeta, parseTableQuery } from "../utils/pagination.js";
import { buildMobileLookupCandidates, normalizeMobileForStorage } from "../utils/phone.js";
import { invalidateAuthContextCache } from "../middleware/auth.middleware.js";

function generateTemporaryPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.randomBytes(10);
  let pwd = "";
  for (let i = 0; i < bytes.length; i += 1) {
    pwd += alphabet[bytes[i] % alphabet.length];
  }
  return `${pwd}@9`;
}

const CUSTOMER_SORT_FIELDS = [
  "createdAt",
  "businessName",
  "ownerName",
  "walletBalance",
  "totalMessages",
  "accountStatus",
] as const;

const AGENCY_SORT_FIELDS = ["createdAt", "agencyName", "walletBalance", "clientCount"] as const;

export const customersService = {
  async list(opts: { isAdmin: boolean; customerId?: string; query: Record<string, unknown> }) {
    const pq = parseTableQuery(opts.query, CUSTOMER_SORT_FIELDS, "createdAt", "desc");
    const where: any = { deletedAt: null };

    if (!opts.isAdmin && opts.customerId) {
      where.id = opts.customerId;
    }

    const status = typeof opts.query.status === "string" ? opts.query.status.toUpperCase() : "";
    if (status && status !== "ALL") {
      if (status === "PENDING_VERIFICATION") where.accountStatus = "PENDING";
      else if (["ACTIVE", "SUSPENDED", "PENDING"].includes(status)) where.accountStatus = status;
    }

    const category = typeof opts.query.category === "string" ? opts.query.category.trim() : "";
    if (category && category !== "all") {
      where.businessCategory = category;
    }

    if (pq.dateFrom || pq.dateTo) {
      where.createdAt = {
        ...(pq.dateFrom ? { gte: pq.dateFrom } : {}),
        ...(pq.dateTo ? { lte: pq.dateTo } : {}),
      };
    }

    if (pq.search) {
      where.OR = [
        { businessName: { contains: pq.search, mode: "insensitive" } },
        { ownerName: { contains: pq.search, mode: "insensitive" } },
        { email: { contains: pq.search, mode: "insensitive" } },
        { mobile: { contains: pq.search } },
        { city: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [rows, totalRecords] = await Promise.all([
      prisma.customerProfile.findMany({
        where,
        skip: pq.skip,
        take: pq.take,
        orderBy: pq.orderBy,
      }),
      prisma.customerProfile.count({ where }),
    ]);

    const items = rows.map((c) => ({
      id: c.id,
      businessName: c.businessName,
      ownerName: c.ownerName,
      email: c.email,
      mobile: c.mobile,
      businessCategory: c.businessCategory,
      city: c.city,
      state: c.state,
      gstin: c.gstin || undefined,
      dltEntityId: c.dltEntityId,
      walletBalance: Number(c.walletBalance),
      totalMessages: c.totalMessages,
      accountStatus: c.accountStatus === "PENDING" ? "pending_verification" : c.accountStatus.toLowerCase(),
      registrationDate: c.createdAt.toISOString().split("T")[0],
    }));

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async create(data: {
    businessName: string;
    ownerName: string;
    email: string;
    mobile: string;
    password?: string;
    businessCategory?: string;
    city?: string;
    state?: string;
    gstin?: string;
    dltEntityId?: string;
    initialWallet?: number;
    planKey?: string;
    billingInterval?: "MONTHLY" | "ANNUAL" | "CUSTOM";
    subscriptionMode?: "TRIAL" | "ACTIVE" | "COMPLIMENTARY";
  }) {
    const cleanEmail = data.email.trim().toLowerCase();
    const cleanMobile = normalizeMobileForStorage(data.mobile);
    const mobileCandidates = buildMobileLookupCandidates(data.mobile);

    const [existingUser, existingCustomerByEmail, existingCustomerByMobile] = await Promise.all([
      prisma.user.findUnique({ where: { email: cleanEmail }, select: { id: true } }),
      prisma.customerProfile.findFirst({
        where: { email: cleanEmail, deletedAt: null },
        select: { id: true },
      }),
      prisma.customerProfile.findFirst({
        where: {
          deletedAt: null,
          mobile: { in: mobileCandidates },
        },
        select: { id: true },
      }),
    ]);

    if (existingUser || existingCustomerByEmail) {
      throw ApiError.conflict("A customer or user with this email already exists");
    }
    if (existingCustomerByMobile) {
      throw ApiError.conflict("A customer with this mobile number already exists");
    }

    const rawPassword = data.password ? data.password : generateTemporaryPassword();
    const passwordHash = await bcrypt.hash(rawPassword, 12);
    const initialBalance = Math.max(0, Number(data.initialWallet ?? 0));
    const planKey = (data.planKey || "starter").trim().toLowerCase();
    const billingInterval = data.billingInterval || "MONTHLY";
    const subMode = data.subscriptionMode || "TRIAL";

    const plan = await prisma.plan.findUnique({
      where: { key: planKey },
      include: { versions: { where: { isCurrent: true }, take: 1 } },
    });

    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: cleanEmail,
          passwordHash,
          name: data.ownerName.trim(),
          role: "CLIENT",
          status: "ACTIVE",
        },
      });

      const customer = await tx.customerProfile.create({
        data: {
          userId: user.id,
          businessName: data.businessName.trim(),
          ownerName: data.ownerName.trim(),
          email: cleanEmail,
          mobile: cleanMobile,
          businessCategory: data.businessCategory || "Retail & Apparel",
          city: data.city || "Mumbai",
          state: data.state || "Maharashtra",
          gstin: data.gstin || null,
          dltEntityId: data.dltEntityId || `1101${Math.floor(100000000 + Math.random() * 900000000)}`,
          walletBalance: initialBalance,
          accountStatus: "ACTIVE",
        },
      });

      const wallet = await tx.wallet.create({
        data: {
          customerId: customer.id,
          currency: "INR",
          balance: initialBalance,
        },
      });

      if (initialBalance > 0) {
        await tx.walletTransaction.create({
          data: {
            customerId: customer.id,
            walletId: wallet.id,
            type: "MANUAL_CREDIT",
            amount: initialBalance,
            previousBalance: 0,
            newBalance: initialBalance,
            reference: `INIT-${Date.now()}`,
            description: "Initial onboarding wallet credit",
            paymentMethod: "System Adjustment",
          },
        });
      }

      if (plan && plan.versions[0]) {
        const version = plan.versions[0];
        const now = new Date();
        const isTrial = subMode === "TRIAL";
        const isComplimentary = subMode === "COMPLIMENTARY";
        const trialDays = isTrial ? Math.max(1, plan.trialDays || 14) : 0;
        const periodEnd = new Date(now);
        if (isTrial) {
          periodEnd.setDate(periodEnd.getDate() + trialDays);
        } else if (billingInterval === "ANNUAL") {
          periodEnd.setFullYear(periodEnd.getFullYear() + 1);
        } else {
          periodEnd.setMonth(periodEnd.getMonth() + 1);
        }

        const sub = await tx.subscription.create({
          data: {
            customerId: customer.id,
            planId: plan.id,
            planVersionId: version.id,
            status: isTrial ? "TRIAL" : "ACTIVE",
            billingInterval,
            currency: version.currency,
            unitAmount: isComplimentary
              ? 0
              : billingInterval === "ANNUAL"
                ? version.annualPrice
                : version.monthlyPrice,
            currentPeriodStart: now,
            currentPeriodEnd: periodEnd,
            trialStart: isTrial ? now : null,
            trialEnd: isTrial ? periodEnd : null,
            isComplimentary,
            isCurrent: true,
          },
        });

        await tx.subscriptionHistory.create({
          data: {
            subscriptionId: sub.id,
            customerId: customer.id,
            eventType: isTrial ? "TRIAL_STARTED" : isComplimentary ? "COMPLIMENTARY_GRANTED" : "SUPERADMIN_PLAN_ASSIGNED",
            toPlanId: plan.id,
            toPlanVersionId: version.id,
            toStatus: sub.status,
            reason: "Provisioned during customer onboarding",
          },
        });
      }

      return customer;
    });

    // Verify that the provisioned owner account is immediately queryable and
    // passes password + workspace checks using the exact auth lookup path.
    const verifiedUser = await prisma.user.findFirst({
      where: {
        deletedAt: null,
        OR: [
          { email: cleanEmail },
          { customer: { deletedAt: null, mobile: { in: mobileCandidates } } },
        ],
      },
      include: { customer: true },
    });

    const passwordVerified = verifiedUser
      ? await bcrypt.compare(rawPassword, verifiedUser.passwordHash)
      : false;

    if (
      !verifiedUser ||
      verifiedUser.status !== "ACTIVE" ||
      verifiedUser.role !== "CLIENT" ||
      !verifiedUser.customer ||
      verifiedUser.customer.id !== result.id ||
      verifiedUser.customer.accountStatus !== "ACTIVE" ||
      !passwordVerified
    ) {
      throw new ApiError(500, "Customer provisioning verification failed. Please retry.");
    }

    return {
      customer: result,
      credentials: {
        email: cleanEmail,
        mobile: cleanMobile,
        password: rawPassword,
        loginUrl: "/login",
        verifiedReady: true,
      },
    };
  },

  async getById(id: string) {
    const customer = await prisma.customerProfile.findFirst({
      where: { id, deletedAt: null },
      include: {
        senderHeaders: true,
        whatsappProfile: true,
      },
    });
    if (!customer) throw ApiError.notFound("Customer not found");
    return customer;
  },

  async updateStatus(id: string, status: "ACTIVE" | "SUSPENDED" | "PENDING") {
    const customer = await prisma.customerProfile.findFirst({ where: { id, deletedAt: null } });
    if (!customer) throw ApiError.notFound("Customer not found");

    const teamMembers = await prisma.teamMember.findMany({
      where: { customerId: id, deletedAt: null, userId: { not: null } },
      select: { userId: true },
    });

    const affectedUserIds = Array.from(
      new Set([
        ...(customer.userId ? [customer.userId] : []),
        ...teamMembers.map((m) => m.userId!).filter(Boolean),
      ]),
    );

    const updated = await prisma.$transaction(async (tx) => {
      const cust = await tx.customerProfile.update({
        where: { id },
        data: { accountStatus: status },
      });
      if (customer.userId) {
        await tx.user.update({
          where: { id: customer.userId },
          data: { status },
        });
      }
      if (status !== "ACTIVE" && affectedUserIds.length > 0) {
        await tx.userSession.updateMany({
          where: { userId: { in: affectedUserIds }, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      await tx.auditLog.create({
        data: {
          customerId: id,
          action: "CUSTOMER_STATUS_UPDATED",
          resource: "CustomerProfile",
          resourceId: id,
          details: `Account status changed from ${customer.accountStatus} to ${status}`,
        },
      });
      return cust;
    });

    for (const uid of affectedUserIds) {
      invalidateAuthContextCache(uid);
    }

    return updated;
  },

  async adjustWallet(id: string, amount: number, type: "credit" | "debit", description?: string) {
    const customer = await prisma.customerProfile.findFirst({ where: { id, deletedAt: null } });
    if (!customer) throw ApiError.notFound("Customer not found");

    const absAmount = Math.abs(Number(amount));
    if (!absAmount || absAmount <= 0) throw ApiError.badRequest("Adjustment amount must be positive");

    return prisma.$transaction(async (tx) => {
      const prev = Number(customer.walletBalance);
      const next = type === "credit" ? prev + absAmount : Math.max(0, prev - absAmount);

      const updated = await tx.customerProfile.update({
        where: { id },
        data: { walletBalance: next },
      });

      const txn = await tx.walletTransaction.create({
        data: {
          customerId: id,
          type: type === "credit" ? "MANUAL_CREDIT" : "MANUAL_DEBIT",
          amount: absAmount,
          previousBalance: prev,
          newBalance: next,
          reference: `ADJ-${Date.now()}`,
          description: description || `Admin manual ${type}`,
          paymentMethod: "System Adjustment",
        },
      });

      return { customer: updated, transaction: txn };
    });
  },

  async listAgencies(query: Record<string, unknown>) {
    const pq = parseTableQuery(query, AGENCY_SORT_FIELDS, "createdAt", "desc");
    const where: any = { deletedAt: null };

    const status = typeof query.status === "string" ? query.status.toUpperCase() : "";
    if (status && status !== "ALL" && ["ACTIVE", "SUSPENDED", "PENDING"].includes(status)) {
      where.accountStatus = status;
    }

    if (pq.search) {
      where.OR = [
        { agencyName: { contains: pq.search, mode: "insensitive" } },
        { ownerName: { contains: pq.search, mode: "insensitive" } },
        { email: { contains: pq.search, mode: "insensitive" } },
      ];
    }

    const [rows, totalRecords] = await Promise.all([
      prisma.agencyProfile.findMany({ where, skip: pq.skip, take: pq.take, orderBy: pq.orderBy }),
      prisma.agencyProfile.count({ where }),
    ]);

    const items = rows.map((a) => ({
      id: a.id,
      agencyName: a.agencyName,
      ownerName: a.ownerName,
      email: a.email,
      mobile: a.phone,
      clientsManaged: a.clientCount,
      walletBalance: Number(a.walletBalance),
      customPricing: { smsPromo: 0.12, smsTrans: 0.14, whatsappMarketing: 0.78 },
      accountStatus: a.accountStatus.toLowerCase(),
      joinedDate: a.createdAt.toISOString().split("T")[0],
      managedClientIds: [],
    }));

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },
};
