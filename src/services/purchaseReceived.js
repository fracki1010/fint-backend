const Receipt = require("../models/receipt.model");

// Quantity already received per product for a purchase, read inside the caller's transaction so
// concurrent receptions see each other.
const receivedByProduct = async (tenantId, purchaseId, session) => {
  const receipts = await Receipt.find({ tenant: tenantId, purchase: purchaseId }).session(session).lean();
  const totals = new Map();
  for (const receipt of receipts) {
    for (const item of receipt.items || []) {
      const key = String(item.product);
      totals.set(key, (totals.get(key) || 0) + Number(item.quantity || 0));
    }
  }
  return totals;
};

module.exports = { receivedByProduct };
