const express = require("express");
const router = express.Router();
const productController = require("../controllers/productController");
const validateRequest = require("../middlewares/validateRequest");
const { requireRole } = require("../middlewares/roleMiddleware");
const {
  idParam,
  createProductBody,
  updateProductBody,
  productListQuery,
  includeInactiveQuery,
} = require("../validators/schemas");

router.get("/", validateRequest({ query: productListQuery }), productController.getProducts);
router.get("/groups", productController.getProductGroups);
router.get(
  "/lookup/:code",
  productController.lookupProductByCode,
);
router.get(
  "/:id",
  validateRequest({ params: idParam, query: includeInactiveQuery }),
  productController.getProductById,
);
router.get(
  "/:id/locations",
  requireRole("admin"),
  validateRequest({ params: idParam }),
  productController.getProductLocationStock,
);
router.post("/", validateRequest({ body: createProductBody }), productController.createProduct);
router.put(
  "/:id",
  validateRequest({ params: idParam, body: updateProductBody }),
  productController.updateProduct,
);
router.delete("/:id", validateRequest({ params: idParam }), productController.deleteProduct);
router.post("/import", productController.importProducts);

module.exports = router;
