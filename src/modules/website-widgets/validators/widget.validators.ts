import { z } from "zod";

const hexColor = z
  .string()
  .regex(/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/, "Invalid hex color");

const fieldModeSchema = z.enum(["required", "optional", "hidden"]);

export const customFieldSchema = z.object({
  key: z.string().min(1).max(40).regex(/^[a-zA-Z0-9_]+$/),
  label: z.string().min(1).max(80),
  type: z.enum(["text", "email", "phone", "select"]).default("text"),
  mode: fieldModeSchema.default("optional"),
  options: z.array(z.string().max(80)).optional(),
});

export const dayIntervalSchema = z.object({
  start: z.string().regex(/^\d{2}:\d{2}$/),
  end: z.string().regex(/^\d{2}:\d{2}$/),
});

export const dayScheduleSchema = z.object({
  enabled: z.boolean(),
  intervals: z.array(dayIntervalSchema).max(4),
});

export const widgetConfigSchema = z.object({
  general: z.object({
    internalName: z.string().min(1).max(80),
    visitorTitle: z.string().min(1).max(80),
    welcomeMessage: z.string().min(1).max(300),
    subtitle: z.string().max(160).default(""),
    defaultLanguage: z.string().min(2).max(10).default("en"),
  }),
  appearance: z.object({
    primaryColor: hexColor.default("#2563EB"),
    launcherBgColor: hexColor.default("#2563EB"),
    headerBgColor: hexColor.default("#0F172A"),
    agentBubbleColor: hexColor.default("#F1F5F9"),
    visitorBubbleColor: hexColor.default("#2563EB"),
    textColor: hexColor.default("#0F172A"),
    linkColor: hexColor.default("#2563EB"),
    launcherPosition: z.enum(["bottom-right", "bottom-left"]).default("bottom-right"),
    launcherSize: z.enum(["sm", "md", "lg"]).default("md"),
    launcherIcon: z.enum(["chat", "message", "sparkles", "headset"]).default("chat"),
    showUnreadBadge: z.boolean().default(true),
    desktopWidth: z.number().int().min(320).max(480).default(380),
    desktopHeight: z.number().int().min(440).max(720).default(580),
    edgeOffsetX: z.number().int().min(8).max(64).default(20),
    edgeOffsetY: z.number().int().min(8).max(64).default(20),
    borderRadius: z.number().int().min(4).max(28).default(16),
    logoUrl: z.string().max(500).optional().or(z.literal("")),
    avatarUrl: z.string().max(500).optional().or(z.literal("")),
    showTeamAvatar: z.boolean().default(true),
    showPoweredBy: z.boolean().default(true),
  }),
  preChat: z.object({
    enabled: z.boolean().default(true),
    nameMode: fieldModeSchema.default("required"),
    emailMode: fieldModeSchema.default("required"),
    phoneMode: fieldModeSchema.default("optional"),
    customFields: z.array(customFieldSchema).max(6).default([]),
  }),
  businessHours: z.object({
    enabled: z.boolean().default(true),
    timezone: z.string().min(1).max(64).default("Asia/Kolkata"),
    manualOverride: z.enum(["auto", "online", "offline"]).default("auto"),
    schedule: z.object({
      mon: dayScheduleSchema,
      tue: dayScheduleSchema,
      wed: dayScheduleSchema,
      thu: dayScheduleSchema,
      fri: dayScheduleSchema,
      sat: dayScheduleSchema,
      sun: dayScheduleSchema,
    }),
    holidays: z
      .array(
        z.object({
          date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          label: z.string().min(1).max(80),
        }),
      )
      .max(30)
      .default([]),
  }),
  offline: z.object({
    message: z
      .string()
      .min(1)
      .max(300)
      .default("We're away right now. Leave a message and we'll reply as soon as we're back."),
    allowStartConversation: z.boolean().default(true),
    createConversation: z.boolean().default(true),
    requireContactForFollowUp: z.boolean().default(true),
  }),
  behavior: z.object({
    autoOpen: z.boolean().default(false),
    autoOpenDelaySeconds: z.number().int().min(0).max(120).default(0),
    showOnMobile: z.boolean().default(true),
    includePages: z.array(z.string().max(200)).max(20).default([]),
    excludePages: z.array(z.string().max(200)).max(20).default([]),
    allowReopen: z.boolean().default(true),
    allowAttachments: z.boolean().default(true),
    allowLinks: z.boolean().default(true),
    showOnlineIndicator: z.boolean().default(true),
    allowNewConversation: z.boolean().default(true),
    showHistoryForReturning: z.boolean().default(true),
  }),
  routing: z.object({
    defaultTeam: z.string().max(60).default("Support"),
    defaultAgentId: z.string().uuid().optional().or(z.literal("")),
    autoAssign: z.boolean().default(true),
    roundRobin: z.boolean().default(true),
    fallbackTeam: z.string().max(60).default("Support"),
    unassignedBehavior: z.enum(["keep_unassigned", "assign_fallback_team"]).default("keep_unassigned"),
  }),
});

export type WidgetConfig = z.infer<typeof widgetConfigSchema>;

export function createDefaultWidgetConfig(internalName = "Website Chat"): WidgetConfig {
  return {
    general: {
      internalName,
      visitorTitle: "Chat with us",
      welcomeMessage: "Hi! How can we help you today?",
      subtitle: "Typically replies within a few minutes",
      defaultLanguage: "en",
    },
    appearance: {
      primaryColor: "#2563EB",
      launcherBgColor: "#2563EB",
      headerBgColor: "#0F172A",
      agentBubbleColor: "#F1F5F9",
      visitorBubbleColor: "#2563EB",
      textColor: "#0F172A",
      linkColor: "#2563EB",
      launcherPosition: "bottom-right",
      launcherSize: "md",
      launcherIcon: "chat",
      showUnreadBadge: true,
      desktopWidth: 380,
      desktopHeight: 580,
      edgeOffsetX: 20,
      edgeOffsetY: 20,
      borderRadius: 16,
      logoUrl: "",
      avatarUrl: "",
      showTeamAvatar: true,
      showPoweredBy: true,
    },
    preChat: {
      enabled: true,
      nameMode: "required",
      emailMode: "required",
      phoneMode: "optional",
      customFields: [],
    },
    businessHours: {
      enabled: true,
      timezone: "Asia/Kolkata",
      manualOverride: "auto",
      schedule: {
        mon: { enabled: true, intervals: [{ start: "09:00", end: "18:00" }] },
        tue: { enabled: true, intervals: [{ start: "09:00", end: "18:00" }] },
        wed: { enabled: true, intervals: [{ start: "09:00", end: "18:00" }] },
        thu: { enabled: true, intervals: [{ start: "09:00", end: "18:00" }] },
        fri: { enabled: true, intervals: [{ start: "09:00", end: "18:00" }] },
        sat: { enabled: true, intervals: [{ start: "09:00", end: "14:00" }] },
        sun: { enabled: false, intervals: [] },
      },
      holidays: [],
    },
    offline: {
      message: "We're away right now. Leave a message and we'll reply as soon as we're back.",
      allowStartConversation: true,
      createConversation: true,
      requireContactForFollowUp: true,
    },
    behavior: {
      autoOpen: false,
      autoOpenDelaySeconds: 0,
      showOnMobile: true,
      includePages: [],
      excludePages: [],
      allowReopen: true,
      allowAttachments: true,
      allowLinks: true,
      showOnlineIndicator: true,
      allowNewConversation: true,
      showHistoryForReturning: true,
    },
    routing: {
      defaultTeam: "Support",
      defaultAgentId: "",
      autoAssign: true,
      roundRobin: true,
      fallbackTeam: "Support",
      unassignedBehavior: "keep_unassigned",
    },
  };
}

export const createWidgetSchema = z.object({
  name: z.string().min(1).max(80),
  domains: z.array(z.string().min(1).max(200)).max(25).optional(),
  domainRestricted: z.boolean().optional(),
  config: widgetConfigSchema.partial().optional(),
});

export const updateDomainsSchema = z.object({
  domains: z.array(z.string().min(1).max(200)).max(25),
  domainRestricted: z.boolean().optional(),
});

export const publicVisitorSchema = z.object({
  name: z.string().max(100).optional(),
  email: z.string().email().max(150).optional().or(z.literal("")),
  phone: z.string().max(25).optional().or(z.literal("")),
  customFields: z.record(z.string().max(300)).optional(),
  pageUrl: z.string().max(1000).optional(),
  referrerUrl: z.string().max(1000).optional(),
  identityToken: z.string().max(2000).optional(),
});

export const publicMessageSchema = z.object({
  content: z.string().min(1).max(2000),
  clientMessageId: z.string().min(4).max(100).optional(),
  attachmentIds: z.array(z.string().uuid()).max(3).optional(),
  pageUrl: z.string().max(1000).optional(),
  referrerUrl: z.string().max(1000).optional(),
  startNewConversation: z.boolean().optional(),
});
