import { prisma } from "../../../config/prisma.js";
import { ApiError } from "../../../utils/api-error.js";
import { buildPaginationMeta, parseTableQuery } from "../../../utils/pagination.js";
import { resolveReportDateRange } from "../../../services/reports.service.js";
import { entitlementService } from "../../billing/entitlement.service.js";
import {
  createDefaultWidgetConfig,
  widgetConfigSchema,
  type WidgetConfig,
} from "../validators/widget.validators.js";
import {
  encryptSecret,
  generateOpaqueToken,
  hashToken,
  normalizeDomain,
  widgetSecurityService,
} from "./widget-security.service.js";
import type { Request } from "express";

const PLATFORM_WIDGET_SETTINGS_KEY = "website_widgets_config";

export interface PlatformWidgetSettings {
  maxWidgetsPerOrg: number;
  allowPoweredByRemoval: boolean;
  defaultPoweredByText: string;
  enableAttachments: boolean;
}

const DEFAULT_PLATFORM_SETTINGS: PlatformWidgetSettings = {
  maxWidgetsPerOrg: 5,
  allowPoweredByRemoval: true,
  defaultPoweredByText: "Powered by Noxira",
  enableAttachments: true,
};

const WIDGET_SORT_FIELDS = ["createdAt", "name", "status", "lastActivityAt"] as const;

export function evaluateBusinessHours(config: WidgetConfig): {
  isOnline: boolean;
  reason: "always_online" | "manual_online" | "manual_offline" | "holiday" | "open" | "outside_hours";
} {
  const bh = config.businessHours;
  if (bh.manualOverride === "online") return { isOnline: true, reason: "manual_online" };
  if (bh.manualOverride === "offline") return { isOnline: false, reason: "manual_offline" };
  if (!bh.enabled) return { isOnline: true, reason: "always_online" };

  const tz = bh.timezone || "Asia/Kolkata";
  const now = new Date();
  let dateStr = "";
  let weekdayShort = "mon";
  let currentMinutes = 0;

  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      weekday: "short",
    }).formatToParts(now);

    const y = parts.find((p) => p.type === "year")?.value || "2026";
    const m = parts.find((p) => p.type === "month")?.value || "01";
    const d = parts.find((p) => p.type === "day")?.value || "01";
    const hr = Number(parts.find((p) => p.type === "hour")?.value || 0) % 24;
    const min = Number(parts.find((p) => p.type === "minute")?.value || 0);
    const wd = (parts.find((p) => p.type === "weekday")?.value || "Mon").toLowerCase().slice(0, 3);
    dateStr = `${y}-${m}-${d}`;
    weekdayShort = wd;
    currentMinutes = hr * 60 + min;
  } catch {
    return { isOnline: true, reason: "always_online" };
  }

  if (bh.holidays?.some((h) => h.date === dateStr)) {
    return { isOnline: false, reason: "holiday" };
  }

  const dayKey = (["mon", "tue", "wed", "thu", "fri", "sat", "sun"].includes(weekdayShort)
    ? weekdayShort
    : "mon") as keyof WidgetConfig["businessHours"]["schedule"];

  const daySchedule = bh.schedule[dayKey];
  if (!daySchedule || !daySchedule.enabled || !daySchedule.intervals.length) {
    return { isOnline: false, reason: "outside_hours" };
  }

  const inInterval = daySchedule.intervals.some((iv) => {
    const [sh, sm] = iv.start.split(":").map(Number);
    const [eh, em] = iv.end.split(":").map(Number);
    const startM = sh * 60 + sm;
    const endM = eh * 60 + em;
    return currentMinutes >= startM && currentMinutes <= endM;
  });

  return { isOnline: inInterval, reason: inInterval ? "open" : "outside_hours" };
}

function deepMergeConfig(base: WidgetConfig, patch: Partial<WidgetConfig>): WidgetConfig {
  return widgetConfigSchema.parse({
    general: { ...base.general, ...(patch.general || {}) },
    appearance: { ...base.appearance, ...(patch.appearance || {}) },
    preChat: { ...base.preChat, ...(patch.preChat || {}) },
    businessHours: {
      ...base.businessHours,
      ...(patch.businessHours || {}),
      schedule: {
        ...base.businessHours.schedule,
        ...(patch.businessHours?.schedule || {}),
      },
    },
    offline: { ...base.offline, ...(patch.offline || {}) },
    behavior: { ...base.behavior, ...(patch.behavior || {}) },
    routing: { ...base.routing, ...(patch.routing || {}) },
  });
}

export const widgetConfigService = {
  async getPlatformSettings(): Promise<PlatformWidgetSettings> {
    const row = await prisma.platformSetting.findUnique({
      where: { key: PLATFORM_WIDGET_SETTINGS_KEY },
    });
    if (!row || !row.value || typeof row.value !== "object") {
      return DEFAULT_PLATFORM_SETTINGS;
    }
    return {
      ...DEFAULT_PLATFORM_SETTINGS,
      ...(row.value as Partial<PlatformWidgetSettings>),
    };
  },

  async updatePlatformSettings(
    actorUserId: string,
    patch: Partial<PlatformWidgetSettings>,
  ): Promise<PlatformWidgetSettings> {
    const current = await this.getPlatformSettings();
    const next: PlatformWidgetSettings = {
      maxWidgetsPerOrg:
        typeof patch.maxWidgetsPerOrg === "number" && patch.maxWidgetsPerOrg >= 1
          ? Math.min(100, patch.maxWidgetsPerOrg)
          : current.maxWidgetsPerOrg,
      allowPoweredByRemoval:
        typeof patch.allowPoweredByRemoval === "boolean"
          ? patch.allowPoweredByRemoval
          : current.allowPoweredByRemoval,
      defaultPoweredByText:
        typeof patch.defaultPoweredByText === "string" && patch.defaultPoweredByText.trim()
          ? patch.defaultPoweredByText.trim().slice(0, 60)
          : current.defaultPoweredByText,
      enableAttachments:
        typeof patch.enableAttachments === "boolean"
          ? patch.enableAttachments
          : current.enableAttachments,
    };

    await prisma.platformSetting.upsert({
      where: { key: PLATFORM_WIDGET_SETTINGS_KEY },
      update: { value: next as any },
      create: { key: PLATFORM_WIDGET_SETTINGS_KEY, value: next as any },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        action: "ADMIN_WIDGET_SETTINGS_UPDATED",
        resource: "PlatformSetting",
        details: JSON.stringify(next),
      },
    });

    return next;
  },

  async listWidgets(customerId: string, query: Record<string, unknown>) {
    const pq = parseTableQuery(query, WIDGET_SORT_FIELDS, "createdAt", "desc");
    const where: any = { customerId, deletedAt: null };

    const status = typeof query.status === "string" ? query.status.toUpperCase() : "";
    if (status && ["DRAFT", "PUBLISHED", "PAUSED"].includes(status)) {
      where.status = status;
    }

    if (pq.search) {
      where.OR = [
        { name: { contains: pq.search, mode: "insensitive" } },
        { domains: { some: { domain: { contains: pq.search, mode: "insensitive" } } } },
      ];
    }

    const [totalRecords, rows] = await Promise.all([
      prisma.websiteWidget.count({ where }),
      prisma.websiteWidget.findMany({
        where,
        include: {
          domains: { orderBy: { createdAt: "asc" } },
          installations: { orderBy: { lastHeartbeatAt: "desc" } },
          _count: { select: { conversations: true, visitors: true } },
        },
        orderBy: [{ [pq.sortBy]: pq.sortOrder }, { id: "asc" }],
        skip: pq.skip,
        take: pq.limit,
      }),
    ]);

    const items = rows.map((w) => {
      const latestInstall = w.installations[0];
      return {
        id: w.id,
        name: w.name,
        publicKey: w.publicKey,
        status: w.status.toLowerCase(),
        domainRestricted: w.domainRestricted,
        domains: w.domains.map((d) => ({
          domain: d.domain,
          verificationStatus: d.verificationStatus.toLowerCase(),
        })),
        primaryDomain: w.domains[0]?.domain || (w.domainRestricted ? "No domain configured" : "Any domain"),
        installationStatus: (latestInstall?.installationStatus || "NOT_INSTALLED").toLowerCase(),
        lastHeartbeatAt: latestInstall?.lastHeartbeatAt?.toISOString() || null,
        totalConversations: w._count.conversations,
        totalVisitors: w._count.visitors,
        publishedVersion: w.publishedVersion,
        policyPausedReason: w.policyPausedReason,
        lastActivityAt: w.lastActivityAt?.toISOString() || null,
        createdAt: w.createdAt.toISOString(),
        updatedAt: w.updatedAt.toISOString(),
      };
    });

    return { items, pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords) };
  },

  async createWidget(
    customerId: string,
    actorUserId: string,
    input: {
      name: string;
      domains?: string[];
      domainRestricted?: boolean;
      config?: Partial<WidgetConfig>;
    },
  ) {
    await entitlementService.requireFeature(customerId, "channels.website_widget");
    await entitlementService.enforceLimit(customerId, "widgets.max", 1);

    const base = createDefaultWidgetConfig(input.name.trim());
    const merged = input.config ? deepMergeConfig(base, input.config) : base;
    merged.general.internalName = input.name.trim();

    const publicKey = generateOpaqueToken("wgt", 16);
    const rawIdentitySecret = generateOpaqueToken("wsec", 24);
    const normalizedDomains = Array.from(
      new Set((input.domains || []).map((d) => normalizeDomain(d))),
    );

    const created = await prisma.websiteWidget.create({
      data: {
        customerId,
        name: input.name.trim(),
        publicKey,
        identitySecretHash: hashToken(rawIdentitySecret),
        identitySecretEnc: encryptSecret(rawIdentitySecret),
        status: "DRAFT",
        domainRestricted: input.domainRestricted ?? true,
        draftConfig: merged as any,
        domains: {
          create: normalizedDomains.map((domain) => ({
            domain,
            verificationStatus: "PENDING",
          })),
        },
      },
      include: {
        domains: true,
        installations: true,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "WIDGET_CREATED",
        resource: "WebsiteWidget",
        resourceId: created.id,
        details: JSON.stringify({ name: created.name, domains: normalizedDomains }),
      },
    });

    return this.formatWidgetDetail(created);
  },

  async getWidgetById(customerId: string, widgetId: string) {
    const widget = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
      include: {
        domains: { orderBy: { createdAt: "asc" } },
        installations: { orderBy: { lastHeartbeatAt: "desc" } },
        versions: { orderBy: { version: "desc" }, take: 5 },
        _count: { select: { conversations: true, visitors: true } },
      },
    });
    if (!widget) throw ApiError.notFound("Website widget not found");
    return this.formatWidgetDetail(widget);
  },

  formatWidgetDetail(w: any) {
    const latestInstall = w.installations?.[0];
    return {
      id: w.id,
      name: w.name,
      publicKey: w.publicKey,
      status: w.status.toLowerCase(),
      domainRestricted: w.domainRestricted,
      draftConfig: w.draftConfig as WidgetConfig,
      publishedConfig: (w.publishedConfig || null) as WidgetConfig | null,
      publishedVersion: w.publishedVersion,
      hasUnpublishedChanges:
        !w.publishedConfig || JSON.stringify(w.draftConfig) !== JSON.stringify(w.publishedConfig),
      policyPausedReason: w.policyPausedReason,
      domains: (w.domains || []).map((d: any) => ({
        domain: d.domain,
        verificationStatus: d.verificationStatus.toLowerCase(),
        createdAt: d.createdAt?.toISOString?.() || null,
      })),
      installationStatus: (latestInstall?.installationStatus || "NOT_INSTALLED").toLowerCase(),
      installationDomain: latestInstall?.domain || null,
      lastHeartbeatAt: latestInstall?.lastHeartbeatAt?.toISOString?.() || null,
      firstDetectedAt: latestInstall?.firstDetectedAt?.toISOString?.() || null,
      totalConversations: w._count?.conversations ?? 0,
      totalVisitors: w._count?.visitors ?? 0,
      lastActivityAt: w.lastActivityAt?.toISOString?.() || null,
      createdAt: w.createdAt.toISOString(),
      updatedAt: w.updatedAt.toISOString(),
    };
  },

  async updateDraftConfig(
    customerId: string,
    actorUserId: string,
    widgetId: string,
    patch: Partial<WidgetConfig>,
  ) {
    const existing = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
    });
    if (!existing) throw ApiError.notFound("Website widget not found");

    const merged = deepMergeConfig(existing.draftConfig as unknown as WidgetConfig, patch);
    const updated = await prisma.websiteWidget.update({
      where: { id: widgetId },
      data: {
        name: merged.general.internalName,
        draftConfig: merged as any,
      },
      include: {
        domains: true,
        installations: true,
        _count: { select: { conversations: true, visitors: true } },
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "WIDGET_DRAFT_UPDATED",
        resource: "WebsiteWidget",
        resourceId: widgetId,
        details: JSON.stringify({ name: merged.general.internalName }),
      },
    });

    return this.formatWidgetDetail(updated);
  },

  async publishWidget(customerId: string, actorUserId: string, widgetId: string) {
    const existing = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
    });
    if (!existing) throw ApiError.notFound("Website widget not found");
    if (existing.policyPausedReason) {
      throw ApiError.forbidden(`Widget is paused by platform policy: ${existing.policyPausedReason}`);
    }

    const nextVersion = existing.publishedVersion + 1;
    const validated = widgetConfigSchema.parse(existing.draftConfig);

    const updated = await prisma.$transaction(async (tx) => {
      await tx.websiteWidgetVersion.create({
        data: {
          widgetId,
          version: nextVersion,
          config: validated as any,
          publishedBy: actorUserId,
        },
      });

      return tx.websiteWidget.update({
        where: { id: widgetId },
        data: {
          status: "PUBLISHED",
          publishedConfig: validated as any,
          publishedVersion: nextVersion,
        },
        include: {
          domains: true,
          installations: true,
          _count: { select: { conversations: true, visitors: true } },
        },
      });
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "WIDGET_PUBLISHED",
        resource: "WebsiteWidget",
        resourceId: widgetId,
        details: JSON.stringify({ version: nextVersion }),
      },
    });

    return this.formatWidgetDetail(updated);
  },

  async discardDraft(customerId: string, widgetId: string) {
    const existing = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
    });
    if (!existing) throw ApiError.notFound("Website widget not found");
    if (!existing.publishedConfig) {
      throw ApiError.badRequest("No published configuration to restore");
    }

    const updated = await prisma.websiteWidget.update({
      where: { id: widgetId },
      data: {
        draftConfig: existing.publishedConfig as any,
        name: (existing.publishedConfig as any)?.general?.internalName || existing.name,
      },
      include: {
        domains: true,
        installations: true,
        _count: { select: { conversations: true, visitors: true } },
      },
    });

    return this.formatWidgetDetail(updated);
  },

  async togglePause(customerId: string, actorUserId: string, widgetId: string, paused: boolean) {
    const existing = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
    });
    if (!existing) throw ApiError.notFound("Website widget not found");
    if (!paused && existing.policyPausedReason) {
      throw ApiError.forbidden(`Widget is paused by platform policy: ${existing.policyPausedReason}`);
    }

    const nextStatus = paused ? "PAUSED" : existing.publishedConfig ? "PUBLISHED" : "DRAFT";
    const updated = await prisma.websiteWidget.update({
      where: { id: widgetId },
      data: { status: nextStatus },
      include: {
        domains: true,
        installations: true,
        _count: { select: { conversations: true, visitors: true } },
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: paused ? "WIDGET_PAUSED" : "WIDGET_RESUMED",
        resource: "WebsiteWidget",
        resourceId: widgetId,
      },
    });

    return this.formatWidgetDetail(updated);
  },

  async deleteWidget(customerId: string, actorUserId: string, widgetId: string) {
    const existing = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
    });
    if (!existing) throw ApiError.notFound("Website widget not found");

    await prisma.websiteWidget.update({
      where: { id: widgetId },
      data: { deletedAt: new Date(), status: "PAUSED" },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "WIDGET_DELETED",
        resource: "WebsiteWidget",
        resourceId: widgetId,
      },
    });

    return { deleted: true };
  },

  async updateDomains(
    customerId: string,
    actorUserId: string,
    widgetId: string,
    rawDomains: string[],
    domainRestricted?: boolean,
  ) {
    const existing = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
    });
    if (!existing) throw ApiError.notFound("Website widget not found");

    const normalized = Array.from(new Set(rawDomains.map((d) => normalizeDomain(d))));

    await prisma.$transaction(async (tx) => {
      await tx.websiteWidgetDomain.deleteMany({ where: { widgetId } });
      if (normalized.length > 0) {
        await tx.websiteWidgetDomain.createMany({
          data: normalized.map((domain) => ({
            widgetId,
            domain,
            verificationStatus: "PENDING",
          })),
        });
      }
      if (typeof domainRestricted === "boolean") {
        await tx.websiteWidget.update({
          where: { id: widgetId },
          data: { domainRestricted },
        });
      }
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId,
        action: "WIDGET_DOMAINS_UPDATED",
        resource: "WebsiteWidget",
        resourceId: widgetId,
        details: JSON.stringify({ domains: normalized, domainRestricted }),
      },
    });

    return this.getWidgetById(customerId, widgetId);
  },

  async getInstallationInfo(customerId: string, widgetId: string, widgetHost: string) {
    const widget = await this.getWidgetById(customerId, widgetId);
    const cleanHost = widgetHost.replace(/\/+$/, "");
    const scriptUrl = `${cleanHost}/widget.js`;
    const snippet = `<script>\n(function () {\n  if (window.__smsunmuktWidgetLoaded) return;\n  window.__smsunmuktWidgetLoaded = true;\n  var script = document.createElement("script");\n  script.src = "${scriptUrl}";\n  script.async = true;\n  script.dataset.widgetKey = "${widget.publicKey}";\n  script.dataset.apiBase = "${cleanHost}/api/v1";\n  document.head.appendChild(script);\n})();\n</script>`;

    return {
      publicKey: widget.publicKey,
      status: widget.status,
      installationStatus: widget.installationStatus,
      installationDomain: widget.installationDomain,
      lastHeartbeatAt: widget.lastHeartbeatAt,
      firstDetectedAt: widget.firstDetectedAt,
      domains: widget.domains,
      domainRestricted: widget.domainRestricted,
      snippet,
    };
  },

  async testInstallation(customerId: string, widgetId: string) {
    const widget = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
      include: {
        domains: true,
        installations: { orderBy: { lastHeartbeatAt: "desc" } },
      },
    });
    if (!widget) throw ApiError.notFound("Website widget not found");

    const latest = widget.installations[0];
    const recentThreshold = Date.now() - 24 * 60 * 60 * 1000;
    const isInstalled = Boolean(
      latest &&
        latest.installationStatus === "INSTALLED" &&
        latest.lastHeartbeatAt &&
        latest.lastHeartbeatAt.getTime() >= recentThreshold,
    );

    return {
      published: widget.status === "PUBLISHED",
      hasDomains: !widget.domainRestricted || widget.domains.length > 0,
      isInstalled,
      installationStatus: (latest?.installationStatus || "NOT_INSTALLED").toLowerCase(),
      domain: latest?.domain || null,
      lastHeartbeatAt: latest?.lastHeartbeatAt?.toISOString() || null,
      message:
        widget.status !== "PUBLISHED"
          ? "Widget is not published yet. Publish your widget before testing on your live site."
          : isInstalled
            ? `Active installation detected on ${latest.domain}.`
            : "No recent widget heartbeat detected yet. Paste the snippet on your authorized website and open the page to verify.",
    };
  },

  async getAnalytics(customerId: string, widgetId: string, query: Record<string, unknown>) {
    const widget = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, customerId, deletedAt: null },
      include: {
        domains: true,
        installations: { orderBy: { lastHeartbeatAt: "desc" } },
      },
    });
    if (!widget) throw ApiError.notFound("Website widget not found");

    const range = resolveReportDateRange(query);

    const [
      widgetLoads,
      uniqueVisitors,
      totalConversations,
      messagesReceived,
      messagesSent,
      offlineConversations,
    ] = await Promise.all([
      prisma.websiteWidgetEvent.count({
        where: {
          widgetId,
          eventType: "WIDGET_LOADED",
          occurredAt: { gte: range.from, lte: range.to },
        },
      }),
      prisma.websiteWidgetVisitor.count({
        where: {
          widgetId,
          lastSeenAt: { gte: range.from, lte: range.to },
        },
      }),
      prisma.conversation.count({
        where: {
          customerId,
          websiteWidgetId: widgetId,
          createdAt: { gte: range.from, lte: range.to },
        },
      }),
      prisma.chatMessage.count({
        where: {
          isInternalNote: false,
          sender: "CUSTOMER",
          createdAt: { gte: range.from, lte: range.to },
          conversation: { customerId, websiteWidgetId: widgetId },
        },
      }),
      prisma.chatMessage.count({
        where: {
          isInternalNote: false,
          sender: "AGENT",
          createdAt: { gte: range.from, lte: range.to },
          conversation: { customerId, websiteWidgetId: widgetId },
        },
      }),
      prisma.websiteWidgetEvent.count({
        where: {
          widgetId,
          eventType: "OFFLINE_MESSAGE_SUBMITTED",
          occurredAt: { gte: range.from, lte: range.to },
        },
      }),
    ]);

    return {
      dateRange: {
        from: range.from.toISOString(),
        to: range.to.toISOString(),
      },
      metrics: {
        widgetLoads,
        uniqueVisitors,
        totalConversations,
        messagesReceived,
        messagesSent,
        offlineConversations,
        activeDomains: widget.domains.length,
        installationStatus: (widget.installations[0]?.installationStatus || "NOT_INSTALLED").toLowerCase(),
      },
    };
  },

  async getPublicConfig(publicKey: string, req: Request) {
    const widget = await prisma.websiteWidget.findFirst({
      where: { publicKey, deletedAt: null },
      include: { domains: true },
    });
    if (!widget) {
      throw ApiError.notFound("Website widget not found");
    }
    if (widget.status !== "PUBLISHED" || !widget.publishedConfig) {
      throw ApiError.forbidden("Widget is currently inactive");
    }

    await widgetSecurityService.assertDomainAllowed(widget, req);
    const platformSettings = await this.getPlatformSettings();
    const config = widget.publishedConfig as unknown as WidgetConfig;
    const availability = evaluateBusinessHours(config);

    // Strip internalName & routing/internal fields from public response
    return {
      publicKey: widget.publicKey,
      version: widget.publishedVersion,
      availability,
      config: {
        general: {
          visitorTitle: config.general.visitorTitle,
          welcomeMessage: config.general.welcomeMessage,
          subtitle: config.general.subtitle,
          defaultLanguage: config.general.defaultLanguage,
        },
        appearance: {
          ...config.appearance,
          showPoweredBy: platformSettings.allowPoweredByRemoval
            ? config.appearance.showPoweredBy
            : true,
          poweredByText: platformSettings.defaultPoweredByText,
        },
        preChat: config.preChat,
        offline: config.offline,
        behavior: {
          ...config.behavior,
          allowAttachments:
            platformSettings.enableAttachments && config.behavior.allowAttachments,
        },
      },
    };
  },

  async adminListWidgets(query: Record<string, unknown>) {
    const pq = parseTableQuery(query, WIDGET_SORT_FIELDS, "createdAt", "desc");
    const where: any = { deletedAt: null };

    const status = typeof query.status === "string" ? query.status.toUpperCase() : "";
    if (status && ["DRAFT", "PUBLISHED", "PAUSED"].includes(status)) {
      where.status = status;
    }

    if (pq.search) {
      where.OR = [
        { name: { contains: pq.search, mode: "insensitive" } },
        { customer: { businessName: { contains: pq.search, mode: "insensitive" } } },
        { domains: { some: { domain: { contains: pq.search, mode: "insensitive" } } } },
      ];
    }

    const [totalRecords, rows, platformSettings] = await Promise.all([
      prisma.websiteWidget.count({ where }),
      prisma.websiteWidget.findMany({
        where,
        include: {
          customer: { select: { businessName: true, email: true } },
          domains: true,
          installations: { orderBy: { lastHeartbeatAt: "desc" }, take: 1 },
          _count: { select: { conversations: true, visitors: true } },
        },
        orderBy: [{ [pq.sortBy]: pq.sortOrder }, { id: "asc" }],
        skip: pq.skip,
        take: pq.limit,
      }),
      this.getPlatformSettings(),
    ]);

    const items = rows.map((w) => ({
      id: w.id,
      name: w.name,
      organizationName: w.customer.businessName,
      organizationEmail: w.customer.email,
      status: w.status.toLowerCase(),
      policyPausedReason: w.policyPausedReason,
      primaryDomain: w.domains[0]?.domain || (w.domainRestricted ? "None" : "Unrestricted"),
      domainsCount: w.domains.length,
      installationStatus: (w.installations[0]?.installationStatus || "NOT_INSTALLED").toLowerCase(),
      lastHeartbeatAt: w.installations[0]?.lastHeartbeatAt?.toISOString() || null,
      totalConversations: w._count.conversations,
      totalVisitors: w._count.visitors,
      publishedVersion: w.publishedVersion,
      lastActivityAt: w.lastActivityAt?.toISOString() || null,
      createdAt: w.createdAt.toISOString(),
    }));

    return {
      items,
      platformSettings,
      pagination: buildPaginationMeta(pq.page, pq.limit, totalRecords),
    };
  },

  async adminTogglePolicyPause(
    actorUserId: string,
    widgetId: string,
    paused: boolean,
    reason?: string,
  ) {
    const widget = await prisma.websiteWidget.findFirst({
      where: { id: widgetId, deletedAt: null },
    });
    if (!widget) throw ApiError.notFound("Website widget not found");

    const updated = await prisma.websiteWidget.update({
      where: { id: widgetId },
      data: {
        status: paused ? "PAUSED" : widget.publishedConfig ? "PUBLISHED" : "DRAFT",
        policyPausedReason: paused ? reason?.trim() || "Paused by platform administrator" : null,
      },
    });

    await prisma.auditLog.create({
      data: {
        userId: actorUserId,
        customerId: widget.customerId,
        action: paused ? "ADMIN_WIDGET_POLICY_PAUSED" : "ADMIN_WIDGET_POLICY_RESUMED",
        resource: "WebsiteWidget",
        resourceId: widgetId,
        details: JSON.stringify({ reason }),
      },
    });

    return { id: updated.id, status: updated.status.toLowerCase(), policyPausedReason: updated.policyPausedReason };
  },

  async adminGetSecurityEvents(widgetId: string) {
    const events = await prisma.websiteWidgetEvent.findMany({
      where: {
        widgetId,
        eventType: { startsWith: "SECURITY_" },
      },
      orderBy: { occurredAt: "desc" },
      take: 30,
    });
    return events.map((e) => ({
      eventType: e.eventType,
      metadata: e.metadata,
      occurredAt: e.occurredAt.toISOString(),
    }));
  },
};
