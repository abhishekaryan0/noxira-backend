import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireAnyPermission, requirePermissions } from "../middleware/rbac.middleware.js";
import { channelsController } from "../controllers/channels.controller.js";

const router = Router();
router.use(requireAuth);

router.get("/whatsapp/profile", requireAnyPermission("integrations.view", "channels.view"), channelsController.getWhatsAppProfile);
router.put("/whatsapp/profile", requireAnyPermission("integrations.manage", "channels.manage"), channelsController.updateWhatsAppProfile);

// Agent / Manager / Owner accessible channels
router.get("/accessible", requireAnyPermission("channels.view_assigned", "channels.view", "integrations.view"), channelsController.listAccessible);

// Broadcast-eligible connected channels for campaign creation
router.get("/broadcast-eligible", requireAnyPermission("campaigns.manage", "campaigns.view"), channelsController.listBroadcastEligible);

// List channels (Owner sees all; restricted roles see only assigned team channels)
router.get("/", requireAnyPermission("channels.view", "channels.view_assigned", "integrations.view"), channelsController.list);

// Connect new account (Owner / channels.connect)
router.post("/", requireAnyPermission("channels.connect", "integrations.manage"), channelsController.connect);

// Update metadata & reconnect
router.patch("/:id", requireAnyPermission("channels.manage", "integrations.manage"), channelsController.updateMetadata);
router.post("/:id/reconnect", requireAnyPermission("channels.connect", "channels.manage", "integrations.manage"), channelsController.reconnect);
router.patch("/:id/status", requireAnyPermission("channels.manage", "channels.disconnect", "integrations.manage"), channelsController.updateStatus);

// Team Access Management (Option A - from Channels)
router.get("/:id/teams", requireAnyPermission("channels.view", "channels.assign_teams", "teams.view"), channelsController.getAssignedTeams);
router.put("/:id/teams", requireAnyPermission("channels.assign_teams", "teams.manage_channels"), channelsController.assignTeams);
router.delete("/:id/teams/:teamId", requireAnyPermission("channels.assign_teams", "teams.manage_channels"), channelsController.removeTeamAccess);
router.patch("/:id/default-team", requireAnyPermission("channels.assign_teams", "teams.manage_channels"), channelsController.setDefaultRoutingTeam);

export default router;
