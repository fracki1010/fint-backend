const express = require("express");
const router = express.Router();
const superAdminController = require("../controllers/superAdminController");
const { requireSuperAdmin } = require("../middlewares/superAdminMiddleware");

// All routes require SuperAdmin authentication
router.use(requireSuperAdmin);

// Tenant Management
router.get("/tenants", superAdminController.getAllTenants);
router.post("/tenants", superAdminController.createTenant);
router.get("/tenants/:id", superAdminController.getTenantById);
router.patch("/tenants/:id", superAdminController.updateTenant);
router.delete("/tenants/:id", superAdminController.suspendTenant);
router.post("/tenants/:id/payments", superAdminController.recordPayment);

// Analytics
router.get("/analytics", superAdminController.getAnalytics);

// Audit Logs
router.get("/audit", superAdminController.getAuditLogs);

// Pricing Management
router.get("/pricing", superAdminController.getPricing);
router.put("/pricing", superAdminController.updatePricing);

module.exports = router;
