// The API refuses manual stock increases while the purchases complement is active,
// so fixtures seed stock on the product and its central deposit directly.
// Models load lazily: a top-level require here builds Product indexes before the test connects.
async function seedStock(productId, stock) {
  const { Product } = require("../../src/models/product.model");
  const { ensureCentralDeposit, adjustLocationStock } = require("../../src/services/stockLocationService");
  const product = await Product.findById(productId);
  product.stock = stock;
  await product.save();
  const depositId = await ensureCentralDeposit(product.tenant);
  await adjustLocationStock({ tenantId: product.tenant, locationId: depositId, productId: product._id, delta: stock });
}

module.exports = { seedStock };
