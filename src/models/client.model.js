const mongoose = require("mongoose");

const clientSchema = new mongoose.Schema(
  {
    tenant: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      index: true,
      required: true,
    },
    // Optional: a client can be registered by name alone.
    phone: { type: String },
    name: { type: String },
    taxId: { type: String, default: "" }, // CUIT/DNI: needed only to invoice the client
    // Condición frente al IVA: needed only to invoice the client (validated in the API)
    ivaCondition: { type: String, default: "" },
    email: { type: String },
    address: { type: String },
    fiscalAddress: { type: String, default: "" },
    company: { type: String },
    notes: { type: String },
    // @deprecated: Use account entries to calculate balance
    debt: { type: Number, default: 0 },
    // Credit limit for this client (0 = no limit / unlimited)
    creditLimit: { type: Number, default: 0 },
    // Price list tier assigned to this client (retail, wholesale, distributor)
    priceList: {
      type: String,
      enum: ["retail", "wholesale", "distributor"],
      default: "retail",
    },
    pendingAction: { type: Object, default: null }, // 👈 Nuevo campo para la memoria de confirmación
    pendingSuggestion: { type: Object, default: null },
    conversationHistory: [
      {
        role: { type: String, enum: ["user", "assistant"], required: true },
        message: { type: String, required: true },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    isActive: { type: Boolean, default: true },
    deletedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// Only clients with a phone are unique by phone; phoneless clients are not indexed.
// shortcut: changing these options needs the old tenant_1_phone_1 index dropped once in production.
clientSchema.index(
  { tenant: 1, phone: 1 },
  { unique: true, partialFilterExpression: { phone: { $type: "string" } } },
);

module.exports = mongoose.model("Client", clientSchema);
