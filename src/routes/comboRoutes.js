const express = require("express");

const comboController = require("../controllers/comboController");
const { requireRole } = require("../middlewares/roleMiddleware");

const router = express.Router();

router.get("/", comboController.listCombos);
router.post("/", requireRole("admin"), comboController.createCombo);
router.put("/:id", requireRole("admin"), comboController.updateCombo);
router.delete("/:id", requireRole("admin"), comboController.deactivateCombo);

module.exports = router;
