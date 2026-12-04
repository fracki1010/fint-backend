const mongoose = require("mongoose");

// A payment made to a sucursal seller for the commission they earned. The amount owed is
// computed from the orders (order.commission); this collection only records what was paid.
const commissionPaymentSchema = new mongoose.Schema(
  {
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
    },
    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    amount: { type: Number, required: true, min: 0.01 },
    note: { type: String, default: "", maxlength: 200 },
    paidAt: { type: Date, default: Date.now },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);

commissionPaymentSchema.index({ tenant: 1, seller: 1, paidAt: -1 });

module.exports = mongoose.model("CommissionPayment", commissionPaymentSchema);
