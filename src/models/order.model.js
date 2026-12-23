const mongoose = require("mongoose");

const orderSchema = new mongoose.Schema(
  {
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      index: true,
      required: true,
    },
    // Place the sale was made from; the stock of that place is the one that moves.
    location: { type: mongoose.Schema.Types.ObjectId, ref: "Location", default: null },
    client: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Client",
      required: true,
    },
    items: [
      {
        product: { type: String, required: true }, // Nombre extraído por la IA
        productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product" },
        presentationId: { type: mongoose.Schema.Types.ObjectId, default: null },
        comboId: { type: mongoose.Schema.Types.ObjectId, ref: "Combo", default: null },
        components: [
          {
            productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
            presentationId: { type: mongoose.Schema.Types.ObjectId, default: null },
            name: { type: String, required: true },
            quantity: { type: Number, required: true },
            _id: false,
          },
        ],
        quantity: { type: Number, required: true },
        price: { type: Number, required: true },
        unitCostAtSale: { type: Number, default: 0 },
      },
    ],
    totalAmount: { type: Number, required: true },
    orderNumber: { type: String, index: true },
    status: {
      type: String,
      enum: ["Pendiente", "Pagado", "Entregado", "Confirmada", "Cancelada"],
      default: "Pendiente",
    },
    salesStatus: {
      type: String,
      enum: ["Pendiente", "Confirmada", "Cancelada"],
      default: "Pendiente",
    },
    paymentStatus: {
      type: String,
      enum: ["Pendiente", "Parcial", "Pagado"],
      default: "Pendiente",
    },
    paymentMethod: { type: String, default: "" },
    paymentSplits: [{
      method: { type: String },
      amount: { type: Number },
    }],
    deliveryStatus: {
      type: String,
      enum: ["Pendiente", "Preparando", "Entregada"],
      default: "Pendiente",
    },
    notes: { type: String },
    confirmedAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    // Total value of the partial returns made on this sale (at sale price). The order keeps its totalAmount.
    returnedAmount: { type: Number, default: 0, min: 0 },
    stockApplied: { type: Boolean, default: false },
    stockAppliedAt: { type: Date, default: null },
    // Sucursal that made the sale and the user who made it. Sales of a sucursal user
    // take stock from that location (LocationStock) instead of the tenant-wide stock only.
    location: { type: mongoose.Schema.Types.ObjectId, ref: "Location", default: null },
    seller: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    // Snapshot taken at sale time: the seller's percent and the commission amount (margin based).
    commissionPercent: { type: Number, default: 0 },
    commission: { type: Number, default: 0 },
    // Commission given back by partial returns (cumulative). The original snapshot above is never overwritten.
    commissionReturned: { type: Number, default: 0, min: 0 },
    imageUrl: { type: String }, // Aquí guardaremos la foto del pedido si la hay
    source: {
      type: String,
      enum: ["WhatsApp", "Dashboard"],
      default: "WhatsApp",
    },
    cashClosing: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CashClosing",
      default: null,
      index: true,
    },
    costCenter: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CostCenter",
      default: null,
    },
  },
  { timestamps: true },
);

orderSchema.index({ tenant: 1, createdAt: -1 });
orderSchema.index({ tenant: 1, salesStatus: 1, createdAt: -1 });
orderSchema.index({ tenant: 1, paymentStatus: 1, createdAt: -1 });
orderSchema.index({ tenant: 1, client: 1, createdAt: -1 });

module.exports = mongoose.model("Order", orderSchema);
