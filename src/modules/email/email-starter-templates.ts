import { prisma } from "../../config/prisma.js";
import { htmlToPlainText } from "./email.crypto.js";

export interface StarterBlock {
  id: string;
  type: "heading" | "paragraph" | "button" | "divider" | "spacer" | "footer";
  content: string;
  href?: string;
  align?: "left" | "center" | "right";
  color?: string;
}

function compileStarterHtml(blocks: StarterBlock[], brandColor = "#2563EB"): string {
  const rows = blocks
    .map((b) => {
      const align = b.align || "left";
      if (b.type === "heading") {
        return `<tr><td style="padding:12px 24px 6px 24px;text-align:${align};font-family:Arial,sans-serif;font-size:22px;line-height:1.3;font-weight:700;color:#111827;">${b.content}</td></tr>`;
      }
      if (b.type === "paragraph") {
        return `<tr><td style="padding:6px 24px 12px 24px;text-align:${align};font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#334155;">${b.content}</td></tr>`;
      }
      if (b.type === "button") {
        const bg = b.color || brandColor;
        const url = b.href || "https://noxira.in";
        return `<tr><td style="padding:12px 24px 16px 24px;text-align:${align};"><a href="${url}" style="display:inline-block;padding:12px 24px;background-color:${bg};color:#ffffff;font-family:Arial,sans-serif;font-size:14px;font-weight:700;text-decoration:none;border-radius:8px;">${b.content}</a></td></tr>`;
      }
      if (b.type === "divider") {
        return `<tr><td style="padding:8px 24px;"><hr style="border:none;border-top:1px solid #E2E8F0;margin:0;" /></td></tr>`;
      }
      if (b.type === "spacer") {
        return `<tr><td style="height:16px;font-size:1px;line-height:1px;">&nbsp;</td></tr>`;
      }
      return `<tr><td style="padding:14px 24px;text-align:center;font-family:Arial,sans-serif;font-size:12px;line-height:1.5;color:#64748B;background-color:#F8FAFC;">${b.content}</td></tr>`;
    })
    .join("");

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#F8FAFC;padding:24px 12px;"><tr><td align="center"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">${rows}</table></td></tr></table>`;
}

const STARTER_SPECS: Array<{
  name: string;
  category: string;
  subject: string;
  preheader: string;
  blocks: StarterBlock[];
}> = [
  {
    name: "Welcome Email",
    category: "Onboarding",
    subject: "Welcome to {{company_name}}, {{first_name}}!",
    preheader: "Everything you need to get started with our team.",
    blocks: [
      { id: "b1", type: "heading", content: "Welcome aboard, {{first_name}}!" },
      { id: "b2", type: "paragraph", content: "Thank you for connecting with {{company_name}}. We are excited to have you with us and help you get started smoothly." },
      { id: "b3", type: "button", content: "Get Started", href: "https://noxira.in" },
      { id: "b4", type: "footer", content: "Sent by {{company_name}} · Need help? Reply directly to this email." },
    ],
  },
  {
    name: "Product Announcement",
    category: "Product",
    subject: "Introducing our latest update for {{company_name}}",
    preheader: "See what is new and how it helps your workflow.",
    blocks: [
      { id: "b1", type: "heading", content: "Something New Is Here" },
      { id: "b2", type: "paragraph", content: "Hi {{first_name}}, we have released new improvements designed to make your day-to-day workflow faster and easier." },
      { id: "b3", type: "button", content: "Explore What's New", href: "https://noxira.in" },
      { id: "b4", type: "footer", content: "{{company_name}} Product Updates" },
    ],
  },
  {
    name: "Monthly Newsletter",
    category: "Newsletter",
    subject: "{{company_name}} Monthly Digest",
    preheader: "Key highlights, tips, and updates from this month.",
    blocks: [
      { id: "b1", type: "heading", content: "This Month's Highlights" },
      { id: "b2", type: "paragraph", content: "Hello {{first_name}}, here is a quick roundup of practical guides, updates, and upcoming milestones." },
      { id: "b3", type: "divider", content: "" },
      { id: "b4", type: "paragraph", content: "1. Workflow checklist for faster responses\n2. Customer communication tips\n3. Upcoming schedule" },
      { id: "b5", type: "footer", content: "{{company_name}} Newsletter" },
    ],
  },
  {
    name: "Promotional Offer",
    category: "Promotions",
    subject: "A special offer for {{first_name}}",
    preheader: "Limited-time customer appreciation offer.",
    blocks: [
      { id: "b1", type: "heading", content: "Special Customer Offer" },
      { id: "b2", type: "paragraph", content: "Hi {{first_name}}, as a valued subscriber of {{company_name}}, enjoy our seasonal offer before it ends." },
      { id: "b3", type: "button", content: "View Offer", href: "https://noxira.in", color: "#0D9488" },
      { id: "b4", type: "footer", content: "Terms apply · {{company_name}}" },
    ],
  },
  {
    name: "Event Invitation",
    category: "Events",
    subject: "You're invited: Live session with {{company_name}}",
    preheader: "Reserve your seat for our upcoming online session.",
    blocks: [
      { id: "b1", type: "heading", content: "Join Our Upcoming Session" },
      { id: "b2", type: "paragraph", content: "Hi {{first_name}}, we would love to see you at our upcoming live walkthrough and Q&A." },
      { id: "b3", type: "button", content: "Reserve Your Spot", href: "https://noxira.in" },
      { id: "b4", type: "footer", content: "Hosted by {{company_name}}" },
    ],
  },
  {
    name: "Product Update",
    category: "Product",
    subject: "Release Notes: New improvements now live",
    preheader: "Summary of recent reliability and UX enhancements.",
    blocks: [
      { id: "b1", type: "heading", content: "Recent Platform Improvements" },
      { id: "b2", type: "paragraph", content: "Hi {{first_name}}, we have rolled out several enhancements based on customer feedback." },
      { id: "b3", type: "divider", content: "" },
      { id: "b4", type: "button", content: "Read Release Notes", href: "https://noxira.in" },
      { id: "b5", type: "footer", content: "{{company_name}}" },
    ],
  },
  {
    name: "Customer Feedback",
    category: "Feedback",
    subject: "Quick question about your experience, {{first_name}}",
    preheader: "Your feedback helps us improve.",
    blocks: [
      { id: "b1", type: "heading", content: "How Did We Do?" },
      { id: "b2", type: "paragraph", content: "Hi {{first_name}}, we value your perspective. Could you share a 1-minute note on your recent experience with {{company_name}}?" },
      { id: "b3", type: "button", content: "Share Feedback", href: "https://noxira.in" },
      { id: "b4", type: "footer", content: "Thank you from {{company_name}}" },
    ],
  },
  {
    name: "Service Announcement",
    category: "Service",
    subject: "Important service update from {{company_name}}",
    preheader: "Key operational information for your team.",
    blocks: [
      { id: "b1", type: "heading", content: "Service Announcement" },
      { id: "b2", type: "paragraph", content: "Hello {{first_name}}, please review the following operational update regarding our upcoming schedule." },
      { id: "b3", type: "footer", content: "{{company_name}} Support" },
    ],
  },
  {
    name: "Holiday Greeting",
    category: "Seasonal",
    subject: "Warm wishes from {{company_name}}",
    preheader: "Wishing you and your team a wonderful season.",
    blocks: [
      { id: "b1", type: "heading", content: "Season's Greetings!", align: "center" },
      { id: "b2", type: "paragraph", content: "Dear {{first_name}}, thank you for being part of our journey this year. Wishing you continued success!", align: "center" },
      { id: "b3", type: "footer", content: "Warm regards, {{company_name}}" },
    ],
  },
  {
    name: "Business Introduction",
    category: "Outreach",
    subject: "Introducing {{company_name}}",
    preheader: "How our team supports growing businesses.",
    blocks: [
      { id: "b1", type: "heading", content: "Nice to Meet You, {{first_name}}" },
      { id: "b2", type: "paragraph", content: "We help businesses streamline customer communication and team collaboration. Reply if you would like a quick overview." },
      { id: "b3", type: "button", content: "Learn More", href: "https://noxira.in" },
      { id: "b4", type: "footer", content: "{{company_name}}" },
    ],
  },
  {
    name: "Re-engagement",
    category: "Retention",
    subject: "Still interested in hearing from {{company_name}}?",
    preheader: "Let us know your preferences.",
    blocks: [
      { id: "b1", type: "heading", content: "We Miss Having You Around" },
      { id: "b2", type: "paragraph", content: "Hi {{first_name}}, it has been a while since we last connected. Here is what is new at {{company_name}}." },
      { id: "b3", type: "button", content: "See What's New", href: "https://noxira.in" },
      { id: "b4", type: "footer", content: "{{company_name}}" },
    ],
  },
  {
    name: "Educational Content",
    category: "Education",
    subject: "Practical guide: Improving customer response workflows",
    preheader: "Actionable steps for your support and sales teams.",
    blocks: [
      { id: "b1", type: "heading", content: "Best Practices Guide" },
      { id: "b2", type: "paragraph", content: "Hi {{first_name}}, we put together a short guide on organizing team inboxes and reducing response delays." },
      { id: "b3", type: "button", content: "Read the Guide", href: "https://noxira.in" },
      { id: "b4", type: "footer", content: "{{company_name}} Resources" },
    ],
  },
];

let seededOnce = false;

export async function ensureStarterEmailTemplates() {
  if (seededOnce) return;
  const existingCount = await prisma.emailTemplate.count({ where: { isSystem: true } });
  if (existingCount >= STARTER_SPECS.length) {
    seededOnce = true;
    return;
  }

  const existing = await prisma.emailTemplate.findMany({
    where: { isSystem: true },
    select: { name: true },
  });
  const existingNames = new Set(existing.map((e) => e.name));

  for (const spec of STARTER_SPECS) {
    if (existingNames.has(spec.name)) continue;
    const htmlContent = compileStarterHtml(spec.blocks);
    await prisma.emailTemplate.create({
      data: {
        customerId: null,
        name: spec.name,
        category: spec.category,
        subject: spec.subject,
        preheader: spec.preheader,
        htmlContent,
        textContent: htmlToPlainText(htmlContent),
        blocksJson: spec.blocks as any,
        isSystem: true,
      },
    });
  }
  seededOnce = true;
}
