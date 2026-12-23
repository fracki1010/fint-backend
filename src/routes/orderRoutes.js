const express = require("express");
const router = express.Router();
const orderController = require("../controllers/orderController");
const voucherController = require("../controllers/voucherController");
const salesReturnController = require("../controllers/salesReturnController");
const validateRequest = require("../middlewares/validateRequest");
const { requireRole } = require("../middlewares/roleMiddleware");
const {
  idParam,
  createOrderBody,
  editOrderLinesBody,
  updateOrderBody,
  includeInactiveQuery,
  createSalesReturnBody,
} = require("../validators/schemas");
const { z } = require("zod");

// Validation schema for voucher generation
const voucherTypesEnum = z.enum(["invoice", "delivery_note", "receipt"]);
const generateVouchersBody = z.object({
  types: z.array(voucherTypesEnum).min(1, "Debe incluir al menos un tipo").optional(),
  generateOnCreate: z.boolean().optional(),
});

router.get("/", validateRequest({ query: includeInactiveQuery }), orderController.getOrders);
router.get("/:id", validateRequest({ params: idParam }), orderController.getOrderById);
router.post("/", validateRequest({ body: createOrderBody }), orderController.createOrder);
router.put(
  "/:id",
  requireRole("admin", "ventas"),
  validateRequest({ params: idParam, body: updateOrderBody }),
  orderController.updateOrder,
);
// Edits the lines of a sale that is not delivered yet (KAN-32)
router.put(
  "/:id/lines",
  requireRole("admin", "ventas"),
  validateRequest({ params: idParam, body: editOrderLinesBody }),
  orderController.editOrderLines,
);
router.delete("/:id", validateRequest({ params: idParam }), orderController.deleteOrder);

// Partial returns of a delivered sale
router.get(
  "/:id/returns",
  validateRequest({ params: idParam }),
  requireRole("admin", "ventas", "contabilidad", "lectura"),
  salesReturnController.listSalesReturns,
);
router.post(
  "/:id/returns",
  validateRequest({ params: idParam, body: createSalesReturnBody }),
  requireRole("admin", "ventas"),
  salesReturnController.createSalesReturn,
);

// Voucher routes for orders
router.get(
  "/:id/vouchers",
  validateRequest({ params: idParam }),
  voucherController.getVouchersByOrder,
);
router.post(
  "/:id/vouchers",
  validateRequest({ params: idParam, body: generateVouchersBody }),
  voucherController.generateVouchersForOrder,
);

module.exports = router;
