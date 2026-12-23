const mongoose = require("mongoose");

const Order = require("../models/order.model");
const CommissionPayment = require("../models/commissionPayment.model");

const toCents = (value) => Math.round((Number(value) || 0) * 100) / 100;

// Owed = commission of every non-cancelled sale the seller made, whether or not the sale is paid.
// Paid = payments recorded for the seller. Balance = owed - paid.
async function summarizeSellerCommission({ tenantId, sellerId }) {
  const tenant = new mongoose.Types.ObjectId(tenantId);
  const seller = new mongoose.Types.ObjectId(sellerId);

  const [sales] = await Order.aggregate([
    {
      $match: {
        tenant,
        seller,
        status: { $ne: "Cancelada" },
        salesStatus: { $ne: "Cancelada" },
      },
    },
    {
      $group: {
        _id: null,
        salesCount: { $sum: 1 },
        totalSold: { $sum: "$totalAmount" },
        // Owed = original commission minus what partial returns gave back.
        totalCommission: {
          $sum: { $subtract: ["$commission", { $ifNull: ["$commissionReturned", 0] }] },
        },
      },
    },
  ]);

  const [paid] = await CommissionPayment.aggregate([
    { $match: { tenant, seller } },
    { $group: { _id: null, totalPaid: { $sum: "$amount" } } },
  ]);

  const totalCommission = toCents(sales?.totalCommission);
  const totalPaid = toCents(paid?.totalPaid);

  return {
    salesCount: sales?.salesCount ?? 0,
    totalSold: toCents(sales?.totalSold),
    totalCommission,
    totalPaid,
    balance: toCents(totalCommission - totalPaid),
  };
}

module.exports = { summarizeSellerCommission, toCents };
