import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth } from "../../middleware/auth.middleware.js";
import { teamController } from "./team.controller.js";

const router = Router();
router.use(requireAuth);

const inviteLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
});

router.get("/overview", teamController.overview);
router.get("/my-workspace", teamController.myWorkspace);
router.get("/performance", teamController.performance);

router.get("/", teamController.listTeams);
router.post("/", teamController.createTeam);

router.patch("/availability", teamController.updateAvailability);
router.post("/presence/heartbeat", teamController.heartbeat);
router.post("/assignments", teamController.assignConversation);

router.get("/members", teamController.listMembers);
router.get("/members/:id", teamController.getMemberDetail);
router.patch("/members/:id/role", teamController.updateMemberRole);
router.patch("/members/:id/status", teamController.updateMemberStatus);
router.patch("/members/:id/capacity", teamController.updateMemberCapacity);
router.patch("/members/:id/team", teamController.updateMemberTeam);
router.patch("/members/:id/teams", teamController.updateMemberTeams);
router.patch("/members/:id/permissions", teamController.updateMemberPermissions);
router.delete("/members/:id", teamController.removeMember);

router.get("/invitations", teamController.listInvitations);
router.post("/invitations", inviteLimiter, teamController.createInvitation);
router.post("/invitations/:id/resend", inviteLimiter, teamController.resendInvitation);
router.post("/invitations/:id/revoke", teamController.revokeInvitation);

router.get("/:teamId/channels", teamController.listTeamChannels);
router.put("/:teamId/channels", teamController.updateTeamChannels);
router.patch("/:id", teamController.updateTeam);
router.delete("/:id", teamController.deleteTeam);

export default router;

export const publicTeamInviteRouter = Router();
publicTeamInviteRouter.get("/:token", inviteLimiter, teamController.verifyInvitationPublic);
publicTeamInviteRouter.post("/:token/accept", inviteLimiter, teamController.acceptInvitationPublic);
