const express = require("express");

const teamController = require("../controllers/teamController");
const invitationController = require("../controllers/invitationController");
const memberCommissionController = require("../controllers/memberCommissionController");
const planMiddleware = require("../middlewares/planMiddleware");
const { requireRole } = require("../middlewares/roleMiddleware");
const validateRequest = require("../middlewares/validateRequest");
const { idParam } = require("../validators/schemas");

const router = express.Router();

router.get("/", teamController.getTeam);
router.post("/", requireRole("admin"), teamController.createTeamMember);
router.patch("/:id", validateRequest({ params: idParam }), requireRole("admin"), teamController.updateTeamMember);
router.delete("/:id", validateRequest({ params: idParam }), requireRole("admin"), teamController.deleteTeamMember);
router.post("/:id/invitation", validateRequest({ params: idParam }), requireRole("admin"), invitationController.createMemberInvitation);

// Commissions need both the team and the locations complements.
const commissionGate = [requireRole("admin"), planMiddleware.requireFeature("multi_location")];
router.get("/:id/commissions", validateRequest({ params: idParam }), ...commissionGate, memberCommissionController.getMemberCommissions);
router.get("/:id/commission-payments", validateRequest({ params: idParam }), ...commissionGate, memberCommissionController.listMemberCommissionPayments);
router.post("/:id/commission-payments", validateRequest({ params: idParam }), ...commissionGate, memberCommissionController.createMemberCommissionPayment);

module.exports = router;
