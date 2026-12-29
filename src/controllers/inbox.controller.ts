import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { inboxService } from "../services/inbox.service.js";
import { resolveTenantCustomerId } from "../middleware/auth.middleware.js";
import { ApiError } from "../utils/api-error.js";
import { sendSuccess } from "../utils/api-response.js";

function getAccessScope(req: Request) {
  const role = req.user?.workspaceRole;
  const userTeams = Array.from(
    new Set([...(req.user?.teamIds || []), ...(req.user?.teamId ? [req.user.teamId] : [])]),
  );
  if (role === "AGENT") {
    return {
      requiredAssigneeId: req.user?.teamMemberId || "00000000-0000-0000-0000-000000000000",
      restrictedTeamIds: userTeams,
      canViewTeam: Boolean(req.user?.permissions.includes("inbox.view_team")),
    };
  }
  if (role === "MANAGER" && !req.user?.permissions.includes("inbox.view_all")) {
    return {
      restrictedTeamIds: userTeams,
      canViewTeam: true,
    };
  }
  return {};
}

export const inboxController = {
  async listConversations(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(
        req,
        typeof req.query.customerId === "string" ? req.query.customerId : undefined,
      );
      const scope = getAccessScope(req);
      const page = req.query.page ? Math.max(1, parseInt(String(req.query.page), 10) || 1) : undefined;
      const limit = req.query.limit ? Math.min(100, Math.max(1, parseInt(String(req.query.limit), 10) || 30)) : undefined;
      const unassignedOnly = req.query.unassigned === "true";
      const assignedToMe = req.query.assignedToMe === "true";

      const result = await inboxService.listConversations(customerId, {
        channelType: typeof req.query.channelType === "string" ? req.query.channelType : undefined,
        channelId: typeof req.query.channelId === "string" ? req.query.channelId : undefined,
        teamId: typeof req.query.teamId === "string" ? req.query.teamId : undefined,
        status: typeof req.query.status === "string" ? req.query.status : undefined,
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        unassignedOnly,
        ...scope,
        assignedToId: assignedToMe ? (req.user?.teamMemberId || req.user?.id) : scope.requiredAssigneeId,
        page,
        limit,
      });

      if (result && !Array.isArray(result) && "items" in result) {
        return sendSuccess(res, result.items, "Conversations retrieved", 200, result.meta);
      }
      return sendSuccess(res, result, "Conversations retrieved");
    } catch (err) {
      next(err);
    }
  },

  async getConversationDetails(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const details = await inboxService.getConversationDetails(
        String(req.params.id),
        customerId,
        getAccessScope(req),
      );
      return sendSuccess(res, details, "Conversation details retrieved");
    } catch (err) {
      next(err);
    }
  },

  async markAsRead(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const updated = await inboxService.markConversationRead(
        String(req.params.id),
        customerId,
        getAccessScope(req),
      );
      return sendSuccess(res, updated, "Conversation marked as read");
    } catch (err) {
      next(err);
    }
  },

  async getMessages(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const page = req.query.page ? Math.max(1, parseInt(String(req.query.page), 10) || 1) : 1;
      const limit = req.query.limit ? Math.min(200, Math.max(1, parseInt(String(req.query.limit), 10) || 100)) : 100;
      const result = await inboxService.listConversationMessages(
        String(req.params.id),
        customerId,
        { page, limit },
        getAccessScope(req),
      );
      return sendSuccess(res, result.items, "Conversation messages retrieved", 200, result.meta);
    } catch (err) {
      next(err);
    }
  },

  async sendMessage(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const input = z
        .object({
          content: z.string().min(1).max(4000),
          clientMessageId: z.string().max(120).optional(),
          isInternalNote: z.boolean().optional(),
          attachments: z.array(z.unknown()).optional(),
          emailOptions: z
            .object({
              to: z.array(z.string().email()).optional(),
              cc: z.array(z.string().email()).optional(),
              bcc: z.array(z.string().email()).optional(),
              subject: z.string().max(240).optional(),
              htmlBody: z.string().max(100000).optional(),
              inReplyTo: z.string().max(500).optional(),
              references: z.string().max(2000).optional(),
              fromChannelId: z.string().uuid().optional(),
            })
            .optional(),
        })
        .parse(req.body);
      const msg = await inboxService.sendMessage(
        String(req.params.id),
        customerId,
        {
          ...input,
          senderName: req.user!.name,
          senderUserId: req.user!.id,
        },
        getAccessScope(req),
      );
      return sendSuccess(res, msg, msg.status === "FAILED" ? "Message failed" : "Message sent", 201);
    } catch (err) {
      next(err);
    }
  },

  async retryMessage(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const msg = await inboxService.retryMessage(
        String(req.params.id),
        String(req.params.messageId),
        customerId,
        getAccessScope(req),
      );
      return sendSuccess(res, msg, msg.status === "FAILED" ? "Retry failed" : "Message sent");
    } catch (err) {
      next(err);
    }
  },

  async updateStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const { status } = z.object({ status: z.enum(["OPEN", "UNREAD", "RESOLVED"]) }).parse(req.body);
      const updated = await inboxService.updateStatus(
        String(req.params.id),
        customerId,
        status,
        getAccessScope(req),
      );
      return sendSuccess(res, updated, "Conversation status updated");
    } catch (err) {
      next(err);
    }
  },

  async assignAgent(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const input = z
        .object({
          agentId: z.string().nullable().optional(),
          agentName: z.string().nullable().optional(),
          teamId: z.string().nullable().optional(),
          teamName: z.string().nullable().optional(),
        })
        .parse(req.body);
      const updated = await inboxService.assignAgent(
        String(req.params.id),
        customerId,
        {
          agentId: input.agentId ?? null,
          agentName: input.agentName ?? null,
          teamId: input.teamId,
          teamName: input.teamName,
          assignedByName: req.user?.name || "System",
        },
        getAccessScope(req),
      );
      return sendSuccess(res, updated, "Conversation assignment updated");
    } catch (err) {
      next(err);
    }
  },

  async updatePriority(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const { priority } = z
        .object({ priority: z.enum(["LOW", "MEDIUM", "HIGH"]) })
        .parse(req.body);
      const updated = await inboxService.updatePriority(
        String(req.params.id),
        customerId,
        priority,
        getAccessScope(req),
      );
      return sendSuccess(res, updated, "Conversation priority updated");
    } catch (err) {
      next(err);
    }
  },

  async updateContactDetails(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const input = z
        .object({
          customerName: z.string().trim().min(1).max(120).optional(),
          customerEmail: z.string().trim().email().nullable().optional().or(z.literal("")),
          customerCity: z.string().trim().max(100).nullable().optional(),
        })
        .parse(req.body);
      const updated = await inboxService.updateContactDetails(
        String(req.params.id),
        customerId,
        {
          customerName: input.customerName,
          customerEmail: input.customerEmail === "" ? null : input.customerEmail,
          customerCity: input.customerCity === "" ? null : input.customerCity,
        },
        getAccessScope(req),
      );
      return sendSuccess(res, updated, "Contact details updated");
    } catch (err) {
      next(err);
    }
  },

  async updateTags(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const { tags } = z.object({ tags: z.array(z.string()) }).parse(req.body);
      const updated = await inboxService.updateTags(
        String(req.params.id),
        customerId,
        tags,
        getAccessScope(req),
      );
      return sendSuccess(res, updated, "Tags updated");
    } catch (err) {
      next(err);
    }
  },

  async addNote(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const { content } = z.object({ content: z.string().trim().min(1).max(2000) }).parse(req.body);
      const note = await inboxService.addInternalNote(
        String(req.params.id),
        customerId,
        req.user!.name,
        content,
        getAccessScope(req),
      );
      return sendSuccess(res, note, "Internal note added", 201);
    } catch (err) {
      next(err);
    }
  },

  async updateNote(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const { content } = z.object({ content: z.string().trim().min(1).max(2000) }).parse(req.body);
      const note = await inboxService.updateInternalNote(
        String(req.params.id),
        String(req.params.noteId),
        customerId,
        content,
        getAccessScope(req),
      );
      return sendSuccess(res, note, "Internal note updated");
    } catch (err) {
      next(err);
    }
  },

  async deleteNote(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await inboxService.deleteInternalNote(
        String(req.params.id),
        String(req.params.noteId),
        customerId,
        getAccessScope(req),
      );
      return sendSuccess(res, result, "Internal note deleted");
    } catch (err) {
      next(err);
    }
  },

  async listSavedReplies(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const page = req.query.page ? Math.max(1, parseInt(String(req.query.page), 10) || 1) : undefined;
      const limit = req.query.limit ? Math.min(100, Math.max(1, parseInt(String(req.query.limit), 10) || 15)) : undefined;

      const result = await inboxService.listSavedReplies(customerId, {
        search: typeof req.query.search === "string" ? req.query.search : undefined,
        category: typeof req.query.category === "string" ? req.query.category : undefined,
        sortBy: typeof req.query.sortBy === "string" ? req.query.sortBy : undefined,
        sortDir: typeof req.query.sortDir === "string" ? req.query.sortDir : undefined,
        page,
        limit,
      });

      if (result && !Array.isArray(result) && "items" in result) {
        return sendSuccess(res, result.items, "Saved replies retrieved", 200, result.meta);
      }
      return sendSuccess(res, result, "Saved replies retrieved");
    } catch (err) {
      next(err);
    }
  },

  async getSavedReply(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const item = await inboxService.getSavedReply(String(req.params.id), customerId);
      return sendSuccess(res, item, "Saved reply retrieved");
    } catch (err) {
      next(err);
    }
  },

  async createSavedReply(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          title: z.string().trim().min(1, "Reply name is required").max(100),
          shortcut: z.string().trim().min(1, "Shortcut is required").max(40),
          content: z.string().trim().min(1, "Message content is required").max(2000),
          category: z.enum(["Greeting", "Support", "Billing", "Sales", "FAQ"]).default("Greeting"),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const item = await inboxService.createSavedReply(customerId, input);
      return sendSuccess(res, item, "Saved reply created", 201);
    } catch (err) {
      next(err);
    }
  },

  async updateSavedReply(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const input = z
        .object({
          title: z.string().trim().min(1, "Reply name is required").max(100).optional(),
          shortcut: z.string().trim().min(1, "Shortcut is required").max(40).optional(),
          content: z.string().trim().min(1, "Message content is required").max(2000).optional(),
          category: z.enum(["Greeting", "Support", "Billing", "Sales", "FAQ"]).optional(),
        })
        .parse(req.body);
      const updated = await inboxService.updateSavedReply(String(req.params.id), customerId, input);
      return sendSuccess(res, updated, "Saved reply updated");
    } catch (err) {
      next(err);
    }
  },

  async deleteSavedReply(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const result = await inboxService.deleteSavedReply(String(req.params.id), customerId);
      return sendSuccess(res, result, "Saved reply deleted");
    } catch (err) {
      next(err);
    }
  },

  async listTeam(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const items = await inboxService.listTeamMembers(customerId);
      return sendSuccess(res, items, "Team members retrieved");
    } catch (err) {
      next(err);
    }
  },

  async addTeamMember(req: Request, res: Response, next: NextFunction) {
    try {
      const input = z
        .object({
          customerId: z.string().optional(),
          name: z.string().min(2).max(100),
          email: z.string().email(),
          role: z.enum(["admin", "manager", "agent"]).default("agent"),
          channels: z.array(z.enum(["whatsapp", "messenger", "instagram", "telegram"])).default(["whatsapp"]),
        })
        .parse(req.body);
      const customerId = resolveTenantCustomerId(req, input.customerId);
      if (!customerId) throw ApiError.badRequest("customerId is required");
      const member = await inboxService.addTeamMember(customerId, input);
      return sendSuccess(res, member, "Team member added", 201);
    } catch (err) {
      next(err);
    }
  },

  async updateTeamStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const customerId = resolveTenantCustomerId(req);
      const { status } = z.object({ status: z.enum(["online", "away", "offline"]) }).parse(req.body);
      const updated = await inboxService.updateTeamMemberStatus(String(req.params.id), customerId, status);
      return sendSuccess(res, updated, "Team member status updated");
    } catch (err) {
      next(err);
    }
  },

  async handleSocialWebhook(req: Request, res: Response, next: NextFunction) {
    try {
      const provider = String(req.params.provider || "").toUpperCase();
      if (!["WHATSAPP", "MESSENGER", "INSTAGRAM", "TELEGRAM", "WEBSITE_CHAT"].includes(provider)) {
        throw ApiError.badRequest("Unsupported social webhook provider");
      }
      const input = z
        .object({
          providerAccountId: z.string().min(1),
          providerMessageId: z.string().min(1),
          senderIdentifier: z.string().min(1),
          senderName: z.string().min(1).default("Customer"),
          content: z.string().min(1).max(4000),
        })
        .parse(req.body);

      const result = await inboxService.ingestIncomingMessage({
        channelType: provider as any,
        ...input,
      });
      return sendSuccess(res, result, result.deduplicated ? "Duplicate event ignored" : "Message ingested", 200);
    } catch (err) {
      next(err);
    }
  },
};
