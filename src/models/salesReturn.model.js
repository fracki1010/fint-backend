const mongoose = require("mongoose");

// A partial return of products from a sale. Each return is immutable once written.
const salesReturnSchema = new mongoose.Schema(
  {
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      index: true,
      required: true,
    },
    order: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Order",
      required: true,
      index: true,
    },
    location: { type: mongoose.Schema.Types.ObjectId, ref: "Location", default: null },
    items: [
      {
        product: { type: String, required: true },
        productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
        presentationId: { type: mongoose.Schema.Types.ObjectId, default: null },
        quantity: { type: Number, required: true, min: 1 },
        price: { type: Number, required: true, min: 0 },
        unitCostAtSale: { type: Number, default: 0 },
      },
    ],
    // Value of the returned items at sale price.
    totalAmount: { type: Number, required: true, min: 0 },
    // Part of totalAmount that reduces the client's debt.
    creditAmount: { type: Number, required: true, min: 0 },
    // Part of totalAmount handed back to the client in cash.
    refundAmount: { type: Number, required: true, min: 0 },
    // Commission given back by this return (the order keeps its original commission snapshot).
    commissionAdjustment: { type: Number, default: 0, min: 0 },
    refundMethod: { type: String, default: "" },
    notes: { type: String, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);

salesReturnSchema.index({ tenant: 1, order: 1, createdAt: -1 });

module.exports = mongoose.model("SalesReturn", salesReturnSchema);
